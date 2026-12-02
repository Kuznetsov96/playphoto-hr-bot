import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReaderPort } from "../reader.js";

vi.mock("../../db/core.js", () => ({ default: {} }));

const { ReaderFatalError } = await import("../reader.js");
const { haltKey, RENEW_LOCK_SCRIPT, RELEASE_LOCK_SCRIPT } = await import("../runtime.js");
const { superviseSeeker, LOCK_LOST_NOTICE, CONNECTION_LOST_NOTICE } = await import("../supervisor.js");

class FakeRedis {
    store = new Map<string, string>();
    async get(key: string) { return this.store.get(key) ?? null; }
    async set(key: string, value: string, ...args: (string | number)[]) {
        if (args.includes("NX") && this.store.has(key)) return null;
        this.store.set(key, value);
        return "OK";
    }
    async del(key: string) { return this.store.delete(key) ? 1 : 0; }
    async exists(key: string) { return this.store.has(key) ? 1 : 0; }
    async eval(script: string, _n: number, key: string, holder: string) {
        if (this.store.get(key) !== holder) return 0;
        if (script === RENEW_LOCK_SCRIPT) return 1;
        if (script === RELEASE_LOCK_SCRIPT) { this.store.delete(key); return 1; }
        throw new Error("unknown script");
    }
}

function setup() {
    const redis = new FakeRedis();
    let connected = 0;
    let maxConnected = 0;
    const readers: (ReaderPort & { stop: ReturnType<typeof vi.fn> })[] = [];
    let stop!: () => void;
    const stopSignal = new Promise<void>((r) => { stop = r; });
    let fatalHook: ((e: InstanceType<typeof ReaderFatalError>) => void) | undefined;
    const deps = {
        redis,
        holder: "me",
        session: "sess",
        stopSignal,
        createReader: vi.fn(() => {
            const reader = {
                start: vi.fn(async () => {}),
                join: vi.fn(),
                leave: vi.fn(),
                checkInvite: vi.fn(),
                stop: vi.fn(async () => { connected--; }),
            } as unknown as ReaderPort & { stop: ReturnType<typeof vi.fn> };
            readers.push(reader);
            return reader;
        }),
        startReader: vi.fn(async (_reader: ReaderPort, hooks: { onFatal: (e: InstanceType<typeof ReaderFatalError>) => void }) => {
            connected++;
            maxConnected = Math.max(maxConnected, connected);
            fatalHook = hooks.onFatal;
        }),
        actionsPass: vi.fn(async () => {}),
        purge: vi.fn(async () => {}),
        notifyGroup: vi.fn(async (_text: string) => {}),
    };
    return {
        redis, deps, readers, stop,
        fatal: (code: string) => fatalHook!(new ReaderFatalError(code)),
        connected: () => connected,
        maxConnected: () => maxConnected,
    };
}

describe("superviseSeeker", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it("does not connect without the lock", async () => {
        const s = setup();
        s.redis.store.set("seeker:lock", "other");
        const run = superviseSeeker(s.deps);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(s.deps.createReader).not.toHaveBeenCalled();
        s.redis.store.delete("seeker:lock");
        await vi.advanceTimersByTimeAsync(15_000);
        expect(s.deps.createReader).toHaveBeenCalledTimes(1);
        s.stop();
        await expect(run).resolves.toBe("stopped");
    });

    it("on a lost lock stops the reader, tells the group once, and comes back after a minute", async () => {
        const s = setup();
        const run = superviseSeeker(s.deps);
        await vi.advanceTimersByTimeAsync(1);
        expect(s.connected()).toBe(1);

        s.redis.store.set("seeker:lock", "other"); // замок перехопили
        await vi.advanceTimersByTimeAsync(20_000);
        expect(s.readers[0]!.stop).toHaveBeenCalled();
        expect(s.connected()).toBe(0);
        expect(s.deps.notifyGroup).toHaveBeenCalledWith(LOCK_LOST_NOTICE);
        expect(LOCK_LOST_NOTICE).toBe("Читач зупинився: втрачено блокування, пробую знову");

        s.redis.store.delete("seeker:lock");
        await vi.advanceTimersByTimeAsync(59_000);
        expect(s.deps.createReader).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(s.deps.createReader).toHaveBeenCalledTimes(2);
        expect(s.connected()).toBe(1);

        // Друга втрата — повідомлення не повторюється.
        s.redis.store.set("seeker:lock", "other");
        await vi.advanceTimersByTimeAsync(20_000);
        expect(s.deps.notifyGroup).toHaveBeenCalledTimes(1);
        expect(s.maxConnected()).toBe(1);

        s.stop();
        await expect(run).resolves.toBe("stopped");
    });

    it("a Redis error on renewal also stops the reader at once", async () => {
        const s = setup();
        const run = superviseSeeker(s.deps);
        await vi.advanceTimersByTimeAsync(1);
        s.redis.eval = async () => { throw new Error("ECONNRESET"); };
        await vi.advanceTimersByTimeAsync(20_000);
        expect(s.readers[0]!.stop).toHaveBeenCalled();
        s.stop();
        await run;
    });

    it("a fatal session error halts: key without TTL, one group message, no reconnect", async () => {
        const s = setup();
        const run = superviseSeeker(s.deps);
        await vi.advanceTimersByTimeAsync(1);
        s.fatal("AUTH_KEY_BROKEN");
        await expect(run).resolves.toBe("halted");
        expect(s.readers[0]!.stop).toHaveBeenCalled();
        expect(s.redis.store.has(haltKey("sess"))).toBe(true);
        expect(s.redis.store.has("seeker:lock")).toBe(false);
        expect(s.deps.notifyGroup).toHaveBeenCalledWith("Читач відключився, пошук зупинено. Причина: AUTH_KEY_BROKEN");

        // Перезапуск із тією самою сесією: тиша, без підключення і без повторного повідомлення.
        const again = setup();
        again.redis.store = s.redis.store;
        await expect(superviseSeeker(again.deps)).resolves.toBe("halted");
        expect(again.deps.createReader).not.toHaveBeenCalled();
        expect(again.deps.notifyGroup).not.toHaveBeenCalled();
    });

    it("a fatal error thrown from a chat actions pass halts too", async () => {
        const s = setup();
        s.deps.actionsPass.mockRejectedValueOnce(new ReaderFatalError("SESSION_REVOKED"));
        const run = superviseSeeker(s.deps);
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(run).resolves.toBe("halted");
    });

    it("runs chat actions every 5 s and purge at start; SIGTERM releases the lock", async () => {
        const s = setup();
        const run = superviseSeeker(s.deps);
        await vi.advanceTimersByTimeAsync(15_001);
        expect(s.deps.actionsPass).toHaveBeenCalledTimes(3);
        expect(s.deps.purge).toHaveBeenCalledTimes(1);
        s.stop();
        await expect(run).resolves.toBe("stopped");
        expect(s.readers[0]!.stop).toHaveBeenCalled();
        expect(s.redis.store.has("seeker:lock")).toBe(false);
    });
});

describe("superviseSeeker start failure", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it("a non-fatal start failure retries after a minute without the lock notice", async () => {
        const s = setup();
        s.deps.startReader.mockRejectedValueOnce(new Error("ETIMEDOUT"));
        const run = superviseSeeker(s.deps);
        await vi.advanceTimersByTimeAsync(1);
        expect(s.readers[0]!.stop).toHaveBeenCalled();
        expect(s.redis.store.has("seeker:lock")).toBe(false);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(s.deps.createReader).toHaveBeenCalledTimes(2);
        expect(s.deps.notifyGroup).not.toHaveBeenCalled();
        s.stop();
        await run;
    });
});

describe("superviseSeeker reconnect without halting", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it("failed health checks do not halt: reader rebuilt after a doubling pause, notice once", async () => {
        const s = setup();
        const run = superviseSeeker(s.deps);
        await vi.advanceTimersByTimeAsync(1);
        s.fatal("HEALTH_CHECK_FAILED");
        await vi.advanceTimersByTimeAsync(1);
        expect(s.readers[0]!.stop).toHaveBeenCalled();
        expect(s.redis.store.has(haltKey("sess"))).toBe(false);
        expect(s.redis.store.has("seeker:lock")).toBe(false);
        expect(s.deps.notifyGroup).toHaveBeenCalledWith(CONNECTION_LOST_NOTICE);
        expect(CONNECTION_LOST_NOTICE).toBe("Читач втратив зв'язок, пробую перепідключитись");

        await vi.advanceTimersByTimeAsync(59_000);
        expect(s.deps.createReader).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(s.deps.createReader).toHaveBeenCalledTimes(2);

        // Друга поспіль невдача — пауза вдвічі довша, повідомлення не повторюється.
        s.fatal("HEALTH_CHECK_FAILED");
        await vi.advanceTimersByTimeAsync(119_000);
        expect(s.deps.createReader).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(s.deps.createReader).toHaveBeenCalledTimes(3);
        expect(s.deps.notifyGroup).toHaveBeenCalledTimes(1);
        expect(s.maxConnected()).toBe(1);

        s.stop();
        await expect(run).resolves.toBe("stopped");
    });

    it("the pause stops growing at 15 minutes and resets after a healthy session", async () => {
        const s = setup();
        const run = superviseSeeker(s.deps);
        const pauses: number[] = [];
        for (let i = 0; i < 6; i++) {
            await vi.advanceTimersByTimeAsync(1);
            const before = s.deps.createReader.mock.calls.length;
            s.fatal("HEALTH_CHECK_FAILED");
            let waited = 0;
            while (s.deps.createReader.mock.calls.length === before) {
                await vi.advanceTimersByTimeAsync(10_000);
                waited += 10_000;
            }
            pauses.push(waited);
        }
        expect(pauses).toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);

        // Сесія прожила годину — пауза знову з хвилини.
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        const before = s.deps.createReader.mock.calls.length;
        s.fatal("HEALTH_CHECK_FAILED");
        await vi.advanceTimersByTimeAsync(60_000);
        expect(s.deps.createReader.mock.calls.length).toBe(before + 1);
        s.stop();
        await run;
    });

    it("a Redis error at the halt check or lock pauses and retries instead of crashing", async () => {
        const s = setup();
        const exists = s.redis.exists.bind(s.redis);
        let fail = 2;
        s.redis.exists = async (key: string) => {
            if (fail-- > 0) throw new Error("ECONNREFUSED");
            return exists(key);
        };
        const run = superviseSeeker(s.deps);
        await vi.advanceTimersByTimeAsync(1);
        expect(s.deps.createReader).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(s.deps.createReader).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(s.deps.createReader).toHaveBeenCalledTimes(1);

        s.stop();
        await expect(run).resolves.toBe("stopped");
    });

    it("a Redis error while acquiring the lock also retries", async () => {
        const s = setup();
        const set = s.redis.set.bind(s.redis);
        let fail = 1;
        s.redis.set = async (key: string, value: string, ...args: (string | number)[]) => {
            if (key === "seeker:lock" && fail-- > 0) throw new Error("ECONNRESET");
            return set(key, value, ...args);
        };
        const run = superviseSeeker(s.deps);
        await vi.advanceTimersByTimeAsync(60_001);
        expect(s.deps.createReader).toHaveBeenCalledTimes(1);
        s.stop();
        await expect(run).resolves.toBe("stopped");
    });
});
