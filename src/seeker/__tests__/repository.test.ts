import { beforeEach, describe, expect, it, vi } from "vitest";

const { updateMany, deleteMany, findFirst, chatFindFirst, chatUpdate } = vi.hoisted(() => ({ updateMany: vi.fn(), deleteMany: vi.fn(), findFirst: vi.fn(), chatFindFirst: vi.fn(), chatUpdate: vi.fn() }));
vi.mock("../../db/core.js", () => ({ default: { seekerHit: { updateMany, deleteMany, findFirst }, seekerChat: { findFirst: chatFindFirst, update: chatUpdate } } }));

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

    it("recentHitByAuthor looks only at hits with a group card, newest first", async () => {
        findFirst.mockResolvedValue(null);
        const since = new Date("2026-11-18T00:00:00Z");
        expect(await seekerRepository.recentHitByAuthor(42n, since)).toBeNull();
        expect(findFirst).toHaveBeenCalledWith({
            where: { authorTgId: 42n, createdAt: { gte: since }, groupMessageId: { not: null } },
            orderBy: { createdAt: "desc" },
        });
    });

    it("findExistingChat skips LEFT rows and matches the username case-insensitively", async () => {
        chatFindFirst.mockResolvedValue(null);
        await seekerRepository.findExistingChat({ username: "Bukovel_Robota" });
        const where = chatFindFirst.mock.calls.at(-1)![0].where;
        expect(where.state).toEqual({ not: "LEFT" });
        expect(where.OR[0]).toEqual({ username: { equals: "Bukovel_Robota", mode: "insensitive" } });
    });

    it("findExistingChat matches an invite by its hash, again ignoring LEFT rows", async () => {
        await seekerRepository.findExistingChat({ inviteHash: "abc123" });
        const where = chatFindFirst.mock.calls.at(-1)![0].where;
        expect(where).toEqual({ state: { not: "LEFT" }, inviteLink: { contains: "abc123" } });
    });

    it("retryChat resets the same row to PENDING_JOIN with the new city and request message", async () => {
        await seekerRepository.retryChat("c1", { city: "Sambir", addedBy: 10n, requestChatId: 10n, requestMessageId: 7 });
        expect(chatUpdate).toHaveBeenCalledWith({
            where: { id: "c1" },
            data: { city: "Sambir", addedBy: 10n, requestChatId: 10n, requestMessageId: 7, state: "PENDING_JOIN", stateDetail: null, active: true },
        });
    });
});
