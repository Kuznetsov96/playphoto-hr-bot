import { describe, it, expect, vi } from "vitest";

vi.mock("../../../core/logger.js", () => ({
    default: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), warn: vi.fn() },
    REDACT_CONFIG: { paths: [], censor: "[PROTECTED]" },
}));
vi.mock("../../../db/core.js", () => ({ default: { $connect: vi.fn(), $disconnect: vi.fn() } }));
vi.mock("../../../core/redis.js", () => ({ redis: { on: vi.fn(), ping: vi.fn().mockResolvedValue("PONG") } }));

const goBack = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../../../utils/screen-manager.js", async (importOriginal) => {
    const actual: any = await importOriginal();
    return { ...actual, ScreenManager: { ...actual.ScreenManager, goBack } };
});
vi.mock("../../../middleware/role-check.js", async (importOriginal) => {
    const actual: any = await importOriginal();
    return { ...actual, getCtxAdminRole: vi.fn(async () => "SUPER_ADMIN") };
});
vi.mock("../../../modules/staff/services/index.js", async (importOriginal) => {
    const actual: any = await importOriginal();
    return { ...actual, staffService: { ...actual.staffService, getAdminHeader: vi.fn(async () => "Admin header") } };
});

describe("radar back button", () => {
    it("returns to the admin main menu by editing the same message, ignoring a stale nav stack", async () => {
        const { radarBackToAdmin } = await import("../index.js");
        const ctx: any = {
            session: { navStack: [{ menuId: "admin-team-ops", state: {} }], seekerFromAdmin: true },
            answerCallbackQuery: vi.fn().mockResolvedValue(true),
        };
        await radarBackToAdmin(ctx);
        expect(ctx.session.navStack).toEqual([]);
        expect(ctx.session.seekerFromAdmin).toBeUndefined();
        expect(goBack).toHaveBeenCalledWith(ctx, "Admin header", "admin-main");
    });
});
