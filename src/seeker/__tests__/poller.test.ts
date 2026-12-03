import { describe, expect, it, vi } from "vitest";
import type { SeekerChat } from "@prisma/client";
import type { PollOutcome } from "../runtime.js";

const ok = (missed = 0, fetched = missed, requests = 1): PollOutcome => ({ kind: "ok", fetched, missed, requests, truncated: false, cursor: null });

vi.mock("../../db/core.js", () => ({ default: {} }));

const { createPoller, POLL_FREQUENT_MIN_MS, POLL_FREQUENT_MAX_MS, POLL_SLOW_MIN_MS, POLL_SLOW_MAX_MS } = await import("../poller.js");
const { createHistoryGate } = await import("../history-gate.js");

const T0 = new Date("2026-12-02T10:00:00Z").getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;

const row = (i: number): SeekerChat => ({ id: `c${i}`, tgChatId: BigInt(-1000 - i), active: true, state: "JOINED", city: "Lviv", lastSeenMessageId: 1 }) as unknown as SeekerChat;

/** Годинник і таймери в пам'яті; poll бере місце в тій самій межі, що й справжній fetchSince. */
function harness(n: number, o: { budget?: number; outcome?: (r: SeekerChat, at: number) => PollOutcome; flood?: () => number | null; random?: () => number; pollMs?: number } = {}) {
    let now = T0;
    let seq = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let rows = Array.from({ length: n }, (_, i) => row(i + 1));
    const sleep = (ms: number) => new Promise<void>((resolve) => { const id = ++seq; timers.set(id, { at: now + ms, fn: resolve }); });
    const gate = createHistoryGate({ budget: o.budget ?? 60, now: () => now, sleep, random: o.random ?? Math.random });
    const calls: { key: string; at: number }[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const poller = createPoller({
        gate,
        now: () => now,
        random: o.random ?? Math.random,
        schedule: (fn, ms) => {
            const id = ++seq;
            timers.set(id, { at: now + ms, fn });
            return id;
        },
        cancel: (h) => { timers.delete(h as number); },
        listChats: async () => rows,
        floodUntil: async () => o.flood?.() ?? null,
        poll: (r) =>
            gate.exclusive(async (take) => {
                if (!(await take())) return { kind: "budget", needed: 1 } as PollOutcome;
                inFlight++;
                maxInFlight = Math.max(maxInFlight, inFlight);
                calls.push({ key: String(r.tgChatId), at: now });
                if (o.pollMs) await new Promise<void>((resolve) => { const id = ++seq; timers.set(id, { at: now + o.pollMs!, fn: resolve }); });
                inFlight--;
                return o.outcome?.(r, now) ?? ok();
            }),
    });
    const flush = () => new Promise((r) => setImmediate(r));
    async function runUntil(until: number) {
        for (;;) {
            await flush();
            const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
            if (!next || next[1].at > until) break;
            timers.delete(next[0]);
            now = Math.max(now, next[1].at);
            next[1].fn();
        }
        now = until;
    }
    return {
        poller, gate, calls, timers, runUntil,
        now: () => now,
        setRows: (r: SeekerChat[]) => { rows = r; },
        maxInFlight: () => maxInFlight,
        callsOf: (key: string) => calls.filter((c) => c.key === key).map((c) => c.at),
    };
}

const gaps = (ts: number[]) => ts.slice(1).map((t, i) => t - ts[i]!);

describe("poller bands", () => {
    it("a chat whose polls keep finding missed messages stays in the frequent band, 10–20 min apart", async () => {
        const h = harness(1, { outcome: () => ok(2) });
        h.poller.start();
        await h.runUntil(T0 + 6 * HOUR);
        const ts = h.callsOf("-1001");
        expect(ts.length).toBeGreaterThanOrEqual(18);
        for (const g of gaps(ts)) {
            expect(g).toBeGreaterThanOrEqual(POLL_FREQUENT_MIN_MS);
            expect(g).toBeLessThanOrEqual(POLL_FREQUENT_MAX_MS);
        }
        expect(h.poller.bands().get("-1001")).toBe("frequent");
    });

    it("push works (polls find nothing): new for the first 3 polls, then the 2–3 h safety band", async () => {
        const h = harness(1);
        h.poller.start();
        await h.runUntil(T0 + 12 * HOUR);
        const ts = h.callsOf("-1001");
        const g = gaps(ts);
        for (const x of g.slice(0, 2)) expect(x).toBeLessThanOrEqual(POLL_FREQUENT_MAX_MS);
        for (const x of g.slice(2)) {
            expect(x).toBeGreaterThanOrEqual(POLL_SLOW_MIN_MS);
            expect(x).toBeLessThanOrEqual(POLL_SLOW_MAX_MS);
        }
        expect(h.poller.bands().get("-1001")).toBe("push_ok");
    });

    it("a push_ok chat whose poll finds missed messages goes back to the frequent band", async () => {
        let missed = 0;
        const h = harness(1, { outcome: () => ok(missed) });
        h.poller.start();
        await h.runUntil(T0 + 4 * HOUR);
        expect(h.poller.bands().get("-1001")).toBe("push_ok");
        missed = 3;
        await h.runUntil(T0 + 8 * HOUR);
        expect(h.poller.bands().get("-1001")).toBe("frequent");
        const ts = h.callsOf("-1001");
        expect(ts.at(-1)! - ts.at(-2)!).toBeLessThanOrEqual(POLL_FREQUENT_MAX_MS);
    });

    it("busy chats sit lower in their band than quiet ones", async () => {
        const h = harness(2, { random: () => 0.8, outcome: () => (ok()) });
        h.poller.start();
        await h.runUntil(T0 + 30 * MIN);
        // Живі повідомлення щохвилини: перед кожним опитуванням за останню годину їх 60.
        for (let t = T0 + 30 * MIN; t < T0 + 10 * HOUR; t += MIN) {
            h.poller.noteLive(-1001n, h.now());
            await h.runUntil(t + MIN);
        }
        const busy = gaps(h.callsOf("-1001")).at(-1)!;
        const quiet = gaps(h.callsOf("-1002")).at(-1)!;
        expect(busy).toBeLessThan(quiet);
    });
});

describe("poller limits", () => {
    it("chats are polled one by one with a 2–6 s pause and never two in flight", async () => {
        const h = harness(5, { random: () => 0, pollMs: 1_500 });
        h.poller.start();
        await h.runUntil(T0 + MIN);
        const ts = h.calls.map((c) => c.at);
        expect(ts).toHaveLength(5);
        for (const g of gaps(ts)) {
            expect(g).toBeGreaterThanOrEqual(2_000 + 1_500);
            expect(g).toBeLessThanOrEqual(6_000 + 1_500);
        }
        expect(h.maxInFlight()).toBe(1);
    });

    it("the gate keeps one pass in flight across concurrent callers (catch-up and poll)", async () => {
        let t = T0;
        const gate = createHistoryGate({ budget: 60, now: () => t, sleep: async (ms) => { t += ms; } });
        let inFlight = 0;
        let max = 0;
        const job = () => gate.exclusive(async (take) => {
            await take();
            inFlight++;
            max = Math.max(max, inFlight);
            await new Promise((r) => setImmediate(r));
            inFlight--;
        });
        await Promise.all([job(), job(), job()]);
        expect(max).toBe(1);
        expect(await gate.used(t)).toBe(3);
        t += HOUR;
        expect(await gate.used(t)).toBe(0);
    });

    it("200 chats over a simulated day: never more than the budget in any rolling hour, demand stretches the intervals", async () => {
        let k = 0;
        const h = harness(200, { budget: 60, outcome: (r) => ok(Number(r.tgChatId) % 5 === 0 ? 1 : 0, 1) });
        h.poller.start();
        await h.runUntil(T0 + 24 * HOUR);
        const ts = h.calls.map((c) => c.at);
        expect(ts.length).toBeGreaterThan(24 * 40);
        for (const [i, t] of ts.entries()) {
            while (ts[k]! <= t - HOUR) k++;
            expect(i - k + 1).toBeLessThanOrEqual(60);
        }
        // Будь-які два GetHistory — щонайменше 2 с; у будь-які 15 хв — не більше чверті бюджету.
        for (const g of gaps(ts)) expect(g).toBeGreaterThanOrEqual(2_000);
        let j = 0;
        for (const [i, t] of ts.entries()) {
            while (ts[j]! <= t - 15 * MIN) j++;
            expect(i - j + 1).toBeLessThanOrEqual(15);
        }
        expect(h.poller.stretch()).toBeGreaterThan(1);
    });

    it("the stretch uses the observed GetHistory per poll (pages), not 1", async () => {
        const h = harness(10, { budget: 60, random: () => 0.5, outcome: () => ok(0, 0, 3) });
        h.poller.start();
        await h.runUntil(T0 + 30 * MIN);
        // 10 чатів × 4/год × 3 запити = 120 при дозволених 48/год — розтяг 2,5.
        expect(h.poller.stretch()).toBeCloseTo(2.5, 5);
    });

    it("the first poll (backlog before the start) does not count as missed", async () => {
        let n = 0;
        const h = harness(1, { outcome: () => (n++ === 0 ? ok(40) : ok(0)) });
        h.poller.start();
        await h.runUntil(T0 + HOUR);
        expect(h.poller.state("-1001")!.polls).toBeGreaterThanOrEqual(3);
        expect(h.poller.bands().get("-1001")).toBe("push_ok");
    });

    it("a pass that did not fit the budget is retried first, once the whole pass fits", async () => {
        let first = true;
        const h = harness(3, {
            random: () => 0,
            outcome: (r) => {
                if (first && r.tgChatId === -1001n) {
                    first = false;
                    return { kind: "budget", needed: 5 };
                }
                return ok();
            },
        });
        h.poller.start();
        await h.runUntil(T0 + 10 * MIN);
        expect(h.calls.slice(0, 2).map((c) => c.key)).toEqual(["-1001", "-1001"]);
    });

    it("over budget, intervals stretch proportionally to the demand", async () => {
        const h = harness(40, { budget: 10, random: () => 0.5 });
        h.poller.start();
        await h.runUntil(T0 + MIN);
        // 40 нових чатів × 4/год = 160 при дозволених 8/год (80 % від 10) — розтяг 20.
        expect(h.poller.stretch()).toBeCloseTo(20, 5);
    });

    it("paused, removed or non-joined chats (not listed) are not polled; a chat that disappears stops being polled", async () => {
        const h = harness(2);
        h.setRows([row(1)]);
        h.poller.start();
        await h.runUntil(T0 + HOUR);
        expect(h.callsOf("-1002")).toHaveLength(0);
        expect(h.callsOf("-1001").length).toBeGreaterThan(0);
        h.setRows([]);
        const before = h.calls.length;
        await h.runUntil(T0 + 5 * HOUR);
        expect(h.calls.length).toBe(before);
    });

    it("a flood wait pauses polling until it ends", async () => {
        let flood: number | null = null;
        let first = true;
        const h = harness(3, {
            flood: () => flood,
            outcome: (_r, at) => {
                if (first) {
                    first = false;
                    flood = at + 30 * MIN;
                    return { kind: "flood", until: flood };
                }
                return ok();
            },
        });
        h.poller.start();
        await h.runUntil(T0 + 2 * HOUR);
        const ts = h.calls.map((c) => c.at);
        expect(ts[1]! - ts[0]!).toBeGreaterThanOrEqual(30 * MIN);
    });

    it("stop and pause clear the timer; resume continues", async () => {
        const h = harness(1);
        h.poller.start();
        h.poller.pause();
        expect(h.timers.size).toBe(0);
        await h.runUntil(T0 + HOUR);
        expect(h.calls).toHaveLength(0);
        h.poller.resume();
        await h.runUntil(T0 + 2 * HOUR);
        expect(h.calls.length).toBeGreaterThan(0);
        h.poller.stop();
        expect(h.timers.size).toBe(0);
        const n = h.calls.length;
        await h.runUntil(T0 + 10 * HOUR);
        expect(h.calls).toHaveLength(n);
    });
});
