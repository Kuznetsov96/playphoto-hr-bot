import type { Api } from "grammy";
import { Composer } from "grammy";
import type { MyContext } from "../types/context.js";
import logger from "../core/logger.js";
import { getAdminRoleByTelegramId, hasPermission } from "../config/roles.js";
import { ADMIN_TEXTS } from "../constants/admin-texts.js";
import type { DraftDelivery } from "../services/support-relay-service.js";
import { collapsedCard, collapsedDraft, dismissDraft, dismissedLine, renderSent } from "../services/support-ai/copilot.js";
import type { RevertResult } from "../services/support-ai/autopilot.js";

/**
 * Кнопки чернетки помічника в темі (spec 2026-12-16 «Copilot»): ✅ Send і ✖;
 * під автовідповіддю автопілота — ↩ Not right.
 * 📋 Copy — `copy_text`, до бота не доходить. Лише ролі з SUPPORT_CHAT.
 */

const SEND_PATTERN = /^sai:s:([^:]+)$/;
const DISMISS_PATTERN = /^sai:x:([^:]+)$/;
const REVERT_PATTERN = /^sai:r:([^:]+)$/;
/** Двоє натиснули Send одночасно: друге — «Already sent». */
export const SEND_LOCK_MS = 30_000;

export type SupportAiCallbackDeps = {
    isSupportTeam(telegramId: number): boolean;
    /** `SET support-ai:send:<draftId> NX PX 30000`; false — хтось уже надсилає чи надіслав. */
    acquireSendLock(draftId: string): Promise<boolean>;
    releaseSendLock(draftId: string): Promise<void>;
    sendDraft(api: Api, draftId: string, actor: { id: number; firstName: string }): Promise<DraftDelivery>;
    /** Текст чернетки для згорнутої картки; null — вже надіслано чи закрито. */
    dismiss(draftId: string, at: Date): Promise<{ reply: string | null } | null>;
    /** `SET support-ai:revert:<draftId> NX PX 30000`; false — хтось уже скасовує. */
    acquireRevertLock(draftId: string): Promise<boolean>;
    revert(api: Api, draftId: string, actor: { id: number; firstName: string }): Promise<RevertResult>;
    now(): Date;
};

const sendLockKey = (draftId: string) => `support-ai:send:${draftId}`;
const revertLockKey = (draftId: string) => `support-ai:revert:${draftId}`;

export const defaultSupportAiCallbackDeps: SupportAiCallbackDeps = {
    isSupportTeam: telegramId => hasPermission(getAdminRoleByTelegramId(BigInt(telegramId)), "SUPPORT_CHAT"),
    async acquireSendLock(draftId) {
        const { redis } = await import("../core/redis.js");
        return (await redis.set(sendLockKey(draftId), "1", "PX", SEND_LOCK_MS, "NX")) === "OK";
    },
    async releaseSendLock(draftId) {
        const { redis } = await import("../core/redis.js");
        await redis.del(sendLockKey(draftId));
    },
    async sendDraft(api, draftId, actor) {
        const { supportRelayService } = await import("../services/support-thread-runtime.js");
        return supportRelayService.sendDraftToStaff(api, draftId, actor);
    },
    dismiss: (draftId, at) => dismissDraft(draftId, at),
    async acquireRevertLock(draftId) {
        const { redis } = await import("../core/redis.js");
        return (await redis.set(revertLockKey(draftId), "1", "PX", SEND_LOCK_MS, "NX")) === "OK";
    },
    async revert(api, draftId, actor) {
        const { revertAutoReply } = await import("../services/support-ai/autopilot.js");
        return revertAutoReply(api, draftId, actor);
    },
    now: () => new Date(),
};

async function collapseHere(ctx: MyContext, html: string): Promise<void> {
    await ctx.editMessageText(html, { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } }).catch(error => {
        logger.warn({ err: error, data: ctx.callbackQuery?.data }, "Support AI draft message could not be updated");
    });
}

async function send(ctx: MyContext, draftId: string, actor: { id: number; firstName: string }, deps: SupportAiCallbackDeps): Promise<void> {
    if (!(await deps.acquireSendLock(draftId))) {
        await ctx.answerCallbackQuery(ADMIN_TEXTS["support-ai-ans-already-sent"]).catch(() => undefined);
        return;
    }
    let result: DraftDelivery;
    try {
        result = await deps.sendDraft(ctx.api, draftId, actor);
    } catch (error) {
        logger.error({ err: error, draftId }, "Support AI draft send failed");
        await deps.releaseSendLock(draftId).catch(() => undefined);
        await ctx.answerCallbackQuery({ text: ADMIN_TEXTS["support-thread-ans-failed"], show_alert: true }).catch(() => undefined);
        return;
    }

    if (result.kind === "sent") {
        // Лок лишається до кінця строку: повторне натискання — «Already sent».
        await collapseHere(ctx, renderSent(actor.firstName, result.reply));
        await ctx.answerCallbackQuery(ADMIN_TEXTS["support-ai-ans-sent"]).catch(() => undefined);
        return;
    }
    // Не надіслано — лок знімаємо: після помилки можна натиснути ще раз.
    await deps.releaseSendLock(draftId).catch(() => undefined);
    if (result.kind === "manual") {
        await ctx.answerCallbackQuery({ text: ADMIN_TEXTS["support-ai-ans-manual"], show_alert: true }).catch(() => undefined);
        return;
    }
    if (result.kind === "outdated") {
        if (result.collapse) await collapseHere(ctx, collapsedDraft("OUTDATED", result.reply));
        await ctx.answerCallbackQuery({ text: ADMIN_TEXTS["support-ai-ans-outdated"], show_alert: true }).catch(() => undefined);
        return;
    }
    await ctx.answerCallbackQuery({ text: result.text, show_alert: true }).catch(() => undefined);
}

async function dismiss(ctx: MyContext, draftId: string, actor: { id: number; firstName: string }, deps: SupportAiCallbackDeps): Promise<void> {
    const dismissed = await deps.dismiss(draftId, deps.now());
    if (!dismissed) {
        await ctx.answerCallbackQuery(ADMIN_TEXTS["support-ai-ans-closed"]).catch(() => undefined);
        return;
    }
    await collapseHere(ctx, collapsedCard(dismissedLine(actor.firstName), dismissed.reply));
    await ctx.answerCallbackQuery(ADMIN_TEXTS["support-ai-ans-dismissed"]).catch(() => undefined);
}

async function revert(ctx: MyContext, draftId: string, actor: { id: number; firstName: string }, deps: SupportAiCallbackDeps): Promise<void> {
    if (!(await deps.acquireRevertLock(draftId))) {
        await ctx.answerCallbackQuery(ADMIN_TEXTS["support-ai-ans-closed"]).catch(() => undefined);
        return;
    }
    const result = await deps.revert(ctx.api, draftId, actor);
    if (result.kind === "closed") {
        await ctx.answerCallbackQuery(ADMIN_TEXTS["support-ai-ans-closed"]).catch(() => undefined);
        return;
    }
    await collapseHere(ctx, result.html);
    await ctx.answerCallbackQuery(ADMIN_TEXTS["support-ai-ans-reverted"]).catch(() => undefined);
}

export async function supportAiCallback(ctx: MyContext, deps: SupportAiCallbackDeps = defaultSupportAiCallbackDeps): Promise<void> {
    const data = ctx.callbackQuery?.data ?? "";
    const from = ctx.from;
    if (!from || !deps.isSupportTeam(from.id)) {
        await ctx.answerCallbackQuery({ text: ADMIN_TEXTS["support-thread-ans-team-only"], show_alert: true }).catch(() => undefined);
        return;
    }
    const actor = { id: from.id, firstName: from.first_name };
    try {
        const sendMatch = SEND_PATTERN.exec(data);
        if (sendMatch) {
            await send(ctx, sendMatch[1]!, actor, deps);
            return;
        }
        const dismissMatch = DISMISS_PATTERN.exec(data);
        if (dismissMatch) {
            await dismiss(ctx, dismissMatch[1]!, actor, deps);
            return;
        }
        const revertMatch = REVERT_PATTERN.exec(data);
        if (revertMatch) await revert(ctx, revertMatch[1]!, actor, deps);
    } catch (error) {
        logger.error({ err: error, data }, "Support AI button failed");
        await ctx.answerCallbackQuery({ text: ADMIN_TEXTS["support-thread-ans-failed"], show_alert: true }).catch(() => undefined);
    }
}

export const supportAiCallbackHandlers = new Composer<MyContext>();

// Кнопки працюють і після відкату прапорця: показані чернетки лишаються в темах.
supportAiCallbackHandlers.callbackQuery([SEND_PATTERN, DISMISS_PATTERN, REVERT_PATTERN], ctx => supportAiCallback(ctx));
