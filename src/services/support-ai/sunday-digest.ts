import type { Api } from "grammy";
import type { SupportThread } from "@prisma/client";
import { TEAM_CHATS } from "../../config.js";
import logger from "../../core/logger.js";
import { supportThreadRepository } from "../../repositories/support-thread-repository.js";
import { kyivDateStr } from "../../utils/format-deadline.js";
import { getTopicLink } from "../../utils/ticket-card.js";

/** Неділя 10:00 за Києвом: один список тем, що чекають із п'ятниці/суботи (spec 2026-12-16 «Автопілот»). */

const TZ = "Europe/Kyiv";
const DAY_MS = 86_400_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export type SundayDigestDeps = {
    listWaiting(from: Date, to: Date): Promise<Pick<SupportThread, "topicId" | "lastQuestionAt">[]>;
};

export const defaultSundayDigestDeps: SundayDigestDeps = {
    listWaiting: (from, to) => supportThreadRepository.listWaitingQuestionedBetween(from, to),
};

/** Різниця «Київ мінус UTC» у цей момент, мс. */
function kyivOffsetMs(instant: Date): number {
    return new Date(instant.toLocaleString("en-US", { timeZone: TZ })).getTime()
        - new Date(instant.toLocaleString("en-US", { timeZone: "UTC" })).getTime();
}

/** Момент київської півночі дати `YYYY-MM-DD`. */
export function kyivMidnight(dateStr: string): Date {
    const wallMs = Date.parse(`${dateStr}T00:00:00Z`);
    let instant = wallMs;
    for (let i = 0; i < 2; i++) instant = wallMs - kyivOffsetMs(new Date(instant));
    return new Date(instant);
}

/** Початок вікна: київська п'ятниця 00:00 — найближча до `now` не пізніша за нього. */
export function lastFridayStart(now: Date): Date {
    const today = kyivDateStr(now, TZ);
    const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
    const back = (dow - 5 + 7) % 7;
    return kyivMidnight(kyivDateStr(new Date(Date.parse(`${today}T12:00:00Z`) - back * DAY_MS), "UTC"));
}

function since(at: Date): string {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
    const get = (type: string) => parts.find(p => p.type === type)?.value ?? "";
    return `${get("weekday")} ${get("hour")}:${get("minute")}`;
}

/** Ліміт Telegram — 4096 символів: решта списку згортається в «…and N more». */
export const SUNDAY_LIST_MAX_LINES = 40;

export function formatSundayWaitingList(threads: Pick<SupportThread, "topicId" | "lastQuestionAt">[]): string {
    const shown = threads.slice(0, SUNDAY_LIST_MAX_LINES);
    const lines = shown.map((thread, index) => {
        const when = thread.lastQuestionAt ? ` · waiting since ${since(thread.lastQuestionAt)}` : "";
        return `${index + 1}. <a href="${getTopicLink(thread.topicId)}">Open thread</a>${when}`;
    });
    const rest = threads.length - shown.length;
    return [
        `📋 ${threads.length} ${threads.length === 1 ? "thread is" : "threads are"} still waiting for a reply since Friday/Saturday:`,
        ...lines,
        ...(rest > 0 ? [`…and ${rest} more`] : []),
    ].join("\n");
}

/** Один пост у General; порожній список — нічого не пишемо. Повертає кількість тем у пості. */
export async function postSundayWaitingList(
    api: Pick<Api, "sendMessage">,
    now: Date,
    deps: SundayDigestDeps = defaultSundayDigestDeps,
): Promise<number> {
    const threads = await deps.listWaiting(lastFridayStart(now), now);
    if (threads.length === 0) {
        logger.info("Support AI Sunday list: nobody waiting");
        return 0;
    }
    await api.sendMessage(TEAM_CHATS.SUPPORT, formatSundayWaitingList(threads), {
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
    });
    return threads.length;
}
