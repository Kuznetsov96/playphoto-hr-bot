/**
 * Спільна межа messages.GetHistory (догін після обриву і опитування чатів).
 * - один запит у польоті (exclusive — увесь прохід чату зі сторінками тримає межу);
 * - між будь-якими двома запитами — випадкові 2–6 с;
 * - не більше budget за ковзну годину і burst за ковзні 15 хв.
 * Мітки запитів — у Redis (ZSET seeker:history): рестарти й перепідключення не обнуляють годину.
 */

const HOUR_MS = 60 * 60_000;
export const BURST_WINDOW_MS = 15 * 60_000;
export const HISTORY_GAP_MIN_MS = 2_000;
export const HISTORY_GAP_MAX_MS = 6_000;
/** Найбільше сторінок одного чату за прохід (500 повідомлень по 100): burst не менший, щоб прохід міг завершитися. */
export const MAX_PAGES_PER_RUN = 5;
export const HISTORY_KEY = "seeker:history";

export type TakeResult = { kind: "taken" } | { kind: "budget" } | { kind: "wait"; ms: number };

export interface StampStore {
    /** Атомарно: прибрати старші за годину; понад budget/burst — budget; ближче за gapMs до останнього — wait; інакше записати now. */
    take(nowMs: number, budget: number, burst: number, gapMs: number): Promise<TakeResult>;
    /** Мітки за останню годину, від старших до новіших. */
    list(nowMs: number): Promise<number[]>;
}

export function createMemoryStampStore(): StampStore {
    let stamps: number[] = [];
    const prune = (nowMs: number) => {
        stamps = stamps.filter((s) => s > nowMs - HOUR_MS);
    };
    return {
        async take(nowMs, budget, burst, gapMs) {
            prune(nowMs);
            if (stamps.length >= budget || stamps.filter((s) => s > nowMs - BURST_WINDOW_MS).length >= burst) return { kind: "budget" };
            const last = stamps.at(-1);
            if (last !== undefined && nowMs - last < gapMs) return { kind: "wait", ms: Math.ceil(last + gapMs - nowMs) };
            stamps.push(nowMs);
            return { kind: "taken" };
        },
        async list(nowMs) {
            prune(nowMs);
            return [...stamps];
        },
    };
}

// Lua (сталий текст): KEYS[1] — ZSET; ARGV: now, межа «старше години» (включно), межа вікна 15 хв ("(" + число),
// budget, burst, gapMs, member, ttl.
export const TAKE_HISTORY_SCRIPT = `
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", ARGV[2])
if redis.call("ZCARD", KEYS[1]) >= tonumber(ARGV[4]) then return {0, 0} end
if redis.call("ZCOUNT", KEYS[1], ARGV[3], "+inf") >= tonumber(ARGV[5]) then return {0, 0} end
local last = redis.call("ZRANGE", KEYS[1], -1, -1, "WITHSCORES")
if last[2] then
  local wait = tonumber(last[2]) + tonumber(ARGV[6]) - tonumber(ARGV[1])
  if wait > 0 then return {-1, math.ceil(wait)} end
end
redis.call("ZADD", KEYS[1], ARGV[1], ARGV[7])
redis.call("PEXPIRE", KEYS[1], ARGV[8])
return {1, 0}`;

export const LIST_HISTORY_SCRIPT = `
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", ARGV[1])
return redis.call("ZRANGE", KEYS[1], 0, -1, "WITHSCORES")`;

export function createRedisStampStore(
    redis: { eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> },
    key = HISTORY_KEY,
    random: () => number = Math.random,
): StampStore {
    return {
        async take(nowMs, budget, burst, gapMs) {
            const member = `${nowMs}:${Math.floor(random() * 1e9)}`;
            const res = (await redis.eval(
                TAKE_HISTORY_SCRIPT, 1, key,
                String(nowMs), String(nowMs - HOUR_MS), `(${nowMs - BURST_WINDOW_MS}`, budget, burst, Math.round(gapMs), member, HOUR_MS + 60_000,
            )) as [number, number];
            const code = Number(res[0]);
            if (code === 1) return { kind: "taken" };
            if (code === -1) return { kind: "wait", ms: Number(res[1]) };
            return { kind: "budget" };
        },
        async list(nowMs) {
            const flat = (await redis.eval(LIST_HISTORY_SCRIPT, 1, key, String(nowMs - HOUR_MS))) as string[];
            const out: number[] = [];
            for (let i = 1; i < flat.length; i += 2) out.push(Number(flat[i]));
            return out.sort((a, b) => a - b);
        },
    };
}

export interface HistoryGate {
    readonly budget: number;
    readonly burst: number;
    /** Скільки запитів можна зараз (менше з годинного й 15-хвилинного залишку). */
    free(nowMs: number): Promise<number>;
    /** Коли можна буде n запитів поспіль (nowMs, якщо вже). */
    nextFreeAt(nowMs: number, n?: number): Promise<number>;
    used(nowMs: number): Promise<number>;
    /** Один прохід у польоті: fn отримує take() — дочекатися паузи 2–6 с і взяти місце (false — межа вичерпана). */
    exclusive<T>(fn: (take: () => Promise<boolean>) => Promise<T>): Promise<T>;
}

/** burst = чверть годинного бюджету, але не менше сторінок одного проходу. */
export function burstOf(budget: number): number {
    return Math.max(MAX_PAGES_PER_RUN, Math.ceil(budget / 4));
}

export function createHistoryGate(o: {
    budget: number;
    now: () => number;
    store?: StampStore;
    random?: () => number;
    sleep?: (ms: number) => Promise<void>;
}): HistoryGate {
    const store = o.store ?? createMemoryStampStore();
    const random = o.random ?? Math.random;
    const sleep = o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const budget = o.budget;
    const burst = burstOf(budget);
    let chain: Promise<unknown> = Promise.resolve();

    async function take(): Promise<boolean> {
        const gap = Math.round(HISTORY_GAP_MIN_MS + random() * (HISTORY_GAP_MAX_MS - HISTORY_GAP_MIN_MS));
        for (let i = 0; i < 10; i++) {
            const r = await store.take(o.now(), budget, burst, gap);
            if (r.kind === "taken") return true;
            if (r.kind === "budget") return false;
            await sleep(Math.max(1, Math.ceil(r.ms)));
        }
        return false;
    }

    return {
        budget,
        burst,
        async free(nowMs) {
            const s = await store.list(nowMs);
            return Math.max(0, Math.min(budget - s.length, burst - s.filter((x) => x > nowMs - BURST_WINDOW_MS).length));
        },
        async nextFreeAt(nowMs, n = 1) {
            const need = Math.min(n, budget, burst);
            const s = await store.list(nowMs);
            let at = nowMs;
            // Мітка виходить з вікна, коли now >= мітка + вікно.
            const k = s.length - (budget - need);
            if (k > 0) at = Math.max(at, s[k - 1]! + HOUR_MS);
            const recent = s.filter((x) => x > nowMs - BURST_WINDOW_MS);
            const k2 = recent.length - (burst - need);
            if (k2 > 0) at = Math.max(at, recent[k2 - 1]! + BURST_WINDOW_MS);
            return at;
        },
        async used(nowMs) {
            return (await store.list(nowMs)).length;
        },
        exclusive(fn) {
            const run = chain.then(() => fn(take));
            chain = run.catch(() => {});
            return run;
        },
    };
}
