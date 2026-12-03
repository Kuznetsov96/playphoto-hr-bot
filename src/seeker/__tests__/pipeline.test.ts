import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PipelineDeps, IncomingChatMessage } from "../pipeline.js";
import type { SeekerHitView } from "../repository.js";

const { handleIncoming } = await import("../pipeline.js");

const NOW = new Date("2026-12-02T12:00:00Z");
const DAY = 86_400_000;

function makeDeps() {
    const hits: any[] = [];
    const state = { chatActive: true, chatState: "JOINED", cityActive: true, chatCity: "Lviv" };
    const repo = {
        chatByTgId: vi.fn(async () => ({ id: "ch1", tgChatId: 1n, active: state.chatActive, state: state.chatState, city: state.chatCity, title: "Львів чат", username: "lviv_chat" })),
        isCityActive: vi.fn(async () => state.cityActive),
        // Як у базі: лише знахідки з карткою в групі.
        recentHitByAuthor: vi.fn(async (tg: bigint, since: Date) => hits.filter((h) => h.authorTgId === tg && h.createdAt >= since && h.groupMessageId != null).at(-1) ?? null),
        addRepeat: vi.fn(async () => {}),
        insertHit: vi.fn(async (data: any) => {
            if (hits.some((h) => h.chatId === data.chatId && h.tgMessageId === data.tgMessageId)) return null;
            const row = { ...data, groupMessageId: null as number | null, repeatChatTitles: [] as string[], id: `h${hits.length + 1}`, createdAt: data.createdAt ?? NOW, chatTitle: "Львів чат", chatUsername: "lviv_chat", cityUk: "Львів" };
            hits.push(row);
            return row as SeekerHitView;
        }),
        setGroupMessageId: vi.fn(async (id: string, mid: number) => { const row = hits.find((x) => x.id === id); if (row) row.groupMessageId = mid; }),
        deleteHit: vi.fn(async (id: string) => { const i = hits.findIndex((x) => x.id === id); if (i >= 0) hits.splice(i, 1); }),
    };
    const deps = {
        repo,
        classify: vi.fn(async () => ({ kind: "seeker", cityKey: null }) as any),
        resolveAuthor: vi.fn(async () => ({ status: "NEW" }) as any),
        ourCities: vi.fn(async () => [{ key: "Lviv", uk: "Львів" }]),
        notifier: { send: vi.fn(async () => 777), appendRepeat: vi.fn(async () => {}) },
        now: () => NOW,
    };
    return { deps: deps as unknown as PipelineDeps & typeof deps, repo, hits, state };
}

const msg = (over: Partial<IncomingChatMessage> = {}): IncomingChatMessage => ({
    tgChatId: 1n, messageId: 10, authorTgId: 42n, authorIsBot: false,
    authorName: "Олена", authorUsername: "olena", text: "Шукаю роботу у Львові", chatTitle: "Львів чат", ...over,
});

let h: ReturnType<typeof makeDeps>;
beforeEach(() => { h = makeDeps(); });

describe("handleIncoming", () => {
    it("notifies a new seeker", async () => {
        expect(await handleIncoming(msg(), h.deps)).toBe("notified");
        expect(h.deps.notifier.send).toHaveBeenCalledTimes(1);
        expect(h.repo.setGroupMessageId).toHaveBeenCalledWith("h1", 777);
        expect(h.repo.insertHit.mock.calls[0]![0]).toMatchObject({ city: "Lviv", verdict: "SEEKER", authorStatus: "NEW", authorTgId: 42n, tgMessageId: 10 });
    });

    it("stores when the message was posted (for the «posted …» line on backfilled cards)", async () => {
        await handleIncoming(msg({ dateMs: Date.parse("2026-12-03T06:15:00Z") }), h.deps);
        expect(h.repo.insertHit.mock.calls[0]![0]).toMatchObject({ postedAt: new Date("2026-12-03T06:15:00Z") });
    });

    it("skips messages without a human author", async () => {
        expect(await handleIncoming(msg({ authorTgId: null }), h.deps)).toBe("ignored");
        expect(await handleIncoming(msg({ authorIsBot: true }), h.deps)).toBe("ignored");
        expect(h.deps.classify).not.toHaveBeenCalled();
    });

    it("ignores unknown chat", async () => {
        h.repo.chatByTgId.mockResolvedValue(null as any);
        expect(await handleIncoming(msg(), h.deps)).toBe("ignored");
    });

    it("ignores chat that is not joined", async () => {
        h.state.chatState = "PENDING_LEAVE";
        expect(await handleIncoming(msg(), h.deps)).toBe("ignored");
    });

    it("ignores paused city", async () => {
        h.state.cityActive = false;
        expect(await handleIncoming(msg(), h.deps)).toBe("ignored");
        expect(h.deps.classify).not.toHaveBeenCalled();
    });

    it("ignores paused chat", async () => {
        h.state.chatActive = false;
        expect(await handleIncoming(msg(), h.deps)).toBe("ignored");
    });

    it("ignores blocked author", async () => {
        h.deps.resolveAuthor.mockResolvedValue({ status: "skip" });
        expect(await handleIncoming(msg(), h.deps)).toBe("ignored");
        expect(h.deps.classify).not.toHaveBeenCalled();
    });

    it("filters messages that fail the keyword filter", async () => {
        expect(await handleIncoming(msg({ text: "Продам коляску" }), h.deps)).toBe("filtered");
        expect(h.deps.classify).not.toHaveBeenCalled();
    });

    it("filters employer after classification", async () => {
        h.deps.classify.mockResolvedValue({ kind: "not_seeker" });
        expect(await handleIncoming(msg(), h.deps)).toBe("filtered");
        h.deps.classify.mockResolvedValue({ kind: "other_city" });
        expect(await handleIncoming(msg({ messageId: 11 }), h.deps)).toBe("filtered");
        expect(h.deps.notifier.send).not.toHaveBeenCalled();
    });

    it("unchecked verdict still notifies", async () => {
        h.deps.classify.mockResolvedValue({ kind: "unchecked" });
        expect(await handleIncoming(msg(), h.deps)).toBe("notified");
        expect(h.repo.insertHit.mock.calls[0]![0]).toMatchObject({ verdict: "UNCHECKED", city: "Lviv" });
    });

    it("re-checks city after classification", async () => {
        h.deps.classify.mockImplementation(async () => { h.state.cityActive = false; return { kind: "seeker", cityKey: null }; });
        expect(await handleIncoming(msg(), h.deps)).toBe("ignored");
        expect(h.deps.notifier.send).not.toHaveBeenCalled();
    });

    it("re-checks chat after classification", async () => {
        h.deps.classify.mockImplementation(async () => { h.state.chatActive = false; return { kind: "seeker", cityKey: null }; });
        expect(await handleIncoming(msg(), h.deps)).toBe("ignored");
    });

    it("same chat+message twice notifies once", async () => {
        expect(await handleIncoming(msg(), h.deps)).toBe("notified");
        expect(await handleIncoming(msg(), h.deps)).toBe("duplicate");
        expect(h.deps.notifier.send).toHaveBeenCalledTimes(1);
        expect(h.repo.addRepeat).not.toHaveBeenCalled();
        expect(h.deps.notifier.appendRepeat).not.toHaveBeenCalled();
    });

    it("second message in the same chat does not duplicate the title", async () => {
        await handleIncoming(msg({ messageId: 10 }), h.deps);
        expect(await handleIncoming(msg({ messageId: 11 }), h.deps)).toBe("repeat");
        expect(h.repo.addRepeat).not.toHaveBeenCalled();
        expect(h.deps.notifier.appendRepeat).not.toHaveBeenCalled();
    });

    it("same author within 14 days appends repeat", async () => {
        await handleIncoming(msg({ messageId: 10 }), h.deps);
        h.repo.recentHitByAuthor.mockResolvedValueOnce({ ...h.hits[0], createdAt: new Date(NOW.getTime() - 3 * DAY) });
        expect(await handleIncoming(msg({ messageId: 11, chatTitle: "Інший чат" }), h.deps)).toBe("repeat");
        expect(h.repo.addRepeat).toHaveBeenCalledWith("h1", "Інший чат");
        expect(h.deps.notifier.appendRepeat).toHaveBeenCalledTimes(1);
        expect(h.deps.notifier.send).toHaveBeenCalledTimes(1);
        const since = h.repo.recentHitByAuthor.mock.calls.at(-1)![1] as Date;
        expect(since.getTime()).toBe(NOW.getTime() - 14 * DAY);
    });

    it("same author after 15 days notifies again", async () => {
        h.hits.push({ id: "old", authorTgId: 42n, chatId: "ch1", tgMessageId: 1, createdAt: new Date(NOW.getTime() - 15 * DAY) });
        expect(await handleIncoming(msg(), h.deps)).toBe("notified");
        expect(h.deps.notifier.send).toHaveBeenCalledTimes(1);
    });

    it("uses city from verdict when named", async () => {
        h.deps.classify.mockResolvedValue({ kind: "seeker", cityKey: "Kyiv" });
        await handleIncoming(msg(), h.deps);
        expect(h.repo.insertHit.mock.calls[0]![0]).toMatchObject({ city: "Kyiv" });
    });

    it("passes former-staff note into the hit", async () => {
        h.deps.resolveAuthor.mockResolvedValue({ status: "FORMER_STAFF", note: "Працювала у нас" });
        await handleIncoming(msg(), h.deps);
        expect(h.repo.insertHit.mock.calls[0]![0]).toMatchObject({ authorStatus: "FORMER_STAFF", formerStaffNote: "Працювала у нас" });
    });

    it("send failure deletes the hit and propagates, so a re-delivery sends again", async () => {
        h.deps.notifier.send.mockRejectedValueOnce(new Error("tg down"));
        await expect(handleIncoming(msg(), h.deps)).rejects.toThrow("tg down");
        expect(h.repo.deleteHit).toHaveBeenCalledWith("h1");
        expect(h.hits).toHaveLength(0);
        expect(h.repo.setGroupMessageId).not.toHaveBeenCalled();
        expect(await handleIncoming(msg(), h.deps)).toBe("notified");
        expect(h.deps.notifier.send).toHaveBeenCalledTimes(2);
    });

    it("send failure: the author's next post is sent as new, not appended as repeat", async () => {
        h.deps.notifier.send.mockRejectedValueOnce(new Error("tg down"));
        await expect(handleIncoming(msg(), h.deps)).rejects.toThrow("tg down");
        expect(await handleIncoming(msg({ messageId: 11, chatTitle: "Інший чат" }), h.deps)).toBe("notified");
        expect(h.deps.notifier.appendRepeat).not.toHaveBeenCalled();
    });

    it("older hit with a card + newer hit without one: repeat against the older card, no new send", async () => {
        h.hits.push({ id: "carded", authorTgId: 42n, chatId: "ch1", tgMessageId: 3, groupMessageId: 500, status: "NEW", repeatChatTitles: [], chatTitle: "Львів чат", createdAt: new Date(NOW.getTime() - 3 * DAY) });
        h.hits.push({ id: "stale", authorTgId: 42n, chatId: "ch1", tgMessageId: 5, groupMessageId: null, repeatChatTitles: [], chatTitle: "Львів чат", createdAt: new Date(NOW.getTime() - DAY) });
        expect(await handleIncoming(msg({ messageId: 11, chatTitle: "Інший чат" }), h.deps)).toBe("repeat");
        expect(h.repo.addRepeat).toHaveBeenCalledWith("carded", "Інший чат");
        expect(h.deps.notifier.appendRepeat).toHaveBeenCalledWith(expect.objectContaining({ id: "carded", groupMessageId: 500 }));
        expect(h.deps.notifier.send).not.toHaveBeenCalled();
    });

    it("earlier hit without a group card counts as absent in the repeat check", async () => {
        h.hits.push({ id: "stale", authorTgId: 42n, chatId: "ch1", tgMessageId: 5, groupMessageId: null, repeatChatTitles: [], chatTitle: "Львів чат", createdAt: new Date(NOW.getTime() - DAY) });
        expect(await handleIncoming(msg({ messageId: 11, chatTitle: "Інший чат" }), h.deps)).toBe("notified");
        expect(h.repo.addRepeat).not.toHaveBeenCalled();
        expect(h.deps.notifier.appendRepeat).not.toHaveBeenCalled();
        expect(h.deps.notifier.send).toHaveBeenCalledTimes(1);
    });
});
