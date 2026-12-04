/**
 * Разово: активним співробітницям — список команд «📸 Мій кабінет» і
 * «🤍 Служба турботи» замість «⏳ Статус анкети», що лишився з анкети.
 *
 * До 04.12.2026 список чату ставив тільки /start; синк співробітників тепер
 * ставить його сам при зміні статусу, але вже нанятих він не зачепить.
 *
 * Запуск у контейнері бота:
 *   node dist/scripts/backfill-staff-commands.js            — тільки підрахунок
 *   node dist/scripts/backfill-staff-commands.js --apply    — поставити
 *
 * Адмінів пропускає (applyStaffCommands), помилки Telegram лише логує.
 * Повторний запуск безпечний: setMyCommands перезаписує той самий набір.
 */
import { Api } from "grammy";
import prisma from "../db/core.js";
import { BOT_TOKEN } from "../config.js";
import { applyStaffCommands, setCommandsApi } from "../utils/command-manager.js";
import { installBlocklistOutgoingGuard } from "../services/telegram-blocklist-outgoing.js";

const apply = process.argv.includes("--apply");
const PAUSE_MS = 100;

async function main() {
    const staff = await prisma.staffProfile.findMany({
        where: { isActive: true },
        select: { user: { select: { telegramId: true } } },
    });
    const telegramIds = staff.map((row) => row.user.telegramId);
    console.log(`active staff: ${telegramIds.length}`);

    if (!apply) {
        console.log("dry run — add --apply to set the commands");
        return;
    }

    const api = new Api(BOT_TOKEN as string);
    // Як у боті: заблокованим Telegram ID нічого не шлемо.
    installBlocklistOutgoingGuard(api);
    setCommandsApi(api);
    for (const telegramId of telegramIds) {
        await applyStaffCommands(telegramId, true);
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    }
    console.log(`done: ${telegramIds.length} (admins skipped, Telegram errors in the log)`);
}

main()
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
