import type { HrDialog } from "@prisma/client";
import { Composer } from "grammy";
import { deadline, editPrivate, settled } from "../ad-sources/hr-chat.js";
import { parsePress, platformLabel, type AdPress } from "../ad-sources/card.js";
import { cardTurn, readCard, redraw, renderResult } from "../ad-sources/card-delivery.js";
import type { AdTouchResult } from "../ad-sources/contract.js";
import { describeError } from "../ad-sources/outbox.js";
import { ADMIN_IDS, HR_BUSINESS_TELEGRAM_ID, HR_INTAKE_ENABLED } from "../config.js";
import { ADMIN_TEXTS } from "../constants/admin-texts.js";
import logger from "../core/logger.js";
import prisma from "../db/core.js";
import { AwsBusinessApiError, awsBusinessClient, type AwsBusinessClient } from "../services/aws-business-client.js";
import type { MyContext } from "../types/context.js";

type PressClient = Pick<AwsBusinessClient, "setAdDecision" | "setAdPlatform" | "pushAdTouch">;

/** Telegram ждёт ответа на нажатие недолго. */
const SAVE_MS = 8_000;
const EDIT_MS = 5_000;
/** Отвечает прокси, а не вебапп: сохранилось ли, неизвестно. */
const UNCERTAIN = [502, 504];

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
        if (!HR_INTAKE_ENABLED) return answer(ctx, ADMIN_TEXTS["admin-notification-expired"]);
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
            const dialog = await findDialog(press, message);
            await cardTurn(dialog?.telegramId ?? press.publicId, () => handle(ctx, client, press));
        } catch (error) {
            logger.warn({ event: "ad_card.press_failed", publicId: press.publicId, reason: describeError(error) }, "HR card press failed");
            await answer(ctx, ADMIN_TEXTS["ad-card-ans-failed"], true);
        }
    });
    return composer;
}

export const adSourceHandlers = createAdSourceHandlers(awsBusinessClient);

/** Карточка HR — по номеру сообщения: после слияния на старой кнопке прежнее обращение. */
async function findDialog({ publicId }: AdPress, message: { chat: { id: number }; message_id: number }): Promise<HrDialog | null> {
    const byCard = message.chat.id === HR_BUSINESS_TELEGRAM_ID
        ? await prisma.hrDialog.findFirst({ where: { cardMessageId: message.message_id } })
        : null;
    return byCard ?? prisma.hrDialog.findFirst({ where: { enquiryPublicId: publicId } });
}

/** Бросает, только если решение точно не сохранено. */
async function handle(ctx: MyContext, client: PressClient, press: AdPress): Promise<void> {
    const message = ctx.callbackQuery!.message!;
    // Пока ждали очередь, касание могло обновить карточку.
    const dialog = await findDialog(press, message);
    let result: AdTouchResult | null;
    try {
        const enquiry = "decision" in press
            ? await client.setAdDecision(press.publicId, press.decision, SAVE_MS)
            : await client.setAdPlatform(press.publicId, press.platformCode, SAVE_MS);
        await answer(ctx, ADMIN_TEXTS["ad-card-ans-saved"]);
        result = { enquiry, created: false, skipped: null };
    } catch (error) {
        const { status, code = "" } = error instanceof AwsBusinessApiError ? error : { status: undefined };
        const read = async () => dialog?.cardTouchKey
            ? readCard(client, String(dialog.telegramId), dialog.cardTouchKey).catch(() => null)
            : null;
        if (code === "AD_ENQUIRY_NOT_FOUND") {
            await answer(ctx, ADMIN_TEXTS["ad-card-gone"]);
            const showsAnother = dialog?.cardMessageId === message.message_id && dialog.enquiryPublicId !== press.publicId;
            if (!showsAnother) return quietly(press, () => redraw(message.message_id, null, () => closeCard(ctx)));
            result = await read();
        } else if (REFUSALS[code]) {
            await answer(ctx, REFUSALS[code], true);
            result = await read();
        } else if (status === undefined || UNCERTAIN.includes(status)) {
            logger.warn({ event: "ad_card.save_unconfirmed", publicId: press.publicId, reason: describeError(error) }, "HR card press not confirmed");
            result = await read();
            if (!result) return answer(ctx, ADMIN_TEXTS["ad-card-ans-unconfirmed"], true);
            const saved = isSaved(ctx, press, result);
            await answer(ctx, ADMIN_TEXTS[saved ? "ad-card-ans-saved" : "ad-card-ans-failed"], !saved);
        } else {
            throw error;
        }
    }
    const shown = result && renderResult(result, dialog);
    if (shown) await quietly(press, () => redraw(message.message_id, shown, () =>
        editPrivate(ctx.api, message.chat.id, message.message_id, shown.text, shown.keyboard, deadline(EDIT_MS))));
}

/** Стоит ли в вебаппе то, что нажали. Код площадки карточка не отдаёт, поэтому сверяем подпись кнопки. */
function isSaved(ctx: MyContext, press: AdPress, { enquiry, skipped }: AdTouchResult): boolean {
    if ("decision" in press) return (enquiry ? enquiry.decision : skipped) === press.decision;
    const { data, message } = ctx.callbackQuery!;
    const buttons = message && "reply_markup" in message ? message.reply_markup?.inline_keyboard.flat() ?? [] : [];
    const pressed = buttons.find((button) => "callback_data" in button && button.callback_data === data);
    return pressed !== undefined && enquiry?.platformName != null && platformLabel(enquiry.platformName) === pressed.text;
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
