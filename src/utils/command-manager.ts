import type { Api } from "grammy";
import type { BotCommand } from "grammy/types";
import type { MyContext } from "../types/context.js";
import type { AdminRole } from "@prisma/client";
import logger from "../core/logger.js";

/**
 * Command sets for different roles (Apple Style: Precise and Relevant)
 *
 * «/mentor · 🎓 Mentor Hub» прибрано 09.09.2026. Роль ментора вилучена з
 * бота разом із меню й сервісом, а обробника саме цієї команди не існувало
 * вже давно — у списку лишався пункт, тап по якому не робив нічого взагалі.
 *
 * 01.10.2026 прибрано й саму роль MENTOR_LEAD (рішення власника): у боті вона
 * більше не дає ні адмінки, ні команд. Значення в enum AdminRole лишається
 * тільки заради історичних рядків бази.
 */
const COMMAND_SETS: Record<string, BotCommand[]> = {
    SUPER_ADMIN: [
        { command: "start", description: "🏠 Admin Panel" },
    ],
    CO_FOUNDER: [
        { command: "start", description: "🏠 Admin Panel" },
    ],
    HR_LEAD: [
        { command: "start", description: "🏠 Admin Panel" },
    ],
    STAFF: [
        { command: "start", description: "📸 Мій кабінет" },
        { command: "support", description: "🤍 Служба турботи" },
    ],
    CANDIDATE: [
        { command: "start", description: "⏳ Статус анкети" },
    ],
    DEFAULT: [
        { command: "start", description: "🏠 Головне меню" },
    ]
};

/**
 * Updates the command menu for a specific user based on their role
 */
export async function updateUserCommands(ctx: MyContext, role: string, adminRole?: AdminRole | null) {
    const userId = ctx.from?.id;
    if (!userId) return;

    let commands: BotCommand[] = COMMAND_SETS.DEFAULT || [];

    if (adminRole === "SUPER_ADMIN") {
        commands = COMMAND_SETS.SUPER_ADMIN || [];
    } else if (adminRole === "CO_FOUNDER") {
        commands = COMMAND_SETS.CO_FOUNDER || [];
    } else if (adminRole === "HR_LEAD") {
        commands = COMMAND_SETS.HR_LEAD || [];
    } else if (role === "STAFF") {
        commands = COMMAND_SETS.STAFF || [];
    } else if (role === "CANDIDATE") {
        commands = COMMAND_SETS.CANDIDATE || [];
    }

    try {
        await ctx.api.setMyCommands(commands, {
            scope: {
                type: "chat",
                chat_id: userId,
            },
        });
        logger.debug({ userId, role, adminRole }, "Updated user commands scope");
    } catch (error) {
        logger.error({ userId, error }, "Failed to update user commands scope");
    }
}

/**
 * Список команд чату без ctx — для фонового синку співробітників.
 *
 * До 04.12.2026 список ставив тільки /start. Нанята кандидатка бачила
 * «⏳ Статус анкети», доки сама не тиснула /start, і писала в підтримку, що
 * графік і решта пунктів зникли. Тепер синк ставить набір у момент, коли
 * вебапп вмикає або вимикає співробітницю.
 */
let commandsApi: Pick<Api, "setMyCommands" | "deleteMyCommands"> | null = null;

export function setCommandsApi(api: Pick<Api, "setMyCommands" | "deleteMyCommands">) {
    commandsApi = api;
}

/**
 * active: набір STAFF; неактивна — прибирає набір чату, тоді діє загальний
 * «🏠 Головне меню». Адмінів не чіпає: їхній набір ставить /start, і синк
 * не має права підмінити «Admin Panel» кабінетом фотографа.
 * Помилка Telegram (людина заблокувала бота) лише логується.
 */
export async function applyStaffCommands(telegramId: bigint, active: boolean): Promise<void> {
    if (!commandsApi) {
        logger.warn({ telegramId: String(telegramId) }, "Commands API not initialized; staff commands skipped");
        return;
    }
    const scope = { type: "chat" as const, chat_id: Number(telegramId) };
    try {
        const { getUserAdminRole } = await import("../middleware/role-check.js");
        if (await getUserAdminRole(telegramId)) return;
        if (active) {
            await commandsApi.setMyCommands(COMMAND_SETS.STAFF || [], { scope });
        } else {
            await commandsApi.deleteMyCommands({ scope });
        }
    } catch (error) {
        logger.warn({ telegramId: String(telegramId), active, err: error }, "Failed to apply staff commands");
    }
}
