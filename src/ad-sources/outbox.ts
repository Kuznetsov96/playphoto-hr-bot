import type { AdTouchOutbox, Prisma } from "@prisma/client";
import { z } from "zod";
import logger from "../core/logger.js";
import prisma from "../db/core.js";
import { AwsBusinessApiError, type AwsBusinessClient } from "../services/aws-business-client.js";
import { startPolling } from "../utils/polling.js";
import { within } from "../utils/within.js";
import { finishedDialogs } from "./dialog.js";
import { adTouchSchema, InvalidAdCardError, MAX_VARIANT_CODES, type AdTouchPayload, type AdTouchResult } from "./contract.js";

/**
 * Очередь касаний Ad sources. Строка закрывается только после ответа вебаппа, поэтому перезапуск
 * бота или вебаппа касаний не теряет. Отправить дважды безопасно: вебапп узнаёт касание по ключу.
 */

const POLL_MS = 5_000;
const BATCH = 20;
const RETRY_MS = [5_000, 30_000, 120_000];
const RETRY_LATER_MS = 600_000;
/** Касание вебапп уже принял, не читается только карточка: ждём исправления около часа. */
const MAX_CARD_ATTEMPTS = 10;
const REQUEST_TIMEOUT_MS = 10_000;
const HANDLER_TIMEOUT_MS = 10_000;
/** Заметно дольше запроса и обработчика вместе: пока они идут, другой процесс строку не берёт. */
const LEASE_MS = 60_000;

const HOUR_MS = 60 * 60 * 1000;
const KEEP_SENT_MS = 30 * 24 * HOUR_MS;
/** В недоставленных и остановленных строках остаются имя и ник: дольше полугода их не держим. */
const KEEP_ANY_MS = 180 * 24 * HOUR_MS;

type TouchClient = Pick<AwsBusinessClient, "pushAdTouch">;
/**
 * Вызывается с ответом вебаппа до закрытия строки. Упал или не уложился в 10 с — касание
 * придёт снова (через 5 с, 30 с, 2 мин, далее каждые 10 мин), а очередь идёт дальше. Зависший
 * вызов не отменяется и может закончиться уже после повтора: обработчик обязан это переносить.
 * Отвечает, отправил или обновил ли карточку HR.
 */
export type AdTouchDelivered = (touch: AdTouchPayload, result: AdTouchResult) => Promise<boolean>;

/** Повтор с тем же ключом ничего не меняет. Ошибка базы доходит до вызывающего. `db` — его транзакция. */
export async function enqueueTouch(
    touch: AdTouchPayload,
    db: Pick<Prisma.TransactionClient, "adTouchOutbox"> = prisma,
): Promise<void> {
    const total = touch.variantCodes?.length ?? 0;
    if (total > MAX_VARIANT_CODES) {
        logger.warn({ event: "ad_touch.variants_trimmed", total, kept: MAX_VARIANT_CODES }, "Ad touch variant codes trimmed");
    }
    // Словарь идёт от старых вариантов к новым: лишними считаем самые старые.
    const payload = adTouchSchema.parse({ ...touch, variantCodes: touch.variantCodes?.slice(-MAX_VARIANT_CODES) });
    await db.adTouchOutbox.createMany({ data: { key: payload.key, payload }, skipDuplicates: true });
}

/** Один проход. Вебапп недоступен — проход закончен; отказ по одной строке остальных не держит. */
export async function deliverDueTouches(
    client: TouchClient,
    onDelivered?: AdTouchDelivered,
    signal?: AbortSignal,
): Promise<void> {
    for (let i = 0; i < BATCH && !signal?.aborted; i++) {
        const row = await findDue();
        if (!row) return;
        const lease = await claim(row);
        if (lease && !(await deliver(row, lease, client, onDelivered))) return;
    }
}

/** `stop` не берёт новых строк и ждёт ту, что в отправке. */
export function startAdTouchDispatcher(
    client: TouchClient,
    onDelivered?: AdTouchDelivered,
): ReturnType<typeof startPolling> {
    const stopping = new AbortController();
    let prunedAt = 0;
    const onError = (error: unknown) =>
        logger.error({ reason: describeError(error) }, "Ad touch dispatcher iteration failed");
    const poller = startPolling(async () => {
        if (Date.now() - prunedAt >= HOUR_MS) {
            prunedAt = Date.now();
            await prune().catch(onError);
        }
        await deliverDueTouches(client, onDelivered, stopping.signal);
    }, POLL_MS, onError);
    return {
        timer: poller.timer,
        stop(timeoutMs) {
            stopping.abort();
            return poller.stop(timeoutMs);
        },
    };
}

/** Сначала написавшие HR: их карточку ждут, а нажатий на открытую ссылку может быть сколько угодно. */
async function findDue(): Promise<AdTouchOutbox | null> {
    const due = (key?: Prisma.StringFilter) => prisma.adTouchOutbox.findFirst({
        where: { sentAt: null, stoppedAt: null, nextAttemptAt: { lte: new Date() }, ...(key ? { key } : {}) },
        orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }],
    });
    return (await due({ startsWith: "hr:" })) ?? due();
}

/** Условие на прежний `nextAttemptAt` пропускает только один процесс из нескольких. */
async function claim(row: AdTouchOutbox): Promise<Date | null> {
    const lease = new Date(Date.now() + LEASE_MS);
    const { count } = await prisma.adTouchOutbox.updateMany({
        where: { id: row.id, nextAttemptAt: row.nextAttemptAt, sentAt: null, stoppedAt: null },
        data: { nextAttemptAt: lease, attempts: { increment: 1 } },
    });
    return count === 1 ? lease : null;
}

/** `false` — вебапп недоступен, дальше в этом проходе не идём. */
async function deliver(
    row: AdTouchOutbox,
    lease: Date,
    client: TouchClient,
    onDelivered?: AdTouchDelivered,
): Promise<boolean> {
    const parsed = adTouchSchema.safeParse(row.payload);
    if (!parsed.success) {
        await stop(row, lease, "INVALID_PAYLOAD");
        return true;
    }
    let result: AdTouchResult;
    try {
        result = await client.pushAdTouch(parsed.data, REQUEST_TIMEOUT_MS);
    } catch (error) {
        const kind = failureKind(error);
        if (error instanceof InvalidAdCardError) await cardUnreadable(row, lease, error);
        else if (kind === "REJECTED") await stop(row, lease, describeError(error));
        else await retryLater(row, lease, describeError(error));
        return kind !== "UNAVAILABLE";
    }
    let card = false;
    try {
        if (onDelivered) {
            const answer = await within(onDelivered(parsed.data, result).then((shown) => ({ shown })), HANDLER_TIMEOUT_MS);
            if (!answer) throw new DOMException("Timed out", "TimeoutError");
            card = answer.shown;
        }
    } catch (error) {
        if (error instanceof InvalidAdCardError) await cardUnreadable(row, lease, error);
        else await retryLater(row, lease, `onDelivered: ${describeError(error)}`);
        return true;
    }
    // Без условия на аренду: доставлено — значит доставлено, кто бы ни держал строку сейчас.
    await prisma.adTouchOutbox.updateMany({
        where: { id: row.id },
        data: { sentAt: new Date(), stoppedAt: null, lastError: null, payload: {} },
    });
    const { enquiry, created, skipped } = result;
    logger.info({
        event: "ad_touch.delivered", outboxId: row.id, channel: parsed.data.channel, created, skipped,
        publicId: enquiry?.publicId ?? null, enquiryChannel: enquiry?.channel ?? null, card,
    }, "Ad touch delivered");
    return true;
}

/** Отказ из-за самих данных: повтор его не исправит. */
const REJECTED = [400, 409, 413, 422];
/**
 * Вебапп не принимает никого. 404 — маршрута ещё нет (приём касания сам его не возвращает),
 * 401 и 403 — разошёлся ключ сервиса.
 */
const UNAVAILABLE = [401, 403, 404, 408, 429];

function failureKind(error: unknown): "REJECTED" | "UNAVAILABLE" | "ROW" {
    if (error instanceof AwsBusinessApiError) {
        if (REJECTED.includes(error.status)) return "REJECTED";
        return error.status >= 500 || UNAVAILABLE.includes(error.status) ? "UNAVAILABLE" : "ROW";
    }
    // Ответ 200 пришёл, но не читается: вебапп работает, остальные строки не ждут.
    return error instanceof InvalidAdCardError || error instanceof z.ZodError || error instanceof SyntaxError ? "ROW" : "UNAVAILABLE";
}

/** Строка всё ещё наша: иначе её уже ведёт или закрыл другой процесс. */
const owned = (row: AdTouchOutbox, lease: Date) => ({
    id: row.id,
    nextAttemptAt: lease,
    sentAt: null,
    stoppedAt: null,
});

/** Считаем только такие ответы: перебои самого вебаппа попыток не тратят. */
async function cardUnreadable(row: AdTouchOutbox, lease: Date, error: InvalidAdCardError): Promise<void> {
    // Касание вебапп уже записал, разбирать в строке нечего: имя и ник не храним.
    if (row.badCards + 1 >= MAX_CARD_ATTEMPTS) await stop(row, lease, describeError(error), { payload: {} });
    else await retryLater(row, lease, describeError(error), { badCards: { increment: 1 } });
}

async function stop(row: AdTouchOutbox, lease: Date, reason: string, more: Prisma.AdTouchOutboxUpdateManyMutationInput = {}): Promise<void> {
    logger.error({ outboxId: row.id, reason }, "Ad touch rejected, delivery stopped");
    await prisma.adTouchOutbox.updateMany({
        where: owned(row, lease),
        data: { stoppedAt: new Date(), lastError: reason, ...more },
    });
}

async function retryLater(
    row: AdTouchOutbox, lease: Date, reason: string, more: Prisma.AdTouchOutboxUpdateManyMutationInput = {},
): Promise<void> {
    // `row` прочитан до захвата, поэтому первая попытка — это attempts = 0.
    const delayMs = RETRY_MS[row.attempts] ?? RETRY_LATER_MS;
    logger.warn({ outboxId: row.id, attempt: row.attempts + 1, delayMs, reason }, "Ad touch not delivered, will retry");
    await prisma.adTouchOutbox.updateMany({
        where: owned(row, lease),
        data: { nextAttemptAt: new Date(Date.now() + delayMs), lastError: reason, ...more },
    });
}

async function prune(): Promise<void> {
    await prisma.adTouchOutbox.deleteMany({
        where: {
            OR: [
                { sentAt: { lt: new Date(Date.now() - KEEP_SENT_MS) } },
                { createdAt: { lt: new Date(Date.now() - KEEP_ANY_MS) } },
            ],
        },
    });
    // Здесь, а не в приёме: закончившиеся разговоры убираются и после его выключения.
    await prisma.hrDialog.deleteMany({ where: finishedDialogs(new Date()) });
}

/** Только статус и код или имя ошибки: её текст может повторять имя и ник из запроса. */
export function describeError(error: unknown): string {
    if (error instanceof AwsBusinessApiError) {
        return `HTTP ${error.status}${error.code ? ` ${error.code.slice(0, 100)}` : ""}`;
    }
    return error instanceof Error ? error.name : typeof error;
}
