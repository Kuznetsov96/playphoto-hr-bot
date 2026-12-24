import { GrammyError, HttpError, type Api } from "grammy";
import type { InlineKeyboardMarkup } from "grammy/types";
import { isBlocklistedRecipientError } from "../services/telegram-blocklist-outgoing.js";

/**
 * Сообщения HR и админам — только в их собственный чат с ботом. `business_connection_id` здесь не
 * передаётся никогда: с ним сообщение ушло бы человеку от имени HR.
 */
export type PrivateApi = Pick<Api, "sendMessage" | "editMessageText" | "editMessageReplyMarkup">;

const FORMAT = { parse_mode: "HTML", link_preview_options: { is_disabled: true } } as const;

/** Сам grammY ждёт ответа минуты, поэтому срок обязателен. Тип сигнала у grammY свой. */
export const deadline = (ms: number) => AbortSignal.timeout(ms) as unknown as Parameters<Api["sendMessage"]>[3];
type Signal = ReturnType<typeof deadline>;

export async function sendPrivate(api: PrivateApi, chatId: number, text: string, keyboard: InlineKeyboardMarkup | null, signal: Signal): Promise<number> {
    const sent = await api.sendMessage(chatId, text, { ...FORMAT, ...(keyboard ? { reply_markup: keyboard } : {}) }, signal);
    return sent.message_id;
}

/** Сообщение уже такое или HR его удалил — менять нечего, это не ошибка. */
export async function editPrivate(api: PrivateApi, chatId: number, messageId: number, text: string, keyboard: InlineKeyboardMarkup, signal: Signal): Promise<void> {
    await settled(api.editMessageText(chatId, messageId, text, { ...FORMAT, reply_markup: keyboard }, signal));
}

export async function settled(edit: Promise<unknown>): Promise<void> {
    try {
        await edit;
    } catch (error) {
        if (!(error instanceof GrammyError) || !/message is not modified|message to edit not found|message can't be edited/u.test(error.description)) throw error;
    }
}

/** HR не нажал «Старт», заблокировал бота или сам в блок-листе: повтор не поможет. */
export function isUnreachable(error: unknown): boolean {
    return isBlocklistedRecipientError(error) ||
        (error instanceof GrammyError && (error.error_code === 403 || error.description.includes("chat not found")));
}

/** До Telegram даже не дозвонились. */
const NOT_CONNECTED = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"];

/**
 * Сообщения точно нет: Telegram отказал (в том числе 429 и 5xx) или соединения не было. Тайм-аут,
 * обрыв и ответ не от Telegram (502 с HTML от прокси) этого не доказывают. Верно только для
 * `onceApi`: `autoRetry` заменяет отказ обычной ошибкой.
 */
export function isDefiniteFailure(error: unknown): boolean {
    if (error instanceof HttpError) return NOT_CONNECTED.includes((error.error as { code?: string } | null)?.code ?? "");
    return error instanceof GrammyError || isUnreachable(error);
}

/** Telegram ответил сбоем: он может быть и на одно это сообщение. */
export const isServerError = (error: unknown): boolean => error instanceof GrammyError && error.error_code >= 500;

/** Telegram отклонил сам запрос: повтор даст то же. */
export const isRefused = (error: unknown): boolean => error instanceof GrammyError && error.error_code === 400;
