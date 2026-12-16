import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => new Map<string, string>());
const groupBy = vi.hoisted(() => vi.fn());

vi.mock("../../core/logger.js", () => ({
    default: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), warn: vi.fn() },
    REDACT_CONFIG: { paths: [], censor: "[PROTECTED]" },
}));
vi.mock("../../db/core.js", () => ({ default: { supportAiDraft: { groupBy } } }));
vi.mock("../../repositories/system-state-repository.js", () => ({
    systemStateRepository: {
        get: vi.fn(async (k: string) => store.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => { store.set(k, v); }),
    },
}));
vi.mock("../../config.js", async (importOriginal) => {
    const actual: any = await importOriginal();
    return { ...actual, ADMIN_IDS: [111], SUPPORT_AI: { ...actual.SUPPORT_AI, enabled: false } };
});

const roles = vi.hoisted(() => ({ 111: "SUPER_ADMIN", 333: "SUPPORT", 444: "HR_LEAD", 555: "MENTOR" } as Record<number, string>));
vi.mock("../../middleware/role-check.js", async (importOriginal) => {
    const actual: any = await importOriginal();
    return { ...actual, getCtxAdminRole: vi.fn(async (c: any) => roles[c.from?.id] ?? null) };
});

import { supportAiAdminHandlers, isSupportAiAdmin, renderSupportAiScreen } from "../admin/support-ai-admin.js";
import { loadSettings } from "../../services/support-ai/settings.js";
import { kyivDateStr } from "../../utils/format-deadline.js";
import { isKnownCallback } from "../../utils/stale-callback.js";

async function press(data: string, fromId: number) {
    const ctx: any = {
        from: { id: fromId },
        callbackQuery: { data },
        update: { update_id: 1, callback_query: { id: "1", from: { id: fromId }, data, chat_instance: "x" } },
        editMessageText: vi.fn(async () => true),
        answerCallbackQuery: vi.fn(async () => true),
    };
    await supportAiAdminHandlers.middleware()(ctx, async () => {});
    return ctx;
}

beforeEach(() => {
    store.clear();
    groupBy.mockReset();
    groupBy.mockResolvedValue([]);
});

describe("support ai admin button", () => {
    it("item hidden for HR_LEAD, mentor and non-staff, shown for admin roles", async () => {
        for (const id of [222, 444, 555]) expect(await isSupportAiAdmin({ from: { id } } as any)).toBe(false);
        for (const id of [111, 333]) expect(await isSupportAiAdmin({ from: { id } } as any)).toBe(true);
    });

    it("SUPPORT user can toggle", async () => {
        await press("sai:a:cat:printer", 333);
        expect((await loadSettings()).allowedCategories).not.toContain("printer");
    });

    it.each([222, 444, 555])("callback from %i refused and nothing written", async (id) => {
        const ctx = await press("sai:a:today:on", id);
        expect(store.size).toBe(0);
        expect(ctx.editMessageText).not.toHaveBeenCalled();
    });

    it("save failure answers with an alert", async () => {
        const repo = (await import("../../repositories/system-state-repository.js")).systemStateRepository as any;
        repo.set.mockRejectedValueOnce(new Error("db"));
        const ctx = await press("sai:a:wd:0", 111);
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Not saved, try again", show_alert: true });
        expect(ctx.editMessageText).not.toHaveBeenCalled();
    });

    it("non-admin callback refused", async () => {
        const ctx = await press("sai:a:cat:printer", 222);
        expect(store.size).toBe(0);
        expect(ctx.editMessageText).not.toHaveBeenCalled();
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith(expect.objectContaining({ show_alert: true }));
    });

    it("today off writes override for Kyiv date", async () => {
        await press("sai:a:today:off", 111);
        expect((await loadSettings()).autopilotToday).toEqual({ day: kyivDateStr(new Date()), on: false });
    });

    it("category toggle persists and keeps the rest valid", async () => {
        const before = (await loadSettings()).allowedCategories;
        expect(before).toContain("printer");
        await press("sai:a:cat:printer", 111);
        const off = await loadSettings();
        expect(off.allowedCategories).not.toContain("printer");
        expect(off.allowedCategories).toContain("camera");
        await press("sai:a:cat:printer", 111);
        expect((await loadSettings()).allowedCategories).toContain("printer");
    });

    it("weekday toggle persists", async () => {
        await press("sai:a:wd:0", 111);
        expect((await loadSettings()).autopilotWeekdays).toEqual([0]);
    });

    it("no autopilot days by default — the screen says Copilot every day", async () => {
        const { text, reply_markup } = await renderSupportAiScreen(new Date("2026-12-18T10:00:00Z"));
        expect(text).toContain("Autopilot days: none — Copilot every day");
        expect(text).toContain("Mode now: COPILOT");
        const days = reply_markup.inline_keyboard.flat().filter((b: any) => String(b.callback_data).startsWith("sai:a:wd:"));
        expect(days.map((b: any) => b.text).every((t: string) => t.startsWith("▫️"))).toBe(true);
    });

    it("stats count outcomes for 7 days", async () => {
        const now = new Date("2026-12-16T10:00:00Z");
        groupBy.mockResolvedValue([{ outcome: "AUTO_SENT", _count: { _all: 3 } }, { outcome: "HELD", _count: { _all: 1 } }]);
        const { text } = await renderSupportAiScreen(now);
        const where = groupBy.mock.calls[0]![0].where.createdAt.gte as Date;
        expect(now.getTime() - where.getTime()).toBe(7 * 24 * 3600 * 1000);
        expect(text).toContain("AUTO_SENT 3");
        expect(text).toContain("HELD 1");
        expect(text).toContain("Assistant is off (deploy flag)");
        expect(text).toContain("On-call: owner");
    });

    it("callback data fits 64 bytes and is not shielded as stale", async () => {
        const { reply_markup } = await renderSupportAiScreen();
        for (const row of reply_markup.inline_keyboard) {
            for (const b of row) {
                const d = (b as any).callback_data as string;
                expect(Buffer.byteLength(d)).toBeLessThanOrEqual(64);
                expect(isKnownCallback(d)).toBe(true);
            }
        }
    });
});
