import { STAFF_TEXTS } from "../constants/staff-texts.js";
import { Composer } from "grammy";
import type { MyContext } from "../types/context.js";
import { adminMenu, adminHandlers } from "./admin/index.js";
import { commandHandlers } from "./commands.js";
import { bookingHandlers } from "./booking.js";
import { staffModule } from "../modules/staff/index.js";
import { candidateModule } from "../modules/candidate/index.js";
import { userRepository } from "../repositories/user-repository.js";
import logger from "../core/logger.js";
import { staffSupportHandlers, handleSupportGroupMessage } from "../modules/staff/handlers/support.js";
import { supportThreadHandlers } from "./support-threads.js";
import { supportAiCallbackHandlers } from "./support-ai-callbacks.js";
import { shouldShieldStaleCallback } from "../utils/stale-callback.js";
import { handleStaffThreadMessage } from "../modules/staff/handlers/support-thread-entry.js";
import { sendAdminOutboundMessage } from "./admin/utils.js";
import { SUPPORT_THREADS_ENABLED, TEAM_CHATS } from "../config.js";
import { supportHandlers, handleSupportMessage } from "./support.js";
import { staffLogisticsHandlers } from "../modules/staff/handlers/logistics.js";
import { preferencesHandlers } from "./preferences-flow.js";
import { shootTaskHandlers } from "./shoot-tasks.js";
import { seekerHandlers } from "./seeker.js";
import { registerTrainingReviewHandlers } from "./training-review.js";
import { bot } from "../core/bot.js";
import { shouldRouteMessageToPrivateRoleFlows } from "../utils/message-routing.js";
import { accessHandlers } from "./access.js";
import { broadcastService } from "../services/broadcast.js";
import { CANDIDATE_TEXTS } from "../constants/candidate-texts.js";
import { ADMIN_TEXTS } from "../constants/admin-texts.js";
import { extractFirstName } from "../utils/string-utils.js";
import { slotBuilderHandlers } from "./slot-builder.js";
import { leadsHandlers } from "./leads.js";
import { buildSignedCallback, readCallbackPayload } from "../utils/signed-callback.js";
import { ScreenManager } from "../utils/screen-manager.js";
import { escapeHtml } from "./admin/utils.js";
import { logBusinessEvent } from "../core/log-events.js";
import prisma from "../db/core.js";
import {
    SCHEDULE_NOTIFICATION_REPLACEMENT_CALLBACK,
    SCHEDULE_NOTIFICATION_SCHEDULE_CALLBACK
} from "../constants/schedule-notification-callbacks.js";
import { awsBusinessClient } from "../services/aws-business-client.js";
import {
    OPEN_SHIFT_OFFER_ACCEPT_CALLBACK_CODE,
    OPEN_SHIFT_OFFER_DECLINE_CALLBACK_CODE,
    OPEN_SHIFT_UNDO_CALLBACK_CODE,
    REPLACEMENT_OFFER_ACCEPT_CALLBACK_CODE,
    REPLACEMENT_OFFER_DECLINE_CALLBACK_CODE,
    REPLACEMENT_REVERT_CALLBACK_CODE,
    REPLACEMENT_REVERT_CONFIRM_CALLBACK_CODE,
    undoOpenShiftAcceptanceAsCandidate,
} from "../services/replacement-notification-dispatcher.js";
import { REPLACEMENT_UNDO_CALLBACK_CODE } from "../services/schedule-notification-dispatcher.js";
import {
    answerOfferCallback,
    defaultReplacementCallbackDeps,
    ownerRevertCallback,
    undoAcceptanceCallback,
} from "./replacement-callbacks.js";

export const handlers = new Composer<MyContext>();

// 1. Pass-through debug entry (the Telegram-ID blocklist gate lives in core/bot.ts)

handlers.use(async (ctx, next) => {
    // logger.info(`🔍 [DEBUG] Handlers Entry: ${ctx.update.update_id}`);
    await next();
});

// Решение владельца по голосовому кандидатки и его ответ-совет. До всех общих
// обработчиков лички: ответ на подсказку не должен попасть в preferences/support/роли,
// всё остальное handleTrainingFeedback отдаёт дальше через next().
registerTrainingReviewHandlers(handlers);

// Preferences flow must be global (accessible to staff via PM and admins via stats)
handlers.use(preferencesHandlers);

// Кнопки нагадувань фотографу про зйомки (план 4): sdp/sdd/sdc/sdb/sds, підписані, за ref.
handlers.use(shootTaskHandlers);

// Кнопки сповіщень «Пошук людей» у групі рекрутерів (sk:c/r/u/t); лише з SEEKER_CHAT_ID.
handlers.use(seekerHandlers);

// 0. Menus should be handled at root level now

// Staff Shield: Intercept old/invalid callbacks from active staff
handlers.on("callback_query:data", async (ctx, next) => {
    const data = ctx.callbackQuery.data;

    // If it's a known new callback or menu callback, let it pass
    if (!shouldShieldStaleCallback(data, ctx.chat?.type)) {
        return next();
    }

    // Check if user is active staff (but NOT admin — admins have their own handlers)
    const telegramId = ctx.from?.id;
    if (telegramId) {
        const { getAdminRoleByTelegramId } = await import("../config/roles.js");
        if (getAdminRoleByTelegramId(BigInt(telegramId))) {
            // Admin user — don't intercept, let admin handlers process
            return next();
        }

        const user = await userRepository.findWithStaffProfileByTelegramId(BigInt(telegramId));
        if (user?.staffProfile?.isActive) {
            logger.debug({ telegramId, data }, "Staff shield intercepted stale callback");
            await ctx.answerCallbackQuery(STAFF_TEXTS["stale-button-popup"]);

            // Apple Style: Auto-cleanup of stale context
            try {
                await ctx.deleteMessage();
            } catch (e) {
                // Ignore if already deleted
            }

            const { showStaffHub } = await import("../modules/staff/handlers/menu.js");
            await showStaffHub(ctx, true); // forceNew = true to ensure a fresh clean menu
            return;
        }

        // Fired staff (staffProfile exists but isActive=false): silently discard stale callbacks
        if (user?.staffProfile && !user.staffProfile.isActive) {
            logger.debug({ telegramId, data }, "Staff shield discarded callback for inactive staff");
            await ctx.answerCallbackQuery(STAFF_TEXTS["stale-button-deactivated-popup"]).catch(() => { });
            return;
        }
    }

    await next();
});

// Leads Handler (Topics Management)
handlers.use(leadsHandlers);

// 1. Core System Handlers (High Priority: Support, HR, Admin, Mentor, Commands)
handlers.use(commandHandlers);
handlers.use(accessHandlers); // ✅ NEW: Handle join requests & membership sync

// Handle NDA resend from Status Card
// Schedule change notification acknowledgement.
// This records that the photographer saw the change and how they answered. It
// never cancels or reassigns a shift: the backend owns the schedule, and a
// refusal surfaces to the owner rather than acting on its own.
handlers.callbackQuery(/^cb:(snack|sndec):/, async (ctx) => {
    const data = ctx.callbackQuery.data ?? "";
    const confirmed = data.startsWith("cb:snack:");
    const notificationPublicId = readCallbackPayload(data, { code: confirmed ? "snack" : "sndec" });
    if (!notificationPublicId) {
        return ctx.answerCallbackQuery(STAFF_TEXTS["schedule-notif-ans-expired"]);
    }

    const telegramId = ctx.from?.id;
    const staff = telegramId
        ? await prisma.staffProfile.findFirst({
            where: { user: { telegramId: BigInt(telegramId) } },
            select: { awsEmployeePublicId: true }
        })
        : null;

    // Without a canonical employee id the backend cannot verify who is answering,
    // so there is nothing safe to record. Say so rather than implying it landed.
    if (!staff?.awsEmployeePublicId) {
        logBusinessEvent({
            event: "bot.schedule_notifications.acknowledge_failed",
            level: "warn",
            telegramId,
            actorType: "staff",
            actorRole: "staff",
            result: "failure",
            reasonCode: "EMPLOYEE_NOT_MAPPED",
            module: "schedule-notification-dispatcher",
            operation: "acknowledge",
            safeContext: { notificationPublicId },
        });
        return ctx.answerCallbackQuery({
            text: STAFF_TEXTS["schedule-notif-ans-unavailable-alert"],
            show_alert: true,
        });
    }

    try {
        await awsBusinessClient.acknowledgeScheduleNotification(
            notificationPublicId,
            staff.awsEmployeePublicId,
            confirmed ? "ACCEPTED" : "REFUSED"
        );
    } catch (error) {
        logBusinessEvent({
            event: "bot.schedule_notifications.acknowledge_failed",
            level: "warn",
            telegramId,
            actorType: "staff",
            actorRole: "staff",
            result: "failure",
            reasonCode: "ACKNOWLEDGE_REQUEST_FAILED",
            module: "schedule-notification-dispatcher",
            operation: "acknowledge",
            safeContext: {
                notificationPublicId,
                errorType: error instanceof Error ? error.constructor.name : "UnknownError"
            },
        });
        // The buttons stay in place so the photographer can try again.
        return ctx.answerCallbackQuery({
            text: STAFF_TEXTS["schedule-notif-ans-unavailable-alert"],
            show_alert: true,
        });
    }

    logBusinessEvent({
        event: "bot.schedule_notifications.acknowledged",
        telegramId,
        actorType: "staff",
        actorRole: "staff",
        result: "success",
        reasonCode: confirmed ? "ACKNOWLEDGED_CONFIRMED" : "ACKNOWLEDGED_DECLINED",
        module: "schedule-notification-dispatcher",
        operation: "acknowledge",
        safeContext: { notificationPublicId },
    });

    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => { });
    await ctx.answerCallbackQuery(
        confirmed
            ? STAFF_TEXTS["schedule-notif-ans-confirmed"]
            : STAFF_TEXTS["schedule-notif-ans-declined"]
    );
});

// Owner's revert button on an ACCEPTED_OWNER_REVIEW replacement message.
//
// The backend cannot verify who pressed this: its service token proves only
// "this is the bot", and there is no telegramId on the owner (User) model to
// check against. `revertReplacementIfOwner` (via `ownerRevertCallback`) is the ONLY gate — it must run,
// and must run before any API call, every single time. See its doc comment
// in `services/replacement-notification-dispatcher.js` for the full reasoning.
//
// A shift starting within two hours makes the backend answer
// REPLACEMENT_REVERT_NEEDS_ACKNOWLEDGEMENT instead of reverting outright: the
// owner is warned that a replacement may not be found in time and must tap a
// second, distinct button (`replrvc`) to proceed. Both taps run through this
// same gate — the second tap is not a shortcut around it.
handlers.callbackQuery(new RegExp(`^cb:${REPLACEMENT_REVERT_CALLBACK_CODE}:`), async (ctx) => {
    const data = ctx.callbackQuery.data ?? "";
    const requestPublicId = readCallbackPayload(data, { code: REPLACEMENT_REVERT_CALLBACK_CODE });
    if (!requestPublicId) {
        return ctx.answerCallbackQuery(ADMIN_TEXTS["admin-notification-expired"]);
    }

    await ownerRevertCallback(ctx, requestPublicId, false, defaultReplacementCallbackDeps);
});

// Second tap: the owner already saw the late-revert warning and confirmed.
handlers.callbackQuery(new RegExp(`^cb:${REPLACEMENT_REVERT_CONFIRM_CALLBACK_CODE}:`), async (ctx) => {
    const data = ctx.callbackQuery.data ?? "";
    const requestPublicId = readCallbackPayload(data, { code: REPLACEMENT_REVERT_CONFIRM_CALLBACK_CODE });
    if (!requestPublicId) {
        return ctx.answerCallbackQuery(ADMIN_TEXTS["admin-notification-expired"]);
    }

    await ownerRevertCallback(ctx, requestPublicId, true, defaultReplacementCallbackDeps);
});

// The accepting photographer's own undo button, on the answered offer card
// itself (replacement-callbacks.ts).
handlers.callbackQuery(new RegExp(`^cb:${REPLACEMENT_UNDO_CALLBACK_CODE}:`), (ctx) =>
    undoAcceptanceCallback(ctx, defaultReplacementCallbackDeps),
);

// Скасування згоди на вакансію. Окремий обробник, а не гілка в тому, що вище:
// ендпойнти різні, і код «вікно минуло» в них теж різний.
//
// Кнопка живе на власному повідомленні диспетчера (OPEN_SHIFT_TAKEN), а не на
// повідомленні про зміну графіка, як у замін: вакансія створює зміну з нуля,
// і підтвердження про неї надсилає саме цей диспетчер.
handlers.callbackQuery(new RegExp(`^cb:${OPEN_SHIFT_UNDO_CALLBACK_CODE}:`), async (ctx) => {
    const data = ctx.callbackQuery.data ?? "";
    const offerPublicId = readCallbackPayload(data, { code: OPEN_SHIFT_UNDO_CALLBACK_CODE });
    if (!offerPublicId) {
        return ctx.answerCallbackQuery(STAFF_TEXTS["schedule-notif-ans-expired"]);
    }

    const telegramId = ctx.from?.id;
    const staff = telegramId
        ? await prisma.staffProfile.findFirst({
            where: { user: { telegramId: BigInt(telegramId) } },
            select: { awsEmployeePublicId: true }
        })
        : null;
    if (!staff?.awsEmployeePublicId || telegramId === undefined) {
        return ctx.answerCallbackQuery(STAFF_TEXTS["staff-replacement-undo-ans-failed"]);
    }

    const outcome = await undoOpenShiftAcceptanceAsCandidate({
        offerPublicId,
        employeePublicId: staff.awsEmployeePublicId,
        telegramId,
        client: awsBusinessClient,
    });

    if (outcome === "window_closed") {
        return ctx.answerCallbackQuery(STAFF_TEXTS["staff-replacement-undo-ans-window-closed"]);
    }
    if (outcome === "failed") {
        return ctx.answerCallbackQuery(STAFF_TEXTS["staff-replacement-undo-ans-failed"]);
    }

    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => { });
    await ctx.answerCallbackQuery(STAFF_TEXTS["staff-open-shift-undo-done"]);
});



/**
 * Відповідь на вільну зміну. Кнопки підписані окремими кодами, тож «беру» і
 * «не можу» розрізняються самим callback-ом, як і в замінах.
 *
 * Бекенд володіє результатом: він перевіряє, що предложення належить саме цій
 * людині, що зміну ще не взяли і що людина досі може її відкрити. Повторювати
 * ці перевірки тут нічого — вони мають виконуватись у транзакції, а не в боті.
 */
async function handleOpenShiftAnswer(ctx: MyContext, answer: "accept" | "decline") {
    const data = ctx.callbackQuery?.data ?? "";
    const code =
        answer === "accept"
            ? OPEN_SHIFT_OFFER_ACCEPT_CALLBACK_CODE
            : OPEN_SHIFT_OFFER_DECLINE_CALLBACK_CODE;
    const offerPublicId = readCallbackPayload(data, { code });
    if (!offerPublicId) {
        return ctx.answerCallbackQuery(STAFF_TEXTS["schedule-notif-ans-expired"]);
    }

    const telegramId = ctx.from?.id;
    const staff = telegramId
        ? await prisma.staffProfile.findFirst({
            where: { user: { telegramId: BigInt(telegramId) } },
            select: { awsEmployeePublicId: true }
        })
        : null;
    if (!staff?.awsEmployeePublicId || telegramId === undefined) {
        logBusinessEvent({
            event: "bot.open_shift.answer_failed",
            level: "warn",
            telegramId,
            actorType: "staff",
            actorRole: "staff",
            result: "failure",
            reasonCode: "EMPLOYEE_NOT_MAPPED",
            module: "open-shifts",
            operation: "answerOpenShiftOffer",
            safeContext: { offerPublicId, answer },
        });
        return ctx.answerCallbackQuery({
            text: STAFF_TEXTS["staff-replacement-offer-error-alert"],
            show_alert: true,
        });
    }

    try {
        const input = { employeePublicId: staff.awsEmployeePublicId, telegramId: String(telegramId) };
        if (answer === "accept") {
            await awsBusinessClient.acceptOpenShiftOffer(offerPublicId, input);
        } else {
            await awsBusinessClient.declineOpenShiftOffer(offerPublicId, input);
        }
    } catch (error: unknown) {
        logBusinessEvent({
            event: "bot.open_shift.answer_failed",
            level: "error",
            telegramId,
            actorType: "staff",
            actorRole: "staff",
            result: "failure",
            reasonCode: "CANONICAL_BACKEND_UNAVAILABLE",
            module: "open-shifts",
            operation: "answerOpenShiftOffer",
            safeContext: {
                offerPublicId,
                answer,
                errorType: error instanceof Error ? error.constructor.name : "UnknownError",
            },
        });
        return ctx.answerCallbackQuery({
            text: STAFF_TEXTS["staff-replacement-offer-error-alert"],
            show_alert: true,
        });
    }

    // Кнопки прибираються завжди: повідомлення, на яке вже відповіли, не має
    // виглядати живим.
    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
    return ctx.answerCallbackQuery(
        answer === "accept"
            ? STAFF_TEXTS["staff-open-shift-btn-accept"]
            : STAFF_TEXTS["staff-open-shift-btn-decline"],
    );
}

handlers.callbackQuery(new RegExp(`^cb:${OPEN_SHIFT_OFFER_ACCEPT_CALLBACK_CODE}:`), (ctx) =>
    handleOpenShiftAnswer(ctx, "accept"),
);
handlers.callbackQuery(new RegExp(`^cb:${OPEN_SHIFT_OFFER_DECLINE_CALLBACK_CODE}:`), (ctx) =>
    handleOpenShiftAnswer(ctx, "decline"),
);

handlers.callbackQuery(new RegExp(`^cb:${REPLACEMENT_OFFER_ACCEPT_CALLBACK_CODE}:`), (ctx) =>
    answerOfferCallback(ctx, "accept", defaultReplacementCallbackDeps),
);

handlers.callbackQuery(new RegExp(`^cb:${REPLACEMENT_OFFER_DECLINE_CALLBACK_CODE}:`), (ctx) =>
    answerOfferCallback(ctx, "decline", defaultReplacementCallbackDeps),
);

// Global Broadcast Receipt Confirmation
handlers.callbackQuery(/^broadcast_confirm_ok_(.+)$/, async (ctx) => {
    const broadcastId = parseInt(ctx.match![1]!);
    if (isNaN(broadcastId)) return ctx.answerCallbackQuery("Invalid ID");
    const result = await broadcastService.confirmRead(ctx, broadcastId);

    if (result !== "confirmed") {
        return;
    }

    if (ctx.chat?.type !== "private") {
        return;
    }

    try {
        await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
        await ctx.reply(STAFF_TEXTS["broadcast-ans-success"]);
    } catch (e) { }
});

handlers.callbackQuery(/^broadcast_confirm_decline_(.+)$/, async (ctx) => {
    const broadcastId = parseInt(ctx.match![1]!);
    if (isNaN(broadcastId)) return ctx.answerCallbackQuery("Invalid ID");

    const result = await broadcastService.confirmDecline(ctx, broadcastId);

    if (result !== "declined") {
        return;
    }

    // Set session step to wait for reason
    ctx.session.step = "broadcast_decline_reason";
    ctx.session.broadcastId = broadcastId;

    await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
    await ctx.reply(STAFF_TEXTS["broadcast-ask-decline-reason"], {
        parse_mode: "HTML",
        reply_markup: {
            inline_keyboard: [[{ text: STAFF_TEXTS["hr-btn-cancel"], callback_data: "staff_hub_nav" }]]
        }
    });
});

// Reordered: Support handlers first to avoid Admin/HR Menu interference (greedy matches)
handlers.use(supportHandlers);
handlers.use(staffSupportHandlers); // ✅ NEW: Allow Admins to use ticket buttons (ticket_assign, etc.)
// Постійні теми підтримки: кнопки картки, правки, реакції (порожній без прапорця).
handlers.use(supportThreadHandlers);
// Чернетки помічника в темах: ✅ Send і ✖ (sai:s / sai:x).
handlers.use(supportAiCallbackHandlers);

// Replaced global registration with conditional one in routing below
// handlers.use(adminHandlers); 

// 2. Global Group Message Handler (Admin answering in Support Chat)
handlers.on("message", async (ctx, next) => {
    // 0. Preferences comment capture
    const { handlePreferenceComment } = await import("./preferences-flow.js");
    if (await handlePreferenceComment(ctx)) return;

    // Постійна тема людини або її стара тема → фотографині. "ignored" — не наша
    // тема (LOGISTICS, General, тема кандидатки): далі старий обробник.
    // З вимкненим прапорцем (відкат) відповіді в уже створених постійних темах однаково
    // доходять — інакше вони б мовчки губились, бо старі тікети вже закриті переходом.
    if (
        ctx.message &&
        ctx.from &&
        ctx.from.id !== ctx.me.id &&
        ctx.chat?.id === Number(TEAM_CHATS.SUPPORT)
    ) {
        const { supportRelayService } = await import("../services/support-thread-runtime.js");
        const result = await supportRelayService.relaySupportMessage(ctx.api, {
            message: ctx.message,
            sender: { id: ctx.from.id, firstName: ctx.from.first_name },
            fallbackSend: staffChatId => sendAdminOutboundMessage(ctx, staffChatId, { prefixText: false }),
            threadsOnly: !SUPPORT_THREADS_ENABLED,
        });
        if (result !== "ignored") return;
    }

    // Check if it's an Admin message in Support Group
    // A. For Staff (Returns true if handled)
    const staffHandled = await handleSupportGroupMessage(ctx, bot);
    if (staffHandled) return;

    // All supported group-message flows are handled above. Stop other group and
    // service messages (including community_chat_added/removed) before they can
    // enter private candidate/staff role routing.
    if (!shouldRouteMessageToPrivateRoleFlows(ctx.chat?.type)) return;

    await next();
});

handlers.callbackQuery("staff_hub_nav", async (ctx) => {
    const { showStaffHub } = await import("../modules/staff/handlers/menu.js");
    await showStaffHub(ctx);
    await ctx.answerCallbackQuery();
});

// Кнопки під сповіщеннями про графік. Ведуть саме туди, куди названі, і не
// переписують сповіщення: раніше «🗓 Мій графік» відкривала меню на місці
// самого повідомлення про графік (аудит 12.10.2026).
handlers.callbackQuery(SCHEDULE_NOTIFICATION_SCHEDULE_CALLBACK, async (ctx) => {
    const { showStaffSchedule } = await import("../modules/staff/handlers/menu.js");
    await showStaffSchedule(ctx, { keepTapped: true });
    await ctx.answerCallbackQuery().catch(() => { });
});

handlers.callbackQuery(SCHEDULE_NOTIFICATION_REPLACEMENT_CALLBACK, async (ctx) => {
    const { showReplacementShiftPicker } = await import("../modules/staff/handlers/menu.js");
    await showReplacementShiftPicker(ctx, { keepTapped: true });
    await ctx.answerCallbackQuery().catch(() => { });
});

const adminApp = new Composer<MyContext>();
adminApp.use(slotBuilderHandlers);
adminApp.use(adminHandlers);
const adminMiddleware = adminApp.middleware();

const staffApp = new Composer<MyContext>();
staffApp.use(staffLogisticsHandlers);
staffApp.use(staffModule);
const staffMiddleware = staffApp.middleware();

const guestApp = new Composer<MyContext>();
guestApp.on("message", async (ctx, next) => {
    const handled = await handleSupportMessage(ctx);
    if (handled) return;
    await next();
});
guestApp.use(bookingHandlers);
guestApp.use(candidateModule);
const guestMiddleware = guestApp.middleware();

// 3. Role-Based Routing (Staff vs Candidate)
handlers.use(async (ctx, next) => {
    const telegramId = ctx.from?.id;
    if (!telegramId) return next();

    // Admin users should NOT be routed to staffModule — admin handlers above already handle them.
    // Only route non-admin staff to staffModule.
    const { getUserAdminRole } = await import("../middleware/role-check.js");
    const adminRole = await getUserAdminRole(BigInt(telegramId));

    if (adminRole) {
        await adminMiddleware(ctx, next);
        return;
    }

    // Check if user is staff
    const user = await userRepository.findWithStaffProfileByTelegramId(BigInt(telegramId));

    if (user?.staffProfile) {
        // Shield: Block deactivated staff from accessing any staff features
        if (!user.staffProfile.isActive) {
            // Звільнена співробітниця може написати в підтримку (виплати, документи):
            // повідомлення йде в її тему, кабінет лишається закритим.
            if (SUPPORT_THREADS_ENABLED && ctx.chat?.type === "private") {
                if (ctx.message && (await handleStaffThreadMessage(ctx))) return;
                const text = STAFF_TEXTS["support-thread-inactive-alert"];
                if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text, show_alert: true });
                // Відповідаємо лише на її дії, а не на службові оновлення (my_chat_member тощо).
                else if (ctx.message) await ctx.reply(text);
                return;
            }
            if (ctx.chat?.type === "private") {
                const text = STAFF_TEXTS["staff-deactivated-shield"];
                if (ctx.callbackQuery) {
                    await ctx.answerCallbackQuery({ text: "Access Revoked", show_alert: true });
                } else {
                    await ctx.reply(text, { parse_mode: "HTML" });
                }
            }
            return; // Block further processing for this user
        }

        await staffMiddleware(ctx, next);
    } else {
        await guestMiddleware(ctx, next);
    }
});
