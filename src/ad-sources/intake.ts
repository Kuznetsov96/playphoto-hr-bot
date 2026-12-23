import type { Message } from "grammy/types";
import { HR_BUSINESS_TELEGRAM_ID } from "../config.js";
import logger from "../core/logger.js";
import prisma from "../db/core.js";
import { within } from "../utils/within.js";
import { noticeHrUsername } from "./connection.js";
import { nextDialog, type HrMessageFact } from "./dialog.js";
import { currentMarkers } from "./marker-cache.js";
import { matchMarkers } from "./markers.js";
import { describeError, enqueueTouch } from "./outbox.js";

/**
 * Сообщение из чата HR → касание в очереди. Текст живёт только в `readSource`: дальше идут коды
 * меток, и ни повтор, ни журнал, ни база его не получают.
 */

const SAVE_RETRY_MS = [5_000, 30_000, 120_000];
const SAVE_RETRY_LATER_MS = 600_000;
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

const running = new Set<Promise<void>>();
/** Не записанные из-за сбоя базы, ждут повтора. */
const unsaved = new Set<Fact>();

/** Подключение уже проверено: оно HR. Сбой базы не бросает, а повторяет в фоне. */
export function takeHrMessage(message: Message): Promise<void> {
    const work = take(message);
    running.add(work);
    const done = () => { running.delete(work); };
    work.then(done, done);
    return work;
}

/** Перед выходом: ждёт начатое, пробует несохранённое последний раз. Возвращает, сколько сообщений потеряно. */
export async function finishHrIntake(timeoutMs: number): Promise<number> {
    await within(
        Promise.allSettled(running).then(() => Promise.all([...unsaved].map(trySave))),
        timeoutMs,
    );
    return unsaved.size;
}

async function take(message: Message): Promise<void> {
    const { chat, from } = message;
    if (!from || chat.type !== "private" || chat.id === HR_BUSINESS_TELEGRAM_ID || chat.id === TELEGRAM_SERVICE_ID) return;

    const outgoing = from.id === HR_BUSINESS_TELEGRAM_ID;
    if (outgoing) noticeHrUsername(from);
    else if (from.is_bot || from.id !== chat.id) return;

    const at = new Date(message.date * 1000);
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
    return markers && text ? matchMarkers(text, markers) : UNKNOWN;
}

async function saveOrRetry(fact: Fact, attempt: number): Promise<void> {
    unsaved.add(fact);
    const failure = await trySave(fact);
    if (failure === null) return;
    const delayMs = SAVE_RETRY_MS[attempt] ?? SAVE_RETRY_LATER_MS;
    logger.error({ reason: failure, attempt: attempt + 1, delayMs }, "HR message not recorded, will retry");
    setTimeout(() => void saveOrRetry(fact, attempt + 1), delayMs);
}

async function trySave(fact: Fact): Promise<string | null> {
    try {
        await save(fact);
        unsaved.delete(fact);
        return null;
    } catch (error) {
        return describeError(error);
    }
}

/** Повтор и любой порядок безопасны: всё решают время сообщения и ключ касания. */
async function save({ telegramId, messageId, username, name, source, ...message }: Fact): Promise<void> {
    const keyPrefix = `hr:${telegramId}:`;
    const key = `${keyPrefix}${messageId}`;
    await prisma.$transaction(async (tx) => {
        // Повтор из фона может совпасть со следующим сообщением того же человека.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`hr-dialog:${telegramId}`}, 0))`;
        const row = await tx.hrDialog.findUnique({ where: { telegramId } });
        const { state, check, hrWasFirst } = nextDialog(row, message);
        if (check) {
            // Telegram после перезапуска присылает последние сообщения снова: проверку на них не тратим.
            if (await tx.adTouchOutbox.findUnique({ where: { key }, select: { id: true } })) return;
            await enqueueTouch(
                { key, telegramId: String(telegramId), username, name, channel: "HR", at: message.at.toISOString(), ...source },
                tx,
            );
            state.incomingCount += 1;
            if (source.platformCode !== null) state.resolvedAt = message.at;
        }
        if (hrWasFirst) {
            await tx.adTouchOutbox.deleteMany({ where: { key: { startsWith: keyPrefix }, sentAt: null, stoppedAt: null } });
        }
        await tx.hrDialog.upsert({ where: { telegramId }, create: { telegramId, ...state }, update: state });
    });
}
