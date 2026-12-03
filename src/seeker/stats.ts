import type { Verdict } from "./classifier.js";

/**
 * Лічильники читача за годину — лише в пам'яті, по id чату (без назв, текстів, авторів). Після flush — з нуля.
 * Мета — бачити, чи повідомлення взагалі доходять: живим потоком чи лише опитуванням.
 */

export interface ChatCounters {
    /** Живі (push) повідомлення з читаного чату. */
    live: number;
    /** Повідомлення з історії: догін після обриву і опитування. */
    fromCatchUp: number;
    fromPoll: number;
    /** Пройшли фільтр слів. */
    keyword: number;
    seeker: number;
    notSeeker: number;
    otherCity: number;
    unchecked: number;
    notified: number;
    /** Опитування (GetHistory-проходи) і скільки нового вони знайшли, чого живий потік не приніс. */
    polls: number;
    missed: number;
}

export type StatsSource = "live" | "catch_up" | "poll";

export interface PipelineStats {
    keywordPassed(tgChatId: bigint): void;
    verdict(tgChatId: bigint, kind: Verdict["kind"]): void;
    notified(tgChatId: bigint): void;
}

export interface SeekerStats extends PipelineStats {
    message(tgChatId: bigint, source: StatsSource): void;
    poll(tgChatId: bigint, missed: number): void;
    /** Знімок і обнулення. extra — поточні курсори й смуги опитування (не лічильники, не обнуляються). */
    flush(extra?: { cursors?: Map<string, number>; bands?: Map<string, string> }): StatsSnapshot;
}

export interface StatsSnapshot {
    chats: Record<string, ChatCounters & { lastSeenMessageId: number | null; band: string | null }>;
    totals: ChatCounters;
}

const zero = (): ChatCounters => ({
    live: 0, fromCatchUp: 0, fromPoll: 0, keyword: 0, seeker: 0, notSeeker: 0, otherCity: 0, unchecked: 0, notified: 0, polls: 0, missed: 0,
});

const VERDICT_FIELD: Record<Verdict["kind"], keyof ChatCounters> = {
    seeker: "seeker",
    not_seeker: "notSeeker",
    other_city: "otherCity",
    unchecked: "unchecked",
};

const SOURCE_FIELD: Record<StatsSource, keyof ChatCounters> = { live: "live", catch_up: "fromCatchUp", poll: "fromPoll" };

export function createSeekerStats(): SeekerStats {
    let byChat = new Map<string, ChatCounters>();
    const inc = (tgChatId: bigint, field: keyof ChatCounters, n = 1) => {
        const key = String(tgChatId);
        let c = byChat.get(key);
        if (!c) {
            c = zero();
            byChat.set(key, c);
        }
        c[field] += n;
    };
    return {
        message: (tg, source) => inc(tg, SOURCE_FIELD[source]),
        keywordPassed: (tg) => inc(tg, "keyword"),
        verdict: (tg, kind) => inc(tg, VERDICT_FIELD[kind]),
        notified: (tg) => inc(tg, "notified"),
        poll(tg, missed) {
            inc(tg, "polls");
            if (missed > 0) inc(tg, "missed", missed);
        },
        flush(extra = {}) {
            const keys = new Set([...byChat.keys(), ...(extra.cursors?.keys() ?? []), ...(extra.bands?.keys() ?? [])]);
            const totals = zero();
            const chats: StatsSnapshot["chats"] = {};
            for (const key of [...keys].sort()) {
                const c = byChat.get(key) ?? zero();
                for (const f of Object.keys(totals) as (keyof ChatCounters)[]) totals[f] += c[f];
                chats[key] = { ...c, lastSeenMessageId: extra.cursors?.get(key) ?? null, band: extra.bands?.get(key) ?? null };
            }
            byChat = new Map();
            return { chats, totals };
        },
    };
}

export const STATS_INTERVAL_MS = 60 * 60_000;
const STATS_JITTER_MS = 2 * 60_000;

/** Раз на годину (± 2 хв) викликає log; повертає зупинку. */
export function scheduleStats(log: () => void, o: { random?: () => number; setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (h: unknown) => void } = {}): () => void {
    const random = o.random ?? Math.random;
    const setTimer = o.setTimer ?? ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return t;
    });
    const clearTimer = o.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
    let stopped = false;
    let handle: unknown = null;
    const arm = () => {
        handle = setTimer(() => {
            if (stopped) return;
            try {
                log();
            } finally {
                arm();
            }
        }, Math.round(STATS_INTERVAL_MS - STATS_JITTER_MS + random() * 2 * STATS_JITTER_MS));
    };
    arm();
    return () => {
        stopped = true;
        if (handle !== null) clearTimer(handle);
    };
}
