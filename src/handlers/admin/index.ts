import { ADMIN_TEXTS } from "../../constants/admin-texts.js";
import { Menu } from "@grammyjs/menu";
import { Composer, InlineKeyboard } from "grammy";
import type { MyContext } from "../../types/context.js";
import { getCtxAdminRole, requireRole } from "../../middleware/role-check.js";
import { hasPermission } from "../../config/roles.js";
import logger from "../../core/logger.js";
import { staffRepository } from "../../repositories/staff-repository.js";
import { staffService } from "../../modules/staff/services/index.js";
import { candidateRepository } from "../../repositories/candidate-repository.js";
import { formatCandidateProfile } from "../../utils/profile-formatter.js";
import { ScreenManager } from "../../utils/screen-manager.js";
import { canOpenRadarFromAdmin, openRadarFromAdmin } from "../seeker.js";
import { isSupportAiAdmin, openSupportAiFromAdmin, supportAiAdminHandlers } from "./support-ai-admin.js";

// Import handlers only (Menus will be registered via bootstrap.ts)
import { financeHandlers } from "./finance.js";
import { adminSystemHandlers } from "./system.js";
import { adminBroadcastHandlers, handleBroadcastContent } from "./broadcast.js";
import { adminSearchHandlers, startAdminStaffSearch, startAdminSearch, startAdminMessageFlow } from "./search.js";
import { taskFlowHandlers, handleTaskText, startTaskFlow } from "./task-flow.js";
import tasksHandlers from "./tasks.js";
import taskCreationHandlers from "./task-creation.js";
import { taskBulkHandlers, handleBulkTaskContent } from "./task-bulk.js";
import { buildTaskCallbackGuard } from "./task-callback-guard.js";
import { adminTeamHandlers } from "./team.js";
import { adminLogisticsHandlers } from "./logistics.js";
import { buildAdminOutboundReplyKeyboard, getAdminOutboundText, sendAdminOutboundMessage } from "./utils.js";

export { startAdminStaffSearch, startAdminSearch, startAdminMessageFlow };

// --- MAIN MENU CORE ---
export const adminMenu = new Menu<MyContext>("admin-main");
adminMenu.dynamic(async (ctx, range) => {
    const userRole = await getCtxAdminRole(ctx);

    // Порядок: чаще всего нужное первым. Team — отдельной строкой, остальное — второй.
    if (hasPermission(userRole, 'STAFF_SCHEDULE')) {
        range.text(ADMIN_TEXTS["admin-main-team"], async (ctx) => {
            await ScreenManager.renderScreen(ctx, `<b>${ADMIN_TEXTS["admin-main-team"]}</b>`, "admin-team-ops", { pushToStack: true });
        }).row();
    }

    if (hasPermission(userRole, 'FINANCE_AUDIT')) {
        range.text(ADMIN_TEXTS["admin-main-finance"], async (ctx) => {
            await ScreenManager.renderScreen(ctx, `<b>${ADMIN_TEXTS["admin-main-finance"]}</b>`, "admin-finance", { pushToStack: true });
        });
    }

    if (hasPermission(userRole, 'SUPPORT_CHAT')) {
        range.text(ADMIN_TEXTS["admin-main-system"], async (ctx) => {
            await ScreenManager.renderScreen(ctx, `<b>${ADMIN_TEXTS["admin-main-system"]}</b>`, "admin-system", { pushToStack: true });
        });
    }

    if (hasPermission(userRole, 'LOGISTICS_MENU')) {
        range.text(ADMIN_TEXTS["admin-main-logistics"], async (ctx) => {
            await ScreenManager.renderScreen(ctx, `<b>${ADMIN_TEXTS["admin-main-logistics"]}</b>`, "admin-logistics", { pushToStack: true });
        });
    }

    // Talent Radar: лише для учасниць групи рекрутерів; той самий екран налаштувань, що й за /radar.
    if (await canOpenRadarFromAdmin(ctx)) {
        range.row().text(ADMIN_TEXTS["admin-main-radar"], async (ctx) => {
            await openRadarFromAdmin(ctx);
        });
    }

    // Support AI: SUPER_ADMIN, CO_FOUNDER, SUPPORT; кнопка «← Admin» веде назад тим самим admin_radar_back.
    if (await isSupportAiAdmin(ctx)) {
        range.row().text(ADMIN_TEXTS["admin-main-support-ai"], async (ctx) => {
            await openSupportAiFromAdmin(ctx);
        });
    }
});

export const adminHandlers = new Composer<MyContext>();

// 0. Гейт ролей для задач и рассылок.
// Обязан стоять ПЕРЕД композерами задач: их обработчики завершают апдейт без next(),
// поэтому protectedAdminCallbacks в конце файла для префиксов tbk_/tas_/task_/b_
// не выполняется вовсе. Политика та же, что уже стоит на вводе текста этих флоу.
adminHandlers.use(buildTaskCallbackGuard());
adminHandlers.use(supportAiAdminHandlers);

// 2. Sub-module handlers
adminHandlers.use(adminSearchHandlers);
adminHandlers.use(financeHandlers);
adminHandlers.use(adminBroadcastHandlers);
adminHandlers.use(taskFlowHandlers);
adminHandlers.use(tasksHandlers);
adminHandlers.use(taskCreationHandlers);
adminHandlers.use(taskBulkHandlers);
adminHandlers.use(adminSystemHandlers);
adminHandlers.use(adminTeamHandlers);
adminHandlers.use(adminLogisticsHandlers);

adminHandlers.on(["message:text", "message:photo", "message:video", "message:document", "message:voice", "message:video_note", "message:audio", "message:animation", "message:checklist"], async (ctx, next) => {
    if (ctx.chat?.type !== "private") return await next();

    if (await handleBroadcastContent(ctx)) return;
    if (await handleBulkTaskContent(ctx)) return;

    if (ctx.session.supportData?.step === 'AWAITING_REPLY' && ctx.session.supportData?.replyingToUserId) {
        const targetId = Number(ctx.session.supportData.replyingToUserId);
        const { userRepository: users } = await import("../../repositories/user-repository.js");
        const { sendToStaffThreadFromAdmin } = await import("./search.js");
        const threadTarget = await users.findByTelegramId(BigInt(targetId));
        if (threadTarget && await sendToStaffThreadFromAdmin(ctx, threadTarget.id)) {
            delete ctx.session.supportData.step;
            delete ctx.session.supportData.replyingToUserId;
            return;
        }
        const replyText = getAdminOutboundText(ctx.message) || "[Media Reply]";

        try {
            const { userRepository } = await import("../../repositories/user-repository.js");
            const { candidateRepository } = await import("../../repositories/candidate-repository.js");
            const user = await userRepository.findByTelegramId(BigInt(targetId));
            const [candidate, staff] = user
                ? await Promise.all([
                    candidateRepository.findByUserId(user.id),
                    staffRepository.findByUserId(user.id),
                ])
                : [null, null];
            const outboundReplyMarkup = buildAdminOutboundReplyKeyboard({
                hasStaffProfile: Boolean(staff),
                candidateGender: candidate?.gender ?? null,
            });

            await sendAdminOutboundMessage(
                ctx,
                targetId,
                outboundReplyMarkup ? { replyMarkup: outboundReplyMarkup } : undefined
            );
            await ctx.deleteMessage().catch(() => { });
            await ScreenManager.renderScreen(ctx, "Your reply has been sent.", "admin-main");
            if (user) {
                const { timelineRepository } = await import("../../repositories/timeline-repository.js");
                await timelineRepository.createEvent(user.id, 'MESSAGE', 'ADMIN', `[Direct Reply] ${replyText}`, { adminId: ctx.from?.id });
            }
        } catch (e: any) {
            await ScreenManager.renderScreen(ctx, `Send Error: ${e.message}`, "admin-main");
        }

        delete ctx.session.supportData.step;
        delete ctx.session.supportData.replyingToUserId;
        return;
    }

    if (await handleTaskText(ctx)) return;
    if (
        ctx.session.broadcastData &&
        ctx.session.adminFlow !== 'BROADCAST' &&
        ctx.session.broadcastData.step === 'MESSAGE'
    ) {
        await ctx.reply(
            "You have an unfinished broadcast draft, but this chat is not in Broadcast mode.\n\n" +
            "Open System → Broadcasts → New announcement and send the content after the bot asks for it. The message was not queued."
        );
        return;
    }
    await next();
});

// Префиксы задач и рассылок (tbk_, tas_, task_, b_) здесь НЕ перечислены намеренно:
// их композеры смонтированы выше и завершают апдейт без next(), поэтому этот фильтр
// для них никогда не выполнялся. Их защищает buildTaskCallbackGuard() в начале файла,
// причём более узким набором ролей. Не возвращайте их сюда — это создаёт видимость
// защиты, которой нет.
const adminProtected = new Composer<MyContext>();
const protectedAdminCallbacks = adminProtected.filter(c => c.has("callback_query:data") && (
    c.callbackQuery.data.startsWith("admin_") ||
    c.callbackQuery.data.startsWith("admin-") ||
    c.callbackQuery.data.startsWith("view_") ||
    c.callbackQuery.data.startsWith("close_topic_") ||
    c.callbackQuery.data.startsWith("forward_to_kuznetsov_") ||
    c.callbackQuery.data.startsWith("back_to_") ||
    c.callbackQuery.data.startsWith("ticket_") ||
    c.callbackQuery.data.startsWith("pref_")
));
protectedAdminCallbacks.use(requireRole('SUPER_ADMIN', 'CO_FOUNDER', 'SUPPORT', 'HR_LEAD'));

protectedAdminCallbacks.callbackQuery("admin_main_back", async (ctx: MyContext) => {
    const userRole = await getCtxAdminRole(ctx);
    const text = await staffService.getAdminHeader(userRole as any);
    await ScreenManager.goBack(ctx, text, "admin-main");
    await ctx.answerCallbackQuery().catch(() => { });
});

/** «← Admin» з екрана Talent Radar: те саме повідомлення повертається в головне меню адмінки. */
export async function radarBackToAdmin(ctx: MyContext) {
    // Стек міг лишитися від підменю адмінки: з радара вертаємось саме в головне меню.
    ctx.session.navStack = [];
    delete ctx.session.seekerFromAdmin;
    const userRole = await getCtxAdminRole(ctx);
    const text = await staffService.getAdminHeader(userRole as any);
    await ScreenManager.goBack(ctx, text, "admin-main");
    await ctx.answerCallbackQuery().catch(() => { });
}
protectedAdminCallbacks.callbackQuery("admin_radar_back", radarBackToAdmin);

protectedAdminCallbacks.callbackQuery("admin_main_menu", async (ctx: MyContext) => {
    // Clear flow-specific data
    ctx.session.step = "idle";
    delete ctx.session.adminFlow;
    delete ctx.session.selectedDate;
    delete ctx.session.selectedLocationId;
    delete ctx.session.taskData;
    delete ctx.session.taskCreation;
    delete ctx.session.bulkTaskData;
    delete ctx.session.broadcastData;
    delete ctx.session.broadcastDraft;
    delete ctx.session.supportData?.step;
    delete ctx.session.supportData?.replyingToUserId;
    ctx.session.candidateData = {};

    const userRole = await getCtxAdminRole(ctx);
    const text = await staffService.getAdminHeader(userRole as any);
    await ScreenManager.renderScreen(ctx, text, "admin-main", { forceNew: true });
    await ctx.answerCallbackQuery().catch(() => { });
});

protectedAdminCallbacks.callbackQuery("admin_back_to_cities", async (ctx: MyContext) => {
    const flow = ctx.session.adminFlow;

    // 1. Schedule Flow (Highest priority if we came from Schedule)
    if (flow === 'SCHEDULE' && ctx.session.selectedDate) {
        const date = new Date(ctx.session.selectedDate);
        const dateStr = date.toLocaleDateString("uk-UA", { day: '2-digit', month: '2-digit' });
        await ScreenManager.renderScreen(ctx, `<b>Select City (${dateStr}):</b>`, "admin-schedule-cities", { forceNew: true });
        await ctx.answerCallbackQuery().catch(() => { });
        return;
    }

    // 2. Broadcast Flow (Active process)
    if (flow === 'BROADCAST' && ctx.session.broadcastData) {
        const { renderCitySelection } = await import("./broadcast.js");
        await renderCitySelection(ctx);
        await ctx.answerCallbackQuery().catch(() => { });
        return;
    }

    // 3. Task Flow (Active process)
    if (flow === 'TASK') {
        // If task was finished, go to generic city selection for locations
        await ScreenManager.renderScreen(ctx, "<b>Select City:</b>", "admin-team-cities", { forceNew: true });
        await ctx.answerCallbackQuery().catch(() => { });
        return;
    }

    // 4. Default: Main Team Cities (for LOCATIONS, SEARCH, or finished flows)
    await ScreenManager.renderScreen(ctx, "<b>Select City:</b>", "admin-team-cities", { forceNew: true });
    await ctx.answerCallbackQuery().catch(() => { });
});

protectedAdminCallbacks.callbackQuery("admin_system_back", async (ctx: MyContext) => {
    const userRole = await getCtxAdminRole(ctx);
    const text = await staffService.getAdminHeader(userRole as any);
    await ScreenManager.goBack(ctx, text, "admin-system");
    await ctx.answerCallbackQuery().catch(() => { });
});

protectedAdminCallbacks.callbackQuery(/^admin_send_(msg|task)_(.+)$/, async (ctx: MyContext) => {
    await ctx.answerCallbackQuery().catch(() => { });
    const type = ctx.match![1]!;
    const userId = ctx.match![2]!;
    if (type === "msg") {
        await startAdminMessageFlow(ctx, userId);
    } else {
        await startTaskFlow(ctx, userId);
    }
});

adminHandlers.use(adminProtected);

protectedAdminCallbacks.callbackQuery(/^view_staff_(.+)$/, async (ctx) => {
    const staffId = ctx.match![1]!;
    await ctx.answerCallbackQuery().catch(() => { });

    const userRole = await getCtxAdminRole(ctx);
    const staff = await staffRepository.findById(staffId);
    if (!staff) return ScreenManager.renderScreen(ctx, ADMIN_TEXTS["admin-search-staff-not-found"], "admin-main");

    ctx.session.selectedUserId = staff.userId;
    const text = (await staffService.getProfileText(staff, false, userRole as any)) + `\n${ADMIN_TEXTS["admin-profile-select-action"]}`;

    const kb = new InlineKeyboard()
        .text("Write Message", `admin_send_msg_${staff.userId}`).row()
        .text("Set Task", `admin_send_task_${staff.userId}`).row();

    if (userRole === "SUPER_ADMIN") {
        kb.text("Chat History", `admin_timeline_export_${staff.userId}`).row();
    }
    kb.text("Main Menu", "admin_main_back");

    await ScreenManager.renderScreen(ctx, text, kb, { pushToStack: true });
});

protectedAdminCallbacks.callbackQuery(/^view_candidate(_new)?_(.+)$/, async (ctx) => {
    const isNew = ctx.match![1] === "_new";
    const data = ctx.match![2]!;
    await ctx.answerCallbackQuery().catch(() => { });

    let candidate;
    if (isNew) {
        candidate = await candidateRepository.findByTelegramId(Number(data));
    } else {
        candidate = await candidateRepository.findById(data);
    }

    if (!candidate) return ScreenManager.renderScreen(ctx, ADMIN_TEXTS["admin-staging-candidate-not-found"], "admin-main");

    ctx.session.selectedCandidateId = candidate.id;
    ctx.session.candidateProfileMenuId = "admin-candidate-details";

    const text = await formatCandidateProfile(ctx as any, candidate as any, {
        includeActionLabel: true,
        actionLabel: ADMIN_TEXTS["support-panel-action"],
        includeHistory: true,
        viewerRole: "HR"
    });

    if (candidate.tattooPhotoId) {
        await ScreenManager.renderScreen(ctx, text, "admin-candidate-details", {
            pushToStack: true,
            photoId: candidate.tattooPhotoId
        });
    } else {
        await ScreenManager.renderScreen(ctx, text, "admin-candidate-details", { pushToStack: true });
    }
});

protectedAdminCallbacks.callbackQuery("back_to_schedule_staff", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => { });
    await ScreenManager.goBack(ctx, `<b>${ADMIN_TEXTS["admin-main-team"]}</b>`, "admin-schedule-staff");
});

protectedAdminCallbacks.callbackQuery("back_to_loc_staff", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => { });
    await ScreenManager.goBack(ctx, `<b>${ADMIN_TEXTS["admin-main-team"]}</b>`, "admin-location-staff");
});

protectedAdminCallbacks.callbackQuery("admin_birthdays_back", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => { });
    await ScreenManager.goBack(ctx, ADMIN_TEXTS["admin-bday-header-all"] + "\n\n" + ADMIN_TEXTS["admin-bday-select-month"], "admin-birthdays");
});

protectedAdminCallbacks.callbackQuery(/^admin_timeline_export_(.+)$/, async (ctx) => {
    const { handleAdminTimelineExport } = await import("./search.js");
    await handleAdminTimelineExport(ctx, ctx.match![1]!);
});
