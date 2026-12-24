import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Настоящий HTTP: оборванный ответ не отправляется заново, а недоступный Telegram — это точный отказ. */
const { logOutgoing, blocklist } = vi.hoisted(() => ({
    logOutgoing: vi.fn(), blocklist: { isLoaded: () => true, ensureLoaded: async () => true, isBlocked: vi.fn(() => false) },
}));
vi.mock("../../repositories/chat-log-repository.js", () => ({ chatLogRepository: { logOutgoing } }));
vi.mock("../../db/core.js", () => ({ default: { user: { findUnique: async () => null } } }));
vi.mock("../../services/telegram-blocklist.js", () => ({ telegramBlocklist: blocklist }));

const { onceApi } = await import("../once-api.js");
const { deadline, isDefiniteFailure, isRefused, isUnreachable, sendPrivate } = await import("../hr-chat.js");
const { BAD_REQUEST, clockAhead, FORBIDDEN, INTERNAL, deadlinesByServer, telegramServer, tooMany } = await import("./helpers/telegram-server.js");

describe("onceApi", () => {
    let server: Server;
    let requests: number;
    let respond: (response: import("node:http").ServerResponse) => void;
    beforeEach(async () => {
        requests = 0;
        logOutgoing.mockReset();
        blocklist.isBlocked.mockReturnValue(false);
        server = createServer((request, response) => {
            requests++;
            request.resume().on("end", () => respond(response));
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    });
    afterEach(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));

    const send = (port = (server.address() as AddressInfo).port) =>
        sendPrivate(onceApi("1:test", { apiRoot: `http://127.0.0.1:${port}` }), 501, "New enquiry: Оля", null, deadline(5_000));
    const failure = (work: Promise<unknown>) => work.then(() => undefined, (error: unknown) => error);

    it("Telegram принял, но соединение оборвалось: второго запроса нет, исход неизвестен", async () => {
        respond = (response) => response.socket!.destroy();
        const error = await failure(send());
        expect(error).toBeDefined();
        expect(isDefiniteFailure(error)).toBe(false);
        expect(requests).toBe(1);
    });

    it("соединиться не удалось: сообщения точно нет, можно пробовать снова", async () => {
        const { port } = server.address() as AddressInfo;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        expect(isDefiniteFailure(await failure(send(port)))).toBe(true);
        server.listen(0, "127.0.0.1");
    });

    it("журнал без имени и блок-лист работают, как у остального бота", async () => {
        respond = (response) => response.end(JSON.stringify({ ok: true, result: { message_id: 7 } }));
        expect(await send()).toBe(7);
        await vi.waitFor(() => expect(logOutgoing).toHaveBeenCalled());
        expect(JSON.stringify(logOutgoing.mock.calls, (_, value) => typeof value === "bigint" ? String(value) : value)).toContain("New enquiry: •••");
        blocklist.isBlocked.mockReturnValue(true);
        expect(await failure(send())).toMatchObject({ name: "BlockedRecipientError" });
        expect(requests).toBe(1);
    });
});

describe("что считается отказом, а что — «могло дойти»", () => {
    let telegram: Awaited<ReturnType<typeof telegramServer>>;
    let api: ReturnType<typeof onceApi>;
    beforeEach(async () => {
        blocklist.isBlocked.mockReturnValue(false);
        logOutgoing.mockReset();
        deadlinesByServer();
        telegram = await telegramServer();
        api = onceApi("1:test", telegram.options);
    });
    afterEach(async () => { vi.restoreAllMocks(); await telegram.close(); });
    const send = (chatId = 501) => sendPrivate(api, chatId, "text", null, deadline(6_000)).then(() => undefined, (error: unknown) => error);

    it.each([
        ["429 на 1 с", tooMany(1), true],
        ["429 на 30 с", tooMany(30), true],
        ["500 JSON", INTERNAL, true],
        ["403", FORBIDDEN, true],
        ["400", BAD_REQUEST, true],
        ["502 HTML", "html502", false],
        ["принял, ответ опоздал", "late", false],
        ["принял, соединение оборвалось", "drop", false],
    ] as const)("%s: один запрос, исход понят верно", async (_name, answer, definite) => {
        telegram.answer(answer, answer, answer);
        const error = await send();
        expect(error).toBeDefined();
        expect(isDefiniteFailure(error)).toBe(definite);
        expect([isUnreachable(error), isRefused(error)]).toEqual([answer === FORBIDDEN, answer === BAD_REQUEST]);
        expect(telegram.requests).toHaveLength(1);
    });

    it.each([["403", FORBIDDEN], ["500", INTERNAL], ["429", tooMany(30)]])("%s: отказ в ChatLog исходящим сообщением не записан", async (_name, answer) => {
        telegram.answer(answer);
        await send();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(logOutgoing).not.toHaveBeenCalled();
    });

    it("ответ опоздал: в ChatLog, как и раньше, строка с ошибкой", async () => {
        telegram.answer("late");
        await send();
        await vi.waitFor(() => expect(logOutgoing).toHaveBeenCalledTimes(1));
        expect(logOutgoing.mock.calls[0]![3]).toEqual(expect.any(String));
    });

    it("429: до срока Telegram не трогаем ни в одном чате, отказ виден сразу; после срока шлём", async () => {
        telegram.answer(tooMany(30));
        await send();
        clockAhead(29_000);
        const error = await send(502);
        expect(error).toMatchObject({ error_code: 429, parameters: { retry_after: expect.any(Number) } });
        expect(isDefiniteFailure(error)).toBe(true);
        expect(telegram.requests).toHaveLength(1);
        vi.mocked(Date.now).mockRestore();
        clockAhead(30_100);
        expect(await send(502)).toBeUndefined();
        expect(telegram.requests).toHaveLength(2);
    });
});
