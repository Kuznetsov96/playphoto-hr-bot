import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connection, HR_ID, INTAKE_ENV } from "./helpers/hr-chat.js";

/** Чьё подключение и что о нём знает вебапп. */
const { log, putAdConnection, store, getJson } = vi.hoisted(() => ({
    log: vi.fn(), putAdConnection: vi.fn(), store: new Map<string, unknown>(), getJson: vi.fn(),
}));
vi.mock("../../core/logger.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../core/logger.js")>()),
    default: { debug: log, info: log, warn: log, error: log, trace: log },
}));
vi.mock("../../services/aws-business-client.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../services/aws-business-client.js")>()),
    awsBusinessClient: { putAdConnection },
}));
vi.mock("../../repositories/system-state-repository.js", () => ({
    systemStateRepository: { getJson, setJson: async (key: string, value: unknown) => { store.set(key, structuredClone(value)); } },
}));
Object.assign(process.env, INTAKE_ENV);

const stranger = { user: { id: 555, is_bot: false, first_name: "Чужий", username: "stranger_nick" } };
const logged = () => JSON.stringify(log.mock.calls);
let module: typeof import("../connection.js");

/** Свежий модуль: память пуста, сохранённое в базе остаётся. */
async function restart() {
    vi.resetModules();
    module = await import("../connection.js");
    vi.clearAllMocks();
}
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const reported = () => putAdConnection.mock.calls.map(([sent]) => sent.enabled);
const user = (username: string) => ({ id: HR_ID, is_bot: false, first_name: "HR", username });
const later = () => new Date(Date.now() + 60_000);
const hang = () => new Promise<never>(() => {});

beforeEach(async () => {
    vi.resetAllMocks();
    store.clear();
    getJson.mockImplementation(async (key: string) => store.get(key) ?? null);
    putAdConnection.mockResolvedValue(undefined);
    await restart();
    vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("подключение", () => {
    it("включили и выключили: вебапп узнаёт оба раза, сообщения после выключения не читаем", async () => {
        const api = { getBusinessConnection: vi.fn() };
        await module.takeConnectionUpdate(connection());
        await vi.advanceTimersByTimeAsync(0);
        expect(putAdConnection).toHaveBeenLastCalledWith({ telegramId: String(HR_ID), username: "hr_nick", enabled: true });
        expect(await module.isHrConnection("conn-hr", api)).toBe(true);

        await module.takeConnectionUpdate(connection({ is_enabled: false }));
        await vi.advanceTimersByTimeAsync(0);
        expect(putAdConnection).toHaveBeenLastCalledWith({ telegramId: String(HR_ID), username: "hr_nick", enabled: false });
        expect(await module.isHrConnection("conn-hr", api)).toBe(false);
        expect(api.getBusinessConnection).not.toHaveBeenCalled();
    });

    it("чужое отброшено: в вебапп не уходит, в журнале ни ника, ни имени", async () => {
        await module.takeConnectionUpdate(connection({ id: "conn-x", ...stranger }));
        await vi.advanceTimersByTimeAsync(0);
        expect(putAdConnection).not.toHaveBeenCalled();
        expect(await module.isHrConnection("conn-x", { getBusinessConnection: vi.fn() })).toBe(false);
        expect(log.mock.calls).toEqual([[{ event: "hr_intake.connection_rejected" }, expect.any(String)]]);
        expect(logged()).not.toMatch(/stranger_nick|Чужий/u);
    });

    it("после перезапуска незнакомое подключение спрашивается у Telegram один раз", async () => {
        const getBusinessConnection = vi.fn().mockResolvedValue(connection());
        expect(await Promise.all([1, 2, 3].map(() => module.isHrConnection("conn-hr", { getBusinessConnection })))).toEqual([true, true, true]);
        await vi.advanceTimersByTimeAsync(0);
        expect(getBusinessConnection).toHaveBeenCalledTimes(1);
        expect(putAdConnection).toHaveBeenCalledTimes(1);
    });

    describe("Telegram не отвечает", () => {
        it("сбой проходит: спрашиваем снова с паузой, ждавшие сообщения не потеряны", async () => {
            const getBusinessConnection = vi.fn().mockRejectedValueOnce(new Error("502")).mockResolvedValue(connection());
            const waiting = Promise.all([1, 2, 3].map(() => module.isHrConnection("conn-hr", { getBusinessConnection })));
            await tick(2_000);
            expect(await waiting).toEqual([true, true, true]);
            expect(getBusinessConnection).toHaveBeenCalledTimes(2);
        });

        it("завис: попытка обрывается через 10 с, поздний ответ не нужен", async () => {
            const signals: AbortSignal[] = [];
            const getBusinessConnection = vi.fn((_id: string, signal: any) => { signals.push(signal); return hang(); });
            getBusinessConnection.mockImplementationOnce((_id, signal) => { signals.push(signal); return hang(); })
                .mockImplementationOnce((async () => connection()) as any);
            const waiting = module.isHrConnection("conn-hr", { getBusinessConnection } as any);
            await tick(9_999);
            expect(signals[0]!.aborted).toBe(false);
            await tick(1);
            expect(signals[0]!.aborted).toBe(true);
            await tick(2_000);
            expect(await waiting).toBe(true);
        });

        it("ни ответа, ни сохранённого: не дольше минуты, запросов не больше четырёх, потом ошибка", async () => {
            const getBusinessConnection = vi.fn(hang);
            const outcome = vi.fn();
            module.isHrConnection("conn-hr", { getBusinessConnection }).then(outcome, (error) => outcome(error.name));
            await tick(59_999);
            expect(outcome).not.toHaveBeenCalled();
            await tick(1);
            expect(outcome).toHaveBeenCalledWith("TimeoutError");
            await tick(600_000);
            expect(getBusinessConnection).toHaveBeenCalledTimes(4);
        });

        it("после перезапуска верим сохранённому подключению, минуту Telegram не трогаем", async () => {
            await module.takeConnectionUpdate(connection());
            await tick();
            await restart();
            const getBusinessConnection = vi.fn(hang);
            const waiting = module.isHrConnection("conn-hr", { getBusinessConnection });
            await tick(10_000);
            expect(await waiting).toBe(true);
            expect(await module.isHrConnection("conn-hr", { getBusinessConnection })).toBe(true);
            expect(getBusinessConnection).toHaveBeenCalledTimes(1);
            // Ничего нового не узнали — вебаппу сказать нечего.
            expect(putAdConnection).not.toHaveBeenCalled();
            await tick(60_000);
            const again = module.isHrConnection("conn-hr", { getBusinessConnection: async () => connection({ is_enabled: false }) });
            expect(await again).toBe(false);
        });

        it.each([
            ["другой id", connection(), "conn-other"],
            ["сохранено выключенным", connection({ is_enabled: false }), "conn-hr"],
        ])("сохранённое не подходит: %s", async (_name, saved, id) => {
            await module.takeConnectionUpdate(saved);
            await tick();
            await restart();
            const outcome = vi.fn();
            module.isHrConnection(id, { getBusinessConnection: hang }).then(outcome, () => outcome("error"));
            await tick(60_000);
            expect(outcome).toHaveBeenCalledWith("error");
        });

        it("в настройках другой аккаунт HR: сохранённому не верим", async () => {
            store.set("hr_business_connection", { id: "conn-hr", telegramId: "12345", username: null, enabled: true, seenAt: 0 });
            const outcome = vi.fn();
            module.isHrConnection("conn-hr", { getBusinessConnection: hang }).then(outcome, () => outcome("error"));
            await tick(60_000);
            expect(outcome).toHaveBeenCalledWith("error");
        });

        it("база тоже недоступна: ошибка базы не мешает спросить Telegram", async () => {
            getJson.mockRejectedValue(new Error("db down"));
            expect(await module.isHrConnection("conn-hr", { getBusinessConnection: async () => connection() })).toBe(true);
        });
    });

    it("Telegram ответил, что такого подключения нет: это ответ, а не сбой", async () => {
        const gone = Object.assign(new Error("Bad Request"), { error_code: 400 });
        await module.takeConnectionUpdate(connection());
        await tick();
        await restart();
        const getBusinessConnection = vi.fn().mockRejectedValue(gone);
        expect(await module.isHrConnection("conn-hr", { getBusinessConnection })).toBe(false);
        await tick();
        expect(getBusinessConnection).toHaveBeenCalledTimes(1);
        expect(reported()).toEqual([false]);
    });

    it("выключенное не дошло до вебаппа до перезапуска, а Telegram подключения уже не знает: вебапп узнаёт", async () => {
        putAdConnection.mockRejectedValue(new Error("down"));
        await module.takeConnectionUpdate(connection({ is_enabled: false }));
        await tick();
        await restart();
        putAdConnection.mockResolvedValue(undefined);
        const gone = Object.assign(new Error("Bad Request"), { error_code: 400 });
        await module.confirmStoredConnection({ getBusinessConnection: async () => { throw gone; } });
        await tick();
        expect(reported()).toEqual([false]);
    });

    describe("порядок событий", () => {
        const lookup = () => {
            let answer!: (value: any) => void;
            return { api: { getBusinessConnection: () => new Promise<any>((resolve) => { answer = resolve; }) }, answer: (value: any) => answer(value) };
        };

        it("HR выключил, пока шёл запрос: поздний ответ «включено» не в счёт", async () => {
            const { api, answer } = lookup();
            const waiting = module.isHrConnection("conn-hr", api);
            await tick();
            await module.takeConnectionUpdate(connection({ is_enabled: false }));
            answer(connection());
            expect(await waiting).toBe(false);
            await tick();
            expect(reported()).toEqual([false]);
        });

        it.each([
            ["A выключено, затем B включено", [{ id: "A", is_enabled: false }, { id: "B" }], [false, true]],
            ["B включено раньше, чем A выключено", [{ id: "B" }, { id: "A", is_enabled: false }], [true]],
        ])("%s, а запрос по A ещё шёл: в итоге включено", async (_name, updates, expected) => {
            const { api, answer } = lookup();
            const waiting = module.isHrConnection("A", api);
            await tick();
            for (const update of updates) { await module.takeConnectionUpdate(connection(update)); await tick(); }
            answer(connection({ id: "A", is_enabled: false }));
            expect(await waiting).toBe(false);
            await tick();
            expect(reported()).toEqual(expected);
            expect(await module.isHrConnection("B", { getBusinessConnection: hang })).toBe(true);
        });

        it("ответ о другом подключении не заменяет пришедшее обновление", async () => {
            await module.takeConnectionUpdate(connection({ id: "B" }));
            expect(await module.isHrConnection("A", { getBusinessConnection: async () => connection({ id: "A", user: user("old") }) })).toBe(true);
            await tick();
            expect(putAdConnection.mock.calls.map(([sent]) => sent.username)).toEqual(["hr_nick"]);
        });

        it("A выключено обновлением, затем Telegram подтвердил B: вебапп и база знают о B", async () => {
            store.set("hr_business_connection", { id: "A", telegramId: String(HR_ID), username: "hr_nick", enabled: true, seenAt: 0 });
            await module.takeConnectionUpdate(connection({ id: "A", is_enabled: false }));
            expect(await module.isHrConnection("B", { getBusinessConnection: async () => connection({ id: "B" }) })).toBe(true);
            await tick();
            expect(reported()).toEqual([false, true]);
            expect(store.get("hr_business_connection")).toMatchObject({ id: "B", enabled: true });
        });

        it("после перезапуска «A выключено» не выключает сохранённое B", async () => {
            await module.takeConnectionUpdate(connection({ id: "B" }));
            await tick();
            await restart();
            await module.takeConnectionUpdate(connection({ id: "A", is_enabled: false }));
            await tick();
            expect(putAdConnection).not.toHaveBeenCalled();
        });
    });

    describe("запуск", () => {
        it("сохранённое подключение сверяется с Telegram: отключение за время простоя узнаём сразу", async () => {
            await module.takeConnectionUpdate(connection());
            await tick();
            await restart();
            await module.confirmStoredConnection({ getBusinessConnection: async () => connection({ is_enabled: false }) });
            await tick();
            expect(reported()).toEqual([false]);
        });

        it("сохранённого нет или Telegram молчит: запуск не падает", async () => {
            const getBusinessConnection = vi.fn(hang);
            await module.confirmStoredConnection({ getBusinessConnection });
            expect(getBusinessConnection).not.toHaveBeenCalled();
            await module.takeConnectionUpdate(connection({ is_enabled: false }));
            await tick();
            await restart();
            const confirmed = module.confirmStoredConnection({ getBusinessConnection });
            await tick(600_000);
            await expect(confirmed).resolves.toBeUndefined();
        });

        it("приём выключен: вебапп узнаёт один раз, ник не трогаем", async () => {
            putAdConnection.mockRejectedValueOnce(new Error("down"));
            module.reportIntakeOff();
            await tick(3_600_000);
            expect(putAdConnection.mock.calls).toEqual([[{ telegramId: String(HR_ID), enabled: false }], [{ telegramId: String(HR_ID), enabled: false }]]);
        });
    });

    it("вебапп не ответил: повторяем, и доходит последнее состояние", async () => {
        putAdConnection.mockRejectedValueOnce(new Error("hr_nick"));
        await module.takeConnectionUpdate(connection());
        await vi.advanceTimersByTimeAsync(0);
        await module.takeConnectionUpdate(connection({ is_enabled: false }));
        await vi.advanceTimersByTimeAsync(5_000);
        expect(putAdConnection.mock.calls.map(([sent]) => sent.enabled)).toEqual([true, false]);
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(putAdConnection).toHaveBeenCalledTimes(2);
        expect(logged()).not.toContain("hr_nick");
    });

    it("HR сменил ник: вебапп узнаёт из его же сообщения, один раз", async () => {
        await module.takeConnectionUpdate(connection());
        module.noticeHrUsername(user("hr_nick"), later());
        module.noticeHrUsername(user("hr_new"), later());
        module.noticeHrUsername(user("hr_new"), later());
        await vi.advanceTimersByTimeAsync(0);
        expect(putAdConnection.mock.calls.map(([sent]) => sent.username)).toEqual(["hr_nick", "hr_new"]);
        expect(logged()).not.toMatch(/hr_nick|hr_new/u);
    });

    it("ник из сообщения старше последнего обновления или уже учтённого сообщения не берём", async () => {
        const before = new Date(Date.now() - 1_000);
        await module.takeConnectionUpdate(connection({ user: user("hr_new") }));
        module.noticeHrUsername(user("hr_old"), before);
        const at = later();
        module.noticeHrUsername(user("hr_newest"), at);
        module.noticeHrUsername(user("hr_new"), new Date(at.getTime() - 1_000));
        await tick();
        expect(putAdConnection.mock.calls.map(([sent]) => sent.username)).toEqual(["hr_new", "hr_newest"]);
    });

    describe("ник по вопросу", () => {
        const ask = (answer: () => Promise<any>) => module.confirmHrUsername({ getBusinessConnection: answer });

        it("опоздавшее обновление вернуло старый ник: ответ Telegram исправляет и нас, и вебапп", async () => {
            await module.takeConnectionUpdate(connection({ user: user("hr_old") }));
            expect(await ask(async () => connection({ user: user("hr_new") }))).toBe("hr_new");
            await tick();
            expect(putAdConnection.mock.calls.map(([sent]) => sent.username)).toEqual(["hr_old", "hr_new"]);
            expect(logged()).not.toMatch(/hr_old|hr_new/u);
        });

        it("нет подключения, оно выключено или за время вопроса узнали новее: ответа нет", async () => {
            const never = vi.fn();
            expect(await ask(never)).toBeUndefined();
            await module.takeConnectionUpdate(connection({ is_enabled: false }));
            expect(await ask(never)).toBeUndefined();
            expect(never).not.toHaveBeenCalled();
            await module.takeConnectionUpdate(connection());
            expect(await ask(async () => {
                module.noticeHrUsername(user("hr_newest"), later());
                return connection();
            })).toBeUndefined();
            await tick();
            expect(putAdConnection).toHaveBeenLastCalledWith(expect.objectContaining({ username: "hr_newest" }));
        });

        it("Telegram отказал: ошибка доходит до вызывающего, состояние прежнее", async () => {
            await module.takeConnectionUpdate(connection());
            await tick();
            await expect(ask(async () => { throw new Error("502"); })).rejects.toThrow();
            expect(reported()).toEqual([true]);
        });
    });
});

describe("права, выданные боту", () => {
    const granted = () => (store.get("ad_hr_rights_alert") as { granted: string[] } | undefined)?.granted;
    it("замечены и из обновления, и из ответа Telegram; в вебапп не уходят", async () => {
        await module.takeConnectionUpdate(connection({ rights: { can_reply: true, can_edit_name: false } }));
        await tick();
        expect(granted()).toEqual(["can_reply"]);
        expect(putAdConnection).toHaveBeenLastCalledWith({ telegramId: String(HR_ID), username: "hr_nick", enabled: true });
        await restart();
        await module.isHrConnection("conn-hr", { getBusinessConnection: vi.fn().mockResolvedValue(connection({ rights: {} })) });
        await tick();
        expect(granted()).toEqual([]);
    });

    it("подключение без прав, выключенное и чужое состояния прав не заводят", async () => {
        await module.takeConnectionUpdate(connection({ rights: undefined }));
        await module.takeConnectionUpdate(connection({ rights: { can_reply: true }, is_enabled: false }));
        await module.takeConnectionUpdate(connection({ id: "conn-x", ...stranger, rights: { can_reply: true } }));
        await tick();
        expect(granted()).toBeUndefined();
    });
});
