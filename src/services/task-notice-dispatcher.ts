import { GrammyError, HttpError, InlineKeyboard } from "grammy";
import type { Api } from "grammy";
import { redis } from "../core/redis.js";
import { logBusinessEvent } from "../core/log-events.js";
import { escapeHtml } from "../handlers/admin/utils.js";
import { isBotBlocked } from "../utils/bot-blocked.js";
import { awsBusinessClient, type AwsTaskNotice } from "./aws-business-client.js";

export interface TaskNoticeClient {
    pendingTaskNotices(limit: number): Promise<{ items: AwsTaskNotice[]; invalidPublicIds: string[] }>;
    markTaskNoticeDelivered(publicId: string): Promise<void>;
    markTaskNoticeFailed(publicId: string, reason: string): Promise<void>;
}

/** Что Telegram уже принял: потерянная отметка delivered не должна превратиться во второе сообщение. */
export interface TaskNoticeSentStore {
    has(publicId: string): Promise<boolean>;
    remember(publicId: string): Promise<void>;
}

/** Вебапп не выдаёт сообщения старше суток — двух суток памяти хватает с запасом. */
const SENT_TTL_SECONDS = 2 * 24 * 60 * 60;
const SENT_KEY = (publicId: string) => `task-notice:sent:${publicId}`;

export const redisTaskNoticeStore: TaskNoticeSentStore = {
    async has(publicId) {
        return (await redis.get(SENT_KEY(publicId))) !== null;
    },
    async remember(publicId) {
        await redis.set(SENT_KEY(publicId), "1", "EX", SENT_TTL_SECONDS);
    },
};

const PENDING_LIMIT = 50;

/** Кабинет английский, поэтому и сообщения о задачах из него — на английском (решение владельца 24.12.2026). */
export function renderTaskNotice(notice: AwsTaskNotice): string {
    return [
        `<b>${notice.urgent ? "Urgent task" : "New task"}</b>`,
        escapeHtml(notice.title),
        `Due ${escapeHtml(notice.due)} · from ${escapeHtml(notice.from)}`,
    ].join("\n");
}

/** Только id: в названии задачи может быть что угодно. */
function logFailure(event: string, publicId: string): void {
    logBusinessEvent({
        event,
        actorType: "system",
        actorRole: "system",
        result: "failure",
        module: "task-notice-dispatcher",
        operation: "runOnce",
        safeContext: { noticePublicId: publicId },
    });
}

/** 429, 5xx и сеть: строка остаётся в очереди без потраченной попытки, вебапп снимет её через сутки. */
function transient(error: unknown): boolean {
    if (error instanceof HttpError) return true;
    return error instanceof GrammyError && (error.error_code === 429 || error.error_code >= 500);
}

function failureReason(error: unknown): string {
    if (isBotBlocked(error)) return "BLOCKED";
    return error instanceof GrammyError ? `TG_${error.error_code}` : "SEND_FAILED";
}

/** Сообщения о новых задачах кабинета их исполнителям: pull-очередь вебаппа. */
export function createTaskNoticeDispatcher(
    api: Pick<Api, "sendMessage">,
    client: TaskNoticeClient = awsBusinessClient,
    store: TaskNoticeSentStore = redisTaskNoticeStore,
) {
    /** Запас на случай, когда Telegram принял сообщение, а Redis не записал: живёт до отметки delivered. */
    const sentHere = new Set<string>();

    async function reportFailed(publicId: string, reason: string): Promise<void> {
        try {
            await client.markTaskNoticeFailed(publicId, reason);
        } catch {
            logFailure("bot.task_notices.mark_failed_failed", publicId);
        }
    }

    async function send(notice: AwsTaskNotice): Promise<boolean> {
        try {
            await api.sendMessage(Number(notice.telegramId), renderTaskNotice(notice), {
                parse_mode: "HTML",
                disable_notification: notice.silent,
                link_preview_options: { is_disabled: true },
                reply_markup: new InlineKeyboard().url("Open task", notice.openUrl),
            });
        } catch (error: unknown) {
            logFailure("bot.task_notices.send_failed", notice.publicId);
            if (!transient(error)) await reportFailed(notice.publicId, failureReason(error));
            return false;
        }
        sentHere.add(notice.publicId);
        try {
            await store.remember(notice.publicId);
        } catch {
            logFailure("bot.task_notices.remember_failed", notice.publicId);
        }
        return true;
    }

    return {
        async runOnce(): Promise<void> {
            const { items, invalidPublicIds } = await client.pendingTaskNotices(PENDING_LIMIT);
            for (const publicId of invalidPublicIds) await reportFailed(publicId, "PAYLOAD_INVALID");
            for (const notice of items) {
                let sent = sentHere.has(notice.publicId);
                if (!sent) {
                    try {
                        sent = await store.has(notice.publicId);
                    } catch {
                        // Не знаем, ушло ли: лучше минутой позже, чем дважды.
                        logFailure("bot.task_notices.store_unavailable", notice.publicId);
                        continue;
                    }
                }
                if (!sent && !(await send(notice))) continue;
                try {
                    await client.markTaskNoticeDelivered(notice.publicId);
                    sentHere.delete(notice.publicId);
                } catch {
                    // Не failed: сообщение у человека. Отметку повторим в следующий проход.
                    logFailure("bot.task_notices.mark_delivered_failed", notice.publicId);
                }
            }
        },
    };
}
