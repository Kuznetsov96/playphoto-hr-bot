import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Bot, type Context } from "grammy";
import { createScratchDb, isTestDb } from "../../ad-sources/__tests__/helpers/scratch-db.js";
import { connection, FROM_AD, HR_ID, incoming, INTAKE_ENV, MARKERS, outgoing } from "../../ad-sources/__tests__/helpers/hr-chat.js";

/** Настоящий бот grammY с гейтом первым и настоящая база; Telegram и вебапп замоканы. */
const { log, putAdConnection } = vi.hoisted(() => ({ log: vi.fn(), putAdConnection: vi.fn() }));
vi.mock("../../core/logger.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../core/logger.js")>()),
    default: { debug: log, info: log, warn: log, error: log, trace: log },
}));
vi.mock("../../services/aws-business-client.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../services/aws-business-client.js")>()),
    awsBusinessClient: { putAdConnection },
}));

const SECRET = "СЕКРЕТ-123";
const botInfo = { id: 1, is_bot: true, first_name: "Бот", username: "test_bot" } as any;

describe.skipIf(!isTestDb)("hrBusinessGate", () => {
    let db: Awaited<ReturnType<typeof createScratchDb>>;
    let prisma: typeof import("../../db/core.js").default;
    let bot: Bot<Context>;
    let gate: typeof import("../hr-business-gate.js");
    let calls: string[];
    let getConnection: ReturnType<typeof vi.fn<(payload: unknown) => Promise<unknown>>>;
    const downstream = vi.fn();
    const caught = vi.fn();

    beforeAll(async () => { db = await createScratchDb("hr_gate_test"); }, 60_000);
    afterAll(async () => { await db?.drop(); });
    beforeEach(async () => {
        vi.clearAllMocks();
        putAdConnection.mockResolvedValue(undefined);
        Object.assign(process.env, INTAKE_ENV, { DATABASE_URL: db.url });
        await start();
        await prisma.adTouchOutbox.deleteMany();
        await prisma.hrDialog.deleteMany();
        await prisma.systemState.deleteMany();
    });
    afterEach(async () => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        await prisma.$disconnect();
    });

    /** Свежие модули: как после перезапуска бота. */
    async function start() {
        vi.resetModules();
        gate = await import("../hr-business-gate.js");
        const cache = await import("../../ad-sources/marker-cache.js");
        prisma = (await import("../../db/core.js")).default;
        await cache.refreshMarkers({ getAdMarkers: async () => MARKERS });
        bot = new Bot("0:test", { botInfo });
        calls = [];
        getConnection = vi.fn(async () => connection());
        bot.api.config.use(async (_prev, method, payload) => {
            calls.push(method);
            return { ok: true, result: await getConnection(payload) } as any;
        });
        bot.use(gate.hrBusinessGate);
        bot.use(downstream);
        bot.catch(caught);
    }
    /** Паузы между попытками не ждём: сколько они длятся, проверяет connection.test.ts. */
    const fastPauses = () => {
        const real = globalThis.setTimeout;
        vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number, ...rest: []) =>
            real(run, [2_000, 5_000, 15_000].includes(ms ?? 0) ? 1 : ms, ...rest)) as typeof setTimeout);
    };
    const outgoing2 = (id: number) => ({ business_message: outgoing(id, "2026-12-23T10:05:00Z") });
    const dropped = () => log.mock.calls.map(([entry]) => entry).filter((entry) => entry?.outcome === "dropped");
    let updateId = 0;
    /** Ошибка, вышедшая из гейта, уронит тест здесь: в проде её получил бы bot.catch. */
    const send = (update: object) => bot.handleUpdate({ update_id: ++updateId, ...update } as any);
    const saved = async () => JSON.stringify(
        [await prisma.adTouchOutbox.findMany(), await prisma.hrDialog.findMany(), await prisma.chatLog.findMany()],
        (_key, value) => (typeof value === "bigint" ? String(value) : value),
    );

    it.each([
        ["business_connection", { business_connection: connection() }],
        ["business_message", { business_message: incoming(71, "2026-12-23T10:00:00Z", { text: SECRET }) }],
        ["edited_business_message", { edited_business_message: incoming(71, "2026-12-23T10:00:00Z", { text: SECRET }) }],
        ["deleted_business_messages", { deleted_business_messages: { business_connection_id: "conn-hr", chat: { id: 111, type: "private" }, message_ids: [71] } }],
    ])("%s дальше не проходит, ничего не отправлено, текста нигде нет", async (_type, update) => {
        await send(update);
        expect(downstream).not.toHaveBeenCalled();
        expect(calls.filter((method) => method !== "getBusinessConnection")).toEqual([]);
        expect(JSON.stringify(log.mock.calls) + (await saved())).not.toContain(SECRET);
    });

    it("обычные обновления проходят, и их ошибки гейт не глотает", async () => {
        await send({ message: { ...incoming(71, "2026-12-23T10:00:00Z", { text: "Привіт" }), business_connection_id: undefined } });
        expect(downstream).toHaveBeenCalledTimes(1);
        downstream.mockRejectedValueOnce(new Error("boom"));
        await expect(send({ callback_query: { id: "1", from: { id: 111 }, data: "x" } })).rejects.toThrow("boom");
    });

    it("сообщение с меткой попадает в очередь без текста", async () => {
        await send({ business_connection: connection() });
        await send({ business_message: incoming(71, "2026-12-23T10:00:00Z", { text: `${FROM_AD} ${SECRET}` }) });
        expect(await prisma.adTouchOutbox.findMany()).toMatchObject([{ key: "hr:111:71", payload: { platformCode: "p1" } }]);
        expect(await saved()).not.toContain(SECRET);
        expect(calls).toEqual([]);
    });

    it("правка сообщения нового касания не даёт", async () => {
        await send({ business_message: incoming(71, "2026-12-23T10:00:00Z", { text: "Привіт" }) });
        await send({ edited_business_message: incoming(71, "2026-12-23T10:00:00Z", { text: FROM_AD, edit_date: 1 }) });
        expect(await prisma.adTouchOutbox.findMany()).toMatchObject([{ payload: { platformCode: null } }]);
    });

    it("одновременные сообщения одного чата: проверены по порядку прихода", async () => {
        await Promise.all([71, 72, 73, 74].map((id) =>
            send({ business_message: incoming(id, `2026-12-23T10:0${id - 71}:00Z`, { text: "Привіт" }) })));
        const keys = (await prisma.adTouchOutbox.findMany({ orderBy: { id: "asc" } })).map((row) => row.key);
        expect(keys).toEqual(["hr:111:71", "hr:111:72", "hr:111:73"]);
        expect(calls).toEqual(["getBusinessConnection"]);
    });

    it("ошибка внутри: ни одной отправки, наружу не выходит, в журнале только её имя", async () => {
        getConnection.mockRejectedValue(new Error(`${SECRET} @olia_k`));
        fastPauses();
        await send({ business_message: incoming(71, "2026-12-23T10:00:00Z", { text: SECRET }) });
        await send({ business_message: { business_connection_id: "conn-hr", text: SECRET } });
        expect(caught).not.toHaveBeenCalled();
        expect(calls.filter((method) => method !== "getBusinessConnection")).toEqual([]);
        const written = JSON.stringify(log.mock.calls);
        expect(written).toContain("Error");
        expect(written).not.toMatch(/СЕКРЕТ-123|olia_k/u);
    });

    it("чужое подключение: отброшено с предупреждением без ника", async () => {
        const stranger = { user: { id: 555, is_bot: false, first_name: "Чужий", username: "stranger_nick" }, id: "conn-x" };
        await send({ business_connection: connection(stranger) });
        await send({ business_message: { ...incoming(71, "2026-12-23T10:00:00Z", { text: FROM_AD }), business_connection_id: "conn-x" } });
        expect(await prisma.adTouchOutbox.count()).toBe(0);
        expect(putAdConnection).not.toHaveBeenCalled();
        const written = JSON.stringify(log.mock.calls);
        expect(written).toContain("connection");
        expect(written).not.toMatch(/stranger_nick|Чужий/u);
        for (const id of [72, 73]) {
            await send({ business_message: { ...incoming(id, "2026-12-23T10:00:00Z", { text: SECRET }, { id }), business_connection_id: "conn-x" } });
        }
        expect(dropped()).toEqual([{ event: "hr_intake.message", outcome: "dropped", at: "2026-12-23T10:00:00.000Z", reason: "connection_not_hr" }]);
    });

    it("подключение выключено: сообщения не читаются", async () => {
        await send({ business_connection: connection({ is_enabled: false }) });
        await send({ business_message: incoming(71, "2026-12-23T10:00:00Z", { text: FROM_AD }) });
        expect(await prisma.hrDialog.count()).toBe(0);
        expect(putAdConnection).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    });

    it("после перезапуска подключение узнаётся у Telegram, сообщение не теряется", async () => {
        await send({ business_message: incoming(71, "2026-12-23T10:00:00Z", { text: FROM_AD }) });
        expect(calls).toEqual(["getBusinessConnection"]);
        expect(await prisma.adTouchOutbox.count()).toBe(1);
    });

    it("HR сменил ник: вебапп узнаёт из исходящего", async () => {
        await send({ business_connection: connection() });
        await send({ business_message: outgoing(71, new Date(Date.now() + 60_000).toISOString(), { from: { id: HR_ID, is_bot: false, first_name: "HR", username: "hr_new" } }) });
        await vi.waitFor(() => expect(putAdConnection).toHaveBeenLastCalledWith(expect.objectContaining({ username: "hr_new", enabled: true })));
    });

    describe("Telegram не отвечает на вопрос о подключении", () => {
        const waitingText = (id: number, person: number) =>
            ({ business_message: incoming(id, "2026-12-23T10:00:00Z", { text: `${FROM_AD} ${SECRET}` }, { id: person }) });

        it("сбой при старте: накопленные сообщения разных людей дождались и посчитаны", async () => {
            getConnection.mockRejectedValueOnce(new Error("502"));
            fastPauses();
            await Promise.all([111, 222, 333].map((person) => send(waitingText(71, person))));
            expect(await prisma.adTouchOutbox.count()).toBe(3);
        });

        it("перезапуск во время сбоя: работает сохранённое подключение", async () => {
            await send({ business_connection: connection() });
            await gate.finishHrUpdates(3_000);
            await prisma.$disconnect();
            await start();
            getConnection.mockRejectedValue(new Error("502"));
            await send(waitingText(71, 111));
            await send(outgoing2(72));
            expect(await prisma.adTouchOutbox.count()).toBe(1);
            expect(await prisma.hrDialog.findMany()).toMatchObject([{ startedBy: "IN" }]);
        });

        it("ждёт не больше 300 сообщений: лишние отброшены сразу, другим людям бот отвечает", async () => {
            getConnection.mockReturnValue(new Promise(() => {}));
            const waiting = Array.from({ length: 300 }, (_, i) => send(waitingText(71, 1_000 + i)));
            await send(waitingText(71, 5_000));
            expect(JSON.stringify(log.mock.calls)).toContain("hr_intake.overflow");
            await send({ message: { ...incoming(72, "2026-12-23T10:00:00Z", { text: "Привіт" }), business_connection_id: undefined } });
            expect(downstream).toHaveBeenCalledTimes(1);
            expect(await gate.finishHrUpdates(50)).toBe(300);
            expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
            void waiting;
        });

        it("очередь одного чата: минута на сообщение считается от его прихода, а не от начала обработки", async () => {
            getConnection.mockReturnValue(new Promise(() => {}));
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
            const done = vi.fn();
            for (const id of [71, 72, 73, 74, 75]) void send(waitingText(id, 111)).then(done);
            await vi.waitFor(() => expect(calls).toHaveLength(1), { interval: 1 });
            await vi.advanceTimersByTimeAsync(60_100);
            expect(done).toHaveBeenCalledTimes(5);
        });
    });

    it("остановка ждёт и тех, кто ещё ждёт подключение или стоит за другим сообщением чата", async () => {
        let answer!: (value: unknown) => void;
        getConnection.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
        void send({ business_message: incoming(71, "2026-12-23T10:00:00Z", { text: "Привіт" }) });
        void send({ business_message: incoming(72, "2026-12-23T10:00:01Z", { text: FROM_AD }) });
        expect(await gate.finishHrUpdates(50)).toBe(2);
        const finished = gate.finishHrUpdates(5_000);
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        answer(connection());
        expect(await finished).toBe(0);
        expect(await prisma.adTouchOutbox.count()).toBe(2);
    });

    it.each([
        ["нет HR_BUSINESS_TELEGRAM_ID", { HR_BUSINESS_TELEGRAM_ID: "" }],
        ["приём выключен", { AWS_HR_INTAKE_ENABLED: "false" }],
    ])("%s: бот работает, накопленные сообщения HR отброшены, в журнале одна строка на подключение", async (_name, env) => {
        await prisma.$disconnect();
        Object.assign(process.env, env);
        await start();
        for (const id of [71, 72, 73]) await send({ business_message: incoming(id, "2026-12-23T10:00:00Z", { text: SECRET }, { id }) });
        expect(dropped()).toEqual([{ event: "hr_intake.message", outcome: "dropped", at: "2026-12-23T10:00:00.000Z", reason: "intake_off" }]);
        expect(downstream).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
        expect(await prisma.hrDialog.count()).toBe(0);
        await send({ message: { ...incoming(72, "2026-12-23T10:00:00Z", { text: "Привіт" }), business_connection_id: undefined } });
        expect(downstream).toHaveBeenCalledTimes(1);
    });
});

it("в bot.ts гейт стоит первым middleware", () => {
    const source = readFileSync(fileURLToPath(new URL("../../core/bot.ts", import.meta.url)), "utf8");
    expect(source.match(/bot\.use\(([^\n]*)/u)?.[1]).toBe("hrBusinessGate);");
});
