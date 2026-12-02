import { describe, expect, it } from "vitest";
import {
    JOIN_GAP_MEAN_MS, estimateJoinTimes, inJoinWindow, kyivWall, kyivWallToUtc, nextWindowStart, randomCheckGapMs, randomJoinGapMs, randomWindowJitterMs,
} from "../join-window.js";

const MIN = 60_000;
const DAY = 86_400_000;

describe("random gaps", () => {
    it("join gap is 4–15 min, morning jitter 0–30 min, check gap 4–9 min", () => {
        expect(randomJoinGapMs(() => 0)).toBe(4 * MIN);
        expect(randomJoinGapMs(() => 1)).toBe(15 * MIN);
        expect(randomJoinGapMs(() => 0.999999)).toBeLessThanOrEqual(15 * MIN);
        expect(randomWindowJitterMs(() => 0)).toBe(0);
        expect(randomWindowJitterMs(() => 1)).toBe(30 * MIN);
        expect(randomCheckGapMs(() => 0)).toBe(4 * MIN);
        expect(randomCheckGapMs(() => 1)).toBe(9 * MIN);
        for (let i = 0; i < 1000; i++) {
            const g = randomJoinGapMs(Math.random);
            expect(g).toBeGreaterThanOrEqual(4 * MIN);
            expect(g).toBeLessThanOrEqual(15 * MIN);
        }
    });
});

describe("Kyiv window 09:00–22:00", () => {
    it("winter (UTC+2) and summer (UTC+3) map 09:00 Kyiv correctly", () => {
        expect(new Date(kyivWallToUtc(2026, 12, 2, 9)).toISOString()).toBe("2026-12-02T07:00:00.000Z");
        expect(new Date(kyivWallToUtc(2026, 7, 2, 9)).toISOString()).toBe("2026-07-02T06:00:00.000Z");
    });

    it("bounds: 08:59 out, 09:00 in, 21:59 in, 22:00 out", () => {
        expect(inJoinWindow(kyivWallToUtc(2026, 12, 2, 8, 59))).toBe(false);
        expect(inJoinWindow(kyivWallToUtc(2026, 12, 2, 9, 0))).toBe(true);
        expect(inJoinWindow(kyivWallToUtc(2026, 12, 2, 21, 59))).toBe(true);
        expect(inJoinWindow(kyivWallToUtc(2026, 12, 2, 22, 0))).toBe(false);
    });

    it("next window start: same morning before 09:00, next morning after 22:00, itself inside", () => {
        const inside = kyivWallToUtc(2026, 12, 2, 13, 0);
        expect(nextWindowStart(inside)).toBe(inside);
        expect(nextWindowStart(kyivWallToUtc(2026, 12, 2, 3, 0))).toBe(kyivWallToUtc(2026, 12, 2, 9, 0));
        expect(nextWindowStart(kyivWallToUtc(2026, 12, 2, 23, 0))).toBe(kyivWallToUtc(2026, 12, 3, 9, 0));
        expect(nextWindowStart(kyivWallToUtc(2026, 12, 31, 22, 30))).toBe(kyivWallToUtc(2027, 1, 1, 9, 0));
    });

    it("DST-safe: the nights of the spring and autumn clock changes", () => {
        // 29.03.2026: 03:00 → 04:00 (UTC+3 from then). 22:30 on 28.03 is UTC+2.
        const spring = nextWindowStart(Date.parse("2026-03-28T20:30:00Z"));
        expect(new Date(spring).toISOString()).toBe("2026-03-29T06:00:00.000Z");
        expect(kyivWall(spring)).toMatchObject({ h: 9, mi: 0, d: 29 });
        // 25.10.2026: 04:00 → 03:00 (UTC+2 from then). 22:30 on 24.10 is UTC+3.
        const autumn = nextWindowStart(Date.parse("2026-10-24T19:30:00Z"));
        expect(new Date(autumn).toISOString()).toBe("2026-10-25T07:00:00.000Z");
        expect(kyivWall(autumn)).toMatchObject({ h: 9, mi: 0, d: 25 });
        // 03:30 on the change night itself is before 09:00 → same day.
        expect(new Date(nextWindowStart(Date.parse("2026-10-25T00:30:00Z"))).toISOString()).toBe("2026-10-25T07:00:00.000Z");
    });
});

describe("estimateJoinTimes", () => {
    const noon = kyivWallToUtc(2026, 12, 2, 12, 0);

    it("first row at the next allowed join, the rest a mean gap apart", () => {
        expect(estimateJoinTimes({ count: 3, recent: [], notBefore: noon + 5 * MIN, nowMs: noon, max: 10 })).toEqual([
            noon + 5 * MIN, noon + 5 * MIN + JOIN_GAP_MEAN_MS, noon + 5 * MIN + 2 * JOIN_GAP_MEAN_MS,
        ]);
    });

    it("rows past 22:00 move to the next morning (+15 min mean jitter)", () => {
        const late = kyivWallToUtc(2026, 12, 2, 21, 55);
        const [a, b] = estimateJoinTimes({ count: 2, recent: [], notBefore: null, nowMs: late, max: 10 });
        expect(a).toBe(late);
        expect(b).toBe(kyivWallToUtc(2026, 12, 3, 9, 15));
    });

    it("the N-th queued row takes the N-th freed slot of the rolling day, and stays in the window", () => {
        const recent = [noon - 60 * MIN, noon - 50 * MIN, noon - 40 * MIN];
        const out = estimateJoinTimes({ count: 2, recent, notBefore: null, nowMs: noon, max: 3 });
        expect(out).toEqual([noon - 60 * MIN + DAY, noon - 50 * MIN + DAY]);
        // A freed slot at night is pushed to the morning.
        const night = kyivWallToUtc(2026, 12, 1, 23, 0);
        const [t] = estimateJoinTimes({ count: 1, recent: [night], notBefore: null, nowMs: noon, max: 1 });
        expect(t).toBe(kyivWallToUtc(2026, 12, 3, 9, 15));
    });
});
