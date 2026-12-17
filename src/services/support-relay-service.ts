import type { Api } from "grammy";
import type { Message, MessageEntity, MessageReactionUpdated, ReactionTypeEmoji } from "grammy/types";
import type { SupportThread } from "@prisma/client";
import logger from "../core/logger.js";
import { STAFF_TEXTS } from "../constants/staff-texts.js";
import type { SupportThreadRepository } from "../repositories/support-thread-repository.js";
import { isAcknowledgement, isRelayable } from "../utils/support-thread-format.js";
import { escapeHtml, msgToHtml } from "../handlers/admin/utils.js";
import type { AlbumBuffer } from "../utils/album-buffer.js";
import { redactForAi } from "./support-ai/redact.js";
import { isTopicGoneError, type SupportThreadService } from "./support-thread-service.js";

/**
 * Пересилання між постійною темою і приватним чатом співробітниці (spec 2026-10-08):
 * пари повідомлень для цитат, правок і реакцій, статус теми, підтвердження.
 */

/** Що зберігаємо про повідомлення для помічника: текст чи підпис без карток і кодів, вид і файл вкладення. */
export function storedContent(message: Message): { text: string | null; mediaKind: string | null; mediaFileId: string | null } {
    const raw = (message.text ?? message.caption ?? "").trim();
    const photo = message.photo?.length ? message.photo[message.photo.length - 1]! : null;
    const mediaKind = photo ? "photo"
        : message.video ? "video"
        : message.document ? "document"
        : message.voice ? "voice"
        : message.video_note ? "video_note"
        : message.sticker ? "sticker"
        : message.animation ? "animation"
        : message.audio ? "audio"
        : null;
    return { text: raw ? redactForAi(raw) : null, mediaKind, mediaFileId: photo?.file_id ?? null };
}

/** Пост бота в темі перед повідомленням: що за задача, зйомка, розсилка. */
export type ThreadContext = {
    /** Що бачить команда в темі (HTML, англійською). */
    topicHtml: string;
    /** Що бачить фотографиня цитатою, якщо підтримка відповість саме на цей пост. */
    contextText: string;
};

export type RelayDeps = {
    threads: Pick<SupportThreadService, "ensureThread" | "applyStatus" | "refreshCardIfStale" | "noticeIfAway" | "recreateTopic">;
    repo: Pick<SupportThreadRepository, "addLink" | "findLinkByPrivateMessage" | "findLinkByTopicMessage" | "update" | "findByTopic" | "findLegacyUserByTopic" | "findById">;
    timeline: (userId: string, author: "USER" | "ADMIN", text: string, meta: Record<string, unknown>) => Promise<void>;
    albums: AlbumBuffer<Message>;
    now: () => Date;
    albumDelayMs?: number;
    /** Теми чату, які ніколи не належать людині (LOGISTICS). */
    ignoredTopicIds?: () => number[];
    supportChatId: () => number;
    /** Приватний чат співробітниці (її telegramId). */
    getStaffChatId: (userId: string) => Promise<number | null>;
    /** Ролі підтримки: лише їхні повідомлення в темі йдуть фотографині. */
    isSupportMember: (telegramId: number) => boolean;
    topicLink: (chatId: bigint, topicId: number) => string;
    /** Помічник підтримки: лише з SUPPORT_AI_ENABLED. Збій чи повільний Redis не зачіпає пересилання. */
    supportAi?: SupportAiHooks;
    /** Чернетки помічника для кнопки Send (spec 2026-12-16 «Copilot»). */
    supportAiDrafts?: SupportAiDraftStore;
};

/** Показана чернетка, як її бачить Send. */
export type StoredDraft = {
    id: string;
    threadId: string;
    outcome: string;
    reply: string | null;
    sensitive: boolean;
    /** Причини жорстких правил; непорожні — Send відмовляє. */
    flags: string[];
    topicMessageId: number | null;
    triggerTopicMessageIds: number[];
    createdAt: Date;
};

export type SupportAiDraftStore = {
    find(id: string): Promise<StoredDraft | null>;
    /** Після тригерних повідомлень вона писала ще (не «дякую»). */
    hasNewerQuestion(threadId: string, afterTopicMessageId: number): Promise<boolean>;
    /** Умовні переходи з SHOWN; false — чернетку вже закрили. */
    markSent(id: string, at: Date): Promise<boolean>;
    markOutdated(id: string, at: Date): Promise<boolean>;
    /** Фотографиня не отримала: SENT_AS_IS → назад SHOWN, кнопка лишається. */
    unmarkSent(id: string): Promise<void>;
};

export type DraftDelivery =
    | { kind: "sent"; reply: string }
    /** `collapse` — Send сам закрив чернетку як OUTDATED: повідомлення згорнути (з текстом `reply`). */
    | { kind: "outdated"; collapse: boolean; reply?: string | null }
    /** Чутлива чи з причинами жорстких правил — лише вручну, Send не надсилає. */
    | { kind: "manual" }
    | { kind: "failed"; text: string };

export type SupportAiHooks = {
    /**
     * Режим поставленої job; null — нічого не поставлено. Лише "AUTOPILOT" знімає
     * 6-годинне «Передали в підтримку»: його замінює утримання чи автовідповідь помічника.
     */
    onStaffQuestion(threadId: string, topicMessageIds: number[], at: Date): Promise<"COPILOT" | "AUTOPILOT" | null>;
    onHumanReply(threadId: string, text: string | null): Promise<void>;
    onStaffEdited(threadId: string): Promise<void>;
};

/** Скільки підтвердження чекає на постановку job помічника; далі — підтвердження як без нього. */
export const SUPPORT_AI_QUEUE_WAIT_MS = 3_000;

/** Від імені групи Telegram підставляє цей службовий акаунт. */
const ANONYMOUS_ADMIN_ID = 1087968824;
/** Цитата контексту не довша за це — щоб підпис фото вліз у 1024 символи. */
const CONTEXT_QUOTE_LIMIT = 200;


/** Скільки чекати наступну частину альбому: на проді частина проходить усю ланку middleware. */
const ALBUM_WAIT_MS = 2_000;
/** Запас після відправки альбому, перш ніж повторити правку його підпису. */
const EDIT_RETRY_MARGIN_MS = 1_500;
const TEXT_LIMIT = 4096;
const CAPTION_LIMIT = 1024;

function canCarryCaption(message: Message): boolean {
    return Boolean(message.photo || message.video || message.document || message.audio || message.animation || message.voice);
}

function contextQuoteHtml(contextText: string): string {
    const trimmed = contextText.length > CONTEXT_QUOTE_LIMIT ? `${contextText.slice(0, CONTEXT_QUOTE_LIMIT - 1)}…` : contextText;
    return `<blockquote>${escapeHtml(trimmed)}</blockquote>\n`;
}

function emojiReactions(reactions: MessageReactionUpdated["new_reaction"]): ReactionTypeEmoji[] {
    return reactions.filter((reaction): reaction is ReactionTypeEmoji => reaction.type === "emoji").map(reaction => ({ type: "emoji", emoji: reaction.emoji }));
}

/**
 * Бот може поставити лише одну реакцію, тож на пару йде одна: щойно додана, а якщо
 * реакцію зняли — остання з тих, що лишились (або нічого).
 */
function reactionToMirror(update: MessageReactionUpdated): { mirror: ReactionTypeEmoji[]; added: ReactionTypeEmoji[] } {
    const now = emojiReactions(update.new_reaction);
    const before = new Set(emojiReactions(update.old_reaction).map(reaction => reaction.emoji));
    const added = now.filter(reaction => !before.has(reaction.emoji));
    const pick = added.at(-1) ?? now.at(-1);
    return { mirror: pick ? [pick] : [], added };
}

function isBlockedError(error: unknown): boolean {
    const value = error as { error_code?: number } | undefined;
    return value?.error_code === 403 || /blocked|deactivated/i.test(describeError(error));
}

/** Текстове підтвердження — лише після такої тиші, щоб не відповідати на кожне повідомлення. */
const ACK_QUIET_MS = 6 * 60 * 60 * 1000;
const ACK_REACTION = "✍";

function describeError(error: unknown): string {
    const value = error as { description?: string; message?: string } | undefined;
    return String(value?.description ?? value?.message ?? error);
}

function isQuoteError(error: unknown): boolean {
    return /quote/i.test(describeError(error));
}

type ReplyParameters = {
    message_id: number;
    allow_sending_without_reply: true;
    quote?: string;
    quote_position?: number;
};

export function messagePreview(message: Message): string {
    const text = message.text ?? message.caption;
    if (text) return text;
    if (message.photo) return "[photo]";
    if (message.video) return "[video]";
    if (message.voice) return "[voice]";
    if (message.video_note) return "[video note]";
    if (message.document) return "[document]";
    if (message.sticker) return `[sticker ${message.sticker.emoji ?? ""}]`.trim();
    return "[message]";
}

export class SupportRelayService {
    constructor(private readonly deps: RelayDeps) {}

    async relayStaffMessage(
        api: Api,
        input: { userId: string; chatId: number; message: Message; contexts: ThreadContext[] },
    ): Promise<"delivered" | "failed" | "ignored"> {
        const { userId, chatId, message } = input;
        // Службові події приватного чату (закріп, фон, таймер) — не повідомлення людині.
        if (!isRelayable(message)) return "ignored";
        let thread: SupportThread;
        try {
            thread = await this.deps.threads.ensureThread(api, userId);
            await this.deps.threads.refreshCardIfStale(api, thread).catch(error => logger.warn({ err: error, threadId: thread.id }, "Support card refresh failed"));
            thread = await this.deps.threads.noticeIfAway(api, thread).catch(error => {
                logger.warn({ err: error, threadId: thread.id }, "Support away notice failed");
                return thread;
            });
            for (const context of input.contexts) {
                thread = await this.onTopic(api, thread, target => this.postContext(api, target, context));
            }
        } catch (error) {
            logger.error({ err: error, userId }, "Support thread could not be prepared for a staff message");
            await this.tellStaffItFailed(api, chatId);
            return "failed";
        }

        if (message.media_group_id) {
            const key = `${chatId}:${message.media_group_id}`;
            this.deps.albums.add(key, message, items => this.flushStaffAlbum(api, userId, chatId, items), this.deps.albumDelayMs ?? ALBUM_WAIT_MS);
            return "delivered";
        }

        await this.deps.albums.whenIdle(`${chatId}:`);
        const reply = await this.replyParametersForStaff(chatId, message, thread);
        let copiedId: number;
        try {
            const copied = await this.copyIntoTopic(api, thread, chatId, message.message_id, reply);
            thread = copied.thread;
            copiedId = copied.messageId;
        } catch (error) {
            logger.error({ err: error, userId, threadId: thread.id }, "Staff message could not reach the support topic");
            await this.tellStaffItFailed(api, chatId);
            return "failed";
        }

        await this.deps.repo.addLink({
            threadId: thread.id,
            direction: "IN",
            topicChatId: thread.chatId,
            topicId: thread.topicId,
            topicMessageId: copiedId,
            privateChatId: BigInt(chatId),
            privateMessageId: message.message_id,
            ...storedContent(message),
        });
        await this.afterStaffDelivery(api, thread, userId, chatId, message, isAcknowledgement(message), [copiedId]);
        return "delivered";
    }

    /**
     * Менеджерка пише співробітниці з адмінки бота: фотографині — копія, у тему —
     * рядок «звідки» і та сама копія, щоб розмова лишалась в одному місці.
     * Не дійшло фотографині — помилка для екрана адмінки; не вдалась копія в тему —
     * лише лог, бо повідомлення вже доставлене.
     */
    async sendFromAdminPanel(
        api: Api,
        input: { adminChatId: number; message: Message; admin: { id: number; firstName: string }; userId: string; fallbackSend?: (staffChatId: number) => Promise<void> },
    ): Promise<{ topicUrl: string; title: string }> {
        const { adminChatId, message, admin, userId } = input;
        let thread = await this.deps.threads.ensureThread(api, userId);
        const staffChatId = await this.deps.getStaffChatId(userId);
        if (!staffChatId) throw new Error("This person has no Telegram account in the bot");

        let privateMessageId: number | null = null;
        if ((message.rich_message || message.checklist) && input.fallbackSend) {
            await input.fallbackSend(staffChatId);
        } else {
            privateMessageId = (await api.copyMessage(staffChatId, adminChatId, message.message_id)).message_id;
        }

        try {
            await api.sendMessage(Number(thread.chatId), `↗ Sent from the bot by ${escapeHtml(admin.firstName)}`, { message_thread_id: thread.topicId, parse_mode: "HTML" });
            const copied = await api.copyMessage(Number(thread.chatId), adminChatId, message.message_id, { message_thread_id: thread.topicId });
            await this.deps.repo.addLink({
                threadId: thread.id,
                direction: "OUT",
                topicChatId: thread.chatId,
                topicId: thread.topicId,
                topicMessageId: copied.message_id,
                privateChatId: BigInt(staffChatId),
                privateMessageId,
                ...storedContent(message),
            });
        } catch (error) {
            logger.warn({ err: error, threadId: thread.id }, "Admin-panel message could not be mirrored into the support topic");
        }
        thread = await this.afterSupportDelivery(api, thread, admin, message);
        return { topicUrl: this.deps.topicLink(thread.chatId, thread.topicId), title: thread.title };
    }

    /** Пост бота в темі (звіт по задачі, заперечення розсилки) без повідомлення фотографині. */
    async postBotContext(
        api: Api,
        userId: string,
        context: ThreadContext,
        sendItems?: (topicChatId: number, topicId: number) => Promise<number[]>,
    ): Promise<void> {
        let thread = await this.deps.threads.ensureThread(api, userId);
        await this.deps.threads.refreshCardIfStale(api, thread).catch(() => undefined);
        thread = await this.onTopic(api, thread, target => this.postContext(api, target, context));
        if (sendItems) {
            const ids = await sendItems(Number(thread.chatId), thread.topicId);
            for (const id of ids) {
                await this.deps.repo.addLink({ threadId: thread.id, direction: "CONTEXT", topicChatId: thread.chatId, topicId: thread.topicId, topicMessageId: id, contextText: context.contextText });
            }
        }
        thread = await this.deps.threads.applyStatus(api, thread, { kind: "bot_context" });
    }

    /**
     * Повідомлення команди в темі людини (або в її старій темі) → фотографині.
     * "ignored" — не наша тема чи службове повідомлення; обробник віддає далі.
     */
    async relaySupportMessage(
        api: Api,
        input: {
            message: Message;
            sender: { id: number; firstName: string };
            fallbackSend?: (staffChatId: number) => Promise<void>;
            /** Прапорець вимкнено: лише вже створені постійні теми, старі — старому обробнику. */
            threadsOnly?: boolean;
        },
    ): Promise<"delivered" | "ignored" | "failed"> {
        const { message } = input;
        const chatId = this.deps.supportChatId();
        const topicId = message.is_topic_message ? message.message_thread_id : undefined;
        if (!topicId || !isRelayable(message)) return "ignored";

        const resolved = await this.resolveTopic(api, chatId, topicId, input.threadsOnly ?? false);
        if (!resolved) return "ignored";
        try {
            return await this.deliverSupportMessage(api, input, resolved, chatId, topicId);
        } catch (error) {
            // Збій бази чи Telegram посеред шляху: команда має це бачити, а не гадати.
            logger.error({ err: error, threadId: resolved.thread.id }, "Support reply relay crashed");
            await api.sendMessage(chatId, "❌ Not delivered: internal error. Send it again in a minute.", {
                message_thread_id: topicId,
                reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
            }).catch(() => undefined);
            return "failed";
        }
    }

    private async deliverSupportMessage(
        api: Api,
        input: { message: Message; sender: { id: number; firstName: string }; fallbackSend?: (staffChatId: number) => Promise<void> },
        resolved: { thread: SupportThread; legacyTopicId: number | null },
        chatId: number,
        topicId: number,
    ): Promise<"delivered" | "failed"> {
        const { message, sender } = input;
        let { thread } = resolved;

        const note = (text: string) => api.sendMessage(chatId, text, {
            message_thread_id: topicId,
            reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
        }).catch(error => logger.warn({ err: error, threadId: thread.id }, "Support delivery note failed"));

        if (sender.id === ANONYMOUS_ADMIN_ID || message.sender_chat) {
            await note("⚠️ Not delivered: you're posting anonymously. Turn off “Remain anonymous” in your admin rights and send again.");
            return "failed";
        }
        if (!this.deps.isSupportMember(sender.id)) {
            await note("⚠️ Not delivered: you're not on the support team list. Ask the owner to add your Telegram ID.");
            return "failed";
        }

        const staffChatId = await this.deps.getStaffChatId(thread.userId);
        if (!staffChatId) {
            await note("❌ Not delivered: this person has no Telegram account in the bot.");
            return "failed";
        }

        if ((message.rich_message || message.checklist) && input.fallbackSend) {
            try {
                await input.fallbackSend(staffChatId);
            } catch (error) {
                await note(this.deliveryFailureText(thread, error));
                return "failed";
            }
            await this.afterSupportDelivery(api, thread, sender, message);
            await this.noticeLegacy(api, resolved, chatId, topicId);
            return "delivered";
        }

        if (message.media_group_id) {
            const key = `${chatId}:${message.media_group_id}`;
            this.deps.albums.add(key, message, items => this.flushSupportAlbum(api, thread, staffChatId, sender, items), this.deps.albumDelayMs ?? ALBUM_WAIT_MS);
            await this.noticeLegacy(api, resolved, chatId, topicId);
            return "delivered";
        }

        let delivered: { messageId: number; contextText: string | null };
        try {
            delivered = await this.sendToStaff(api, thread, chatId, staffChatId, message);
        } catch (error) {
            logger.warn({ err: error, threadId: thread.id }, "Support reply could not reach the photographer");
            await note(this.deliveryFailureText(thread, error));
            return "failed";
        }

        try {
            await this.deps.repo.addLink({
                threadId: thread.id,
                direction: "OUT",
                topicChatId: BigInt(chatId),
                topicId,
                topicMessageId: message.message_id,
                privateChatId: BigInt(staffChatId),
                privateMessageId: delivered.messageId,
                contextText: delivered.contextText,
                ...storedContent(message),
            });
            thread = await this.afterSupportDelivery(api, thread, sender, message);
        } catch (error) {
            // Фотографиня вже отримала — «надішли ще раз» продублювало б їй повідомлення.
            logger.error({ err: error, threadId: thread.id }, "Support reply delivered but not recorded");
            await note("⚠️ Delivered, but the bot couldn't record it: quotes, edits and reactions won't work for this message.");
        }
        await this.noticeLegacy(api, resolved, chatId, topicId);
        return "delivered";
    }

    /**
     * Send під чернеткою помічника: текст фотографині від імені того, хто натиснув, —
     * цитатою до її останнього повідомлення, як звичайна відповідь з теми. OUT-пара на
     * повідомлення чернетки (свайп фотографині цитує його), статус «відповіли».
     */
    async sendDraftToStaff(api: Api, draftId: string, actor: { id: number; firstName: string }): Promise<DraftDelivery> {
        const store = this.deps.supportAiDrafts;
        if (!store) throw new Error("Support AI drafts are not configured");
        const draft = await store.find(draftId);
        if (!draft || draft.outcome !== "SHOWN") return { kind: "outdated", collapse: false };
        // Чутливе чи з порушенням правил — лише вручну, навіть якщо в старій картці ще є Send.
        if (draft.sensitive || (draft.flags ?? []).length > 0) return { kind: "manual" };
        if (!draft.reply || draft.topicMessageId === null) {
            return { kind: "outdated", collapse: false };
        }
        let thread = await this.deps.repo.findById(draft.threadId);
        if (!thread) return { kind: "outdated", collapse: false };

        // Після чернетки відповіла людина чи вона дописала: текст уже не про те.
        const lastTrigger = draft.triggerTopicMessageIds.length > 0 ? Math.max(...draft.triggerTopicMessageIds) : null;
        const humanReplied = Boolean(thread.lastSupportAt && thread.lastSupportAt > draft.createdAt);
        const newerQuestion = lastTrigger !== null && (await store.hasNewerQuestion(thread.id, lastTrigger));
        if (humanReplied || newerQuestion) {
            return { kind: "outdated", collapse: await store.markOutdated(draft.id, this.deps.now()), reply: draft.reply };
        }

        const staffChatId = await this.deps.getStaffChatId(thread.userId);
        if (!staffChatId) return { kind: "failed", text: "❌ Not delivered: this person has no Telegram account in the bot." };

        // Раніше за доставку і afterSupportReply: інакше onHumanReply закрив би її як SUPERSEDED.
        if (!(await store.markSent(draft.id, this.deps.now()))) return { kind: "outdated", collapse: false };

        const reply = draft.reply;
        let privateMessageId: number;
        try {
            const link = lastTrigger !== null ? await this.deps.repo.findLinkByTopicMessage(thread.chatId, lastTrigger) : null;
            const quoteTo = link?.direction === "IN" && link.privateMessageId && link.privateChatId && Number(link.privateChatId) === staffChatId
                ? { message_id: link.privateMessageId, allow_sending_without_reply: true }
                : undefined;
            const sent = await api.sendMessage(staffChatId, reply, quoteTo ? { reply_parameters: quoteTo } : {});
            privateMessageId = sent.message_id;
        } catch (error) {
            logger.warn({ err: error, threadId: thread.id, draftId }, "Support AI draft could not reach the photographer");
            await store.unmarkSent(draft.id).catch(unmarkError => {
                logger.error({ err: unmarkError, draftId }, "Support AI draft could not be returned to SHOWN");
            });
            return { kind: "failed", text: this.deliveryFailureText(thread, error) };
        }

        const text = redactForAi(reply);
        try {
            await this.deps.repo.addLink({
                threadId: thread.id,
                direction: "OUT",
                topicChatId: thread.chatId,
                topicId: thread.topicId,
                topicMessageId: draft.topicMessageId,
                privateChatId: BigInt(staffChatId),
                privateMessageId,
                text,
                mediaKind: null,
                mediaFileId: null,
            });
            thread = await this.afterSupportReply(api, thread, actor, { preview: reply, text });
        } catch (error) {
            // Фотографиня вже отримала — повторний Send продублював би їй повідомлення.
            logger.error({ err: error, threadId: thread.id, draftId }, "Support AI draft delivered but not recorded");
        }
        return { kind: "sent", reply };
    }

    async relayEdit(api: Api, message: Message, side: "staff" | "support", retried = false): Promise<void> {
        const link = side === "staff"
            ? await this.deps.repo.findLinkByPrivateMessage(BigInt(message.chat.id), message.message_id)
            : await this.deps.repo.findLinkByTopicMessage(BigInt(message.chat.id), message.message_id);
        if (!link) {
            // Альбом ще чекає відправки — пари немає; спробувати, коли він піде.
            if (message.media_group_id && !retried) {
                setTimeout(() => {
                    this.relayEdit(api, message, side, true).catch(error => logger.warn({ err: error }, "Delayed album edit relay failed"));
                }, (this.deps.albumDelayMs ?? ALBUM_WAIT_MS) + EDIT_RETRY_MARGIN_MS);
            }
            return;
        }
        const expected = side === "staff" ? "IN" : "OUT";
        if (link.direction !== expected) return;
        if (side === "staff") this.notifySupportAi(link.threadId, ai => ai.onStaffEdited(link.threadId));

        const [targetChat, targetMessage] = side === "staff"
            ? [Number(link.topicChatId), link.topicMessageId]
            : [Number(link.privateChatId), link.privateMessageId];
        if (!targetChat || !targetMessage) return;

        const context = side === "support" ? link.contextText : null;
        try {
            if (message.text !== undefined) {
                if (context) {
                    await api.editMessageText(targetChat, targetMessage, contextQuoteHtml(context) + msgToHtml(message.text, message.entities ?? []), { parse_mode: "HTML" });
                } else {
                    await api.editMessageText(targetChat, targetMessage, message.text, { entities: message.entities ?? [] });
                }
            } else if (message.caption !== undefined) {
                if (context) {
                    await api.editMessageCaption(targetChat, targetMessage, { caption: contextQuoteHtml(context) + msgToHtml(message.caption, message.caption_entities ?? []), parse_mode: "HTML" });
                } else {
                    await api.editMessageCaption(targetChat, targetMessage, { caption: message.caption, caption_entities: message.caption_entities ?? [] });
                }
            } else {
                logger.info({ side, messageId: message.message_id }, "Support edit without text or caption is not relayed");
            }
        } catch (error) {
            if (!/message is not modified/i.test(describeError(error))) {
                logger.warn({ err: error, side, messageId: message.message_id }, "Support edit could not be relayed");
            }
        }
    }

    async relayReaction(api: Api, update: MessageReactionUpdated, side: "staff" | "support"): Promise<void> {
        if (update.user?.is_bot) return;
        const { mirror: reactions, added } = reactionToMirror(update);

        if (side === "support") {
            if (!update.user || !this.deps.isSupportMember(update.user.id)) return;
            const link = await this.deps.repo.findLinkByTopicMessage(BigInt(update.chat.id), update.message_id);
            if (!link || (link.direction !== "IN" && link.direction !== "CONTEXT")) return;
            // Зняту реакцію не віддзеркалюємо: її бачить лише той, хто зняв, а в
            // фотографині могла стояти реакція колеги.
            if (link.direction === "IN" && added.length && link.privateChatId && link.privateMessageId) {
                await api.setMessageReaction(Number(link.privateChatId), link.privateMessageId, reactions).catch(error => {
                    logger.debug({ err: error }, "Support reaction could not be mirrored to the photographer");
                });
                // Реакція менеджера замінила ✍ — наступне повідомлення не має її знімати.
                if (link.thread?.lastAckMessageId === link.privateMessageId) {
                    await this.deps.repo.update(link.threadId, { lastAckMessageId: null });
                }
            }
            // 👍 на її повідомленні чи на звіті бота — «відповіли».
            if (added.some(reaction => reaction.emoji === "👍") && link.thread) {
                await this.deps.threads.applyStatus(api, link.thread, { kind: "support_thumbs_up", actorTelegramId: BigInt(update.user.id) });
            }
            return;
        }

        const link = await this.deps.repo.findLinkByPrivateMessage(BigInt(update.chat.id), update.message_id);
        if (!link || link.direction !== "OUT") return;
        await api.setMessageReaction(Number(link.topicChatId), link.topicMessageId, reactions).catch(error => {
            logger.debug({ err: error }, "Photographer reaction could not be mirrored to the topic");
        });
    }

    private async resolveTopic(api: Api, chatId: number, topicId: number, threadsOnly: boolean): Promise<{ thread: SupportThread; legacyTopicId: number | null } | null> {
        if (this.deps.ignoredTopicIds?.().includes(topicId)) return null;
        const thread = await this.deps.repo.findByTopic(BigInt(chatId), topicId);
        if (thread) return { thread, legacyTopicId: null };
        if (threadsOnly) return null;
        const legacyUserId = await this.deps.repo.findLegacyUserByTopic(BigInt(chatId), topicId);
        if (!legacyUserId) return null;
        try {
            return { thread: await this.deps.threads.ensureThread(api, legacyUserId), legacyTopicId: topicId };
        } catch (error) {
            // Стара тема кандидатки чи людини без профілю — нехай її веде старий обробник.
            logger.debug({ err: error, topicId }, "Legacy support topic has no staff thread");
            return null;
        }
    }

    private readonly legacyNoticeDays = new Map<number, string>();

    /** Раз на день у старій темі — де тепер розмова. */
    private async noticeLegacy(api: Api, resolved: { thread: SupportThread; legacyTopicId: number | null }, chatId: number, topicId: number) {
        if (resolved.legacyTopicId === null) return;
        const day = this.deps.now().toISOString().slice(0, 10);
        if (this.legacyNoticeDays.get(topicId) === day) return;
        this.legacyNoticeDays.set(topicId, day);
        await api.sendMessage(chatId, `➡️ This conversation now lives here: ${this.deps.topicLink(resolved.thread.chatId, resolved.thread.topicId)}`, {
            message_thread_id: topicId,
        }).catch(error => logger.warn({ err: error, topicId }, "Legacy topic notice failed"));
    }

    private async sendToStaff(api: Api, thread: SupportThread, chatId: number, staffChatId: number, message: Message): Promise<{ messageId: number; contextText: string | null }> {
        const repliedId = message.reply_to_message?.message_id;
        const isTopicRoot = !repliedId || repliedId === message.message_thread_id || Boolean(message.reply_to_message?.forum_topic_created);
        const link = isTopicRoot ? null : await this.deps.repo.findLinkByTopicMessage(BigInt(chatId), repliedId!);

        if (link?.direction === "CONTEXT" && link.contextText) {
            const prefix = contextQuoteHtml(link.contextText);
            if (message.text !== undefined) {
                const html = prefix + msgToHtml(message.text, message.entities ?? []);
                if (html.length <= TEXT_LIMIT) {
                    const sent = await api.sendMessage(staffChatId, html, { parse_mode: "HTML" });
                    return { messageId: sent.message_id, contextText: link.contextText };
                }
            } else if (canCarryCaption(message)) {
                const caption = prefix + msgToHtml(message.caption ?? "", message.caption_entities ?? []);
                if (caption.length <= CAPTION_LIMIT) {
                    const copied = await api.copyMessage(staffChatId, chatId, message.message_id, { caption, parse_mode: "HTML" });
                    return { messageId: copied.message_id, contextText: link.contextText };
                }
            }
            // Стікер, кружечок, задовгий текст: цитата окремим повідомленням, потім копія як є.
            await api.sendMessage(staffChatId, prefix.trimEnd(), { parse_mode: "HTML" });
            const copied = await api.copyMessage(staffChatId, chatId, message.message_id, {});
            return { messageId: copied.message_id, contextText: null };
        }

        const reply = link && link.privateMessageId && link.privateChatId && Number(link.privateChatId) === staffChatId
            ? withQuote({ message_id: link.privateMessageId, allow_sending_without_reply: true }, message)
            : undefined;
        try {
            const copied = await api.copyMessage(staffChatId, chatId, message.message_id, reply ? { reply_parameters: reply } : {});
            return { messageId: copied.message_id, contextText: null };
        } catch (error) {
            if (!reply?.quote || !isQuoteError(error)) throw error;
            const { quote: _quote, quote_position: _position, ...plain } = reply;
            const copied = await api.copyMessage(staffChatId, chatId, message.message_id, { reply_parameters: plain });
            return { messageId: copied.message_id, contextText: null };
        }
    }

    private async flushSupportAlbum(api: Api, thread: SupportThread, staffChatId: number, sender: { id: number; firstName: string }, items: Message[]) {
        const messages = [...items].sort((a, b) => a.message_id - b.message_id);
        const chatId = this.deps.supportChatId();
        const topicId = messages[0]!.message_thread_id ?? thread.topicId;
        let copied: { message_id: number }[];
        try {
            copied = await api.copyMessages(staffChatId, chatId, messages.map(item => item.message_id));
        } catch (error) {
            await api.sendMessage(chatId, this.deliveryFailureText(thread, error), { message_thread_id: topicId })
                .catch(noteError => logger.warn({ err: noteError }, "Support album failure note failed"));
            return;
        }
        try {
            // copyMessages мовчки пропускає те, що не може скопіювати: тоді не вгадуємо пари.
            if (copied.length === messages.length) {
                for (let index = 0; index < messages.length; index++) {
                    await this.deps.repo.addLink({
                        threadId: thread.id,
                        direction: "OUT",
                        topicChatId: BigInt(chatId),
                        topicId: messages[index]!.message_thread_id ?? null,
                        topicMessageId: messages[index]!.message_id,
                        privateChatId: BigInt(staffChatId),
                        privateMessageId: copied[index]!.message_id,
                        ...storedContent(messages[index]!),
                    });
                }
            }
            await this.afterSupportDelivery(api, thread, sender, messages[0]!);
        } catch (error) {
            // Альбом уже в неї — «надішли ще раз» продублював би його.
            logger.error({ err: error, threadId: thread.id }, "Support album delivered but not recorded");
            await api.sendMessage(chatId, "⚠️ Delivered, but the bot couldn't record it: quotes, edits and reactions won't work for this album.", { message_thread_id: topicId })
                .catch(noteError => logger.warn({ err: noteError }, "Support album note failed"));
        }
    }

    private async afterSupportDelivery(api: Api, thread: SupportThread, sender: { id: number }, message: Message): Promise<SupportThread> {
        return this.afterSupportReply(api, thread, sender, { preview: messagePreview(message), text: storedContent(message).text });
    }

    /** `text` — уже вичищений для помічника (storedContent / redactForAi). */
    private async afterSupportReply(api: Api, thread: SupportThread, sender: { id: number }, content: { preview: string; text: string | null }): Promise<SupportThread> {
        const updated = await this.deps.threads.applyStatus(api, thread, { kind: "support_reply", actorTelegramId: BigInt(sender.id) });
        await this.deps.repo.update(updated.id, { lastSupportAt: this.deps.now() });
        await this.deps.timeline(thread.userId, "ADMIN", content.preview, { threadId: thread.id, adminId: sender.id }).catch(error => {
            logger.warn({ err: error, threadId: thread.id }, "Support timeline event failed");
        });
        // Після lastSupportAt: worker, що вже виконується, побачить відповідь і відкине чернетку.
        this.notifySupportAi(thread.id, ai => ai.onHumanReply(thread.id, content.text));
        return updated;
    }

    private deliveryFailureText(thread: SupportThread, error: unknown): string {
        const name = thread.title.split(" · ")[0] ?? "The photographer";
        if (isBlockedError(error)) return `❌ Not delivered: ${name} blocked the bot.`;
        return `❌ Not delivered: ${describeError(error)}`;
    }

    /** Дія в темі; тему видалили руками — нова тема і ще одна спроба. */
    private async onTopic(api: Api, thread: SupportThread, action: (target: SupportThread) => Promise<unknown>): Promise<SupportThread> {
        try {
            await action(thread);
            return thread;
        } catch (error) {
            if (!isTopicGoneError(error)) throw error;
            const recreated = await this.deps.threads.recreateTopic(api, thread);
            await action(recreated);
            return recreated;
        }
    }

    private async postContext(api: Api, thread: SupportThread, context: ThreadContext) {
        const sent = await api.sendMessage(Number(thread.chatId), context.topicHtml, { message_thread_id: thread.topicId, parse_mode: "HTML" });
        await this.deps.repo.addLink({
            threadId: thread.id,
            direction: "CONTEXT",
            topicChatId: thread.chatId,
            topicId: thread.topicId,
            topicMessageId: sent.message_id,
            contextText: context.contextText,
        });
    }

    private async replyParametersForStaff(chatId: number, message: Message, thread: SupportThread): Promise<ReplyParameters | undefined> {
        const repliedId = message.reply_to_message?.message_id;
        if (!repliedId) return undefined;
        const link = await this.deps.repo.findLinkByPrivateMessage(BigInt(chatId), repliedId);
        // Пара зі старої теми: reply на неї в новій темі Telegram не прийме.
        if (!link || link.threadId !== thread.id || link.topicId !== thread.topicId) return undefined;
        return withQuote({ message_id: link.topicMessageId, allow_sending_without_reply: true }, message);
    }

    /**
     * Копія в тему з двома відкатами: цитата не прийнялась (текст правили) — без
     * цитати; тему видалили руками — нова тема і повтор без відповіді.
     */
    private async copyIntoTopic(
        api: Api,
        thread: SupportThread,
        fromChatId: number,
        messageId: number,
        reply: ReplyParameters | undefined,
    ): Promise<{ thread: SupportThread; messageId: number }> {
        const options = (target: SupportThread, replyParameters?: ReplyParameters) => ({
            message_thread_id: target.topicId,
            ...(replyParameters ? { reply_parameters: replyParameters } : {}),
        });
        // Спроби від найповнішої: з цитатою → без цитати → без reply. Лише коли й без
        // reply не вийшло — це справді видалена тема, а не зламана відповідь.
        const attempts: (ReplyParameters | undefined)[] = [reply];
        if (reply?.quote) {
            const { quote: _quote, quote_position: _position, ...plain } = reply;
            attempts.push(plain);
        }
        if (reply) attempts.push(undefined);

        let lastError: unknown;
        for (const attempt of attempts) {
            try {
                const copied = await api.copyMessage(Number(thread.chatId), fromChatId, messageId, options(thread, attempt));
                return { thread, messageId: copied.message_id };
            } catch (error) {
                lastError = error;
                if (attempt?.quote && !isQuoteError(error) && !isTopicGoneError(error)) break;
            }
        }
        if (isTopicGoneError(lastError)) {
            const recreated = await this.deps.threads.recreateTopic(api, thread);
            const copied = await api.copyMessage(Number(recreated.chatId), fromChatId, messageId, options(recreated));
            return { thread: recreated, messageId: copied.message_id };
        }
        throw lastError;
    }

    private async flushStaffAlbum(api: Api, userId: string, chatId: number, items: Message[]) {
        const messages = [...items].sort((a, b) => a.message_id - b.message_id);
        try {
            let thread = await this.deps.threads.ensureThread(api, userId);
            const ids = messages.map(item => item.message_id);
            let copied: { message_id: number }[];
            try {
                copied = await api.copyMessages(Number(thread.chatId), chatId, ids, { message_thread_id: thread.topicId });
            } catch (error) {
                if (!isTopicGoneError(error)) throw error;
                thread = await this.deps.threads.recreateTopic(api, thread);
                copied = await api.copyMessages(Number(thread.chatId), chatId, ids, { message_thread_id: thread.topicId });
            }
            // Далі — лише запис і статус: альбом уже в темі, тож збій тут не «не вдалося» для неї.
            await this.recordStaffAlbum(api, thread, userId, chatId, messages, copied).catch(error => {
                logger.error({ err: error, userId, threadId: thread.id }, "Staff album delivered but not recorded");
            });
        } catch (error) {
            logger.error({ err: error, userId }, "Staff album could not reach the support topic");
            await this.tellStaffItFailed(api, chatId);
        }
    }

    private async recordStaffAlbum(api: Api, thread: SupportThread, userId: string, chatId: number, messages: Message[], copied: { message_id: number }[]) {
        // copyMessages мовчки пропускає те, що не може скопіювати: тоді не вгадуємо пари.
        if (copied.length === messages.length) {
            try {
                for (let index = 0; index < messages.length; index++) {
                    await this.deps.repo.addLink({
                        threadId: thread.id,
                        direction: "IN",
                        topicChatId: thread.chatId,
                        topicId: thread.topicId,
                        topicMessageId: copied[index]!.message_id,
                        privateChatId: BigInt(chatId),
                        privateMessageId: messages[index]!.message_id,
                        ...storedContent(messages[index]!),
                    });
                }
            } catch (error) {
                // Без пар зникнуть лише цитати й правки; статус і ✍ — ні.
                logger.error({ err: error, userId, threadId: thread.id }, "Staff album links could not be recorded");
            }
        }
        await this.afterStaffDelivery(api, thread, userId, chatId, messages[0]!, false, copied.map(item => item.message_id));
    }

    private async afterStaffDelivery(api: Api, thread: SupportThread, userId: string, chatId: number, message: Message, isAck: boolean, topicMessageIds: number[]) {
        const now = this.deps.now();
        const quietSince = thread.lastStaffAt;
        const updated = await this.deps.threads.applyStatus(api, thread, { kind: isAck ? "staff_ack" : "staff_question" });

        // ✍ — лише на останньому її повідомленні, як «Доставлено» в iMessage: з попереднього
        // знімаємо. Реакцію менеджера на ньому бот не чіпає — тоді позначку вже скинуто.
        const previousAck = updated.lastAckMessageId ?? thread.lastAckMessageId;
        if (previousAck && previousAck !== message.message_id) {
            await api.setMessageReaction(chatId, previousAck, []).catch(error => {
                logger.debug({ err: error }, "Previous delivery reaction could not be removed");
            });
        }
        const acked = await api.setMessageReaction(chatId, message.message_id, [{ type: "emoji", emoji: ACK_REACTION }])
            .then(() => true)
            .catch(error => {
                logger.debug({ err: error }, "Support delivery reaction could not be set");
                return false;
            });
        await this.deps.repo.update(updated.id, {
            lastStaffAt: now,
            ...(isAck ? {} : { lastQuestionAt: now }),
            lastAckMessageId: acked ? message.message_id : null,
        });
        const quiet = !quietSince || now.getTime() - quietSince.getTime() >= ACK_QUIET_MS;
        // Альбом — один тригер: сюди він приходить уже зібраним.
        const queued = isAck ? null : await this.queueSupportAi(thread.id, topicMessageIds, now);
        if (quiet && !isAck && queued !== "AUTOPILOT") {
            await api.sendMessage(chatId, STAFF_TEXTS["support-thread-ack"]).catch(error => {
                logger.warn({ err: error, userId }, "Support acknowledgement could not be sent");
            });
        }
        await this.deps.timeline(userId, "USER", messagePreview(message), { threadId: thread.id }).catch(error => {
            logger.warn({ err: error, userId }, "Support timeline event failed");
        });
    }

    /**
     * Job помічника на питання. Збій чи повільний Redis — null: підтвердження краще за тишу,
     * пересилання вже відбулось. Job, поставлена після тайм-ауту, однаково спрацює.
     */
    private async queueSupportAi(threadId: string, topicMessageIds: number[], at: Date): Promise<"COPILOT" | "AUTOPILOT" | null> {
        const ai = this.deps.supportAi;
        if (!ai) return null;
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<null>(resolve => {
            timer = setTimeout(() => {
                logger.warn({ threadId }, "Support AI job queueing is slow; acknowledgement kept");
                resolve(null);
            }, SUPPORT_AI_QUEUE_WAIT_MS);
        });
        const queued = Promise.resolve()
            .then(() => ai.onStaffQuestion(threadId, topicMessageIds, at))
            .catch(error => {
                logger.warn({ err: error, threadId }, "Support AI hook failed");
                return null;
            });
        try {
            return await Promise.race([queued, timeout]);
        } finally {
            clearTimeout(timer);
        }
    }

    /** Без await: пересилання не чекає Redis і не падає разом із помічником. */
    private notifySupportAi(threadId: string, call: (ai: SupportAiHooks) => Promise<void>) {
        const ai = this.deps.supportAi;
        if (!ai) return;
        Promise.resolve()
            .then(() => call(ai))
            .catch(error => logger.warn({ err: error, threadId }, "Support AI hook failed"));
    }

    private async tellStaffItFailed(api: Api, chatId: number) {
        await api.sendMessage(chatId, STAFF_TEXTS["support-thread-failed"]).catch(error => {
            logger.error({ err: error, chatId }, "Support failure notice could not be sent");
        });
    }
}

function withQuote(base: ReplyParameters, message: Message): ReplyParameters {
    const quote = message.quote;
    if (!quote?.text) return base;
    return { ...base, quote: quote.text, quote_position: quote.position };
}
