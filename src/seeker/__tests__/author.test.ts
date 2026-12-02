import { beforeEach, describe, expect, it, vi } from "vitest";

const { blockedFind, userFind } = vi.hoisted(() => ({ blockedFind: vi.fn(), userFind: vi.fn() }));
vi.mock("../../db/core.js", () => ({
    default: { blockedTelegramId: { findUnique: blockedFind }, user: { findUnique: userFind } },
}));

const { resolveAuthor, formerStaffNote } = await import("../author.js");

beforeEach(() => {
    blockedFind.mockReset().mockResolvedValue(null);
    userFind.mockReset().mockResolvedValue(null);
});

describe("resolveAuthor", () => {
    it("заблокований автор — skip", async () => {
        blockedFind.mockResolvedValue({ telegramId: 5n });
        expect(await resolveAuthor(5n)).toEqual({ status: "skip" });
        expect(userFind).not.toHaveBeenCalled();
    });

    it("активна співробітниця — skip", async () => {
        userFind.mockResolvedValue({ role: "STAFF", staffProfile: { isActive: true, deactivatedAt: null, location: null }, candidate: null });
        expect(await resolveAuthor(1n)).toEqual({ status: "skip" });
    });

    it("неактивна з локацією — FORMER_STAFF з приміткою", async () => {
        userFind.mockResolvedValue({
            role: "STAFF",
            staffProfile: { isActive: false, deactivatedAt: new Date("2026-03-10T12:00:00Z"), location: { city: "Khmelnytskyi", cityUk: null } },
            candidate: null,
        });
        expect(await resolveAuthor(1n)).toEqual({ status: "FORMER_STAFF", note: "Працювала у нас · Хмельницький · до березня 2026" });
    });

    it("неактивна без локації й дати — просто «Працювала у нас»", async () => {
        userFind.mockResolvedValue({ role: "STAFF", staffProfile: { isActive: false, deactivatedAt: null, location: null }, candidate: null });
        expect(await resolveAuthor(1n)).toEqual({ status: "FORMER_STAFF", note: "Працювала у нас" });
    });

    it("є анкета кандидатки — CANDIDATE", async () => {
        userFind.mockResolvedValue({ role: "CANDIDATE", staffProfile: null, candidate: { id: "c1" } });
        expect(await resolveAuthor(1n)).toEqual({ status: "CANDIDATE" });
    });

    it("нікого немає — NEW", async () => {
        expect(await resolveAuthor(1n)).toEqual({ status: "NEW" });
    });

    it("користувач без анкети й профілю — NEW", async () => {
        userFind.mockResolvedValue({ role: "CANDIDATE", staffProfile: null, candidate: null });
        expect(await resolveAuthor(1n)).toEqual({ status: "NEW" });
    });
});

describe("formerStaffNote", () => {
    it("місяць береться за київським часом", () => {
        // 28.02 22:30 UTC = 01.03 00:30 Kyiv
        expect(formerStaffNote("Львів", new Date("2026-02-28T22:30:00Z"))).toBe("Працювала у нас · Львів · до березня 2026");
    });
    it("лише місто", () => {
        expect(formerStaffNote("Львів", null)).toBe("Працювала у нас · Львів");
    });
    it("лише дата", () => {
        expect(formerStaffNote(null, new Date("2026-12-15T10:00:00Z"))).toBe("Працювала у нас · до грудня 2026");
    });
});
