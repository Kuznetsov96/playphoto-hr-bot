import { beforeEach, describe, expect, it, vi } from "vitest";

const { updateMany, deleteMany } = vi.hoisted(() => ({ updateMany: vi.fn(), deleteMany: vi.fn() }));
vi.mock("../../db/core.js", () => ({ default: { seekerHit: { updateMany, deleteMany } } }));

const { seekerRepository } = await import("../repository.js");

beforeEach(() => updateMany.mockReset().mockResolvedValue({ count: 3 }));

describe("seekerRepository", () => {
    it("purgeOlderThan nulls text and every author field", async () => {
        const date = new Date("2026-09-01T00:00:00Z");
        expect(await seekerRepository.purgeOlderThan(date)).toBe(3);
        const arg = updateMany.mock.calls[0]![0];
        expect(arg.where).toEqual({ createdAt: { lt: date }, purgedAt: null });
        expect(arg.data).toMatchObject({ text: null, authorTgId: null, authorName: null, authorUsername: null });
        expect(arg.data.purgedAt).toBeInstanceOf(Date);
    });

    it("addRepeat does not push a title already present", async () => {
        await seekerRepository.addRepeat("h1", "Чат");
        expect(updateMany.mock.calls[0]![0].where).toEqual({ id: "h1", NOT: { repeatChatTitles: { has: "Чат" } } });
    });

    it("deleteHit removes only a hit without a group card", async () => {
        deleteMany.mockResolvedValue({ count: 1 });
        await seekerRepository.deleteHit("h1");
        expect(deleteMany).toHaveBeenCalledWith({ where: { id: "h1", groupMessageId: null } });
    });
});
