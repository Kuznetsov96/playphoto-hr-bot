import type { InlineKeyboardMarkup } from "grammy/types";
import { ADMIN_IDS } from "../config.js";
import { ADMIN_TEXTS } from "../constants/admin-texts.js";
import logger from "../core/logger.js";
import { systemStateRepository } from "../repositories/system-state-repository.js";
import { inTurn } from "../utils/in-turn.js";
import { kyivClock } from "../utils/kyiv-clock.js";
import { openEnquiries } from "./card.js";
import { deadline, isDefiniteFailure, isRefused, isUnreachable, sendPrivate, type PrivateApi } from "./hr-chat.js";
import { describeError } from "./outbox.js";

/** Сообщения админам: каждому одно, что бы ни случилось с ботом или сетью. */

/** Зовётся из доставки карточки, у неё на всё 10 с. */
const UNREACHABLE_TIMEOUT_MS = 5_000;
const UNREACHABLE_KEY = "ad_hr_unreachable";

export type Told = { told: number[] };
/** `pending` — кому-то ещё не отправлено. */
type Unreachable = Told & { day: string; pending: boolean };

/** HR не получает карточки: не чаще раза в сутки. Не бросает. */
export function tellHrUnreachable(api: PrivateApi, now = new Date()): Promise<void> {
    return guarded(UNREACHABLE_KEY, async () => {
        const { day } = kyivClock(now);
        const stored = await systemStateRepository.getJson<Unreachable>(UNREACHABLE_KEY);
        await tellUnreachable(api, { day, told: stored?.day === day ? stored.told : [], pending: true });
    });
}

/** Досылает тем, кому Telegram отказал: новой карточки можно ждать днями. Не бросает. */
export function finishUnreachableAlert(api: PrivateApi): Promise<void> {
    return guarded(UNREACHABLE_KEY, async () => {
        const state = await systemStateRepository.getJson<Unreachable>(UNREACHABLE_KEY);
        if (state?.pending) await tellUnreachable(api, state);
    });
}

async function tellUnreachable(api: PrivateApi, state: Unreachable): Promise<void> {
    if (await tellAdmins(api, ADMIN_TEXTS["ad-alert-hr-unreachable"], openEnquiries(), UNREACHABLE_KEY, state, UNREACHABLE_TIMEOUT_MS)) {
        await systemStateRepository.setJson(UNREACHABLE_KEY, { ...state, pending: false });
    }
}

/**
 * Отметка ставится до отправки и снимается, только если Telegram ответил отказом. Тайм-аут, обрыв
 * сети и падение бота её оставляют: сообщение могло дойти, а второго быть не должно. Цена — если
 * оно не дошло, этот админ его не получит. `outdated` спрашиваем перед каждым: пока ждали ответа
 * по одному, новость могла устареть. `false` — сказано не всем.
 */
export async function tellAdmins(
    api: PrivateApi, text: string, keyboard: InlineKeyboardMarkup | null, key: string, state: Told, timeoutMs: number,
    outdated: () => boolean = () => false,
): Promise<boolean> {
    let complete = true;
    for (const adminId of ADMIN_IDS) {
        if (state.told.includes(adminId)) continue;
        if (outdated()) return false;
        state.told.push(adminId);
        await systemStateRepository.setJson(key, state);
        try {
            await sendPrivate(api, adminId, text, keyboard, deadline(timeoutMs));
        } catch (error) {
            logger.warn({ event: "ad_alert.not_sent", key, adminId, reason: describeError(error) }, "Admin alert not confirmed");
            if (!isDefiniteFailure(error) || isUnreachable(error) || isRefused(error)) continue;
            complete = false;
            state.told = state.told.filter((id) => id !== adminId);
            await systemStateRepository.setJson(key, state);
        }
    }
    return complete;
}

/** Одна работа с одним ключом за раз. Не бросает. */
export function guarded(key: string, work: () => Promise<void>): Promise<void> {
    return inTurn(`ad-alert:${key}`, work).catch((error: unknown) =>
        logger.error({ event: "ad_alert.failed", key, reason: describeError(error) }, "Admin alert failed"));
}
