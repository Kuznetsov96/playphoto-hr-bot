import { HR_BUSINESS_TELEGRAM_ID } from "../config.js";
import logger from "../core/logger.js";
import prisma from "../db/core.js";
import { systemStateRepository } from "../repositories/system-state-repository.js";
import type { AwsBusinessClient } from "../services/aws-business-client.js";
import { kyivClock } from "../utils/kyiv-clock.js";
import { tellHrUnreachable } from "./admin-alerts.js";
import { openEnquiries, renderReminder } from "./card.js";
import { deadline, editPrivate, isDefiniteFailure, isRefused, isUnreachable, sendPrivate, type PrivateApi } from "./hr-chat.js";
import { describeError } from "./outbox.js";

/** Раз в день в 10:00 по Киеву: люди без решения три дня, одним сообщением и по одному разу. */

const KEY = "ad_hr_reminder";
const FROM_MINUTE = 10 * 60;
/** Бот или вебапп лежали утром — напоминаем позже, но не на ночь. */
const UNTIL_MINUTE = 20 * 60;
const MAX_PEOPLE = 20;
/** Ждём долго: молчание — не отказ, а повтор заголовка HR увидит. */
const TELEGRAM_MS = 60_000;
const MAX_ATTEMPTS = 2;
const ATTEMPT_PAUSE_MINUTES = 30;

/**
 * `sending` — заголовок отправляли, ответа нет: `attempts` раз, последний в `minute`.
 * `listed` — список у HR, вебапп об этом ещё не знает.
 */
type Reminder = {
    day: string; stage: "sending" | "sent" | "listed" | "done";
    attempts?: number; minute?: number; messageId?: number; publicIds?: string[];
};
type ReminderClient = Pick<AwsBusinessClient, "overdueAdEnquiries" | "markAdReminded">;

/**
 * Можно звать сколько угодно раз. Сначала уходит заголовок, записывается его номер, потом в него
 * дописывается список: после падения список не придёт второй раз. Ошибку бросает, следующий
 * вызов продолжит с того же места. `true` — на сегодня всё, `false` — сегодня ещё попробуем.
 */
export async function remindHr(api: PrivateApi, client: ReminderClient, now = new Date()): Promise<boolean> {
    if (HR_BUSINESS_TELEGRAM_ID === undefined) return true;
    const { day, minute } = kyivClock(now);
    let state = await systemStateRepository.getJson<Reminder>(KEY);
    // И вчерашних: иначе они попали бы в сегодняшний список.
    if (state?.stage === "listed") state = await confirm(client, state);
    if (state?.day === day && state.stage === "done") return true;
    if (minute < FROM_MINUTE || minute >= UNTIL_MINUTE) return false;
    const today = state?.day === day ? state : null;
    const attempts = today?.attempts ?? 0;
    if (today?.stage === "sending") {
        if (minute < (today.minute ?? 0) + ATTEMPT_PAUSE_MINUTES) return false;
        if (attempts >= MAX_ATTEMPTS) {
            // Люди не отмечены и придут завтра.
            logger.error({ event: "ad_reminder.gave_up", attempts }, "HR reminder: Telegram does not answer");
            return finish(day);
        }
    }

    const { items } = await client.overdueAdEnquiries();
    if (items.length === 0) return finish(day);
    const people = items.slice(0, MAX_PEOPLE);
    const publicIds = people.map((card) => card.publicId);
    const { heading, text } = renderReminder(people, items.length > people.length, await telegramIds(publicIds));
    const keyboard = openEnquiries("NO_DECISION");
    try {
        let messageId = today?.messageId;
        if (messageId === undefined) {
            // Отметка до отправки: упавший или не дождавшийся бот не начнёт слать заново каждую минуту.
            await save({ day, stage: "sending", attempts: attempts + 1, minute });
            try {
                messageId = await sendPrivate(api, HR_BUSINESS_TELEGRAM_ID, heading, keyboard, deadline(TELEGRAM_MS));
            } catch (error) {
                if (isDefiniteFailure(error)) await save({ day, stage: "sending", attempts, minute: minute - ATTEMPT_PAUSE_MINUTES });
                throw error;
            }
            await save({ day, stage: "sent", messageId });
        }
        await editPrivate(api, HR_BUSINESS_TELEGRAM_ID, messageId, text, keyboard, deadline(TELEGRAM_MS));
    } catch (error) {
        if (!isUnreachable(error) && !isRefused(error)) throw error;
        // Повтор сегодня не поможет; люди не отмечены и придут завтра.
        logger.error({ event: "ad_reminder.refused", reason: describeError(error) }, "HR reminder not sent");
        await finish(day);
        if (isUnreachable(error)) await tellHrUnreachable(api, now);
        return true;
    }
    const listed: Reminder = { day, stage: "listed", publicIds };
    await save(listed);
    logger.info({ event: "ad_reminder.sent", count: people.length }, "HR reminder sent");
    await confirm(client, listed);
    return true;
}

async function finish(day: string): Promise<true> {
    await save({ day, stage: "done" });
    return true;
}

async function confirm(client: ReminderClient, state: Reminder): Promise<Reminder> {
    await client.markAdReminded(state.publicIds ?? []);
    const done: Reminder = { day: state.day, stage: "done" };
    await save(done);
    return done;
}

const save = (state: Reminder): Promise<void> => systemStateRepository.setJson(KEY, state);

async function telegramIds(publicIds: string[]): Promise<Map<string, string>> {
    const dialogs = await prisma.hrDialog.findMany({
        where: { enquiryPublicId: { in: publicIds } }, select: { enquiryPublicId: true, telegramId: true },
    });
    return new Map(dialogs.map((row) => [row.enquiryPublicId!, String(row.telegramId)]));
}
