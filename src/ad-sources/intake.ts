import type { Message } from "grammy/types";
import { ADMIN_IDS, HR_BUSINESS_TELEGRAM_ID } from "../config.js";
import logger from "../core/logger.js";
import prisma from "../db/core.js";
import { telegramBlocklist } from "../services/telegram-blocklist.js";
import { within } from "../utils/within.js";
import { noticeHrUsername } from "./connection.js";
import { lockDialog, nextDialog, type HrMessageFact } from "./dialog.js";
import { logOutcome } from "./intake-log.js";
import { currentMarkers } from "./marker-cache.js";
import { matchMarkers } from "./markers.js";
import { describeError, enqueueTouch } from "./outbox.js";

/**
 * Сообщение из чата HR → касание в очереди. Текст живёт только в `readSource`: дальше идут коды
 * меток, и ни повтор, ни журнал, ни база его не получают.
 */

const SAVE_RETRY_MS = [5_000, 30_000, 120_000];
const SAVE_RETRY_LATER_MS = 600_000;
/** Предел памяти на долгий сбой базы: это намного больше дневной переписки HR. */
const MAX_UNSAVED = 1_000;
/** Служебный аккаунт Telegram: присылает коды входа, людьми не является. */
const TELEGRAM_SERVICE_ID = 777000;

type Source = ReturnType<typeof matchMarkers>;
const UNKNOWN: Source = { platformCode: null, variantCodes: [] };

/** Всё, что остаётся от сообщения. */
type Fact = HrMessageFact & {
    telegramId: number;
    messageId: number;
    username: string | null;
    name: string;
    source: Source;
};

/** Не записанные из-за сбоя базы, ждут повтора. */
const unsaved = new Set<Fact>();

/** Перед выходом: пробует несохранённое последний раз. Возвращает, сколько сообщений потеряно. */
export async function saveLeftovers(timeoutMs: number): Promise<number> {
    await within(Promise.all([...unsaved].map(trySave)), timeoutMs);
    return unsaved.size;
}

/** Подключение уже проверено: оно HR. Сбой базы не бросает, а повторяет в фоне. */
export async function takeHrMessage(message: Message): Promise<void> {
    const { chat, from } = message;
    if (!from || chat.type !== "private" || chat.id === HR_BUSINESS_TELEGRAM_ID || chat.id === TELEGRAM_SERVICE_ID) return;

    const at = new Date(message.date * 1000);
    const outgoing = from.id === HR_BUSINESS_TELEGRAM_ID;
    if (outgoing) noticeHrUsername(from, at);
    else if (from.is_bot || from.id !== chat.id) return;
    // Свои и те, кого бот не обслуживает, кандидатами не считаются — как и в `/start p_…`.
    if (ADMIN_IDS.includes(chat.id)) return logOutcome("ignored_admin", at, {}, chat.id);
    if (await isBlocklisted(chat.id)) return logOutcome("ignored_blocklist", at, {}, chat.id);

    const fact: Fact = {
        direction: outgoing ? "OUT" : "IN",
        at,
        telegramId: chat.id,
        messageId: message.message_id,
        username: from.username ?? null,
        name: [from.first_name, from.last_name].filter(Boolean).join(" "),
        source: outgoing ? UNKNOWN : await readSource(message, at),
    };
    await saveOrRetry(fact, 0);
}

/** Блок-лист не прочитался — человека считаем: лишняя карточка лучше потерянного кандидата. */
async function isBlocklisted(id: number): Promise<boolean> {
    let reason = "NotLoaded";
    try {
        if (telegramBlocklist.isLoaded() || (await telegramBlocklist.ensureLoaded())) return telegramBlocklist.isBlocked(id);
    } catch (error) {
        reason = describeError(error);
    }
    logger.warn({ event: "hr_intake.blocklist_unknown", reason }, "Blocklist unavailable, HR message counted");
    return false;
}

/** Единственное место, где читается текст, и только у сообщений, которые надо проверить. */
async function readSource(message: Message, at: Date): Promise<Source> {
    try {
        const row = await prisma.hrDialog.findUnique({ where: { telegramId: message.chat.id } });
        if (!nextDialog(row, { direction: "IN", at }).check) return UNKNOWN;
    } catch {
        // База недоступна: решит запись после повтора, а текста тогда уже не будет.
    }
    const markers = await currentMarkers();
    const text = message.text ?? message.caption;
    if (!text) return UNKNOWN;
    if (markers) return matchMarkers(text, markers);
    logger.warn({ event: "hr_intake.markers_missing", at: at.toISOString() }, "Ad markers not loaded yet, HR message counted without a source");
    return UNKNOWN;
}

async function saveOrRetry(fact: Fact, attempt: number): Promise<void> {
    const failure = await trySave(fact);
    if (failure === null) return;
    if (!unsaved.has(fact) && unsaved.size >= MAX_UNSAVED) {
        logger.error({ event: "hr_intake.overflow", reason: failure }, "HR message dropped: too many are waiting for the database");
        return;
    }
    unsaved.add(fact);
    const delayMs = SAVE_RETRY_MS[attempt] ?? SAVE_RETRY_LATER_MS;
    logger.error({ reason: failure, attempt: attempt + 1, delayMs }, "HR message not recorded, will retry");
    setTimeout(() => void saveOrRetry(fact, attempt + 1), delayMs);
}

async function trySave(fact: Fact): Promise<string | null> {
    try {
        const report = await save(fact);
        unsaved.delete(fact);
        report();
        return null;
    } catch (error) {
        return describeError(error);
    }
}

/**
 * Повтор и любой порядок безопасны: всё решают время сообщения и ключ касания. Возвращает запись в
 * журнал: до конца транзакции писать рано.
 */
async function save({ telegramId, messageId, username, name, source, ...message }: Fact): Promise<() => void> {
    const keyPrefix = `hr:${telegramId}:`;
    const key = `${keyPrefix}${messageId}`;
    const { at } = message;
    return prisma.$transaction(async (tx) => {
        // Повтор из фона может совпасть со следующим сообщением того же человека.
        await lockDialog(tx, telegramId);
        const row = await tx.hrDialog.findUnique({ where: { telegramId } });
        const { state, check, skip, hrWasFirst } = nextDialog(row, message);
        let report = () => {
            if (skip === "hr_first") logOutcome(skip, at, {}, telegramId);
            else if (skip !== null) logOutcome("not_checked", at, { reason: skip }, telegramId);
        };
        if (check) {
            // Telegram после перезапуска присылает последние сообщения снова: проверку на них не тратим.
            if (await tx.adTouchOutbox.findUnique({ where: { key }, select: { id: true } })) return () => logOutcome("repeat", at);
            await enqueueTouch(
                { key, telegramId: String(telegramId), username, name, channel: "HR", at: at.toISOString(), ...source },
                tx,
            );
            const { id: outboxId } = await tx.adTouchOutbox.findUniqueOrThrow({ where: { key }, select: { id: true } });
            report = () => logOutcome("queued", at, { outboxId, platform: source.platformCode !== null });
            state.incomingCount += 1;
            if (source.platformCode !== null) state.resolvedAt = at;
        }
        if (hrWasFirst) {
            const { count: removed } = await tx.adTouchOutbox.deleteMany({ where: { key: { startsWith: keyPrefix }, sentAt: null, stoppedAt: null } });
            report = () => logOutcome("hr_first", at, { removed });
        }
        await tx.hrDialog.upsert({ where: { telegramId }, create: { telegramId, ...state }, update: state });
        return report;
    });
}
