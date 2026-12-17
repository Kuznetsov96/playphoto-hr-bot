import { InlineKeyboard, type Api } from "grammy";
import type { SupportAiDraft, SupportThread } from "@prisma/client";
import { ADMIN_TEXTS } from "../../constants/admin-texts.js";
import { STAFF_TEXTS } from "../../constants/staff-texts.js";
import logger from "../../core/logger.js";
import prisma from "../../db/core.js";
import type { NewLink } from "../../repositories/support-thread-repository.js";
import type { EscalationPerson } from "../support-escalation-service.js";
import { collapsedCard, defaultCopilotDeps, DISMISS_CALLBACK, postDraft, renderDraft, showCopilotDraft, VOICE_HINT, type CopilotDeps, type DraftView, type RenderedDraft } from "./copilot.js";
import type { DraftResult } from "./drafter.js";
import { redactForAi } from "./redact.js";
import { claimPending, FOLLOW_UP_WINDOW_MS, followUpSince } from "./scheduler.js";
import { loadSettings, nextHumanWeekday, type SupportAiSettings } from "./settings.js";

/**
 * Autopilot (spec 2026-12-16 «Autopilot: правила», уточнення 3–5): у дні вихідних
 * менеджерки бот сам відповідає на дозволені теми, решті — коротке утримання,
 * а черговий отримує сповіщення лише для термінового, чутливого чи голосового.
 */

export const REVERT_CALLBACK = "sai:r:";
/** Людина в розмові за останні 30 хв — автопілот у цій темі мовчить (лише чернетка). */
export const HUMAN_ACTIVE_MS = 30 * 60_000;
/** Утримання фотографині — не частіше разу на 2 год на тему. */
export const HOLD_COOLDOWN_MS = 7_200_000;
/**
 * Автовідповідь у темі за 12 год, після якої людина не відповідала: наступне питання — вже
 * «не допомогло». Друга автовідповідь не йде, а черговий отримує сповіщення, як обіцяє підпис
 * «Якщо не допомогло — напиши, передамо черговому». Вікно — scheduler.ts (там же ставиться
 * `followUp` у job, щоб і в день Copilot це питання дійшло сюди).
 */
export { FOLLOW_UP_WINDOW_MS };

/** Дні тижня в знахідному відмінку для «Відповімо в … зранку» (0=Sun…6=Sat). */
export const WEEKDAY_ACCUSATIVE = ["неділю", "понеділок", "вівторок", "середу", "четвер", "п’ятницю", "суботу"] as const;

/** «у» перед в/ф (милозвучність: «у вівторок»), інакше «в»: «в неділю», «в п’ятницю». */
export function onWeekday(day: number): string {
    const name = WEEKDAY_ACCUSATIVE[day]!;
    return `${/^[вф]/u.test(name) ? "у" : "в"} ${name}`;
}

/** Звичайне утримання: день людей, якщо він ще попереду; інакше — без дня. */
export function normalHoldText(now: Date, settings: SupportAiSettings): string {
    const day = nextHumanWeekday(now, settings);
    return day === null ? STAFF_TEXTS["support-ai-hold-normal-soon"] : STAFF_TEXTS["support-ai-hold-normal"]({ when: onWeekday(day) });
}

export type AutopilotResult = DraftResult & { flagged: string[] };
export type AutopilotReason = "drafted" | "stale" | "voice" | "failed";
export type AutopilotOutcome = "AUTO_SENT" | "HELD" | "FAILED" | "COPILOT" | "CLOSED";

type DraftRow = Pick<SupportAiDraft, "id" | "threadId" | "triggerTopicMessageIds">;
type Thread = Pick<SupportThread, "id" | "userId" | "chatId" | "topicId" | "status" | "escalatedToTelegramId" | "lastSupportAt">;
type Link = { direction: string; privateChatId: bigint | null; privateMessageId: number | null };

export type AutopilotDeps = {
    loadSettings(): Promise<SupportAiSettings>;
    /** Єдиний вихід з PENDING (scheduler.claimPending). */
    claimPending(id: string, next: string): Promise<boolean>;
    /** Свіжий стан теми: людина могла відповісти, поки модель думала. */
    findThread(id: string): Promise<Thread | null>;
    getStaffChatId(userId: string): Promise<number | null>;
    findLinkByTopicMessage(chatId: bigint, topicMessageId: number): Promise<Link | null>;
    addLink(link: NewLink): Promise<void>;
    timeline(userId: string, text: string, meta: Record<string, unknown>): Promise<void>;
    /**
     * Утримання раз на 2 год: звичайне — `SET support-ai:hold:<threadId> NX PX 7200000`;
     * термінове — свій ключ `support-ai:hold-urgent:<threadId>`, тож термінове після
     * звичайного ще раз дозволене, а звичайне після термінового — ні. false — вже було.
     */
    acquireHold(threadId: string, urgent: boolean): Promise<boolean>;
    /** Утримання не дійшло: термінове звільняє і свій, і звичайний ключ, який поставило. */
    releaseHold(threadId: string, urgent: boolean): Promise<void>;
    /** У темі є AUTO_SENT, створена не раніше `since`. */
    hasRecentAutoReply(threadId: string, since: Date): Promise<boolean>;
    /** Номер повідомлення в темі для рядка; false — рядок уже не в `outcome`. */
    attachMessage(id: string, outcome: "AUTO_SENT" | "HELD", topicMessageId: number): Promise<boolean>;
    /** Автовідповідь не дійшла: AUTO_SENT → FAILED. */
    markSendFailed(id: string, at: Date): Promise<void>;
    page(api: Api, threadId: string, target: EscalationPerson, caller: { id: number; firstName: string }): Promise<void>;
    copilot: CopilotDeps;
};

const holdKey = (threadId: string) => `support-ai:hold:${threadId}`;
const urgentHoldKey = (threadId: string) => `support-ai:hold-urgent:${threadId}`;

export function defaultAutopilotDeps(api: Api, claim: AutopilotDeps["claimPending"] = (id, next) => claimPending(id, next)): AutopilotDeps {
    return {
        loadSettings,
        claimPending: claim,
        findThread: id => prisma.supportThread.findUnique({ where: { id } }),
        async getStaffChatId(userId) {
            const user = await prisma.user.findUnique({ where: { id: userId }, select: { telegramId: true } });
            return user ? Number(user.telegramId) : null;
        },
        async findLinkByTopicMessage(chatId, topicMessageId) {
            const { supportThreadRepository } = await import("../../repositories/support-thread-repository.js");
            return supportThreadRepository.findLinkByTopicMessage(chatId, topicMessageId);
        },
        async addLink(link) {
            const { supportThreadRepository } = await import("../../repositories/support-thread-repository.js");
            await supportThreadRepository.addLink(link);
        },
        async timeline(userId, text, meta) {
            const { timelineRepository } = await import("../../repositories/timeline-repository.js");
            await timelineRepository.createEvent(userId, "MESSAGE", "SYSTEM", text, meta);
        },
        async acquireHold(threadId, urgent) {
            const { redis } = await import("../../core/redis.js");
            if (!urgent) return (await redis.set(holdKey(threadId), "1", "PX", HOLD_COOLDOWN_MS, "NX")) === "OK";
            if ((await redis.set(urgentHoldKey(threadId), "1", "PX", HOLD_COOLDOWN_MS, "NX")) !== "OK") return false;
            // Після термінового звичайне 2 год не надсилається.
            await redis.set(holdKey(threadId), "1", "PX", HOLD_COOLDOWN_MS);
            return true;
        },
        async releaseHold(threadId, urgent) {
            const { redis } = await import("../../core/redis.js");
            if (urgent) await redis.del(urgentHoldKey(threadId), holdKey(threadId));
            else await redis.del(holdKey(threadId));
        },
        async hasRecentAutoReply(threadId, since) {
            return (await prisma.supportAiDraft.count({ where: { threadId, outcome: "AUTO_SENT", createdAt: { gte: since } } })) > 0;
        },
        async attachMessage(id, outcome, topicMessageId) {
            const { count } = await prisma.supportAiDraft.updateMany({ where: { id, outcome }, data: { topicMessageId } });
            return count > 0;
        },
        async markSendFailed(id, at) {
            await prisma.supportAiDraft.updateMany({ where: { id, outcome: "AUTO_SENT" }, data: { outcome: "FAILED", resolvedAt: at } });
        },
        async page(pageApi, threadId, target, caller) {
            const { supportEscalationService } = await import("../support-thread-runtime.js");
            await supportEscalationService.call(pageApi, threadId, target, caller);
        },
        copilot: defaultCopilotDeps(api, id => claim(id, "SHOWN")),
    };
}

const BOT_META = { bot: "support-ai" } as const;
const BOT_CALLER = { id: 0, firstName: ADMIN_TEXTS["support-ai-caller"] };

const VOICE_VIEW: DraftView = { reply: null, hint: VOICE_HINT, category: "other", urgency: "normal", sensitive: false, flagged: [] };

function escapeHtml(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function lastTrigger(draft: DraftRow): number | null {
    return draft.triggerTopicMessageIds.length > 0 ? Math.max(...draft.triggerTopicMessageIds) : null;
}

function canAutoSend(r: AutopilotResult, s: SupportAiSettings): r is AutopilotResult & { reply: string } {
    return Boolean(r.reply)
        && s.allowedCategories.includes(r.category)
        && r.confidence === "high"
        && !r.needsHuman
        && !r.sensitive
        && r.flagged.length === 0;
}

/** Кнопки чернетки, які лишаються: `keep` — для callback-кнопок (Copy без callback лишається завжди). */
function keepButtons(rendered: RenderedDraft, keep: (callbackData: string) => boolean): RenderedDraft {
    const rows = rendered.reply_markup?.inline_keyboard
        .map(row => row.filter(button => !("callback_data" in button) || keep(button.callback_data)))
        .filter(row => row.length > 0) ?? [];
    return rows.length > 0 ? { html: rendered.html, reply_markup: new InlineKeyboard(rows) } : { html: rendered.html };
}

/** Утримана чернетка: Send немає (рядок HELD), Copy і ✖ — щоб закрити картку руками. */
function heldDraft(view: DraftView, draftId: string, holdNote: string | null): RenderedDraft {
    const rendered = keepButtons(renderDraft(view, draftId), data => data.startsWith(DISMISS_CALLBACK));
    return holdNote ? { ...rendered, html: `${rendered.html}\n${holdNote}` } : rendered;
}

/** Автовідповідь не дійшла (рядок FAILED): лише Copy. */
function copyOnly(rendered: RenderedDraft): RenderedDraft {
    return keepButtons(rendered, () => false);
}

export function renderAutoSent(reply: string, draftId: string): RenderedDraft {
    return {
        html: `${ADMIN_TEXTS["support-ai-auto-sent"]}\n<blockquote>${escapeHtml(reply)}</blockquote>`,
        reply_markup: new InlineKeyboard().text(ADMIN_TEXTS["support-ai-btn-revert"], `${REVERT_CALLBACK}${draftId}`),
    };
}

export function renderReverted(name: string, reply: string): string {
    return collapsedCard(ADMIN_TEXTS["support-ai-reverted-by"]({ name: escapeHtml(name) }), reply);
}

/** Текст фотографині цитатою до її останнього повідомлення, як звичайна відповідь з теми. */
async function sendToPhotographer(api: Api, deps: AutopilotDeps, thread: Thread, draft: DraftRow, text: string): Promise<{ staffChatId: number; messageId: number } | null> {
    const staffChatId = await deps.getStaffChatId(thread.userId);
    if (!staffChatId) return null;
    const trigger = lastTrigger(draft);
    const link = trigger !== null ? await deps.findLinkByTopicMessage(thread.chatId, trigger) : null;
    const quoteTo = link?.direction === "IN" && link.privateMessageId && link.privateChatId && Number(link.privateChatId) === staffChatId
        ? { message_id: link.privateMessageId, allow_sending_without_reply: true as const }
        : undefined;
    const sent = await api.sendMessage(staffChatId, text, quoteTo ? { reply_parameters: quoteTo } : {});
    return { staffChatId, messageId: sent.message_id };
}

/**
 * Чи була автовідповідь у темі за 12 год без відповіді людини після неї; збій перевірки — як
 * була: краще сповіщення, ніж друга автовідповідь. `flagged` — scheduler уже визначив
 * «не допомогло» при постановці job: так і лишається, навіть якщо вікно минуло, поки job чекала.
 */
async function isFollowUp(deps: AutopilotDeps, thread: Thread, now: Date, flagged: boolean): Promise<boolean> {
    if (flagged) return true;
    try {
        return await deps.hasRecentAutoReply(thread.id, followUpSince(now, thread.lastSupportAt));
    } catch (error) {
        logger.warn({ err: error, threadId: thread.id }, "Support AI could not check for a recent auto-reply; treating as a follow-up");
        return true;
    }
}

function onCall(settings: SupportAiSettings): EscalationPerson | null {
    return settings.onCallTelegramId ? { telegramId: settings.onCallTelegramId, label: ADMIN_TEXTS["support-ai-oncall-label"] } : null;
}

async function pageOnCall(api: Api, deps: AutopilotDeps, settings: SupportAiSettings, thread: Thread, caller: { id: number; firstName: string }): Promise<void> {
    const target = onCall(settings);
    if (!target) {
        logger.warn({ threadId: thread.id }, "Support AI on-call is not configured; nobody paged");
        return;
    }
    await deps.page(api, thread.id, target, caller).catch(error => {
        logger.error({ err: error, threadId: thread.id }, "Support AI could not page the on-call");
    });
}

async function autoSend(api: Api, deps: AutopilotDeps, thread: Thread, draft: DraftRow, r: AutopilotResult & { reply: string }, now: Date): Promise<AutopilotOutcome> {
    const text = `${r.reply}\n\n${STAFF_TEXTS["support-ai-auto-footer"]}`;
    let delivered: { staffChatId: number; messageId: number } | null;
    try {
        delivered = await sendToPhotographer(api, deps, thread, draft, text);
    } catch (error) {
        logger.warn({ err: error, threadId: thread.id, draftId: draft.id }, "Support AI auto-reply could not reach the photographer");
        delivered = null;
    }
    if (!delivered) {
        // Не дійшло — рядок FAILED, чернетка в темі для чергового.
        await deps.markSendFailed(draft.id, now);
        await postDraft(api, thread, copyOnly(renderDraft(r, draft.id)), lastTrigger(draft)).catch(error => {
            logger.error({ err: error, draftId: draft.id }, "Support AI draft could not be posted after a failed auto-reply");
        });
        return "FAILED";
    }

    // Фотографиня вже отримала: далі лише запис, без повторів.
    try {
        const mirrorId = await postDraft(api, thread, renderAutoSent(r.reply, draft.id), lastTrigger(draft));
        await deps.attachMessage(draft.id, "AUTO_SENT", mirrorId);
        // OUT-пара на дзеркало: свайп фотографині по автовідповіді цитує його в темі.
        await deps.addLink({
            threadId: thread.id,
            direction: "OUT",
            topicChatId: thread.chatId,
            topicId: thread.topicId,
            topicMessageId: mirrorId,
            privateChatId: BigInt(delivered.staffChatId),
            privateMessageId: delivered.messageId,
            text: redactForAi(text),
            mediaKind: null,
            mediaFileId: null,
        });
    } catch (error) {
        logger.error({ err: error, threadId: thread.id, draftId: draft.id }, "Support AI auto-reply delivered but not mirrored");
    }
    await deps.timeline(thread.userId, text, { threadId: thread.id, ...BOT_META, draftId: draft.id }).catch(error => {
        logger.warn({ err: error, threadId: thread.id }, "Support AI timeline event failed");
    });
    return "AUTO_SENT";
}

async function sendHold(api: Api, deps: AutopilotDeps, settings: SupportAiSettings, thread: Thread, draft: DraftRow, urgent: boolean, now: Date): Promise<boolean> {
    if (!(await deps.acquireHold(thread.id, urgent))) return false;
    const text = urgent ? STAFF_TEXTS["support-ai-hold-urgent"] : normalHoldText(now, settings);
    let delivered: { staffChatId: number; messageId: number } | null;
    try {
        delivered = await sendToPhotographer(api, deps, thread, draft, text);
    } catch (error) {
        logger.warn({ err: error, threadId: thread.id }, "Support AI hold message could not reach the photographer");
        delivered = null;
    }
    if (!delivered) {
        // Не дійшло (чи немає куди слати) — наступне питання спробує ще раз.
        await deps.releaseHold(thread.id, urgent).catch(error => {
            logger.warn({ err: error, threadId: thread.id }, "Support AI hold slot could not be released");
        });
        return false;
    }
    await deps.timeline(thread.userId, text, { threadId: thread.id, ...BOT_META, draftId: draft.id }).catch(error => {
        logger.warn({ err: error, threadId: thread.id }, "Support AI timeline event failed");
    });
    return true;
}

async function hold(api: Api, deps: AutopilotDeps, settings: SupportAiSettings, thread: Thread, draft: DraftRow, view: DraftView | null, opts: { urgent: boolean; page: boolean; now: Date }): Promise<void> {
    const sent = await sendHold(api, deps, settings, thread, draft, opts.urgent, opts.now);
    // Слід утримання в темі: команда бачить, що фотографиня вже отримала відповідь бота.
    const note = sent ? ADMIN_TEXTS["support-ai-hold-sent"]({ urgency: opts.urgent ? "urgent" : "normal" }) : null;

    if (view) {
        try {
            const topicMessageId = await postDraft(api, thread, heldDraft(view, draft.id, note), lastTrigger(draft));
            await deps.attachMessage(draft.id, "HELD", topicMessageId);
        } catch (error) {
            logger.error({ err: error, draftId: draft.id }, "Support AI held draft could not be posted");
        }
    } else if (note) {
        await postDraft(api, thread, { html: note }, lastTrigger(draft)).catch(error => {
            logger.warn({ err: error, draftId: draft.id }, "Support AI hold note could not be posted");
        });
    }

    // Черговий уже покликаний і тему не повернули — вдруге не смикаємо.
    const target = onCall(settings);
    const alreadyCalled = thread.status === "ESCALATED" && target !== null && thread.escalatedToTelegramId !== null
        && Number(thread.escalatedToTelegramId) === target.telegramId;
    if (opts.page && !alreadyCalled) await pageOnCall(api, deps, settings, thread, BOT_CALLER);
}

/**
 * Порядок (spec «Autopilot: правила»): людина в розмові → як Copilot; автовідповідь у темі
 * за 12 год → термінове утримання і черговий; дозволена тема з упевненою відповіддю →
 * автовідповідь; інакше утримання. Перед будь-яким надсиланням —
 * `claimPending`: false означає, що відповіла людина чи прийшло нове, — нічого не шлемо.
 * `r` null — без моделі: застаріла job, голосове чи збій (рядок уже FAILED).
 * `opts.followUp` — job поставлена як «не допомогло» (scheduler): лише термінове утримання й
 * черговий, також у день Copilot; модельна чернетка — карткою утримання в темі (Copy, без Send).
 */
export async function applyAutopilot(
    api: Api,
    thread: Thread,
    r: AutopilotResult | null,
    draft: DraftRow,
    now: Date,
    reason: AutopilotReason,
    deps: AutopilotDeps = defaultAutopilotDeps(api),
    opts: { followUp?: boolean } = {},
): Promise<AutopilotOutcome> {
    const flagged = opts.followUp === true;
    const settings = await deps.loadSettings();
    const fresh = (await deps.findThread(thread.id)) ?? thread;
    const humanActive = Boolean(fresh.lastSupportAt && now.getTime() - fresh.lastSupportAt.getTime() < HUMAN_ACTIVE_MS);

    if (reason === "failed") {
        // Рядок уже FAILED (worker): claim не потрібен; людина в розмові — тиша.
        if (humanActive) return "COPILOT";
        const followUp = await isFollowUp(deps, fresh, now, flagged);
        await hold(api, deps, settings, fresh, draft, null, { urgent: followUp, page: followUp, now });
        return "FAILED";
    }

    if (humanActive) {
        const view = r ?? (reason === "voice" ? VOICE_VIEW : null);
        if (view) {
            await showCopilotDraft(draft as SupportAiDraft, view, fresh, deps.copilot);
        } else {
            // Застаріла job без моделі: показати нічого, рядок закрити.
            await deps.claimPending(draft.id, "OUTDATED");
        }
        return "COPILOT";
    }

    const view = r ?? (reason === "voice" ? VOICE_VIEW : null);
    if (await isFollowUp(deps, fresh, now, flagged)) {
        // Після автовідповіді вона пише знову — значить, не допомогло: до чергового.
        if (!(await deps.claimPending(draft.id, "HELD"))) return "CLOSED";
        await hold(api, deps, settings, fresh, draft, view, { urgent: true, page: true, now });
        return "HELD";
    }

    if (r && canAutoSend(r, settings)) {
        if (!(await deps.claimPending(draft.id, "AUTO_SENT"))) return "CLOSED";
        return autoSend(api, deps, fresh, draft, r, now);
    }

    if (!(await deps.claimPending(draft.id, "HELD"))) return "CLOSED";
    const urgent = r?.urgency === "urgent";
    await hold(api, deps, settings, fresh, draft, view, { urgent, page: urgent || Boolean(r?.sensitive) || reason === "voice", now });
    return "HELD";
}

/** `html` — чим замінити дзеркало в темі: хто забрав і що було надіслано. */
export type RevertResult = { kind: "reverted"; html: string } | { kind: "closed" };

export type RevertDeps = {
    /** AUTO_SENT → AUTO_REVERTED; null — вже скасовано чи не автовідповідь. */
    revert(id: string, at: Date): Promise<{ threadId: string; reply: string | null } | null>;
    findThread(id: string): Promise<Thread | null>;
    loadSettings(): Promise<SupportAiSettings>;
    page: AutopilotDeps["page"];
    now(): Date;
};

export const defaultRevertDeps: RevertDeps = {
    async revert(id, at) {
        const { count } = await prisma.supportAiDraft.updateMany({ where: { id, outcome: "AUTO_SENT" }, data: { outcome: "AUTO_REVERTED", resolvedAt: at } });
        if (count === 0) return null;
        return prisma.supportAiDraft.findUnique({ where: { id }, select: { threadId: true, reply: true } });
    },
    findThread: id => prisma.supportThread.findUnique({ where: { id } }),
    loadSettings,
    async page(api, threadId, target, caller) {
        const { supportEscalationService } = await import("../support-thread-runtime.js");
        await supportEscalationService.call(api, threadId, target, caller);
    },
    now: () => new Date(),
};

/** `↩ Not right — I'll answer`: позначка знімається, черговий отримує сповіщення. */
export async function revertAutoReply(api: Api, draftId: string, actor: { id: number; firstName: string }, deps: RevertDeps = defaultRevertDeps): Promise<RevertResult> {
    const row = await deps.revert(draftId, deps.now());
    if (!row) return { kind: "closed" };
    const thread = await deps.findThread(row.threadId);
    const target = thread ? onCall(await deps.loadSettings()) : null;
    if (thread && !target) logger.warn({ threadId: thread.id }, "Support AI on-call is not configured; nobody paged");
    // Забрав сам черговий — кликати його ж немає сенсу.
    if (thread && target && target.telegramId !== actor.id) {
        await deps.page(api, thread.id, target, actor).catch(error => {
            logger.error({ err: error, threadId: thread.id }, "Support AI could not page the on-call after a revert");
        });
    }
    return { kind: "reverted", html: renderReverted(actor.firstName, row.reply ?? "") };
}
