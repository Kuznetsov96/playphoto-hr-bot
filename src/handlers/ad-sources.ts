import { Composer } from "grammy";
import { deadline, editPrivate, settled } from "../ad-sources/hr-chat.js";
import { parsePress, renderAdCard, type AdPress } from "../ad-sources/card.js";
import { cardTurn, readCard } from "../ad-sources/card-delivery.js";
import type { AdCard } from "../ad-sources/contract.js";
import { describeError } from "../ad-sources/outbox.js";
import { ADMIN_IDS, HR_BUSINESS_TELEGRAM_ID } from "../config.js";
import { ADMIN_TEXTS } from "../constants/admin-texts.js";
import logger from "../core/logger.js";
import prisma from "../db/core.js";
import { AwsBusinessApiError, awsBusinessClient, type AwsBusinessClient } from "../services/aws-business-client.js";
import type { MyContext } from "../types/context.js";

type PressClient = Pick<AwsBusinessClient, "setAdDecision" | "setAdPlatform" | "pushAdTouch">;

/** Telegram ждёт ответа на нажатие недолго. */
const SAVE_MS = 8_000;
const EDIT_MS = 5_000;

/** Отказы, после которых карточку надо показать заново, и что о них сказать. */
const REFUSALS: Record<string, string> = {
    AD_ENQUIRY_NOT_CANDIDATE: ADMIN_TEXTS["ad-card-ans-hired"],
    AD_ENQUIRY_SOURCE_KNOWN: ADMIN_TEXTS["ad-card-ans-source-known"],
    AD_PLATFORM_NOT_FOUND: ADMIN_TEXTS["ad-card-ans-platform-gone"],
};

/** Кнопки карточки HR. Ошибки гаснут здесь: в общем обработчике в журнал ушёл бы текст с именем. */
export function createAdSourceHandlers(client: PressClient): Composer<MyContext> {
    const composer = new Composer<MyContext>();
    composer.callbackQuery(/^ad:/u, async (ctx) => {
        if (ctx.from.id !== HR_BUSINESS_TELEGRAM_ID && !ADMIN_IDS.includes(ctx.from.id)) {
            return answer(ctx, ADMIN_TEXTS["ad-card-ans-forbidden"]);
        }
        const press = parsePress(ctx.callbackQuery.data);
        const { message } = ctx.callbackQuery;
        // Карточки живут только в личном чате с ботом; в переписке HR не меняем ничего.
        if (!press || message?.chat.type !== "private" || "business_connection_id" in message) {
            return answer(ctx, ADMIN_TEXTS["admin-notification-expired"]);
        }
        try {
            const dialog = await prisma.hrDialog.findFirst({ where: { enquiryPublicId: press.publicId } });
            await cardTurn(dialog?.telegramId ?? press.publicId, () => handle(ctx, client, press, dialog));
        } catch (error) {
            logger.warn({ event: "ad_card.press_failed", publicId: press.publicId, reason: describeError(error) }, "HR card press failed");
            await answer(ctx, ADMIN_TEXTS["ad-card-ans-failed"], true);
        }
    });
    return composer;
}

export const adSourceHandlers = createAdSourceHandlers(awsBusinessClient);

type Dialog = { telegramId: bigint; cardTouchKey: string | null } | null;

/** Бросает, только если решение не сохранено. */
async function handle(ctx: MyContext, client: PressClient, press: AdPress, dialog: Dialog): Promise<void> {
    let card: AdCard | null;
    try {
        card = "decision" in press
            ? await client.setAdDecision(press.publicId, press.decision, SAVE_MS)
            : await client.setAdPlatform(press.publicId, press.platformCode, SAVE_MS);
        await answer(ctx, ADMIN_TEXTS["ad-card-ans-saved"]);
    } catch (error) {
        const code = error instanceof AwsBusinessApiError ? error.code ?? "" : "";
        if (code === "AD_ENQUIRY_NOT_FOUND") {
            await answer(ctx, ADMIN_TEXTS["ad-card-gone"]);
            return quietly(press, () => closeCard(ctx));
        }
        const refusal = REFUSALS[code];
        if (!refusal) throw error;
        await answer(ctx, refusal, true);
        if (!dialog?.cardTouchKey) return;
        const { telegramId, cardTouchKey } = dialog;
        card = await readCard(client, String(telegramId), cardTouchKey).catch(() => null);
    }
    if (!card) return;
    const { text, keyboard } = renderAdCard(card, dialog ? String(dialog.telegramId) : undefined);
    const { chat, message_id: messageId } = ctx.callbackQuery!.message!;
    await quietly(press, () => editPrivate(ctx.api, chat.id, messageId, text, keyboard, deadline(EDIT_MS)));
}

/** Обращение слили или удалили: прежний текст остаётся, кнопки уходят. */
async function closeCard(ctx: MyContext): Promise<void> {
    const message = ctx.callbackQuery!.message!;
    const signal = deadline(EDIT_MS);
    // Старое сообщение Telegram присылает без текста.
    if (!("text" in message) || !message.text) {
        return settled(ctx.api.editMessageReplyMarkup(message.chat.id, message.message_id, {}, signal));
    }
    await settled(ctx.api.editMessageText(
        message.chat.id, message.message_id, `${message.text}\n\n${ADMIN_TEXTS["ad-card-gone"]}`,
        { entities: message.entities ?? [], link_preview_options: { is_disabled: true } }, signal,
    ));
}

/** Решение уже сохранено: сбой перерисовки не должен сказать «Not saved». */
async function quietly({ publicId }: AdPress, edit: () => Promise<void>): Promise<void> {
    await edit().catch((error: unknown) =>
        logger.warn({ event: "ad_card.not_redrawn", publicId, reason: describeError(error) }, "HR card not redrawn"));
}

async function answer(ctx: MyContext, text: string, alert = false): Promise<void> {
    await ctx.api.answerCallbackQuery(ctx.callbackQuery!.id, { text, show_alert: alert }, deadline(EDIT_MS)).catch(() => undefined);
}
