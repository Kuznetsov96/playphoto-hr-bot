import { ADMIN_IDS } from "../config.js";
import { ADMIN_TEXTS } from "../constants/admin-texts.js";
import logger from "../core/logger.js";
import { systemStateRepository } from "../repositories/system-state-repository.js";
import { inTurn } from "../utils/in-turn.js";
import { kyivClock } from "../utils/kyiv-clock.js";
import { openEnquiries } from "./card.js";
import type { AdConnection } from "./contract.js";
import { deadline, isRefused, isUnreachable, sendPrivate, type PrivateApi } from "./hr-chat.js";
import { describeError } from "./outbox.js";

/** Два сообщения админам: HR не получает карточки (раз в сутки) и HR отключил бота (раз на отключение). */

const SEND_TIMEOUT_MS = 5_000;
const UNREACHABLE_KEY = "ad_hr_unreachable";
const DISCONNECT_KEY = "ad_hr_disconnect_alert";

type Told = { told: number[] };
type Unreachable = Told & { day: string };
/** `enabled` — что мы знаем о подключении; `done` — об отключении сказано всем. */
type Disconnect = Told & { telegramId: string; enabled: boolean; done: boolean };

/** Не бросает. */
export function tellHrUnreachable(api: PrivateApi, now = new Date()): Promise<void> {
    return guarded(async () => {
        const { day } = kyivClock(now);
        const stored = await systemStateRepository.getJson<Unreachable>(UNREACHABLE_KEY);
        const state: Unreachable = stored?.day === day ? stored : { day, told: [] };
        await tellAdmins(api, ADMIN_TEXTS["ad-alert-hr-unreachable"], UNREACHABLE_KEY, state);
    });
}

/** Ещё не записанные изменения подключения: сбой базы их не теряет, запись повторит `finishDisconnectAlert`. */
const changes: { connection: AdConnection; wasEnabled: boolean }[] = [];
let alertApi: PrivateApi | null = null;

/** До вызова изменения только записываются. */
export function setAlertApi(api: PrivateApi): void {
    alertApi = api;
}

/** Синхронно и без ошибок: зовётся из приёма подключения. */
export function noticeConnection(connection: AdConnection, previous: AdConnection | null): void {
    changes.push({ connection, wasEnabled: previous?.enabled === true });
    void finishDisconnectAlert();
}

/** Записывает накопленное и досылает то, что не дошло. Не бросает. */
export function finishDisconnectAlert(): Promise<void> {
    return guarded(async () => {
        for (let change = changes[0]; change !== undefined; change = changes[0]) {
            const stored = await systemStateRepository.getJson<Disconnect>(DISCONNECT_KEY);
            const next = nextDisconnect(stored, change);
            if (next !== stored) await systemStateRepository.setJson(DISCONNECT_KEY, next);
            changes.shift();
        }
        if (alertApi === null) return;
        const state = await systemStateRepository.getJson<Disconnect>(DISCONNECT_KEY);
        if (state === null || state.enabled || state.done) return;
        if (await tellAdmins(alertApi, ADMIN_TEXTS["ad-alert-disconnected"], DISCONNECT_KEY, state)) {
            await systemStateRepository.setJson(DISCONNECT_KEY, { ...state, done: true });
        }
    });
}

/**
 * Та же разница после падения приходит снова, поэтому главное — своя запись, а не `wasEnabled`:
 * «выключено» после «включено» — новое отключение, после «выключено» — уже известное.
 */
function nextDisconnect(stored: Disconnect | null, { connection, wasEnabled }: (typeof changes)[number]): Disconnect | null {
    const { telegramId, enabled } = connection;
    // Аккаунт HR в настройках мог смениться.
    const known = stored?.telegramId === telegramId ? stored : null;
    if (enabled) return known?.enabled ? known : { telegramId, enabled, told: [], done: false };
    return (known ? known.enabled : wasEnabled) ? { telegramId, enabled, told: [], done: false } : stored;
}

/**
 * Отметка ставится до отправки и снимается, если Telegram точно не принял: упавший посередине
 * бот не напишет второй раз. `false` — кому-то надо попробовать ещё.
 */
async function tellAdmins(api: PrivateApi, text: string, key: string, state: Told): Promise<boolean> {
    let complete = true;
    for (const adminId of ADMIN_IDS) {
        if (state.told.includes(adminId)) continue;
        state.told.push(adminId);
        await systemStateRepository.setJson(key, state);
        try {
            await sendPrivate(api, adminId, text, openEnquiries(), deadline(SEND_TIMEOUT_MS));
        } catch (error) {
            logger.warn({ event: "ad_alert.not_sent", key, adminId, reason: describeError(error) }, "Admin alert not sent");
            if (isUnreachable(error) || isRefused(error)) continue;
            complete = false;
            state.told = state.told.filter((id) => id !== adminId);
            await systemStateRepository.setJson(key, state);
        }
    }
    return complete;
}

function guarded(work: () => Promise<void>): Promise<void> {
    return inTurn("ad-admin-alerts", work).catch((error: unknown) =>
        logger.error({ event: "ad_alert.failed", reason: describeError(error) }, "Admin alert failed"));
}
