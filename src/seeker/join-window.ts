/**
 * Людський темп вступів: випадкова пауза 4–15 хв між вступами, лише 09:00–22:00 за Києвом,
 * поза вікном — початок наступного вікна плюс випадкові 0–30 хв. Чисті функції, час — епоха в мс.
 */

const MIN = 60_000;
const DAY_MS = 86_400_000;

export const JOIN_GAP_MIN_MS = 4 * MIN;
export const JOIN_GAP_MAX_MS = 15 * MIN;
/** Середня пауза — для оцінки «приблизно о HH:MM» у черзі. */
export const JOIN_GAP_MEAN_MS = (JOIN_GAP_MIN_MS + JOIN_GAP_MAX_MS) / 2;
export const JOIN_WINDOW_START_HOUR = 9;
export const JOIN_WINDOW_END_HOUR = 22;
export const WINDOW_JITTER_MAX_MS = 30 * MIN;

/** Перевірки членства для заявок і читаних чатів: випадково 4–9 хв на рядок / між перевірками. */
export const CHECK_GAP_MIN_MS = 4 * MIN;
export const CHECK_GAP_MAX_MS = 9 * MIN;

export type Random = () => number;

const between = (random: Random, lo: number, hi: number) => lo + Math.min(Math.max(random(), 0), 1) * (hi - lo);

export const randomJoinGapMs = (random: Random) => Math.round(between(random, JOIN_GAP_MIN_MS, JOIN_GAP_MAX_MS));
export const randomWindowJitterMs = (random: Random) => Math.round(between(random, 0, WINDOW_JITTER_MAX_MS));
export const randomCheckGapMs = (random: Random) => Math.round(between(random, CHECK_GAP_MIN_MS, CHECK_GAP_MAX_MS));

const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Kyiv",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
});

/** Настінний час Києва для моменту ms (Intl знає літній час — без ручних зсувів). */
export function kyivWall(ms: number): { y: number; mo: number; d: number; h: number; mi: number } {
    const p = fmt.formatToParts(new Date(ms));
    const get = (t: string) => Number(p.find((x) => x.type === t)!.value);
    const h = get("hour");
    return { y: get("year"), mo: get("month"), d: get("day"), h: h === 24 ? 0 : h, mi: get("minute") };
}

/** Зсув Києва від UTC у момент ms (мс). */
function kyivOffsetMs(ms: number): number {
    const p = fmt.formatToParts(new Date(ms));
    const get = (t: string) => Number(p.find((x) => x.type === t)!.value);
    const h = get("hour") === 24 ? 0 : get("hour");
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), h, get("minute"), get("second"));
    return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Момент UTC для настінного часу Києва (09:00 ніколи не потрапляє на перехід 03:00/04:00). */
export function kyivWallToUtc(y: number, mo: number, d: number, h: number, mi = 0): number {
    const guess = Date.UTC(y, mo - 1, d, h, mi);
    let t = guess - kyivOffsetMs(guess);
    t = guess - kyivOffsetMs(t);
    return t;
}

export function inJoinWindow(ms: number): boolean {
    const { h } = kyivWall(ms);
    return h >= JOIN_WINDOW_START_HOUR && h < JOIN_WINDOW_END_HOUR;
}

/** Найближчий початок вікна (09:00 Києва) не раніше ms; якщо ms уже у вікні — сам ms. */
export function nextWindowStart(ms: number): number {
    if (inJoinWindow(ms)) return ms;
    const w = kyivWall(ms);
    if (w.h < JOIN_WINDOW_START_HOUR) return kyivWallToUtc(w.y, w.mo, w.d, JOIN_WINDOW_START_HOUR);
    const next = new Date(Date.UTC(w.y, w.mo - 1, w.d + 1));
    return kyivWallToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), JOIN_WINDOW_START_HOUR);
}

/**
 * Коли кожен рядок черги (за порядком) зможе вступити: не раніше notBefore (наступний дозволений вступ, FLOOD_WAIT,
 * пауза обмеження), далі через середню паузу, лише у вікні (початок + середній зсув 15 хв) і з вільним місцем
 * у ковзній добі (N-й рядок займає N-те звільнене місце). Оцінка «приблизно».
 */
export function estimateJoinTimes(o: { count: number; recent: number[]; notBefore: number | null; nowMs: number; max: number }): number[] {
    const times = [...o.recent].sort((a, b) => a - b);
    const out: number[] = [];
    let prev: number | null = null;
    for (let i = 0; i < o.count; i++) {
        let t = Math.max(o.nowMs, o.notBefore ?? 0, prev === null ? 0 : prev + JOIN_GAP_MEAN_MS);
        for (let guard = 0; guard < 100; guard++) {
            const before = t;
            if (!inJoinWindow(t)) t = nextWindowStart(t) + WINDOW_JITTER_MAX_MS / 2;
            const window = times.filter((s) => s > t - DAY_MS);
            if (window.length >= o.max) t = Math.max(t, window[window.length - o.max]! + DAY_MS);
            if (t === before) break;
        }
        out.push(t);
        times.push(t);
        prev = t;
    }
    return out;
}
