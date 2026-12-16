import { Api, InlineKeyboard } from "grammy";
import type { SupportAiDraft, SupportThread } from "@prisma/client";
import { BOT_TOKEN } from "../../config.js";
import { ADMIN_TEXTS } from "../../constants/admin-texts.js";
import logger from "../../core/logger.js";
import prisma from "../../db/core.js";

/**
 * Copilot (spec 2026-12-16 «Copilot: що бачить команда»): чернетка в темі фотографині
 * відповіддю на її останнє повідомлення, кнопки Send / Copy / ✖ і згортання в один рядок.
 * Надсилання фотографині — `SupportRelayService.sendDraftToStaff`.
 */

/** Ліміт Bot API для `copy_text`; довша чернетка копіюється дотиком по `<code>`. */
export const COPY_TEXT_LIMIT = 256;

/** Підказка під голосовим чи кружечком: модель їх не чує. */
export const VOICE_HINT = "Voice message — listen in the topic";

export const SEND_CALLBACK = "sai:s:";
export const DISMISS_CALLBACK = "sai:x:";

/**
 * Що з результату моделі після жорстких правил бачить тема. Свій тип, а не імпорт
 * drafter.ts: той тягне context.ts → support-thread-runtime → scheduler → сюди (цикл).
 */
export type DraftView = {
    reply: string | null;
    hint: string;
    category: string;
    urgency: string;
    sensitive: boolean;
    flagged: string[];
};

export type RenderedDraft = { html: string; reply_markup?: InlineKeyboard };
export type CollapseOutcome = "SUPERSEDED" | "OUTDATED" | "ANSWERED";

function escapeHtml(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function quoted(reply: string, asCode: boolean): string {
    const body = escapeHtml(reply);
    return `<blockquote>${asCode ? `<code>${body}</code>` : body}</blockquote>`;
}

export function renderDraft(r: DraftView, draftId: string): RenderedDraft {
    const badges = [
        ...(r.sensitive ? [ADMIN_TEXTS["support-ai-badge-sensitive"]] : []),
        ...(r.flagged.length > 0 ? [ADMIN_TEXTS["support-ai-badge-check"]({ reasons: r.flagged.map(f => f.replace(/_/g, " ")).join(", ") })] : []),
    ];
    const header = [ADMIN_TEXTS["support-ai-draft-header"]({ category: r.category, urgency: r.urgency }), ...badges].join(" · ");
    const hint = r.hint ? `ℹ️ ${escapeHtml(r.hint)}` : "";

    if (!r.reply) {
        return { html: [header, hint].filter(Boolean).join("\n") };
    }

    const copyable = r.reply.length <= COPY_TEXT_LIMIT;
    // Чутливе пише людина сама; порушення жорстких правил — лише після перевірки.
    const canSend = !r.sensitive && r.flagged.length === 0;
    const keyboard = new InlineKeyboard();
    if (canSend) keyboard.text(ADMIN_TEXTS["support-ai-btn-send"], `${SEND_CALLBACK}${draftId}`);
    if (copyable) keyboard.copyText(ADMIN_TEXTS["support-ai-btn-copy"], r.reply);
    keyboard.text(ADMIN_TEXTS["support-ai-btn-dismiss"], `${DISMISS_CALLBACK}${draftId}`);

    return {
        html: [header, quoted(r.reply, !copyable), hint].filter(Boolean).join("\n"),
        reply_markup: keyboard,
    };
}

/** Після Send: хто надіслав і що саме — розмова в темі читається без кнопок. */
export function renderSent(senderFirstName: string, reply: string): string {
    return `${ADMIN_TEXTS["support-ai-sent-by"]({ name: escapeHtml(senderFirstName) })}\n${quoted(reply, false)}`;
}

export function collapsedLine(outcome: CollapseOutcome): string {
    if (outcome === "ANSWERED") return ADMIN_TEXTS["support-ai-collapsed-answered"];
    return outcome === "SUPERSEDED" ? ADMIN_TEXTS["support-ai-collapsed-superseded"] : ADMIN_TEXTS["support-ai-collapsed-outdated"];
}

export function dismissedLine(firstName: string): string {
    return ADMIN_TEXTS["support-ai-collapsed-dismissed"]({ name: escapeHtml(firstName) });
}

export async function postDraft(
    api: Api,
    thread: Pick<SupportThread, "chatId" | "topicId">,
    rendered: RenderedDraft,
    replyToTopicMessageId: number | null,
): Promise<number> {
    const sent = await api.sendMessage(Number(thread.chatId), rendered.html, {
        message_thread_id: thread.topicId,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        ...(replyToTopicMessageId ? { reply_parameters: { message_id: replyToTopicMessageId, allow_sending_without_reply: true } } : {}),
        ...(rendered.reply_markup ? { reply_markup: rendered.reply_markup } : {}),
    });
    return sent.message_id;
}

/** Повідомлення чернетки → один рядок без кнопок. Видалене чи вже таке саме — не помилка. */
export async function collapseMessage(api: Api, chatId: number, topicMessageId: number, html: string): Promise<void> {
    try {
        await api.editMessageText(chatId, topicMessageId, html, { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } });
    } catch (error) {
        const text = String((error as { description?: string })?.description ?? (error as Error)?.message ?? error);
        if (/message is not modified|message to edit not found/i.test(text)) return;
        logger.warn({ err: error, chatId, topicMessageId }, "Support AI draft could not be collapsed");
    }
}

export type CopilotDeps = {
    api: Api;
    now: () => Date;
    claimPending(id: string, next: "SHOWN"): Promise<boolean>;
    /** SHOWN → номер повідомлення в темі. false — поки постили, чернетку закрили. */
    attachMessage(id: string, topicMessageId: number): Promise<boolean>;
    /** Показ не вдався: SHOWN без повідомлення → FAILED. */
    markFailed(id: string, at: Date): Promise<void>;
    /** Чим закрили чернетку (SUPERSEDED / OUTDATED) — для рядка згортання. */
    outcomeOf(id: string): Promise<string | null>;
};

/** Контракт Task 6: лише через claimPending; повідомлення без запису в рядку не лишається. */
export async function showCopilotDraft(
    row: SupportAiDraft,
    result: DraftView,
    thread: Pick<SupportThread, "chatId" | "topicId">,
    deps: CopilotDeps,
): Promise<void> {
    if (!(await deps.claimPending(row.id, "SHOWN"))) {
        logger.info({ draftId: row.id, threadId: row.threadId }, "Support AI draft closed before showing");
        return;
    }

    const replyTo = row.triggerTopicMessageIds.length > 0 ? Math.max(...row.triggerTopicMessageIds) : null;
    let topicMessageId: number;
    try {
        topicMessageId = await postDraft(deps.api, thread, renderDraft(result, row.id), replyTo);
    } catch (error) {
        logger.error({ err: error, draftId: row.id, threadId: row.threadId }, "Support AI draft could not be posted");
        await deps.markFailed(row.id, deps.now()).catch(markError => {
            logger.error({ err: markError, draftId: row.id }, "Support AI draft could not be marked failed");
        });
        return;
    }

    let attached: boolean;
    try {
        attached = await deps.attachMessage(row.id, topicMessageId);
    } catch (error) {
        // Повідомлення в темі є, а рядок без його номера: Send не спрацює, згортання не знайде.
        // Рядок — FAILED, кнопки прибираємо самі.
        logger.error({ err: error, draftId: row.id, threadId: row.threadId }, "Support AI draft posted but its message id was not recorded");
        await deps.markFailed(row.id, deps.now()).catch(markError => {
            logger.error({ err: markError, draftId: row.id }, "Support AI draft could not be marked failed");
        });
        // collapseMessage сам ковтає й журналює помилки Telegram.
        await collapseMessage(deps.api, Number(thread.chatId), topicMessageId, ADMIN_TEXTS["support-ai-collapsed-failed"]);
        return;
    }
    if (attached) return;
    // Людина відповіла чи фотографиня дописала між claim і записом номера: закривач
    // повідомлення ще не бачив — згортаємо самі.
    const outcome = await deps.outcomeOf(row.id);
    await collapseMessage(deps.api, Number(thread.chatId), topicMessageId, collapsedLine(outcome === "OUTDATED" ? "OUTDATED" : "SUPERSEDED"));
}

/** `claimPending` — із scheduler (єдиний вихід з PENDING); передає worker, щоб не було циклу імпортів. */
export function defaultCopilotDeps(api: Api, claim: CopilotDeps["claimPending"]): CopilotDeps {
    return {
        api,
        now: () => new Date(),
        claimPending: claim,
        async attachMessage(id, topicMessageId) {
            const { count } = await prisma.supportAiDraft.updateMany({ where: { id, outcome: "SHOWN" }, data: { topicMessageId } });
            return count > 0;
        },
        async markFailed(id, at) {
            await prisma.supportAiDraft.updateMany({ where: { id, outcome: "SHOWN", topicMessageId: null }, data: { outcome: "FAILED", resolvedAt: at } });
        },
        async outcomeOf(id) {
            return (await prisma.supportAiDraft.findUnique({ where: { id }, select: { outcome: true } }))?.outcome ?? null;
        },
    };
}

/** ✖: SHOWN чи утримана автопілотом HELD → DISMISSED. false — чернетку вже надіслали чи закрили. */
export async function dismissDraft(id: string, at: Date): Promise<boolean> {
    const { count } = await prisma.supportAiDraft.updateMany({ where: { id, outcome: { in: ["SHOWN", "HELD"] } }, data: { outcome: "DISMISSED", resolvedAt: at } });
    return count > 0;
}

let collapseApi: Api | null = null;

/**
 * Згортання для scheduler (відповідь людини, нове повідомлення): номер повідомлення
 * читається вже після закриття рядка — переданий з `listOpen` міг бути ще null,
 * якщо Copilot записав номер між читанням і закриттям.
 */
export async function collapseStoredDraft(draftId: string, outcome: CollapseOutcome, api?: Api): Promise<void> {
    const row = await prisma.supportAiDraft.findUnique({ where: { id: draftId }, select: { threadId: true, topicMessageId: true } });
    if (!row?.topicMessageId) return;
    const thread = await prisma.supportThread.findUnique({ where: { id: row.threadId }, select: { chatId: true } });
    if (!thread) return;
    collapseApi ??= new Api(BOT_TOKEN);
    await collapseMessage(api ?? collapseApi, Number(thread.chatId), row.topicMessageId, collapsedLine(outcome));
}
