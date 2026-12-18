import { Composer, InlineKeyboard } from "grammy";
import { STAFF_TEXTS } from "../../../constants/staff-texts.js";
import type { MyContext } from "../../../types/context.js";
import { userRepository } from "../../../repositories/user-repository.js";
import { awsBusinessClient, type BotMoney } from "../../../services/aws-business-client.js";
import { ScreenManager } from "../../../utils/screen-manager.js";
import { escapeHtml } from "../../../handlers/admin/utils.js";
import logger from "../../../core/logger.js";
import { ukPlural } from "../../../utils/uk-plural.js";

/**
 * «Готівка і зарплата» (Посилання на оплату, етап 3): що фотограф має здати і
 * що ми винні їй. Бот нічого не надсилає сам — тільки по кнопці.
 *
 * Суми й реквізити не пишуться ні в сесію, ні в Redis: кожне відкриття читає
 * вебапп заново, а останній знімок живе лише в замиканні таймера повернення.
 */

const MONEY_READ_TIMEOUT_MS = 5_000;
/** Через стільки екран реквізитів повертається до сум: IBAN не висить у чаті. */
export const MONEY_REQUISITES_REVERT_MS = 180_000;

const NBSP = " ";

/** `"1250.00"` → `1 250 грн`, `"12345.50"` → `12 345,50 грн`; пробіли нерозривні. */
export function formatMoneyAmount(amount: string): string {
    const [whole = "0", fraction = ""] = amount.split(".");
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/gu, NBSP);
    const kopecks = fraction.padEnd(2, "0").slice(0, 2);
    return `${grouped}${kopecks === "00" ? "" : `,${kopecks}`}${NBSP}грн`;
}

/** IBAN групами по 4 — так його звіряють очима з банківським застосунком. */
export function formatIban(iban: string): string {
    return iban.replace(/\s+/gu, "").replace(/(.{4})(?=.)/gu, "$1 ");
}

function isPositive(amount: string): boolean {
    return Number(amount) > 0;
}

function buildMoneyScreen(money: BotMoney): { text: string; kb: InlineKeyboard } {
    const kb = new InlineKeyboard();
    const handInLines: string[] = [];
    const several = money.handIn.length > 1;

    money.handIn.forEach((row, index) => {
        const amount = formatMoneyAmount(row.amount);
        handInLines.push(STAFF_TEXTS["money-hand-in"]({ amount }));
        if (row.payUrl) kb.url(STAFF_TEXTS["money-btn-pay"]({ amount }), row.payUrl).row();
        kb.text(STAFF_TEXTS["money-btn-requisites"](several ? { amount } : {}), `staff_money_req_${index}`).row();
    });

    if (isPositive(money.unassigned)) {
        handInLines.push(STAFF_TEXTS["money-unassigned"]({
            amount: formatMoneyAmount(money.unassigned),
            more: money.handIn.length > 0,
        }));
    }

    // Пояснення стоять одразу під сумами до здачі, а не під боргом: інакше
    // «переказуй» читалось би й про наші гроші їй.
    const howTo: string[] = [];
    if (money.handIn.length > 0) {
        howTo.push(money.handIn.some((row) => row.payUrl)
            ? STAFF_TEXTS["money-hand-in-hint"]
            : STAFF_TEXTS["money-hand-in-hint-requisites"]);
    }
    if (handInLines.length > 0) howTo.push(STAFF_TEXTS["money-after-transfer"]);

    const sections = [handInLines.join("\n"), howTo.join("\n")];
    if (isPositive(money.salaryOwed)) {
        sections.push(STAFF_TEXTS["money-salary-owed"]({ amount: formatMoneyAmount(money.salaryOwed) }));
    }
    const topUp = money.onlineTopUp;
    if (topUp && isPositive(topUp.amount)) {
        sections.push(STAFF_TEXTS["money-online-topup"]({
            amount: formatMoneyAmount(topUp.amount),
            orders: `${topUp.orders} ${ukPlural(topUp.orders, { one: "замовлення", few: "замовлення", many: "замовлень" })}`,
        }));
    }
    const nonEmpty = sections.filter((section) => section.length > 0);
    const body = nonEmpty.length > 0 ? nonEmpty.join("\n\n") : STAFF_TEXTS["money-all-clear"];

    kb.text(STAFF_TEXTS["staff-btn-home"], "staff_hub_nav");
    return { text: `${STAFF_TEXTS["money-title"]}\n\n${body}`, kb };
}

// --- Повернення екрана реквізитів (in-process, як нагадування про фото посилки) ---

const revertTimers = new Map<string, NodeJS.Timeout>();

/** Будь-яке інше натискання розділу (і вихід у меню) скасовує повернення. */
export function clearStaffMoneyRevert(telegramId: number | undefined): void {
    if (telegramId === undefined) return;
    const key = String(telegramId);
    const timer = revertTimers.get(key);
    if (timer) {
        clearTimeout(timer);
        revertTimers.delete(key);
    }
}

/**
 * `messageId` — те повідомлення, яке реально показало реквізити (його повертає
 * `renderScreen`): якщо редагування не вдалося і екран пішов новим
 * повідомленням, таймер має сховати саме його, а не натиснуте.
 */
function scheduleRevert(ctx: MyContext, telegramId: number, messageId: number | undefined, money: BotMoney): void {
    const chatId = ctx.chat?.id;
    if (chatId === undefined || messageId === undefined) return;

    clearStaffMoneyRevert(telegramId);
    const key = String(telegramId);
    const timer = setTimeout(() => {
        revertTimers.delete(key);
        const { text, kb } = buildMoneyScreen(money);
        void ctx.api.editMessageText(chatId, messageId, text, {
            parse_mode: "HTML",
            reply_markup: kb,
            link_preview_options: { is_disabled: true },
        }).catch((err: unknown) => {
            // Повідомлення могли видалити чи переписати — тоді повертати нічого.
            logger.debug({ err, telegramId }, "staff money: requisites revert skipped");
        });
    }, MONEY_REQUISITES_REVERT_MS);
    revertTimers.set(key, timer);
}

// --- Завантаження ---

type MoneyLoad =
    | { kind: "ok"; money: BotMoney }
    | { kind: "denied" }
    | { kind: "unavailable" }
    | { kind: "error" };

/**
 * Кнопки меню йдуть повз загальний щит неактивних, тому перевірка `isActive`
 * тут, а не лише у вебаппі (той відповідає 403 BOT_MONEY_FORBIDDEN).
 */
async function loadMoney(ctx: MyContext, telegramId: number): Promise<MoneyLoad> {
    const user = await userRepository.findWithStaffProfileByTelegramId(BigInt(telegramId));
    if (!user?.staffProfile?.isActive) return { kind: "denied" };

    const employeePublicId = user.staffProfile.awsEmployeePublicId;
    if (!employeePublicId) {
        logger.warn({ telegramId }, "staff money: staff profile has no awsEmployeePublicId");
        return { kind: "unavailable" };
    }

    try {
        const money = await awsBusinessClient.employeeMoney(employeePublicId, BigInt(telegramId), {
            timeoutMs: MONEY_READ_TIMEOUT_MS,
        });
        return { kind: "ok", money };
    } catch (err) {
        if ((err as { code?: string } | null)?.code === "BOT_MONEY_FORBIDDEN") {
            logger.warn({ telegramId }, "staff money: backend refused (BOT_MONEY_FORBIDDEN)");
            return { kind: "denied" };
        }
        logger.error({ err, telegramId }, "staff money: backend read failed");
        return { kind: "error" };
    }
}

/**
 * Відмова — окремий екран, а не плашка: кнопка меню відповідає на натискання
 * сама (autoAnswer) ще до цього коду, і `show_alert` після цього Telegram уже
 * не показує. Сум на цих екранах немає ніколи.
 */
async function renderLoadFailure(ctx: MyContext, load: Exclude<MoneyLoad, { kind: "ok" }>): Promise<void> {
    const home = new InlineKeyboard().text(STAFF_TEXTS["staff-btn-home"], "staff_hub_nav");
    let text: string;
    let kb: InlineKeyboard;
    if (load.kind === "denied") {
        text = STAFF_TEXTS["support-thread-inactive-alert"];
        kb = home;
    } else if (load.kind === "unavailable") {
        text = `${STAFF_TEXTS["money-title"]}\n\n${STAFF_TEXTS["money-unavailable"]}`;
        kb = home;
    } else {
        text = `${STAFF_TEXTS["money-title"]}\n\n${STAFF_TEXTS["money-error"]}`;
        kb = new InlineKeyboard()
            .text(STAFF_TEXTS["money-btn-retry"], "staff_money_back").row()
            .text(STAFF_TEXTS["staff-btn-home"], "staff_hub_nav");
    }
    await ScreenManager.renderScreen(ctx, text, kb, { pushToStack: true });
    await ctx.answerCallbackQuery().catch(() => { });
}

// --- Екрани ---

export async function showStaffMoney(ctx: MyContext): Promise<void> {
    ctx.session.step = "idle";
    const telegramId = ctx.from?.id;
    if (!telegramId) return;
    clearStaffMoneyRevert(telegramId);

    const load = await loadMoney(ctx, telegramId);
    if (load.kind !== "ok") return renderLoadFailure(ctx, load);

    const { text, kb } = buildMoneyScreen(load.money);
    await ScreenManager.renderScreen(ctx, text, kb, { pushToStack: true });
    await ctx.answerCallbackQuery().catch(() => { });
}

export async function showStaffMoneyRequisites(ctx: MyContext, index: number): Promise<void> {
    ctx.session.step = "idle";
    const telegramId = ctx.from?.id;
    if (!telegramId) return;
    clearStaffMoneyRevert(telegramId);

    // Свіже читання, а не кеш: після перезапуску бота чи зміни суми номер рядка
    // мав би показати чужі реквізити.
    const load = await loadMoney(ctx, telegramId);
    if (load.kind !== "ok") return renderLoadFailure(ctx, load);

    const row = load.money.handIn[index];
    if (!row) {
        const { text, kb } = buildMoneyScreen(load.money);
        await ScreenManager.renderScreen(ctx, text, kb, { pushToStack: true });
        await ctx.answerCallbackQuery().catch(() => { });
        return;
    }

    const { requisites } = row;
    const text = STAFF_TEXTS["money-requisites"]({
        amount: formatMoneyAmount(row.amount),
        recipientName: escapeHtml(requisites.recipientName),
        iban: escapeHtml(formatIban(requisites.iban)),
        recipientCode: escapeHtml(requisites.recipientCode),
        purpose: escapeHtml(requisites.purpose),
    });
    const kb = new InlineKeyboard()
        .text("⬅️ Назад", "staff_money_back")
        .text(STAFF_TEXTS["staff-btn-home"], "staff_hub_nav");

    const shownIn = await ScreenManager.renderScreen(ctx, text, kb, { pushToStack: true });
    scheduleRevert(ctx, telegramId, shownIn, load.money);
    await ctx.answerCallbackQuery().catch(() => { });
}

// --- Callback'и розділу ---

export const staffMoneyHandlers = new Composer<MyContext>();

staffMoneyHandlers.callbackQuery("staff_money_back", (ctx) => showStaffMoney(ctx));
staffMoneyHandlers.callbackQuery(/^staff_money_req_(\d{1,2})$/, (ctx) =>
    showStaffMoneyRequisites(ctx, Number(ctx.match[1])),
);
