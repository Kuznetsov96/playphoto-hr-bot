import type { AdTouchOutbox } from "@prisma/client";
import logger from "../core/logger.js";
import prisma from "../db/core.js";
import { AwsBusinessApiError, type AwsBusinessClient } from "../services/aws-business-client.js";
import { adTouchSchema, type AdTouchPayload, type AdTouchResult } from "./contract.js";

/**
 * Очередь касаний Ad sources. Строка закрывается только после ответа вебаппа, поэтому перезапуск
 * бота или вебаппа касаний не теряет. Отправить дважды безопасно: вебапп узнаёт касание по ключу.
 */

const POLL_MS = 5_000;
const BATCH = 20;
const RETRY_MS = [5_000, 30_000, 120_000];
const RETRY_LATER_MS = 600_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** Заметно дольше запроса: пока один процесс ждёт ответа, другой строку не берёт. */
const LEASE_MS = 60_000;

const HOUR_MS = 60 * 60 * 1000;
const KEEP_SENT_MS = 30 * 24 * HOUR_MS;
/** В остановленных строках остаются имя и ник: дольше полугода их не держим. */
const KEEP_STOPPED_MS = 180 * 24 * HOUR_MS;

type TouchClient = Pick<AwsBusinessClient, "pushAdTouch">;
/**
 * Вызывается с ответом вебаппа до закрытия строки: упал — строка придёт снова. Поэтому
 * обработчик должен переносить повтор того же касания.
 */
export type AdTouchDelivered = (touch: AdTouchPayload, result: AdTouchResult) => Promise<void>;

/** Повтор с тем же ключом ничего не меняет. Ошибка базы доходит до вызывающего. */
export async function enqueueTouch(touch: AdTouchPayload): Promise<void> {
    const payload = adTouchSchema.parse(touch);
    await prisma.adTouchOutbox.createMany({ data: { key: payload.key, payload }, skipDuplicates: true });
}

/** Один проход. На первой временной неудаче останавливается: вебапп, скорее всего, лежит. */
export async function deliverDueTouches(client: TouchClient, onDelivered?: AdTouchDelivered): Promise<void> {
    for (let i = 0; i < BATCH; i++) {
        const row = await findDue();
        if (!row) return;
        if (!(await claim(row))) continue;
        if (!(await deliver(row, client, onDelivered))) return;
    }
}

export function startAdTouchDispatcher(client: TouchClient, onDelivered?: AdTouchDelivered): NodeJS.Timeout {
    let running = false;
    let prunedAt = 0;
    return setInterval(async () => {
        if (running) return;
        running = true;
        try {
            if (Date.now() - prunedAt >= HOUR_MS) {
                prunedAt = Date.now();
                await prune();
            }
            await deliverDueTouches(client, onDelivered);
        } catch (error) {
            logger.error({ reason: describeError(error) }, "Ad touch dispatcher iteration failed");
        } finally {
            running = false;
        }
    }, POLL_MS);
}

function findDue(): Promise<AdTouchOutbox | null> {
    return prisma.adTouchOutbox.findFirst({
        where: { sentAt: null, stoppedAt: null, nextAttemptAt: { lte: new Date() } },
        orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }],
    });
}

/** Условие на прежний `nextAttemptAt` пропускает только один процесс из нескольких. */
async function claim(row: AdTouchOutbox): Promise<boolean> {
    const { count } = await prisma.adTouchOutbox.updateMany({
        where: { id: row.id, nextAttemptAt: row.nextAttemptAt, sentAt: null, stoppedAt: null },
        data: { nextAttemptAt: new Date(Date.now() + LEASE_MS), attempts: { increment: 1 } },
    });
    return count === 1;
}

/** `false` — временная неудача, дальше в этом проходе не идём. */
async function deliver(row: AdTouchOutbox, client: TouchClient, onDelivered?: AdTouchDelivered): Promise<boolean> {
    const parsed = adTouchSchema.safeParse(row.payload);
    if (!parsed.success) {
        await stop(row, "INVALID_PAYLOAD");
        return true;
    }
    let result: AdTouchResult;
    try {
        result = await client.pushAdTouch(parsed.data, REQUEST_TIMEOUT_MS);
    } catch (error) {
        if (isFinal(error)) {
            await stop(row, describeError(error));
            return true;
        }
        await retryLater(row, describeError(error));
        return false;
    }
    try {
        await onDelivered?.(parsed.data, result);
    } catch (error) {
        await retryLater(row, `onDelivered: ${describeError(error)}`);
        return false;
    }
    await prisma.adTouchOutbox.updateMany({
        where: { id: row.id },
        data: { sentAt: new Date(), stoppedAt: null, lastError: null, payload: {} },
    });
    return true;
}

/**
 * Отказ, который повтор не исправит. 404 сюда не входит: сам приём касания его не возвращает,
 * значит, в вебаппе ещё (или временно) нет этого маршрута.
 */
function isFinal(error: unknown): boolean {
    return (
        error instanceof AwsBusinessApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        ![404, 408, 429].includes(error.status)
    );
}

async function stop(row: AdTouchOutbox, reason: string): Promise<void> {
    logger.error({ outboxId: row.id, reason }, "Ad touch rejected, delivery stopped");
    await prisma.adTouchOutbox.updateMany({
        // Условие — на случай, если другой процесс успел доставить строку.
        where: { id: row.id, sentAt: null },
        data: { stoppedAt: new Date(), lastError: reason },
    });
}

async function retryLater(row: AdTouchOutbox, reason: string): Promise<void> {
    // `row` прочитан до захвата, поэтому первая попытка — это attempts = 0.
    const delayMs = RETRY_MS[row.attempts] ?? RETRY_LATER_MS;
    logger.warn({ outboxId: row.id, attempt: row.attempts + 1, delayMs, reason }, "Ad touch not delivered, will retry");
    await prisma.adTouchOutbox.updateMany({
        where: { id: row.id, sentAt: null },
        data: { nextAttemptAt: new Date(Date.now() + delayMs), lastError: reason },
    });
}

async function prune(): Promise<void> {
    await prisma.adTouchOutbox.deleteMany({
        where: {
            OR: [
                { sentAt: { lt: new Date(Date.now() - KEEP_SENT_MS) } },
                { stoppedAt: { lt: new Date(Date.now() - KEEP_STOPPED_MS) } },
            ],
        },
    });
}

/** Только статус и код или имя ошибки: её текст может повторять имя и ник из запроса. */
export function describeError(error: unknown): string {
    if (error instanceof AwsBusinessApiError) {
        return `HTTP ${error.status}${error.code ? ` ${error.code.slice(0, 100)}` : ""}`;
    }
    return error instanceof Error ? error.name : typeof error;
}
