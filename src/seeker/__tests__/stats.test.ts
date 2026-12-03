import { describe, expect, it, vi } from "vitest";
import { createSeekerStats, scheduleStats, STATS_INTERVAL_MS } from "../stats.js";

vi.mock("../../db/core.js", () => ({ default: {} }));

describe("seeker stats", () => {
    it("counts per chat id and in totals, then resets after flush; cursors and bands are attached, not counted", () => {
        const s = createSeekerStats();
        s.message(-1001n, "live");
        s.message(-1001n, "live");
        s.message(-1001n, "poll");
        s.message(-1002n, "catch_up");
        s.keywordPassed(-1001n);
        s.verdict(-1001n, "seeker");
        s.verdict(-1001n, "not_seeker");
        s.verdict(-1002n, "other_city");
        s.verdict(-1002n, "unchecked");
        s.notified(-1001n);
        s.poll(-1001n, 3);
        s.poll(-1001n, 0);
        const snap = s.flush({ cursors: new Map([["-1001", 77], ["-1003", 5]]), bands: new Map([["-1001", "frequent"]]) });
        expect(snap.chats["-1001"]).toMatchObject({
            live: 2, fromPoll: 1, fromCatchUp: 0, keyword: 1, seeker: 1, notSeeker: 1, notified: 1, polls: 2, missed: 3, lastSeenMessageId: 77, band: "frequent",
        });
        expect(snap.chats["-1002"]).toMatchObject({ fromCatchUp: 1, otherCity: 1, unchecked: 1, lastSeenMessageId: null, band: null });
        expect(snap.chats["-1003"]).toMatchObject({ live: 0, lastSeenMessageId: 5 });
        expect(snap.totals).toMatchObject({ live: 2, fromPoll: 1, fromCatchUp: 1, keyword: 1, seeker: 1, notSeeker: 1, otherCity: 1, unchecked: 1, notified: 1, polls: 2, missed: 3 });
        // Ні назв, ні текстів: лише числа і смуга.
        expect(JSON.stringify(snap)).not.toMatch(/[А-Яа-яІіЇїЄє]/);

        const next = s.flush();
        expect(next.chats).toEqual({});
        expect(next.totals.live).toBe(0);
    });

    it("pipeline hooks count keyword, verdict and notified through the real handleIncoming", async () => {
        const { handleIncoming } = await import("../pipeline.js");
        const s = createSeekerStats();
        const deps = {
            repo: {
                chatByTgId: async () => ({ id: "c1", active: true, state: "JOINED", city: "Lviv" }),
                isCityActive: async () => true,
                recentHitByAuthor: async () => null,
                insertHit: async (d: object) => ({ ...d, id: "h1", groupMessageId: null, repeatChatTitles: [] }),
                setGroupMessageId: async () => {},
                deleteHit: async () => {},
            },
            classify: async () => ({ kind: "seeker", cityKey: null }),
            resolveAuthor: async () => ({ status: "NEW" }),
            ourCities: async () => [{ key: "Lviv", uk: "Львів" }],
            notifier: { send: async () => 1, appendRepeat: async () => {} },
            now: () => new Date(),
            stats: s,
        } as never;
        const m = { tgChatId: -1001n, messageId: 1, authorTgId: 5n, authorIsBot: false, authorName: "", authorUsername: null, text: "Шукаю роботу у Львові", chatTitle: "" };
        expect(await handleIncoming(m, deps)).toBe("notified");
        expect(await handleIncoming({ ...m, messageId: 2, text: "продам диван" }, deps)).toBe("filtered");
        expect(s.flush().chats["-1001"]).toMatchObject({ keyword: 1, seeker: 1, notified: 1 });
    });

    it("logs about once an hour (± 2 min) and stops cleanly", () => {
        const timers: { fn: () => void; ms: number }[] = [];
        const log = vi.fn();
        const cleared: unknown[] = [];
        const stop = scheduleStats(log, { random: () => 1, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: (h) => cleared.push(h) });
        expect(timers[0]!.ms).toBe(STATS_INTERVAL_MS + 2 * 60_000);
        timers[0]!.fn();
        expect(log).toHaveBeenCalledTimes(1);
        expect(timers).toHaveLength(2);
        stop();
        expect(cleared).toEqual([2]);
        timers[1]!.fn();
        expect(log).toHaveBeenCalledTimes(1);
    });
});
