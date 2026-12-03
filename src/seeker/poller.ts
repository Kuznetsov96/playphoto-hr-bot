import type { SeekerChat } from "@prisma/client";
import logger from "../core/logger.js";
import type { Random } from "./join-window.js";
import type { HistoryGate } from "./history-gate.js";
import type { PollOutcome } from "./runtime.js";

/**
 * Опитування читаних чатів (messages.GetHistory від курсора): Telegram може не штовхати оновлення великих супергруп
 * клієнту, який їх не відкриває. Частота — за поведінкою чату:
 * - new: щойно під наглядом, перші NEW_POLLS опитувань — часто (10–20 хв);
 * - frequent: опитування знаходять пропущене живим потоком — 10–20 хв;
 * - push_ok: живий потік доносить усе (останні опитування нічого не знайшли) — запасне опитування раз на 2–3 год.
 * Жвавіші чати в межах своєї смуги — ближче до нижньої межі.
 * Один планувальник: найпростроченіший чат за слот, пауза 2–6 с між опитуваннями, один запит у польоті (gate),
 * не більше gate.budget GetHistory за ковзну годину. Попит понад бюджет — інтервали розтягуються пропорційно.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;

export type PollBand = "new" | "frequent" | "push_ok";

export const POLL_FREQUENT_MIN_MS = 10 * MIN;
export const POLL_FREQUENT_MAX_MS = 20 * MIN;
export const POLL_SLOW_MIN_MS = 2 * HOUR;
export const POLL_SLOW_MAX_MS = 3 * HOUR;
export const POLL_GAP_MIN_MS = 2_000;
export const POLL_GAP_MAX_MS = 6_000;
/** Скільки опитувань чат лишається «новим». */
export const NEW_POLLS = 3;
/** Скільки останніх опитувань дивимось, чи щось пропущено. */
const MISSED_WINDOW = 3;
/** Частина бюджету на планові опитування; решта — догортка сторінок і догін після обривів. */
export const POLL_BUDGET_SHARE = 0.8;
/** Від стількох повідомлень на годину чат вважається жвавим (інтервал — біля нижньої межі смуги). */
const BUSY_PER_HOUR = 30;
const RETRY_MS = MIN;

interface ChatState {
    band: PollBand;
    polls: number;
    recentMissed: number[];
    lastLiveAt: number | null;
    liveTimes: number[];
    lastPollAt: number | null;
    /** Повідомлень на годину за останнім опитуванням (знайдене / час від попереднього). */
    polledRate: number;
    nextDueAt: number;
}

export interface PollerOpts {
    gate: HistoryGate;
    now: () => number;
    random: Random;
    schedule: (fn: () => void, ms: number) => unknown;
    cancel: (handle: unknown) => void;
    /** Чати, які опитуємо: JOINED, увімкнені, місто активне, tgChatId є. */
    listChats: () => Promise<SeekerChat[]>;
    poll: (row: SeekerChat) => Promise<PollOutcome>;
    /** Спільний із вступами FLOOD_WAIT (мс) або null. */
    floodUntil: () => Promise<number | null>;
}

export interface Poller {
    start(): void;
    stop(): void;
    /** Обрив зв'язку: опитування стоять до resume. */
    pause(): void;
    resume(): void;
    /** Живе (push) повідомлення з чату. */
    noteLive(tgChatId: bigint, atMs: number): void;
    /** Смуга кожного чату під наглядом (ключ — tgChatId рядком). */
    bands(): Map<string, PollBand>;
    /** Для тестів і журналу. */
    state(key: string): Readonly<ChatState> | undefined;
    stretch(): number;
}

const between = (random: Random, lo: number, hi: number) => lo + random() * (hi - lo);

export function createPoller(o: PollerOpts): Poller {
    const chats = new Map<string, ChatState>();
    let handle: unknown = null;
    let running = false;
    let stopped = false;
    let paused = false;
    let factor = 1;
    let lastOverBudgetLog = -Infinity;
    /** Чат, якому не вистачило межі запитів: опитуємо першим, коли місце звільниться. */
    let retryFirst: string | null = null;
    /** Скільки GetHistory в середньому на опитування (сторінки): для оцінки попиту. */
    let totalPolls = 0;
    let totalRequests = 0;

    const arm = (ms: number) => {
        if (stopped || paused) return;
        if (handle !== null) o.cancel(handle);
        handle = o.schedule(() => {
            handle = null;
            void tick();
        }, Math.max(0, Math.ceil(ms)));
    };

    function rateOf(s: ChatState, at: number): number {
        s.liveTimes = s.liveTimes.filter((t) => t > at - HOUR);
        return Math.max(s.liveTimes.length, s.polledRate);
    }

    /** Інтервал до наступного опитування: смуга, жвавість, розтяг понад бюджет. */
    function interval(s: ChatState, at: number): number {
        const [lo, hi] = s.band === "push_ok" ? [POLL_SLOW_MIN_MS, POLL_SLOW_MAX_MS] : [POLL_FREQUENT_MIN_MS, POLL_FREQUENT_MAX_MS];
        const busyness = Math.min(1, rateOf(s, at) / BUSY_PER_HOUR);
        return (lo + (hi - lo) * o.random() * (1 - 0.5 * busyness)) * factor;
    }

    function bandOf(s: ChatState): PollBand {
        if (s.polls < NEW_POLLS) return "new";
        return s.recentMissed.some((m) => m > 0) ? "frequent" : "push_ok";
    }

    /** Очікувана кількість опитувань на годину за смугами; понад частку бюджету — розтяг. */
    function updateStretch(at: number): void {
        let demand = 0;
        for (const s of chats.values()) {
            demand += HOUR / (s.band === "push_ok" ? (POLL_SLOW_MIN_MS + POLL_SLOW_MAX_MS) / 2 : (POLL_FREQUENT_MIN_MS + POLL_FREQUENT_MAX_MS) / 2);
        }
        demand *= totalPolls > 0 ? Math.max(1, totalRequests / totalPolls) : 1;
        const allowed = o.gate.budget * POLL_BUDGET_SHARE;
        factor = Math.max(1, demand / allowed);
        if (factor > 1 && at - lastOverBudgetLog >= HOUR) {
            lastOverBudgetLog = at;
            logger.warn(
                { event: "seeker.poll.over_budget", chats: chats.size, demandPerHour: Math.round(demand), budget: o.gate.budget, stretch: Number(factor.toFixed(2)) },
                "seeker polling demand is over the hourly budget, intervals stretched",
            );
        }
    }

    async function sync(at: number): Promise<SeekerChat[]> {
        const rows = (await o.listChats()).filter((r) => r.tgChatId !== null);
        const keys = new Set(rows.map((r) => String(r.tgChatId)));
        for (const key of [...chats.keys()]) if (!keys.has(key)) chats.delete(key);
        for (const key of keys) {
            if (chats.has(key)) continue;
            // Новий — перше опитування в межах найближчих 10 хв (з розтягом), щоб старт не був сплеском.
            chats.set(key, {
                band: "new", polls: 0, recentMissed: [], lastLiveAt: null, liveTimes: [], lastPollAt: null, polledRate: 0,
                nextDueAt: at + o.random() * POLL_FREQUENT_MIN_MS * factor,
            });
        }
        updateStretch(at);
        return rows;
    }

    async function tick(): Promise<void> {
        if (stopped || paused || running) return;
        running = true;
        let next = RETRY_MS;
        try {
            next = await step();
        } catch (err) {
            logger.warn({ event: "seeker.poll.tick_failed", error: err instanceof Error ? err.message : String(err) }, "seeker poll tick failed");
        } finally {
            running = false;
        }
        arm(next);
    }

    /** Один слот. Повертає, через скільки наступний. */
    async function step(): Promise<number> {
        const at = o.now();
        const flood = await o.floodUntil();
        if (flood !== null && at < flood) return flood - at + between(o.random, POLL_GAP_MIN_MS, POLL_GAP_MAX_MS);
        const rows = await sync(at);
        if (rows.length === 0) return POLL_FREQUENT_MIN_MS;
        let pick: { row: SeekerChat; s: ChatState } | null = null;
        let earliest = Infinity;
        const retry = retryFirst === null ? undefined : rows.find((r) => String(r.tgChatId) === retryFirst);
        if (!retry) retryFirst = null;
        for (const row of retry ? [retry] : rows) {
            const s = chats.get(String(row.tgChatId))!;
            earliest = Math.min(earliest, s.nextDueAt);
            if (s.nextDueAt <= at && (!pick || s.nextDueAt < pick.s.nextDueAt)) pick = { row, s };
        }
        if (!pick) return earliest - at;
        if ((await o.gate.free(at)) < 1) return (await o.gate.nextFreeAt(at)) - at + between(o.random, POLL_GAP_MIN_MS, POLL_GAP_MAX_MS);
        if (stopped || paused) return RETRY_MS;
        const res = await o.poll(pick.row);
        const done = o.now();
        const s = pick.s;
        const gap = between(o.random, POLL_GAP_MIN_MS, POLL_GAP_MAX_MS);
        switch (res.kind) {
            case "ok": {
                retryFirst = null;
                const since = s.lastPollAt === null ? null : done - s.lastPollAt;
                // Перше опитування сесії — накопичене до старту, не ознака того, що живий потік губить повідомлення.
                if (s.polls > 0) s.recentMissed = [...s.recentMissed, res.missed].slice(-MISSED_WINDOW);
                s.polls++;
                s.lastPollAt = done;
                totalPolls++;
                totalRequests += res.requests;
                if (since !== null && since > 0) s.polledRate = (res.fetched * HOUR) / since;
                s.band = bandOf(s);
                s.nextDueAt = done + interval(s, done);
                return gap;
            }
            case "budget":
                // Прохід не влізов у межу — той самий чат першим, коли звільниться місце на весь прохід.
                retryFirst = String(pick.row.tgChatId);
                return (await o.gate.nextFreeAt(done, res.needed)) - done + gap;
            case "busy":
                // Чат саме читає догін — трохи згодом.
                s.nextDueAt = done + between(o.random, MIN, 2 * MIN);
                return gap;
            case "flood":
                return Math.max(gap, res.until - done + gap);
            case "removed":
            case "failed":
                retryFirst = null;
                s.nextDueAt = done + between(o.random, POLL_FREQUENT_MIN_MS, POLL_FREQUENT_MAX_MS) * factor;
                return gap;
        }
    }

    return {
        start() {
            if (stopped) return;
            arm(between(o.random, POLL_GAP_MIN_MS, POLL_GAP_MAX_MS));
        },
        stop() {
            stopped = true;
            if (handle !== null) o.cancel(handle);
            handle = null;
        },
        pause() {
            paused = true;
            if (handle !== null) o.cancel(handle);
            handle = null;
        },
        resume() {
            if (stopped || !paused) return;
            paused = false;
            if (!running) arm(between(o.random, POLL_GAP_MIN_MS, POLL_GAP_MAX_MS));
        },
        noteLive(tgChatId, atMs) {
            const s = chats.get(String(tgChatId));
            if (!s) return;
            s.lastLiveAt = atMs;
            s.liveTimes.push(atMs);
            if (s.liveTimes.length > 500) s.liveTimes = s.liveTimes.filter((t) => t > atMs - HOUR);
        },
        bands() {
            return new Map([...chats].map(([k, s]) => [k, s.band]));
        },
        state: (key) => chats.get(key),
        stretch: () => factor,
    };
}
