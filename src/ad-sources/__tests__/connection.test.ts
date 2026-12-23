import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connection, HR_ID, INTAKE_ENV } from "./helpers/hr-chat.js";

/** Чьё подключение и что о нём знает вебапп. */
const { log, putAdConnection } = vi.hoisted(() => ({ log: vi.fn(), putAdConnection: vi.fn() }));
vi.mock("../../core/logger.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../core/logger.js")>()),
    default: { debug: log, info: log, warn: log, error: log, trace: log },
}));
vi.mock("../../services/aws-business-client.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../services/aws-business-client.js")>()),
    awsBusinessClient: { putAdConnection },
}));
Object.assign(process.env, INTAKE_ENV);

const stranger = { user: { id: 555, is_bot: false, first_name: "Чужий", username: "stranger_nick" } };
const logged = () => JSON.stringify(log.mock.calls);
let module: typeof import("../connection.js");

beforeEach(async () => {
    vi.resetModules();
    vi.resetAllMocks();
    putAdConnection.mockResolvedValue(undefined);
    module = await import("../connection.js");
    log.mockClear();
    vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("подключение", () => {
    it("включили и выключили: вебапп узнаёт оба раза, сообщения после выключения не читаем", async () => {
        const api = { getBusinessConnection: vi.fn() };
        module.takeConnectionUpdate(connection());
        await vi.advanceTimersByTimeAsync(0);
        expect(putAdConnection).toHaveBeenLastCalledWith({ telegramId: String(HR_ID), username: "hr_nick", enabled: true });
        expect(await module.isHrConnection("conn-hr", api)).toBe(true);

        module.takeConnectionUpdate(connection({ is_enabled: false }));
        await vi.advanceTimersByTimeAsync(0);
        expect(putAdConnection).toHaveBeenLastCalledWith({ telegramId: String(HR_ID), username: "hr_nick", enabled: false });
        expect(await module.isHrConnection("conn-hr", api)).toBe(false);
        expect(api.getBusinessConnection).not.toHaveBeenCalled();
    });

    it("чужое отброшено: в вебапп не уходит, в журнале ни ника, ни имени", async () => {
        module.takeConnectionUpdate(connection({ id: "conn-x", ...stranger }));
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

    it("Telegram не ответил: ошибка уходит вызывающему и не запоминается", async () => {
        const getBusinessConnection = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue(connection());
        await expect(module.isHrConnection("conn-hr", { getBusinessConnection })).rejects.toThrow("down");
        expect(await module.isHrConnection("conn-hr", { getBusinessConnection })).toBe(true);
    });

    it("вебапп не ответил: повторяем, и доходит последнее состояние", async () => {
        putAdConnection.mockRejectedValueOnce(new Error("hr_nick"));
        module.takeConnectionUpdate(connection());
        await vi.advanceTimersByTimeAsync(0);
        module.takeConnectionUpdate(connection({ is_enabled: false }));
        await vi.advanceTimersByTimeAsync(5_000);
        expect(putAdConnection.mock.calls.map(([sent]) => sent.enabled)).toEqual([true, false]);
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(putAdConnection).toHaveBeenCalledTimes(2);
        expect(logged()).not.toContain("hr_nick");
    });

    it("HR сменил ник: вебапп узнаёт из его же сообщения, один раз", async () => {
        module.takeConnectionUpdate(connection());
        module.noticeHrUsername({ id: HR_ID, is_bot: false, first_name: "HR", username: "hr_nick" });
        module.noticeHrUsername({ id: HR_ID, is_bot: false, first_name: "HR", username: "hr_new" });
        module.noticeHrUsername({ id: HR_ID, is_bot: false, first_name: "HR", username: "hr_new" });
        await vi.advanceTimersByTimeAsync(0);
        expect(putAdConnection.mock.calls.map(([sent]) => sent.username)).toEqual(["hr_nick", "hr_new"]);
        expect(logged()).not.toMatch(/hr_nick|hr_new/u);
    });
});
