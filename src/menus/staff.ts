import { Menu } from "@grammyjs/menu";
import type { MyContext } from "../types/context.js";
import { menuRegistry } from "../utils/menu-registry.js";
import { getStaffShiftToday } from "../modules/staff/services/staff-today-shift.js";
import { BUSINESS_DATA_SOURCE } from "../config.js";
import { STAFF_TEXTS } from "../constants/staff-texts.js";
import logger from "../core/logger.js";
import { STAFF_ACTIVE_PARCEL_FILTER } from "../services/parcel-pickup-gate.js";

/**
 * Показывать ли кнопку «Побажання»: сбор идёт с 23-го и до тех пор, пока
 * владелец не закроет окно.
 *
 * Признак закрытия берётся из бэкенда — того же `preferencesClosedAt`, который
 * проверяет `assertWindowOpen` на записи, так что предложение и сохранение не
 * могут разойтись. Раньше он брался из ключа в Redis, который писала ТОЛЬКО
 * ветка синхронизации с Google Sheets; в проде `BUSINESS_DATA_SOURCE=aws`, где
 * `syncSchedule` выходит раньше записи ключа, — поэтому кнопка не исчезала
 * даже после публикации графика.
 *
 * При недоступном бэкенде кнопка ОСТАЁТСЯ: не показать её человеку, который
 * пришёл заполнить пожелания в срок, хуже, чем показать лишнюю после закрытия —
 * во втором случае он получит понятный отказ на сохранении, в первом просто не
 * найдёт, куда нажать.
 */
/**
 * Ответ на месяц один для всех и меняется раз в месяц, а меню рисуется на каждое
 * нажатие — и `shouldShowPreferencesButton` вызывается дважды за рендер (сам
 * пункт и fingerprint). Без кэша это два HTTP-запроса на каждое касание любой
 * кнопки в хабе. Минута выбрана так, чтобы закрытие сбора доходило до людей
 * практически сразу, но всплеск нажатий не превращался во всплеск запросов.
 */
const WINDOW_CACHE_TTL_MS = 60 * 1000;
let windowCache: { month: string; open: boolean; at: number } | undefined;

/** Личное окно — на человека; тот же минутный кэш, что и у общего. */
const personalWindowCache = new Map<string, { month: string; open: boolean; at: number }>();

/**
 * Общий сбор закрыт, но владелец мог открыть окно лично («Reopen for …»).
 * Раньше кнопка смотрела только на общее окно, и переоткрытой фотографине
 * некуда было нажать — форма её пустила бы, а меню её не показывало.
 */
async function isPersonallyReopened(telegramId: number | undefined, month: string): Promise<boolean> {
    if (!telegramId) return false;
    const key = String(telegramId);
    const cached = personalWindowCache.get(key);
    if (cached && cached.month === month && Date.now() - cached.at < WINDOW_CACHE_TTL_MS) return cached.open;

    const { userRepository } = await import("../repositories/user-repository.js");
    const user = await userRepository.findWithStaffProfileByTelegramId(BigInt(telegramId));
    const employeePublicId = user?.staffProfile?.awsEmployeePublicId;
    if (!employeePublicId) return false;
    try {
        const { awsBusinessClient } = await import("../services/aws-business-client.js");
        const schedule = await awsBusinessClient.schedulePreferenceSchedule(month, employeePublicId);
        personalWindowCache.set(key, { month, open: schedule.open, at: Date.now() });
        return schedule.open;
    } catch (error) {
        logger.warn({ err: error, month }, "Personal preference window unavailable; hiding the button");
        return false;
    }
}

export async function shouldShowPreferencesButton(telegramId?: number) {
    const now = new Date();
    const kyivNow = new Date(now.toLocaleString("en-US", { timeZone: "Europe/Kyiv" }));
    if (kyivNow.getDate() < 23) return false;

    const nextMonth = new Date(kyivNow.getFullYear(), kyivNow.getMonth() + 1, 1);

    if (BUSINESS_DATA_SOURCE !== "aws") {
        const { systemStateRepository } = await import("../repositories/system-state-repository.js");
        const isPublished = await systemStateRepository.isSchedulePublishedForMonth(
            nextMonth.getFullYear(),
            nextMonth.getMonth() + 1
        );
        return !isPublished;
    }

    const month = `${nextMonth.getFullYear()}-${String(nextMonth.getMonth() + 1).padStart(2, "0")}`;
    let globalOpen: boolean;
    if (windowCache && windowCache.month === month && Date.now() - windowCache.at < WINDOW_CACHE_TTL_MS) {
        globalOpen = windowCache.open;
    } else {
        try {
            const { awsBusinessClient } = await import("../services/aws-business-client.js");
            const window = await awsBusinessClient.schedulePreferenceWindow(month);
            windowCache = { month, open: window.open, at: Date.now() };
            globalOpen = window.open;
        } catch (error) {
            logger.warn({ err: error, month }, "Preference collection window unavailable; keeping the button");
            return true;
        }
    }
    return globalOpen || isPersonallyReopened(telegramId, month);
}

// --- ROOT MENU ---
export const staffRootMenu = new Menu<MyContext>("staff-root");
menuRegistry.register(staffRootMenu);

// --- MAIN HUB MENU ---
// Stable fingerprint prevents false "outdated button" errors when only dynamic
// counters in labels change between render and callback handling.
//
// З власним fingerprint grammY НЕ звіряє розкладку: натискання старого
// повідомлення виконує ту кнопку, що тепер стоїть на тому ж рядку/стовпці.
// Тому версія розкладки — частина відбитка. Додаєш, прибираєш чи переставляєш
// кнопку — піднімай версію, інакше старі меню в чатах натискатимуть не те
// (v2: «💳 Готівка і зарплата» під «Мій графік», 04.12.2026).
export const STAFF_HUB_LAYOUT_VERSION = "v2";

export const staffHubMenu = new Menu<MyContext>("staff-main", {
    onMenuOutdated: STAFF_TEXTS["staff-hub-menu-outdated"],
    fingerprint: async (ctx) => staffHubFingerprint(ctx),
});
menuRegistry.register(staffHubMenu);

async function staffHubFingerprint(ctx: MyContext): Promise<string> {
    const prefix = `staff-main:${STAFF_HUB_LAYOUT_VERSION}`;
    const now = new Date();
    const preferencesVisible = await shouldShowPreferencesButton(ctx.from?.id) ? "pref" : "nopref";

    const telegramId = ctx.from?.id;
    if (!telegramId) return `${prefix}:${preferencesVisible}:no-user`;

    const { userRepository } = await import("../repositories/user-repository.js");

    const user = await userRepository.findWithStaffProfileByTelegramId(BigInt(telegramId));
    if (!user?.staffProfile) return `${prefix}:${preferencesVisible}:no-staff`;

    const kyivToday = new Date(now.toLocaleString("en-US", { timeZone: "Europe/Kyiv" }));
    kyivToday.setHours(0, 0, 0, 0);

    const hasShiftToday = (await getStaffShiftToday(user.staffProfile.id, kyivToday)) !== null;

    return `${prefix}:${preferencesVisible}:${hasShiftToday ? "shift" : "no-shift"}`;
}

const GUIDE_HOSTNAME = "guide.playphoto.com.ua";

/** Кнопка з чужим хостом не має потрапити в клавіатуру, навіть якщо API помилиться. */
function isTrustedGuideUrl(raw: string): boolean {
    if (raw.length > 2048) return false;
    try {
        const url = new URL(raw);
        return url.protocol === "https:" && url.hostname === GUIDE_HOSTNAME;
    } catch {
        return false;
    }
}

/**
 * Особиста ланка гіда фотографа. Збій гіда не повинен ламати «Базу знань»:
 * без гіда лишається кнопка каналу. Саму ланку (особистий секрет) у лог не пишемо.
 */
async function fetchGuideUrl(telegramId: number): Promise<string | null> {
    try {
        const { userRepository } = await import("../repositories/user-repository.js");
        const user = await userRepository.findWithStaffProfileByTelegramId(BigInt(telegramId));
        const employeePublicId = user?.staffProfile?.awsEmployeePublicId;
        if (!user?.staffProfile?.isActive || !employeePublicId) return null;
        const { awsBusinessClient } = await import("../services/aws-business-client.js");
        const guide = await awsBusinessClient.getGuideLink(employeePublicId);
        if (!guide) return null;
        if (!isTrustedGuideUrl(guide.url)) {
            logger.warn("Guide link rejected: unexpected shape or host; knowledge base shown without it");
            return null;
        }
        return guide.url;
    } catch (error) {
        const status = (error as { status?: unknown } | null)?.status;
        logger.warn(
            { status: typeof status === "number" ? status : undefined, errorName: (error as Error | null)?.name },
            "Guide link unavailable; knowledge base shown without it",
        );
        return null;
    }
}

staffHubMenu.dynamic(async (ctx, range) => {
    const now = new Date();
    const kyivNow = new Date(now.toLocaleString("en-US", { timeZone: "Europe/Kyiv" }));

    // 1. Побажання — ПЕРВЫМ, пока идёт сбор.
    //
    // Несколько дней в месяц это самое срочное, что есть у фотографа: у действия
    // дедлайн, и бот напоминает о нём каждые шесть часов. Всё остальное в хабе
    // доступно всегда. Раньше кнопка стояла третьей, ниже подмены, то есть
    // срочное пряталось за постоянным.
    //
    // Значок 📝, а не 🗓: «Мій графік» уже календарь, и два одинаковых значка
    // подряд заставляли читать подписи, чтобы понять разницу. Значок должен
    // различать, а не повторять.
    //
    // Собственная строка на всю ширину — подпись занимает 20–23 символа в
    // зависимости от месяца, и рядом с соседом обрезалась бы.
    if (await shouldShowPreferencesButton(ctx.from?.id)) {
        const nextMonth = new Date(kyivNow.getFullYear(), kyivNow.getMonth() + 1, 1);
        const monthName = nextMonth.toLocaleString('uk-UA', { month: 'long' });
        range.text(`📝 Побажання (${monthName})`, async (ctx) => {
            // Trigger the callback handler by data or call the function directly
            // Since we want to break circular dependency, we can use ctx.menu.nav if it was a submenu,
            // but this is a separate flow. We can use a dynamic import here inside the handler.
            const { startPreferencesFlow } = await import("../handlers/preferences-flow.js");
            await startPreferencesFlow(ctx);
        }).row();
    }

    // 2. My Schedule
    range.text("🗓 Мій графік", async (ctx) => {
        const { showStaffSchedule } = await import("../modules/staff/handlers/menu.js");
        await showStaffSchedule(ctx);
    }).row();

    // «Готівка і зарплата»: що здати і що ми винні. Одразу під графіком — обидва
    // пункти про власну роботу. Неактивних відсіює сам екран: кнопки меню йдуть
    // повз загальний щит.
    range.text("💳 Готівка і зарплата", async (ctx) => {
        const { showStaffMoney } = await import("../modules/staff/handlers/money.js");
        await showStaffMoney(ctx);
    }).row();

    // Власний рядок: Telegram ділить ширину порівну і не переносить текст,
    // тож у парі з графіком ця назва обрізалась до «🔁 Пот...заміна».
    range.text("🔁 Шукати підміну", async (ctx) => {
        const { showReplacementShiftPicker } = await import("../modules/staff/handlers/menu.js");
        await showReplacementShiftPicker(ctx);
    }).row();

    /**
     * База знань — постійне місце в меню, а не лише на екрані новачка.
     *
     * Раніше кнопка жила тільки там, де показується співробітниці без графіка,
     * тож людина, яка вже працює, до неї не діставалася: після виходу на зміни
     * той екран більше не рендериться. Виходило, що запасний шлях доступний
     * саме тим, кому він найменше потрібен — а той, хто загубив посилання чи
     * вийшов з каналу, лишався без виходу.
     *
     * Стоїть поруч зі «Службою турботи»: обидва пункти — про довідку й
     * допомогу, на відміну від графіка й підмін вище.
     */
    range.text(STAFF_TEXTS["channel-btn-get-link"], async (ctx) => {
        const { accessService } = await import("../services/access-service.js");
        const [link, guideUrl] = await Promise.all([
            accessService.createInviteLink(BigInt(ctx.from.id)),
            fetchGuideUrl(ctx.from.id),
        ]);

        if (!link && !guideUrl) {
            await ctx.answerCallbackQuery({
                text: STAFF_TEXTS["channel-invite-denied"],
                show_alert: true,
            });
            return;
        }

        const channelButton = { text: STAFF_TEXTS["channel-btn-join"], url: link ?? "" };
        const guideButton = { text: STAFF_TEXTS["guide-btn-open"], url: guideUrl ?? "" };
        const buttons = [...(link ? [channelButton] : []), ...(guideUrl ? [guideButton] : [])];
        const text = !guideUrl
            ? STAFF_TEXTS["channel-invite-link"]
            : link
                ? `${STAFF_TEXTS["channel-invite-link"]}\n\n${STAFF_TEXTS["guide-link-note"]}`
                : STAFF_TEXTS["guide-link-note"];

        await ctx.answerCallbackQuery();
        try {
            await ctx.reply(text, { reply_markup: { inline_keyboard: [buttons] } });
        } catch (error) {
            // Telegram відхилив клавіатуру (напр. 400 на ланку гіда): канал не губимо.
            if (!guideUrl || !link) throw error;
            logger.warn(
                { errorCode: (error as { error_code?: unknown } | null)?.error_code },
                "Knowledge base reply rejected with guide button; retrying with channel only",
            );
            await ctx.reply(STAFF_TEXTS["channel-invite-link"], {
                reply_markup: { inline_keyboard: [[channelButton]] },
            });
        }
    }).row();

    // 3. Support / Care Service
    range.text("🤍 Служба турботи", async (ctx) => {
        const { startSupportFlow } = await import("../modules/staff/handlers/menu.js");
        await startSupportFlow(ctx);
    }).row();

    // 4. Tasks (Dynamic label with count from session)
    const count = ctx.session.activeTasksCount || 0;
    const taskLabel = count > 0 ? `📋 Мої завдання (${count})` : "📋 Мої завдання";

    range.text(taskLabel, async (ctx) => {
        const { showStaffTasks } = await import("../modules/staff/handlers/menu.js");
        await showStaffTasks(ctx);
    });

    // 5. Logistics (Parcels)
    const telegramId = ctx.from?.id;
    if (telegramId) {
        const { userRepository } = await import("../repositories/user-repository.js");
        const prisma = (await import("../db/core.js")).default;

        const user = await userRepository.findWithStaffProfileByTelegramId(BigInt(telegramId));
        if (user && user.staffProfile) {
            const kyivToday = new Date(now.toLocaleString("en-US", { timeZone: "Europe/Kyiv" }));
            kyivToday.setHours(0, 0, 0, 0);

            const todayShift = await getStaffShiftToday(user.staffProfile.id, kyivToday);
            if (todayShift) {
                const shift = todayShift;
                const pendingParcelsCount = await prisma.parcel.count({
                    where: {
                        locationId: shift.locationId,
                        OR: STAFF_ACTIVE_PARCEL_FILTER
                    }
                });

                const parcelLabel = pendingParcelsCount > 0 ? `📦 Посилки локації (${pendingParcelsCount})` : "📦 Посилки локації";
                range.row().text(parcelLabel, async (ctx) => {
                    const { showStaffLogistics } = await import("../modules/staff/handlers/menu.js");
                    await showStaffLogistics(ctx);
                });
            }
        }
    }
});

// --- SUBMENUS (Declared for type safety and navigation) ---
export const staffScheduleMenu = new Menu<MyContext>("staff-schedule");
menuRegistry.register(staffScheduleMenu);
export const staffTasksMenu = new Menu<MyContext>("staff-tasks");
menuRegistry.register(staffTasksMenu);
export const staffPreferencesMenu = new Menu<MyContext>("staff-preferences");
menuRegistry.register(staffPreferencesMenu);

// --- REGISTRATION ---
staffRootMenu.register(staffHubMenu);
staffHubMenu.register(staffScheduleMenu);
staffHubMenu.register(staffTasksMenu);
staffHubMenu.register(staffPreferencesMenu);
