import { sequentialize } from "@grammyjs/runner";
import type { Context, MiddlewareFn } from "grammy";
import { isHrConnection, takeConnectionUpdate } from "../ad-sources/connection.js";
import { takeHrMessage } from "../ad-sources/intake.js";
import { describeError } from "../ad-sources/outbox.js";
import { HR_INTAKE_ENABLED } from "../config.js";
import logger from "../core/logger.js";

const BUSINESS_UPDATES = [
    "business_connection", "business_message", "edited_business_message", "deleted_business_messages",
] as const;

/** Сообщения одного чата — по очереди; подключения — отдельной очередью. */
const inOrder = sequentialize<Context>(({ update }) => String(update.business_message?.chat.id ?? "connection"));

/**
 * Личная переписка HR. Стоит первым и дальше такие обновления не пускает никогда, даже при
 * выключенном приёме: ниже текст попал бы в ChatLog, а ошибка — в bot.catch, который отвечает
 * человеку. Поэтому же отсюда ничего не бросается, а в журнал идёт только имя ошибки.
 */
export const hrBusinessGate: MiddlewareFn<Context> = async (ctx, next) => {
    if (!BUSINESS_UPDATES.some((type) => type in ctx.update)) return next();
    if (!HR_INTAKE_ENABLED) return;
    try {
        await inOrder(ctx, () => handle(ctx));
    } catch (error) {
        logger.error({ event: "hr_intake.failed", update_id: ctx.update.update_id, reason: describeError(error) }, "HR update dropped");
    }
};

/** Правки и удаления не нужны: источник — это то, что человек написал сначала. */
async function handle({ update, api }: Context): Promise<void> {
    const { business_connection: connection, business_message: message } = update;
    if (connection) takeConnectionUpdate(connection);
    else if (message?.business_connection_id && (await isHrConnection(message.business_connection_id, api))) {
        await takeHrMessage(message);
    }
}
