import logger from "../core/logger.js";

/**
 * Почему человека нет в отчёте: что стало с каждым сообщением чата HR. Ни текста, ни имени, ни ника,
 * ни Telegram ID — человека сверяют по времени сообщения, дальше ведёт `outboxId`.
 */
export type IntakeOutcome = "queued" | "repeat" | "not_checked" | "hr_first" | "ignored_admin" | "ignored_blocklist" | "dropped";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_REMEMBERED = 10_000;
/** Когда записали; ключ с Telegram ID живёт только в памяти. */
const logged = new Map<string, number>();

/** `oncePerDay` — о ком: дальше в этот день тот же исход о нём не пишем, иначе длинный чат занял бы весь журнал. */
export function logOutcome(outcome: IntakeOutcome, at: Date, fields: Record<string, unknown> = {}, oncePerDay?: number | string): void {
    if (oncePerDay !== undefined) {
        const key = `${oncePerDay}:${outcome}:${String(fields.reason)}`;
        if (Date.now() - (logged.get(key) ?? -Infinity) < DAY_MS) return;
        if (logged.size >= MAX_REMEMBERED) logged.clear();
        logged.set(key, Date.now());
    }
    logger.info({ event: "hr_intake.message", outcome, at: at.toISOString(), ...fields }, "HR message");
}
