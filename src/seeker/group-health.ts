import logger from "../core/logger.js";
import type { SeekerRedis } from "./runtime.js";
import { radarNotices } from "./views.js";

/**
 * Бот не може писати в групу Talent Radar (вигнали, зняли права, група зникла): після трьох таких відмов поспіль —
 * особисте повідомлення власникам (ADMIN_IDS), не частіше раз на 6 год (ключ у Redis — рестарт не спамить).
 */

export const GROUP_FAILS_TO_ALERT = 3;
export const GROUP_ALERT_EVERY_MS = 6 * 60 * 60_000;
export const GROUP_ALERT_KEY = "seeker:group-unreachable-alerted";

/** Bot API: 403 (Forbidden: bot was kicked / is not a member) або 400 «chat not found» / «not enough rights». */
export function isGroupUnreachableError(err: unknown): boolean {
    if (typeof err !== "object" || err === null) return false;
    const e = err as { error_code?: unknown; description?: unknown; message?: unknown };
    if (e.error_code === 403) return true;
    const text = typeof e.description === "string" ? e.description : typeof e.message === "string" ? e.message : "";
    return /forbidden|chat not found|not enough rights|have no rights|need administrator rights|CHAT_WRITE_FORBIDDEN|bot was kicked|bot is not a member|CHAT_ADMIN_REQUIRED/i.test(text);
}

function errorText(err: unknown): string {
    if (typeof err === "object" && err !== null) {
        const e = err as { description?: unknown; message?: unknown };
        if (typeof e.description === "string" && e.description) return e.description;
        if (typeof e.message === "string" && e.message) return e.message;
    }
    return String(err);
}

export interface GroupHealth {
    ok(): void;
    /** Ніколи не кидає: стежимо, а не заважаємо видаляти невідправлену знахідку. */
    failed(err: unknown): Promise<void>;
}

export function createGroupHealth(deps: { redis: Pick<SeekerRedis, "set">; adminIds: number[]; dm: (userId: number, text: string) => Promise<unknown> }): GroupHealth {
    let streak = 0;
    return {
        ok() {
            streak = 0;
        },
        async failed(err) {
            // Інші збої (мережа, 429 після повторів) ні рахують, ні скидають серію.
            if (!isGroupUnreachableError(err)) return;
            streak++;
            if (streak < GROUP_FAILS_TO_ALERT) return;
            try {
                const first = (await deps.redis.set(GROUP_ALERT_KEY, String(Date.now()), "PX", GROUP_ALERT_EVERY_MS, "NX")) === "OK";
                if (!first) return;
                const text = radarNotices.groupUnreachable(errorText(err));
                logger.error({ event: "seeker.group_unreachable", error: errorText(err), streak }, "seeker cannot post to the Talent Radar group");
                for (const id of deps.adminIds) {
                    await deps.dm(id, text).catch((e) =>
                        logger.warn({ event: "seeker.group_unreachable.dm_failed", userId: id, error: errorText(e) }, "seeker owner alert failed"),
                    );
                }
            } catch (e) {
                logger.warn({ event: "seeker.group_unreachable.alert_failed", error: errorText(e) }, "seeker group alert failed");
            }
        },
    };
}
