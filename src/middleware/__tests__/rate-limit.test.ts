import { beforeEach, describe, expect, it, vi } from "vitest";

const limit = vi.fn((options: any) => async (ctx: any) => options.onLimitExceeded(ctx));

vi.mock("@grammyjs/ratelimiter", () => ({ limit }));
vi.mock("../../config.js", () => ({
    ADMIN_IDS: [100],
    HR_BUSINESS_TELEGRAM_ID: 900,
    CO_FOUNDER_IDS: [],
    MENTOR_IDS: [],
    SUPPORT_IDS: [],
    HR_IDS: [],
    FINANCE_IDS: [],
    TEAM_CHATS: {},
}));
vi.mock("../../core/logger.js", () => ({
    default: { warn: vi.fn(), debug: vi.fn() },
}));

describe("role-aware rate-limit responses", () => {
    beforeEach(() => vi.clearAllMocks());

    it("answers a candidate callback instead of posting a new chat message", async () => {
        const { createRateLimitMiddleware } = await import("../rate-limit.js");
        const answerCallbackQuery = vi.fn().mockResolvedValue({});
        const reply = vi.fn().mockResolvedValue({});
        const ctx = {
            from: { id: 200 },
            chat: { id: 200 },
            callbackQuery: { data: "button" },
            answerCallbackQuery,
            reply,
        } as any;
        const userRepository = { findWithStaffProfileByTelegramId: vi.fn().mockResolvedValue(null) };

        await createRateLimitMiddleware({}, () => userRepository)(ctx, vi.fn());

        expect(answerCallbackQuery).toHaveBeenCalledWith(expect.objectContaining({ show_alert: true }));
        expect(reply).not.toHaveBeenCalled();
    });

    it("replies to an admin message instead of calling the callback API", async () => {
        const { createRateLimitMiddleware } = await import("../rate-limit.js");
        const answerCallbackQuery = vi.fn();
        const reply = vi.fn().mockResolvedValue({});
        const ctx = {
            from: { id: 100 },
            chat: { id: 100 },
            message: { text: "status" },
            answerCallbackQuery,
            reply,
        } as any;

        await createRateLimitMiddleware({}, () => ({}))(ctx, vi.fn());

        expect(reply).toHaveBeenCalledWith("Too many actions. Slow down a bit.");
        expect(answerCallbackQuery).not.toHaveBeenCalled();
    });

    it("нажатия карточек с рабочего аккаунта HR идут по пределу сотрудников, всё остальное — как раньше", async () => {
        const { createRateLimitMiddleware } = await import("../rate-limit.js");
        const text = async (from: number, update: object) => {
            const answerCallbackQuery = vi.fn();
            const reply = vi.fn();
            const ctx = { from: { id: from }, chat: { id: from }, dbUser: null, answerCallbackQuery, reply, ...update } as any;
            await createRateLimitMiddleware({}, () => ({}))(ctx, vi.fn());
            return answerCallbackQuery.mock.calls[0]?.[0].text ?? reply.mock.calls[0]?.[0];
        };
        const candidate = "Забагато дій поспіль — зачекай хвилинку.";
        expect(await text(900, { callbackQuery: { data: "ad:d:s:1" } })).toContain("Зачекай кілька секунд");
        expect(await text(900, { callbackQuery: { data: "gender_f" } })).toBe(candidate);
        expect(await text(900, { message: { text: "ad:d:s:1" } })).toBe(candidate);
        expect(await text(200, { callbackQuery: { data: "ad:d:s:1" } })).toBe(candidate);
    });
});
