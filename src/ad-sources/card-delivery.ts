import type { HrDialog, Prisma } from "@prisma/client";
import { HR_BUSINESS_TELEGRAM_ID } from "../config.js";
import logger from "../core/logger.js";
import prisma from "../db/core.js";
import type { AwsBusinessClient } from "../services/aws-business-client.js";
import { inTurn } from "../utils/in-turn.js";
import { kyivClock } from "../utils/kyiv-clock.js";
import { tellHrUnreachable } from "./admin-alerts.js";
import { renderAdCard, renderErasedCard } from "./card.js";
import type { AdCard, AdTouchPayload, AdTouchResult } from "./contract.js";
import { lockDialog } from "./dialog.js";
import { deadline, editPrivate, isDefiniteFailure, isRefused, isServerError, isUnreachable, sendPrivate, settled, type PrivateApi } from "./hr-chat.js";
import { describeError, type AdTouchDelivered } from "./outbox.js";

/**
 * Карточка HR о новом человеке: одна на обращение. Сначала место занимается в HrDialog, потом
 * уходит текст без кнопок, записывается его номер, и только затем появляются кнопки. Telegram не
 * умеет узнавать повтор: если бот упал между отправкой и записью номера, у HR останется лишняя
 * строка текста, но карточка с кнопками всё равно придёт и будет одна.
 */

type CardClient = Pick<AwsBusinessClient, "pushAdTouch">;

/** Меньше срока обработчика очереди (10 с). */
const TELEGRAM_MS = 6_000;
const READ_MS = 3_000;
const NOT_CANDIDATE = "NOT_CANDIDATE";
/**
 * Через сколько пробовать снова, когда Telegram не ответил или бот упал: сообщение могло дойти, и
 * каждая такая попытка может оставить у HR строку без кнопок. После последней больше не шлём.
 */
const ATTEMPT_PAUSES_MS = [60_000, 600_000, 3_600_000];
const MAX_ATTEMPTS = ATTEMPT_PAUSES_MS.length + 1;

class CardBusyError extends Error {
    override name = "CardBusyError";
}

/** Всё про одного человека идёт по очереди: карточка заканчивает последним ответом вебаппа. */
export const cardTurn = <T>(person: bigint | string, work: () => Promise<T>): Promise<T> => inTurn(`ad-card:${person}`, work);

/** Бросает только то, что поможет повтор: очередь касаний вызовет снова. */
export function createCardDelivery(api: PrivateApi, client: CardClient): AdTouchDelivered {
    return async (touch, result) => {
        // Пришедших через бота ведёт воронка. «Не кандидат» без карточки ничего не меняет.
        if (result.enquiry ? result.enquiry.channel !== "HR" : result.skipped !== NOT_CANDIDATE) return false;
        return cardTurn(BigInt(touch.telegramId), () => deliver(api, client, touch, result));
    };
}

/** `true` — карточка отправлена или обновлена. Почему нет, пишет отдельная строка журнала. */
async function deliver(api: PrivateApi, client: CardClient, touch: AdTouchPayload, result: AdTouchResult): Promise<boolean> {
    const dialog = await prisma.hrDialog.findUnique({ where: { telegramId: BigInt(touch.telegramId) } });
    // Опоздавшее касание прошлого разговора: карточка по нему уже была.
    if (!dialog || new Date(touch.at) < dialog.startedAt) return false;
    const publicId = result.enquiry?.publicId ?? dialog.enquiryPublicId;
    try {
        if (dialog.cardMessageId === null) return result.enquiry !== null && (await sendCard(api, touch, result.enquiry));
        await refreshCard(api, client, dialog, dialog.cardMessageId, touch, result);
        return true;
    } catch (error) {
        const reason = describeError(error);
        if (isUnreachable(error)) {
            logger.warn({ event: "ad_card.hr_unreachable", publicId, reason }, "HR cannot be reached, card not sent");
            await tellHrUnreachable(api);
        } else if (isRefused(error)) {
            logger.error({ event: "ad_card.refused", publicId, reason }, "Telegram refused the card");
        } else {
            throw error;
        }
        return false;
    }
}

async function sendCard(api: PrivateApi, touch: AdTouchPayload, card: AdCard): Promise<boolean> {
    const telegramId = BigInt(touch.telegramId);
    const reservation = await reserve(telegramId, { enquiryPublicId: card.publicId, cardTouchKey: touch.key });
    if (reservation === null) {
        logger.error({ event: "ad_card.gave_up", publicId: card.publicId, attempts: MAX_ATTEMPTS }, "Telegram does not confirm the card, not sending again");
        return false;
    }
    const ours = { telegramId, cardReservedAt: reservation.at };
    const { text, keyboard } = renderAdCard(card, touch.telegramId);
    const signal = deadline(TELEGRAM_MS);
    let messageId: number;
    try {
        messageId = await sendPrivate(api, hrChat(), text, null, signal);
    } catch (error) {
        // Точно не дошло — место свободно сразу. Неизвестно — остаётся занятым на паузу.
        if (isDefiniteFailure(error)) await writeDialog(ours, telegramId, { cardReservedAt: null, cardAttempts: reservation.attempts - 1 });
        throw error;
    }
    // Место уже не наше: карточку ведёт кто-то другой, вторая с кнопками не нужна.
    if (!(await writeDialog(ours, telegramId, { cardMessageId: messageId, cardReservedAt: null }))) throw new CardBusyError();
    await settled(api.editMessageReplyMarkup(hrChat(), messageId, { reply_markup: keyboard }, signal));
    remember(shownNow, messageId, look({ text, keyboard }));
    logger.info({ event: "ad_card.sent", publicId: card.publicId }, "HR card sent");
    return true;
}

/** Занимает место. Занято или пауза не прошла — ошибка, `null` — попытки кончились. */
function reserve(telegramId: bigint, data: Partial<HrDialog>): Promise<{ at: Date; attempts: number } | null> {
    return prisma.$transaction(async (tx) => {
        await lockDialog(tx, telegramId);
        const row = await tx.hrDialog.findUnique({ where: { telegramId } });
        if (!row || row.cardMessageId !== null) throw new CardBusyError();
        if (row.cardAttempts >= MAX_ATTEMPTS) return null;
        const at = new Date();
        const pauseMs = ATTEMPT_PAUSES_MS[Math.max(row.cardAttempts - 1, 0)]!;
        if (row.cardReservedAt && at.getTime() < row.cardReservedAt.getTime() + pauseMs) throw new CardBusyError();
        const attempts = row.cardAttempts + 1;
        await tx.hrDialog.update({ where: { telegramId }, data: { ...data, cardReservedAt: at, cardAttempts: attempts } });
        return { at, attempts };
    });
}

/** Ответ касания мог устареть, пока HR нажимал кнопку: состояние читаем заново. */
async function refreshCard(
    api: PrivateApi, client: CardClient, dialog: HrDialog, messageId: number, touch: AdTouchPayload, delivered: AdTouchResult,
): Promise<void> {
    // Ключ пропущенного касания вебапп не хранит, поэтому читаем по касанию, с которым пришла карточка.
    const key = delivered.enquiry ? touch.key : dialog.cardTouchKey;
    const result = key === null ? delivered : await readCard(client, touch.telegramId, key);
    const { telegramId } = dialog;
    if (result.enquiry) {
        // После слияния обращение другое, а человек и карточка те же.
        await writeDialog({ telegramId, cardMessageId: messageId }, telegramId, { enquiryPublicId: result.enquiry.publicId, cardTouchKey: key });
    }
    const shown = renderResult(result, dialog);
    if (shown) await redraw(messageId, shown, () => editPrivate(api, hrChat(), messageId, shown.text, shown.keyboard, deadline(TELEGRAM_MS)));
}

type Look = ReturnType<typeof renderAdCard>;
const look = ({ text, keyboard }: Look): string => JSON.stringify([text, keyboard]);

/** Что карточка показывает сейчас: лента повторяется и приносит сделанное кнопкой, а одинаковую правку слать незачем. */
const shownNow = new Map<number, string>();
/** Номер последней правки карточки не из ленты; по нему видно, что было раньше, а что позже чтения. */
let redraws = 0;
export const redrawsSoFar = (): number => redraws;
const redrawnAt = new Map<number, number>();
const MAX_REMEMBERED = 5_000;

/**
 * Любая правка карточки не из ленты: иначе лента сочла бы показанным то, чего уже нет. `shown` — что
 * будет на карточке; `null` — такого вида лента не даёт.
 */
export async function redraw(messageId: number, shown: Look | null, edit: () => Promise<void>): Promise<void> {
    // До правки: не удалась — что на карточке, неизвестно.
    shownNow.delete(messageId);
    remember(redrawnAt, messageId, ++redraws);
    await edit();
    if (shown) remember(shownNow, messageId, look(shown));
}

function remember<T>(memory: Map<number, T>, messageId: number, value: T): void {
    if (memory.size >= MAX_REMEMBERED) memory.clear();
    memory.set(messageId, value);
}

/** Карточку изменили после чтения ленты: ленту надо прочитать заново. */
export class StaleCardError extends Error {
    override name = "StaleCardError";
}

/**
 * Показывает состояние из ленты, прочитанной, когда правок было `seen`. `false` — править было нечего.
 */
export function showChange(api: PrivateApi, telegramId: bigint, publicIds: string[], card: AdCard, seen: number): Promise<boolean> {
    return cardTurn(telegramId, async () => {
        const dialog = await prisma.hrDialog.findUnique({ where: { telegramId } });
        const messageId = dialog?.cardMessageId ?? null;
        if (messageId === null || !publicIds.includes(dialog!.enquiryPublicId ?? "")) return false;
        const { text, keyboard } = renderAdCard(card, String(telegramId));
        const shown = look({ text, keyboard });
        if (shownNow.get(messageId) === shown) return false;
        if ((redrawnAt.get(messageId) ?? 0) > seen) throw new StaleCardError();
        // Сначала id: упади запись после правки, карточка считалась бы готовой с прежним.
        if (dialog!.enquiryPublicId !== card.publicId) await writeDialog({ telegramId, cardMessageId: messageId }, telegramId, { enquiryPublicId: card.publicId });
        await draw(api, messageId, card.publicId, { text, keyboard });
        return true;
    });
}

/** Правка одной карточки не удалась или исход неизвестен. О других карточках это ничего не говорит. */
export class CardEditError extends Error {
    override name = "CardEditError";
}

/**
 * Правка из ленты. Отвергнутая Telegram считается сделанной: повтор её не исправит. Ошибку всего чата
 * (429, блокировка бота, нет соединения) бросает как есть.
 */
async function draw(api: PrivateApi, messageId: number, publicId: string, shown: Look): Promise<void> {
    // До правки: ответ может потеряться, и что на карточке, станет неизвестно.
    shownNow.delete(messageId);
    try {
        await editPrivate(api, hrChat(), messageId, shown.text, shown.keyboard, deadline(TELEGRAM_MS));
    } catch (error) {
        if (isServerError(error) || !isDefiniteFailure(error)) throw new CardEditError("HR card not edited", { cause: error });
        if (!isRefused(error) || isUnreachable(error)) throw error;
        logger.error({ event: "ad_card.refused", publicId, reason: describeError(error) }, "Telegram refused the card");
    }
    remember(shownNow, messageId, look(shown));
}

/**
 * Показывает нынешнее состояние карточек обращения, спросив его у вебаппа; после слияния людей их
 * может быть несколько. `false` — карточки больше нет: у человека новый разговор.
 */
export async function catchUp(api: PrivateApi, client: CardClient, enquiryPublicId: string): Promise<boolean> {
    const dialogs = await prisma.hrDialog.findMany({ where: { enquiryPublicId, cardMessageId: { not: null } }, select: { telegramId: true } });
    let failed: CardEditError | null = null;
    for (const { telegramId } of dialogs) {
        try {
            await cardTurn(telegramId, () => showCurrent(api, client, telegramId));
        } catch (error) {
            if (!(error instanceof CardEditError)) throw error;
            failed = error;
        }
    }
    if (failed) throw failed;
    return dialogs.length > 0;
}

async function showCurrent(api: PrivateApi, client: CardClient, telegramId: bigint): Promise<void> {
    const dialog = await prisma.hrDialog.findUnique({ where: { telegramId } });
    // Пока ждали очередь, начался новый разговор: у него своя карточка.
    if (!dialog || dialog.cardMessageId === null || dialog.enquiryPublicId === null) return;
    const { cardMessageId, cardTouchKey, enquiryPublicId } = dialog;
    const result = cardTouchKey === null ? null : await readCard(client, String(telegramId), cardTouchKey);
    const shown = result && renderResult(result, dialog);
    if (!shown) throw new Error("The web app has no state for this card");
    if (shownNow.get(cardMessageId) !== look(shown)) await draw(api, cardMessageId, enquiryPublicId, shown);
    // После правки: пока она не удалась, карточку ищут по прежнему id.
    const publicId = result.enquiry?.publicId ?? enquiryPublicId;
    if (publicId !== enquiryPublicId) await writeDialog({ telegramId, cardMessageId }, telegramId, { enquiryPublicId: publicId });
}

/**
 * Отдельного чтения обращения у вебаппа нет, но на повтор доставленного касания он ничего не
 * меняет и отвечает нынешним состоянием.
 */
export function readCard(client: CardClient, telegramId: string, key: string): Promise<AdTouchResult> {
    return client.pushAdTouch({ key, telegramId, channel: "HR", at: new Date().toISOString() }, READ_MS);
}

/** Как теперь выглядит карточка; `null` — вебаппу сказать о ней нечего. */
export function renderResult(
    { enquiry, skipped }: AdTouchResult, dialog: Pick<HrDialog, "telegramId" | "enquiryPublicId" | "startedAt"> | null,
): ReturnType<typeof renderAdCard> | null {
    if (enquiry) return renderAdCard(enquiry, dialog ? String(dialog.telegramId) : undefined);
    if (skipped !== NOT_CANDIDATE || !dialog?.enquiryPublicId) return null;
    return renderErasedCard(dialog.enquiryPublicId, kyivClock(dialog.startedAt).day);
}

const hrChat = (): number => {
    if (HR_BUSINESS_TELEGRAM_ID === undefined) throw new Error("HR_BUSINESS_TELEGRAM_ID is not set");
    return HR_BUSINESS_TELEGRAM_ID;
};

function writeDialog(where: Prisma.HrDialogWhereInput, telegramId: bigint, data: Partial<HrDialog>): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
        await lockDialog(tx, telegramId);
        return (await tx.hrDialog.updateMany({ where, data })).count === 1;
    });
}
