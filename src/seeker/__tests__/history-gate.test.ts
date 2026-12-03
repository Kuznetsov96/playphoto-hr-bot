import { afterAll, describe, expect, it } from "vitest";
import { Redis } from "ioredis";
import { BURST_WINDOW_MS, burstOf, createHistoryGate, createMemoryStampStore, createRedisStampStore } from "../history-gate.js";
import type { StampStore } from "../history-gate.js";

const T0 = new Date("2026-12-02T10:00:00Z").getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;

function clockGate(store: StampStore, budget = 60, random = () => 0.5) {
    const c = { t: T0, slept: [] as number[] };
    const gate = createHistoryGate({ budget, now: () => c.t, store, random, sleep: async (ms) => { c.slept.push(ms); c.t += ms; } });
    const takeOne = () => gate.exclusive((take) => take());
    return { c, gate, takeOne };
}

function contract(name: string, makeStore: () => StampStore) {
    describe(`history gate (${name})`, () => {
        it("any two GetHistory are 2–6 s apart (jittered)", async () => {
            const { c, takeOne } = clockGate(makeStore(), 60, () => 0.5);
            const at: number[] = [];
            for (let i = 0; i < 4; i++) {
                expect(await takeOne()).toBe(true);
                at.push(c.t);
            }
            expect(at.slice(1).map((t, i) => t - at[i]!)).toEqual([4000, 4000, 4000]);
        });

        it("burst: at most a quarter of the budget per 15 min; the hourly budget on top", async () => {
            const { c, gate, takeOne } = clockGate(makeStore(), 60);
            expect(gate.burst).toBe(15);
            for (let i = 0; i < 15; i++) expect(await takeOne()).toBe(true);
            expect(await takeOne()).toBe(false);
            expect(await gate.free(c.t)).toBe(0);
            const free = await gate.nextFreeAt(c.t);
            expect(free).toBe(T0 + BURST_WINDOW_MS);
            // На весь прохід (5 сторінок) — коли з вікна вийдуть 5 найстаріших.
            expect(await gate.nextFreeAt(c.t, 5)).toBe(T0 + 4 * 4000 + BURST_WINDOW_MS);
            c.t = free;
            expect(await takeOne()).toBe(true);
        });

        it("the hourly budget holds across 15-min windows", async () => {
            const { c, gate, takeOne } = clockGate(makeStore(), 20);
            let taken = 0;
            for (let i = 0; i < 4; i++) {
                for (let k = 0; k < 10; k++) if (await takeOne()) taken++;
                c.t += 15 * MIN;
            }
            expect(taken).toBe(20);
            expect(await gate.used(c.t - 1)).toBeLessThanOrEqual(20);
        });
    });
}

contract("memory", createMemoryStampStore);

// Справжній Redis (CI піднімає сервіс redis): Lua атомарна, мітки переживають рестарт процесу.
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { lazyConnect: true, maxRetriesPerRequest: 1 });
const keys: string[] = [];
const redisStore = () => {
    const key = `test:seeker:history:${process.pid}:${keys.length}:${Math.random().toString(36).slice(2)}`;
    keys.push(key);
    return createRedisStampStore(redis, key);
};
afterAll(async () => {
    if (keys.length) await redis.del(...keys);
    await redis.quit();
});

contract("redis", redisStore);

describe("history gate across restarts (redis)", () => {
    it("a new process sees the stamps of the previous one", async () => {
        const key = `test:seeker:history:${process.pid}:restart:${Math.random().toString(36).slice(2)}`;
        keys.push(key);
        const a = clockGate(createRedisStampStore(redis, key), 10);
        for (let i = 0; i < 5; i++) await a.takeOne();
        const b = clockGate(createRedisStampStore(redis, key), 10);
        b.c.t = a.c.t + 10_000;
        expect(await b.gate.used(b.c.t)).toBe(5);
        expect(await b.takeOne()).toBe(false); // burst 5 на 15 хв уже використано
        b.c.t = a.c.t + HOUR;
        expect(await b.gate.used(b.c.t)).toBe(0);
    });

    it("burstOf never goes below one full pass (5 pages)", () => {
        expect(burstOf(10)).toBe(5);
        expect(burstOf(60)).toBe(15);
        expect(burstOf(120)).toBe(30);
    });
});
