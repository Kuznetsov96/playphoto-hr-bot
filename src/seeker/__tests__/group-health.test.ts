import { describe, expect, it, vi } from "vitest";

const { createGroupHealth, isGroupUnreachableError, GROUP_ALERT_EVERY_MS } = await import("../group-health.js");

class FakeRedis {
    store = new Map<string, { v: string; until: number }>();
    now = 0;
    async set(key: string, value: string, ...args: (string | number)[]) {
        const cur = this.store.get(key);
        if (cur && cur.until <= this.now) this.store.delete(key);
        if (args.includes("NX") && this.store.has(key)) return null;
        const px = args.indexOf("PX");
        this.store.set(key, { v: value, until: px >= 0 ? this.now + Number(args[px + 1]) : Infinity });
        return "OK";
    }
}

const kicked = { error_code: 403, description: "Forbidden: bot was kicked from the supergroup chat" };
const rights = { error_code: 400, description: "Bad Request: not enough rights to send text messages to the chat" };
const network = new Error("socket hang up");

function setup(adminIds = [111, 222]) {
    const redis = new FakeRedis();
    const dm = vi.fn(async (_id: number, _text: string) => ({}));
    const health = createGroupHealth({ redis, adminIds, dm });
    return { redis, dm, health };
}

describe("group unreachable", () => {
    it("classifies Bot API refusals, not network errors", () => {
        expect(isGroupUnreachableError(kicked)).toBe(true);
        expect(isGroupUnreachableError(rights)).toBe(true);
        expect(isGroupUnreachableError({ error_code: 400, description: "Bad Request: chat not found" })).toBe(true);
        expect(isGroupUnreachableError(network)).toBe(false);
        expect(isGroupUnreachableError({ error_code: 429, description: "Too Many Requests: retry after 5" })).toBe(false);
    });

    it("three refusals in a row DM every owner once", async () => {
        const s = setup();
        await s.health.failed(kicked);
        await s.health.failed(kicked);
        expect(s.dm).not.toHaveBeenCalled();
        await s.health.failed(kicked);
        expect(s.dm.mock.calls).toEqual([
            [111, "Talent Radar can't post to the group: Forbidden: bot was kicked from the supergroup chat. Check that the bot is still an admin."],
            [222, "Talent Radar can't post to the group: Forbidden: bot was kicked from the supergroup chat. Check that the bot is still an admin."],
        ]);
        await s.health.failed(kicked);
        expect(s.dm).toHaveBeenCalledTimes(2);
    });

    it("a success resets the streak; network errors neither count nor reset", async () => {
        const s = setup([1]);
        await s.health.failed(kicked);
        await s.health.failed(kicked);
        s.health.ok();
        await s.health.failed(kicked);
        await s.health.failed(network);
        await s.health.failed(kicked);
        expect(s.dm).not.toHaveBeenCalled();
        await s.health.failed(rights);
        expect(s.dm).toHaveBeenCalledTimes(1);
    });

    it("throttled to once per 6 h, also across restarts (Redis key)", async () => {
        const s = setup([1]);
        for (let i = 0; i < 3; i++) await s.health.failed(kicked);
        const restarted = createGroupHealth({ redis: s.redis, adminIds: [1], dm: s.dm });
        for (let i = 0; i < 5; i++) await restarted.failed(kicked);
        expect(s.dm).toHaveBeenCalledTimes(1);
        s.redis.now = GROUP_ALERT_EVERY_MS;
        await restarted.failed(kicked);
        expect(s.dm).toHaveBeenCalledTimes(2);
    });

    it("a failed DM never throws", async () => {
        const s = setup([1]);
        s.dm.mockRejectedValue(new Error("blocked by user"));
        for (let i = 0; i < 3; i++) await expect(s.health.failed(kicked)).resolves.toBeUndefined();
    });
});
