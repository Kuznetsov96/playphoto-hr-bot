import type { HrDialog, Prisma } from "@prisma/client";
import { HR_BUSINESS_TELEGRAM_ID } from "../config.js";
import logger from "../core/logger.js";
import prisma from "../db/core.js";
import type { AwsBusinessClient } from "../services/aws-business-client.js";
import { inTurn } from "../utils/in-turn.js";
import { tellHrUnreachable } from "./admin-alerts.js";
import { renderAdCard } from "./card.js";
import type { AdCard, AdTouchPayload, AdTouchResult } from "./contract.js";
import { lockDialog } from "./dialog.js";
import { deadline, editPrivate, isRefused, isUnreachable, sendPrivate, settled, type PrivateApi } from "./hr-chat.js";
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
/** Дольше любой живой отправки: такая отметка осталась от упавшего процесса. */
const RESERVED_MS = 60_000;

class CardBusyError extends Error {
    override name = "CardBusyError";
}

/** Всё про одного человека идёт по очереди: карточка заканчивает последним ответом вебаппа. */
export const cardTurn = <T>(person: bigint | string, work: () => Promise<T>): Promise<T> => inTurn(`ad-card:${person}`, work);

/** Бросает только то, что поможет повтор: очередь касаний вызовет снова. */
export function createCardDelivery(api: PrivateApi, client: CardClient): AdTouchDelivered {
    return async (touch, { enquiry }) => {
        // Пришедших через бота ведёт воронка.
        if (enquiry?.channel !== "HR") return;
        await cardTurn(BigInt(touch.telegramId), () => deliver(api, client, touch, enquiry));
    };
}

async function deliver(api: PrivateApi, client: CardClient, touch: AdTouchPayload, enquiry: AdCard): Promise<void> {
    const telegramId = BigInt(touch.telegramId);
    const dialog = await prisma.hrDialog.findUnique({ where: { telegramId } });
    // Опоздавшее касание прошлого разговора: карточка по нему уже была.
    if (!dialog || new Date(touch.at) < dialog.startedAt) return;
    try {
        if (dialog.cardMessageId === null) await sendCard(api, touch, enquiry);
        else await refreshCard(api, client, dialog.cardMessageId, touch);
    } catch (error) {
        const reason = describeError(error);
        if (isUnreachable(error)) {
            logger.warn({ event: "ad_card.hr_unreachable", publicId: enquiry.publicId, reason }, "HR cannot be reached, card not sent");
            await tellHrUnreachable(api);
        } else if (isRefused(error)) {
            logger.error({ event: "ad_card.refused", publicId: enquiry.publicId, reason }, "Telegram refused the card");
        } else {
            throw error;
        }
    }
}

async function sendCard(api: PrivateApi, touch: AdTouchPayload, card: AdCard): Promise<void> {
    const telegramId = BigInt(touch.telegramId);
    const reservedAt = new Date();
    const reserved = await writeDialog(
        {
            telegramId, cardMessageId: null,
            OR: [{ cardReservedAt: null }, { cardReservedAt: { lt: new Date(reservedAt.getTime() - RESERVED_MS) } }],
        },
        telegramId,
        { enquiryPublicId: card.publicId, cardTouchKey: touch.key, cardReservedAt: reservedAt },
    );
    if (!reserved) throw new CardBusyError();

    const { text, keyboard } = renderAdCard(card, touch.telegramId);
    const signal = deadline(TELEGRAM_MS);
    let messageId: number;
    try {
        messageId = await sendPrivate(api, hrChat(), text, null, signal);
        await writeDialog({ telegramId, cardReservedAt: reservedAt }, telegramId, { cardMessageId: messageId, cardReservedAt: null });
    } catch (error) {
        // Место свободно сразу, повтор не ждёт минуту. База недоступна — освободит срок.
        await writeDialog({ telegramId, cardReservedAt: reservedAt }, telegramId, { cardReservedAt: null }).catch(() => undefined);
        throw error;
    }
    await settled(api.editMessageReplyMarkup(hrChat(), messageId, { reply_markup: keyboard }, signal));
    logger.info({ event: "ad_card.sent", publicId: card.publicId }, "HR card sent");
}

/** Ответ касания мог устареть, пока HR нажимал кнопку: состояние читаем заново. */
async function refreshCard(api: PrivateApi, client: CardClient, messageId: number, touch: AdTouchPayload): Promise<void> {
    const card = await readCard(client, touch.telegramId, touch.key);
    if (!card) return;
    const telegramId = BigInt(touch.telegramId);
    // После слияния обращение другое, а человек и карточка те же.
    await writeDialog({ telegramId, cardMessageId: messageId }, telegramId, { enquiryPublicId: card.publicId, cardTouchKey: touch.key });
    const { text, keyboard } = renderAdCard(card, touch.telegramId);
    await editPrivate(api, hrChat(), messageId, text, keyboard, deadline(TELEGRAM_MS));
}

/**
 * Отдельного чтения обращения у вебаппа нет, но на повтор доставленного касания он ничего не
 * меняет и отвечает нынешним состоянием. `null` — «не кандидат» или обращения уже нет.
 */
export async function readCard(client: CardClient, telegramId: string, key: string): Promise<AdCard | null> {
    const { enquiry }: AdTouchResult = await client.pushAdTouch({ key, telegramId, channel: "HR", at: new Date().toISOString() }, READ_MS);
    return enquiry;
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
