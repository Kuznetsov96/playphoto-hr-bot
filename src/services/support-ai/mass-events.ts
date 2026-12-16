import type { Api } from "grammy";
import { SUPPORT_AI, TEAM_CHATS } from "../../config.js";
import logger from "../../core/logger.js";
import { escapeHtml } from "../../handlers/admin/utils.js";

/** Масові події (spec 2026-12-16 «Масові події»): одна підказка в General, а не по темі на людину. */

export type MassEventType = "power_outage" | "air_alert";

export const MASS_EVENT_WINDOW_MS = 30 * 60_000;
export const MASS_EVENT_COOLDOWN_MS = 2 * 3_600_000;
export const MASS_EVENT_MIN_THREADS = 3;
export const UNKNOWN_CITY = "unknown";

const LABELS: Record<MassEventType, { icon: string; what: string }> = {
    power_outage: { icon: "⚡", what: "power outage" },
    air_alert: { icon: "🚨", what: "air alert" },
};

/** Частина ioredis, якої вистачає цьому модулю. */
export type MassEventRedis = {
    zadd(key: string, score: number, member: string): Promise<unknown>;
    zremrangebyscore(key: string, min: number | string, max: number | string): Promise<unknown>;
    zrem(key: string, ...members: string[]): Promise<unknown>;
    zrange(key: string, start: number, stop: number): Promise<string[]>;
    pexpire(key: string, ms: number): Promise<unknown>;
    set(key: string, value: string, mode: "PX", ms: number, flag: "NX"): Promise<unknown>;
    del(key: string): Promise<unknown>;
};

export type MassEventDeps = {
    redis: MassEventRedis;
    /** Пост у General чату підтримки: без `message_thread_id`. */
    post(text: string): Promise<void>;
    announcementsUrl?: string | undefined;
};

export async function defaultMassEventDeps(api: Pick<Api, "sendMessage">): Promise<MassEventDeps> {
    const { redis } = await import("../../core/redis.js");
    return {
        redis,
        announcementsUrl: SUPPORT_AI.announcementsUrl,
        post: async text => {
            await api.sendMessage(TEAM_CHATS.SUPPORT, text, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
        },
    };
}

const windowKey = (type: MassEventType) => `support-ai:mass:${type}`;
const cooldownKey = (type: MassEventType) => `support-ai:mass:${type}:posted`;

/** Лише місто: `Львів · Leoland` → `Львів`. */
export function cityOf(place: string | null | undefined): string {
    const city = place?.split("·")[0]?.trim();
    return city || UNKNOWN_CITY;
}

export function formatMassEventPost(type: MassEventType, cities: string[], announcementsUrl?: string | undefined): string {
    const counts = new Map<string, number>();
    for (const city of cities) counts.set(city, (counts.get(city) ?? 0) + 1);
    const parts = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([city, n]) => `${escapeHtml(city)} ×${n}`);
    const { icon, what } = LABELS[type];
    const head = `${icon} ${cities.length} photographers report ${what} in 30 min (${parts.join(", ")}). Consider a broadcast →`;
    return announcementsUrl ? `${head} ${escapeHtml(announcementsUrl)}` : head;
}

/**
 * Фотографиня повідомила про подію. ≥ 3 різних тем за 30 хв і без посту цього типу 2 год —
 * один пост. Не кидає: збій не має ламати job чернетки.
 */
export async function noteMassEvent(
    type: MassEventType,
    threadId: string,
    city: string,
    now: Date,
    deps: MassEventDeps,
): Promise<void> {
    try {
        const { redis } = deps;
        const key = windowKey(type);
        const t = now.getTime();
        await redis.zremrangebyscore(key, "-inf", t - MASS_EVENT_WINDOW_MS);
        // Одна тема — один запис: повторне повідомлення з тієї ж теми оновлює час.
        const previous = (await redis.zrange(key, 0, -1)).filter(member => member.split("\t")[0] === threadId);
        if (previous.length > 0) await redis.zrem(key, ...previous);
        await redis.zadd(key, t, `${threadId}\t${city || UNKNOWN_CITY}`);
        await redis.pexpire(key, MASS_EVENT_WINDOW_MS);

        const members = await redis.zrange(key, 0, -1);
        const byThread = new Map<string, string>();
        for (const member of members) {
            const [id = member, memberCity] = member.split("\t");
            byThread.set(id, memberCity || UNKNOWN_CITY);
        }
        if (byThread.size < MASS_EVENT_MIN_THREADS) return;

        if ((await redis.set(cooldownKey(type), "1", "PX", MASS_EVENT_COOLDOWN_MS, "NX")) !== "OK") return;
        try {
            await deps.post(formatMassEventPost(type, [...byThread.values()], deps.announcementsUrl));
        } catch (error) {
            // Не вдалося опублікувати — наступне повідомлення спробує знову, а не мовчить 2 год.
            await redis.del(cooldownKey(type)).catch(() => undefined);
            throw error;
        }
    } catch (error) {
        logger.warn({ err: error, type, threadId }, "Support AI mass event note failed");
    }
}
