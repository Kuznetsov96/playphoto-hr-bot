import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Api, Context } from "grammy";

/** /start p_<код размещения>: настоящий обработчик, замоканы база, экраны и сам Telegram. */
const { createMany, startScreening, logBusinessEvent, loggerCalls } = vi.hoisted(() => ({
    createMany: vi.fn(), startScreening: vi.fn(), logBusinessEvent: vi.fn(), loggerCalls: vi.fn(),
}));

vi.mock("../../config.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../config.js")>()),
    ADMIN_IDS: [777],
    HR_BUSINESS_TELEGRAM_ID: 900,
}));
vi.mock("../../repositories/user-repository.js", () => ({
    userRepository: { findWithProfilesByTelegramId: vi.fn().mockResolvedValue(null) },
}));
vi.mock("../../db/core.js", () => ({
    default: {
        user: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
        // Предел на человека и гонку проверяет start-link.db.test.ts на настоящей базе.
        $transaction: (work: (tx: unknown) => unknown) => work({
            $executeRaw: async () => 1, adTouchOutbox: { createMany, findUnique: async () => null, count: async () => 0 },
        }),
    },
}));
vi.mock("../../utils/screen-manager.js", () => ({ ScreenManager: { renderScreen: vi.fn() } }));
vi.mock("../../utils/cleanup.js", () => ({ cleanupMessages: vi.fn(), trackMessage: vi.fn() }));
vi.mock("../../middleware/role-check.js", () => ({
    requireRole: vi.fn(),
    getUserAdminRole: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../utils/command-manager.js", () => ({ updateUserCommands: vi.fn() }));
vi.mock("../../core/log-events.js", () => ({ logBusinessEvent, logAuditEvent: vi.fn() }));
vi.mock("../../core/logger.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../core/logger.js")>()),
    default: { debug: loggerCalls, info: loggerCalls, warn: loggerCalls, error: loggerCalls, trace: loggerCalls },
}));
vi.mock("../../modules/staff/handlers/menu.js", () => ({ showStaffHub: vi.fn() }));
vi.mock("../../modules/candidate/handlers/index.js", () => ({ candidateDataFromRecord: vi.fn(), startScreening }));
vi.mock("../../repositories/candidate-repository.js", () => ({
    candidateRepository: { findByTelegramId: vi.fn().mockResolvedValue(null) },
}));

const { commandHandlers } = await import("../commands.js");

const api = new Api("0:test");
const sent: string[] = [];
api.config.use(async (_prev, method) => {
    sent.push(method);
    return { ok: true, result: true } as any;
});
let session: any;

async function start(payload: string, userId = 111) {
    const ctx = new Context({
        update_id: 1,
        message: {
            message_id: 71, date: 1_798_020_000, text: `/start ${payload}`,
            chat: { id: userId, type: "private", first_name: "Іра" },
            from: { id: userId, is_bot: false, first_name: "Іра", last_name: "Коваль", username: "ira_k" },
            entities: [{ type: "bot_command", offset: 0, length: 6 }],
        },
    } as any, api, { id: 1, is_bot: true, first_name: "Bot", username: "bot" } as any) as any;
    ctx.session = session;
    await commandHandlers.middleware()(ctx, async () => { });
}

beforeEach(() => {
    vi.clearAllMocks();
    sent.length = 0;
    session = { step: "idle", navStack: [], messagesToDelete: [] };
    createMany.mockResolvedValue({ count: 1 });
});
afterEach(() => vi.useRealTimers());

describe("/start p_<код>", () => {
    it("queues the touch with the message time and opens the candidate menu", async () => {
        await start("p_a1b2c3d4");
        expect(createMany).toHaveBeenCalledTimes(1);
        expect(createMany.mock.calls[0]![0]).toMatchObject({
            skipDuplicates: true,
            data: {
                key: "bot:111:a1b2c3d4:2026-12-23",
                payload: {
                    key: "bot:111:a1b2c3d4:2026-12-23", telegramId: "111", username: "ira_k", name: "Іра Коваль",
                    channel: "BOT", placementCode: "a1b2c3d4", at: new Date(1_798_020_000_000).toISOString(),
                },
            },
        });
        expect(startScreening).toHaveBeenCalledTimes(1);
        expect(session.candidateData).toBeUndefined();
    });

    it("a redelivered update keeps the same key", async () => {
        await start("p_a1b2c3d4");
        await start("p_a1b2c3d4");
        const keys = createMany.mock.calls.map(([args]) => args.data.key);
        expect(new Set(keys).size).toBe(1);
    });

    it("opens the menu when the queue table fails, and logs no name or link text", async () => {
        createMany.mockRejectedValue(new Error("Invalid invocation: name: Іра Коваль"));
        await start("p_a1b2c3d4");
        expect(startScreening).toHaveBeenCalledTimes(1);
        expect(sent).not.toContain("sendMessage");
        const logged = JSON.stringify([...logBusinessEvent.mock.calls, ...loggerCalls.mock.calls]);
        expect(logged).toContain("candidate.ad_link.tracked");
        expect(logged).not.toContain("Коваль");
        expect(logged).not.toContain("ira_k");
    });

    it("retries a failed insert once in the background, without holding the menu", async () => {
        vi.useFakeTimers();
        createMany.mockRejectedValueOnce(new Error("down"));
        await start("p_a1b2c3d4");
        expect(startScreening).toHaveBeenCalledTimes(1);
        expect(createMany).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(createMany).toHaveBeenCalledTimes(2);
        expect(createMany.mock.calls[1]).toEqual(createMany.mock.calls[0]);
        expect(logBusinessEvent.mock.calls.map(([e]) => e).filter((e) => e.event === "candidate.ad_link.tracked").map((e) => e.result))
            .toEqual(["retrying", "success"]);
    });

    it("gives up after the second failed insert", async () => {
        vi.useFakeTimers();
        createMany.mockRejectedValue(new Error("down"));
        await start("p_a1b2c3d4");
        await vi.advanceTimersByTimeAsync(600_000);
        expect(createMany).toHaveBeenCalledTimes(2);
        expect(logBusinessEvent).toHaveBeenLastCalledWith(expect.objectContaining({ result: "failed", level: "error", reasonCode: "Error" }));
    });

    it.each([["an administrator", 777], ["HR", 900]])("does not count %s checking the link; the menu opens as usual", async (_who, id) => {
        await start("p_a1b2c3d4", id);
        expect(createMany).not.toHaveBeenCalled();
        expect(startScreening).toHaveBeenCalledTimes(1);
    });

    it("opens the menu when the queue table hangs", async () => {
        vi.useFakeTimers();
        createMany.mockReturnValue(new Promise(() => {}));
        const started = start("p_a1b2c3d4");
        await vi.advanceTimersByTimeAsync(2_000);
        await started;
        expect(startScreening).toHaveBeenCalledTimes(1);
    });

    it.each(["p_", "p_a1b2c3d", "p_a1b2c3d45", "p_A1B2C3D4", "p_a1b2-3d4", "p_a1b2c3d4 x"])("ignores a malformed payload %s", async (payload) => {
        await start(payload);
        expect(createMany).not.toHaveBeenCalled();
        expect(startScreening).toHaveBeenCalledTimes(1);
    });

    it("source_radar works as before", async () => {
        await start("source_radar");
        expect(createMany).not.toHaveBeenCalled();
        expect(session.candidateData).toEqual({ source: "Radar", clickSource: "Radar" });
        expect(startScreening).toHaveBeenCalledTimes(1);
    });
});
