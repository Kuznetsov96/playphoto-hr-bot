import { ADMIN_TEXTS } from "../constants/admin-texts.js";
import { systemStateRepository } from "../repositories/system-state-repository.js";
import { guarded, tellAdmins, type Told } from "./admin-alerts.js";
import { openAdSources, openEnquiries } from "./card.js";
import type { AdConnection } from "./contract.js";
import type { PrivateApi } from "./hr-chat.js";

/** Сообщения админам о подключении HR: бота отключили, ник сменился. */

const DISCONNECT_KEY = "ad_hr_disconnect_alert";
const USERNAME_KEY = "ad_hr_username_alert";
/** HR переподключает бота или меняет ник в два шага: сообщаем о том, что осталось. */
const SETTLE_MS = 60_000;
/** Ждём долго: молчание Telegram считается отправленным. */
const SEND_TIMEOUT_MS = 60_000;

/** `enabled` — что мы знаем о подключении; `since` — когда выключили; `done` — сказано всем. */
type Disconnect = Told & { telegramId: string; enabled: boolean; since: string; done: boolean };
/**
 * `known` — ник, о котором админы знают; `last` — последний непустой; `since` — когда заметили другой;
 * `tell` — о чём сейчас рассказываем.
 */
type Username = Told & {
    telegramId: string; known: string | null; last: string | null; since: string | null; tell: "changed" | "removed" | null;
};
type Change = { connection: AdConnection; previous: AdConnection | null; at: Date };

/** Ещё не записанные изменения: сбой базы их не теряет, запись повторит `finishConnectionAlerts`. */
const changes: Change[] = [];
let api: PrivateApi | null = null;
let confirmUsername: () => Promise<string | null | undefined> = async () => undefined;

/** До вызова изменения только записываются. `confirm` спрашивает у Telegram нынешний ник HR. */
export function setAlertApi(alertApi: PrivateApi, confirm: typeof confirmUsername): void {
    api = alertApi;
    confirmUsername = confirm;
}

/** Синхронно и без ошибок: зовётся из приёма подключения. */
export function noticeConnection(connection: AdConnection, previous: AdConnection | null, now = new Date()): void {
    changes.push({ connection, previous, at: now });
    void finishConnectionAlerts(now);
}

/** Записывает накопленное и рассказывает о том, что продержалось минуту. Не бросает. */
export async function finishConnectionAlerts(now = new Date()): Promise<void> {
    await guarded("changes", async () => {
        for (let change = changes[0]; change !== undefined; change = changes[0]) {
            await update<Disconnect>(DISCONNECT_KEY, (stored) => nextDisconnect(stored, change));
            await update<Username>(USERNAME_KEY, (stored) => nextUsername(stored, change));
            changes.shift();
        }
        // Внутри той же очереди: иначе новое изменение и отправка затёрли бы записи друг друга.
        await guarded(DISCONNECT_KEY, () => tellDisconnected(now));
        await guarded(USERNAME_KEY, () => tellUsername(now));
    });
}

async function update<T>(key: string, next: (stored: T | null) => T | null): Promise<void> {
    const stored = await systemStateRepository.getJson<T>(key);
    const value = next(stored);
    if (value !== stored) await systemStateRepository.setJson(key, value);
}

/** Что пришло, пока шла отправка: в базе этого ещё нет, запишет следующий вызов. */
const arrived = ({ telegramId }: { telegramId: string }): AdConnection[] =>
    changes.map(({ connection }) => connection).filter((connection) => connection.telegramId === telegramId);

const settled = (since: string, now: Date): boolean => now.getTime() - Date.parse(since) >= SETTLE_MS;

/**
 * Та же разница после падения приходит снова, поэтому главное — своя запись, а не `previous`:
 * «выключено» после «включено» — новое отключение, после «выключено» — уже известное.
 */
function nextDisconnect(stored: Disconnect | null, { connection: { telegramId, enabled }, previous, at }: Change): Disconnect | null {
    // Аккаунт HR в настройках мог смениться.
    const known = stored?.telegramId === telegramId ? stored : null;
    const next: Disconnect = { telegramId, enabled, since: at.toISOString(), told: [], done: false };
    if (enabled) return known?.enabled ? known : next;
    return (known ? known.enabled : previous?.enabled) ? next : stored;
}

async function tellDisconnected(now: Date): Promise<void> {
    if (api === null) return;
    const state = await systemStateRepository.getJson<Disconnect>(DISCONNECT_KEY);
    if (state === null || state.enabled || state.done || !settled(state.since, now)) return;
    const outdated = () => arrived(state).some(({ enabled }) => enabled);
    if (await tellAdmins(api, ADMIN_TEXTS["ad-alert-disconnected"], openEnquiries(), DISCONNECT_KEY, state, SEND_TIMEOUT_MS, outdated)) {
        await systemStateRepository.setJson(DISCONNECT_KEY, { ...state, done: true });
    }
}

/** Регистр в никах Telegram не различает: ссылка работает прежняя. */
const same = (a: string | null, b: string | null): boolean => a?.toLowerCase() === b?.toLowerCase();

function nextUsername(stored: Username | null, { connection, previous, at }: Change): Username | null {
    const { telegramId, username = null } = connection;
    const known = stored?.telegramId === telegramId ? stored : null;
    const before = previous?.username ?? null;
    const base: Username = known ?? {
        telegramId, known: previous ? before : username, last: previous ? before : username, since: null, tell: null, told: [],
    };
    const since = same(username, base.known) ? null : base.since ?? at.toISOString();
    return known !== null && since === known.since ? known : { ...base, since };
}

async function tellUsername(now: Date): Promise<void> {
    if (api === null) return;
    let state = await systemStateRepository.getJson<Username>(USERNAME_KEY);
    if (state?.since) {
        // Ник снова другой: недосказанное ждёт, пока не станет ясно, какой остался.
        if (!settled(state.since, now)) return;
        // Ник мог прийти в опоздавшем обновлении: верим только ответу Telegram.
        const username = await confirmUsername();
        if (username === undefined) return;
        const news = same(username, state.known) ? {} : { ...announcement(state, username), told: [] };
        state = { ...state, ...news, since: null };
        await systemStateRepository.setJson(USERNAME_KEY, state);
    }
    if (!state?.tell) return;
    const text = ADMIN_TEXTS[state.tell === "removed" ? "ad-alert-username-removed" : "ad-alert-username-changed"];
    const current = state;
    const outdated = () => arrived(current).some(({ username = null }) => !same(username, current.known));
    if (await tellAdmins(api, text, openAdSources(), USERNAME_KEY, state, SEND_TIMEOUT_MS, outdated)) {
        await systemStateRepository.setJson(USERNAME_KEY, { ...state, tell: null });
    }
}

/** Вернули последний ник — старые ссылки снова работают; первый ник ничего не ломает. */
function announcement({ last }: Username, username: string | null): Pick<Username, "known" | "last" | "tell"> {
    if (username === null) return { known: null, last, tell: "removed" };
    return { known: username, last: username, tell: last === null || same(username, last) ? null : "changed" };
}
