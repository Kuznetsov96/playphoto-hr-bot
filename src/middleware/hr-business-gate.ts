import { sequentialize } from "@grammyjs/runner";
import type { Context, MiddlewareFn } from "grammy";
import type { Message } from "grammy/types";
import { CONNECTION_WAIT_MS, connectionSaved, isHrConnection, takeConnectionUpdate } from "../ad-sources/connection.js";
import { logOutcome } from "../ad-sources/intake-log.js";
import { saveLeftovers, takeHrMessage } from "../ad-sources/intake.js";
import { describeError } from "../ad-sources/outbox.js";
import { HR_INTAKE_ENABLED } from "../config.js";
import logger from "../core/logger.js";
import { within } from "../utils/within.js";

const BUSINESS_UPDATES = [
    "business_connection", "business_message", "edited_business_message", "deleted_business_messages",
] as const;
/** Runner обрабатывает до 500 обновлений сразу: остальные 200 мест всегда остаются прочим людям. */
const MAX_IN_PROGRESS = 300;

/** Сообщения одного чата — по очереди; подключения — отдельной очередью. */
const inOrder = sequentialize<Context>(({ update }) => String(update.business_message?.chat.id ?? "connection"));
const inProgress = new Set<Promise<void>>();

/**
 * Личная переписка HR. Стоит первым и дальше такие обновления не пускает никогда, даже при
 * выключенном приёме: ниже текст попал бы в ChatLog, а ошибка — в bot.catch, который отвечает
 * человеку. Поэтому же отсюда ничего не бросается, а в журнал идёт только имя ошибки.
 */
export const hrBusinessGate: MiddlewareFn<Context> = async (ctx, next) => {
    if (!BUSINESS_UPDATES.some((type) => type in ctx.update)) return next();
    // Правки и удаления не нужны: источник — это то, что человек написал сначала.
    const { business_connection: connection, business_message: message } = ctx.update;
    if (!HR_INTAKE_ENABLED) return message && logDropped(message, "intake_off");
    if (!connection && !message) return;
    if (message && inProgress.size >= MAX_IN_PROGRESS) {
        logger.error({ event: "hr_intake.overflow", update_id: ctx.update.update_id }, "HR update dropped: too many are waiting");
        return;
    }
    const work = takeInTurn(ctx);
    inProgress.add(work);
    await work;
    inProgress.delete(work);
};

/** Не бросает. */
async function takeInTurn(ctx: Context): Promise<void> {
    // От прихода, а не от начала обработки: очередь одного чата не должна копить ожидание.
    const deadline = Date.now() + CONNECTION_WAIT_MS;
    try {
        await inOrder(ctx, () => handle(ctx, deadline));
    } catch (error) {
        logger.error({ event: "hr_intake.failed", update_id: ctx.update.update_id, reason: describeError(error) }, "HR update dropped");
    }
}

async function handle({ update, api }: Context, deadline: number): Promise<void> {
    const { business_connection: connection, business_message: message } = update;
    if (connection) await takeConnectionUpdate(connection);
    else if (message?.business_connection_id) {
        if (await isHrConnection(message.business_connection_id, api, deadline - Date.now())) await takeHrMessage(message);
        else logDropped(message, "connection_not_hr");
    }
}

/** Раз в день на подключение, а не на человека: чужих чатов может быть сколько угодно. */
function logDropped({ date, business_connection_id: connectionId }: Message, reason: "intake_off" | "connection_not_hr"): void {
    logOutcome("dropped", new Date(date * 1000), { reason }, connectionId ?? "");
}

/**
 * Перед выходом, когда новых обновлений уже нет: ждёт начатое — и тех, кто ждёт подключение или
 * очередь своего чата, — и пробует несохранённое последний раз. Возвращает, сколько потеряно.
 */
export async function finishHrUpdates(timeoutMs: number): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    await within(Promise.all(inProgress), timeoutMs);
    const unsaved = await saveLeftovers(deadline - Date.now());
    await within(connectionSaved(), deadline - Date.now());
    return inProgress.size + unsaved;
}
