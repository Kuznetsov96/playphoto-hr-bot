import { describe, expect, it, vi } from "vitest";

vi.mock("../../../core/logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { noteMassEvent, formatMassEventPost } = await import("../mass-events.js");
type MassEventRedis = import("../mass-events.js").MassEventRedis;

/** Мінімальний Redis у пам'яті: sorted set + ключі з NX. */
function fakeRedis(): MassEventRedis {
    const sets = new Map<string, Map<string, number>>();
    const keys = new Set<string>();
    const zset = (key: string) => sets.get(key) ?? sets.set(key, new Map()).get(key)!;
    return {
        zadd: async (key, score, member) => void zset(key).set(member, score),
        zremrangebyscore: async (key, min, max) => {
            const lo = min === "-inf" ? -Infinity : Number(min);
            for (const [member, score] of zset(key)) if (score >= lo && score <= Number(max)) zset(key).delete(member);
        },
        zrem: async (key, ...members) => void members.forEach(m => zset(key).delete(m)),
        zrange: async key => [...zset(key).entries()].sort((a, b) => a[1] - b[1]).map(([m]) => m),
        pexpire: async () => 1,
        set: async (key, _v, _m, _ms, _f) => (keys.has(key) ? null : (keys.add(key), "OK")),
        del: async key => void keys.delete(key),
    };
}

const T0 = new Date("2026-12-16T10:00:00Z");
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

function setup(url?: string) {
    const post = vi.fn(async (_text: string) => undefined);
    return { post, deps: { redis: fakeRedis(), post, announcementsUrl: url } };
}

describe("noteMassEvent", () => {
    it("third distinct thread posts once", async () => {
        const { post, deps } = setup();
        await noteMassEvent("power_outage", "a", "Lviv", at(0), deps);
        await noteMassEvent("power_outage", "b", "Lviv", at(5), deps);
        expect(post).not.toHaveBeenCalled();
        await noteMassEvent("power_outage", "c", "Kyiv", at(10), deps);
        expect(post).toHaveBeenCalledTimes(1);
        expect(post.mock.calls[0]?.[0]).toBe("⚡ 3 photographers report power outage in 30 min (Lviv ×2, Kyiv ×1). Consider a broadcast →");
    });

    it("same thread thrice does not post", async () => {
        const { post, deps } = setup();
        for (const min of [0, 5, 10]) await noteMassEvent("air_alert", "a", "Lviv", at(min), deps);
        expect(post).not.toHaveBeenCalled();
    });

    it("second burst within 2 h is silent", async () => {
        const { post, deps } = setup();
        for (const id of ["a", "b", "c"]) await noteMassEvent("power_outage", id, "Lviv", at(0), deps);
        for (const id of ["d", "e", "f"]) await noteMassEvent("power_outage", id, "Lviv", at(60), deps);
        expect(post).toHaveBeenCalledTimes(1);
    });

    it("reports older than 30 min do not count", async () => {
        const { post, deps } = setup();
        await noteMassEvent("power_outage", "a", "Lviv", at(0), deps);
        await noteMassEvent("power_outage", "b", "Lviv", at(20), deps);
        await noteMassEvent("power_outage", "c", "Lviv", at(40), deps);
        expect(post).not.toHaveBeenCalled();
    });

    it("types are counted separately", async () => {
        const { post, deps } = setup();
        await noteMassEvent("power_outage", "a", "Lviv", at(0), deps);
        await noteMassEvent("air_alert", "b", "Lviv", at(1), deps);
        await noteMassEvent("air_alert", "c", "Lviv", at(2), deps);
        expect(post).not.toHaveBeenCalled();
    });

    it("failed post is swallowed and retried on the next report", async () => {
        const { post, deps } = setup();
        post.mockRejectedValueOnce(new Error("telegram down"));
        for (const id of ["a", "b", "c"]) await noteMassEvent("power_outage", id, "Lviv", at(0), deps);
        await noteMassEvent("power_outage", "d", "Lviv", at(1), deps);
        expect(post).toHaveBeenCalledTimes(2);
    });
});

describe("formatMassEventPost", () => {
    it("appends the announcements url and escapes cities", () => {
        expect(formatMassEventPost("air_alert", ["A<b>", "A<b>", "Kyiv"], "https://x.test/a?b=1&c=2"))
            .toBe("🚨 3 photographers report air alert in 30 min (A&lt;b&gt; ×2, Kyiv ×1). Consider a broadcast → https://x.test/a?b=1&amp;c=2");
    });
});
