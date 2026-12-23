import type { Api } from "grammy";
import type { BusinessConnection, User } from "grammy/types";
import { HR_BUSINESS_TELEGRAM_ID } from "../config.js";
import logger from "../core/logger.js";
import { systemStateRepository } from "../repositories/system-state-repository.js";
import { awsBusinessClient } from "../services/aws-business-client.js";
import { within } from "../utils/within.js";
import type { AdConnection } from "./contract.js";
import { noticeConnection, noticeRights } from "./connection-alerts.js";
import { describeError } from "./outbox.js";

/**
 * Подключение бота к аккаунту HR. Подключить бота к себе может кто угодно, поэтому владелец
 * сверяется всегда. Последнее подтверждённое подключение лежит в SystemState: после перезапуска
 * сбой Telegram не должен стоить накопленных сообщений.
 */

const LOOKUP_TIMEOUT_MS = 10_000;
const LOOKUP_PAUSES_MS = [2_000, 5_000, 15_000];
/** Дольше сообщение ответа Telegram не ждёт. */
export const CONNECTION_WAIT_MS = 60_000;
/** Ответу без подтверждения Telegram верим недолго, затем спрашиваем снова. */
const UNCONFIRMED_MS = 60_000;
/** Telegram ответил, что подключения нет: это ответ, а не сбой. */
const GONE = [400, 403, 404];
const REPORT_RETRY_MS = [5_000, 30_000, 120_000];
const REPORT_RETRY_LATER_MS = 600_000;
/** Чужих подключений может быть сколько угодно, помнить все незачем. */
const MAX_KNOWN = 1_000;
const STATE_KEY = "hr_business_connection";

type ConnectionApi = Pick<Api, "getBusinessConnection">;
/** `seenAt` — когда узнан ник: более раннее сообщение его не меняет. */
type HrConnection = { id: string; telegramId: string; username: string | null; enabled: boolean; seenAt: number };

/** По id подключения: читать ли его сообщения. */
const known = new Map<string, { allowed: boolean; until: number }>();
const lookups = new Map<string, Promise<boolean>>();
/** Подключение HR, которое бот считает действующим. */
let current: HrConnection | null = null;
/** Пришло обновлением, а не ответом на вопрос или из базы. */
let currentFromUpdate = false;
let loading: Promise<void> | null = null;
let saving: Promise<void> = Promise.resolve();

/** Обновление `business_connection`: включили, изменили или выключили. */
export async function takeConnectionUpdate(connection: BusinessConnection): Promise<void> {
    // До ожидания базы: запрос, который сейчас в пути, увидит, что ответ уже есть.
    const ours = isHr(connection);
    remember(connection.id, ours && connection.is_enabled, Infinity);
    if (!ours) return;
    const seenAt = Date.now();
    await loadStored();
    accept(connection, seenAt, true);
}

/**
 * Незнакомое подключение (после перезапуска) спрашивается у Telegram, один раз на всех ждущих.
 * Молчит — верим сохранённому с тем же id, иначе повторяем. Не узнали за `waitMs` — ошибка.
 */
export async function isHrConnection(id: string, api: ConnectionApi, waitMs = CONNECTION_WAIT_MS): Promise<boolean> {
    const answer = fresh(id);
    if (answer !== undefined) return answer;
    let lookup = lookups.get(id);
    if (!lookup) {
        lookup = ask(id, api).finally(() => { lookups.delete(id); });
        lookups.set(id, lookup);
        // Ждавшие могли уже уйти по времени.
        lookup.catch(() => undefined);
    }
    const allowed = await within(lookup, waitMs);
    if (allowed === undefined) throw timeout();
    return allowed;
}

/** При запуске: отключение за время простоя узнаём, не дожидаясь сообщения. Не бросает. */
export async function confirmStoredConnection(api: ConnectionApi): Promise<void> {
    await loadStored();
    if (current === null) return;
    await isHrConnection(current.id, api).catch((error: unknown) =>
        logger.warn({ event: "hr_intake.connection_unconfirmed", reason: describeError(error) }, "Stored HR connection not confirmed"));
}

/** Приём выключен настройкой: вебапп не должен показывать аккаунт HR подключённым. */
export function reportIntakeOff(): void {
    if (HR_BUSINESS_TELEGRAM_ID !== undefined) deliver({ telegramId: String(HR_BUSINESS_TELEGRAM_ID), enabled: false });
}

/** Ник виден в каждом исходящем HR: о его смене Telegram отдельно не сообщает. */
export function noticeHrUsername(user: User, at: Date): void {
    if (current === null || at.getTime() < current.seenAt) return;
    const username = user.username ?? null;
    if (username === current.username) current.seenAt = at.getTime();
    else setCurrent({ ...current, username, seenAt: at.getTime() });
}

/**
 * Какой ник у HR сейчас. Обновление могло опоздать и вернуть старый — тогда ответ исправляет и нас,
 * и вебапп. `undefined` — спросить не о чем или за это время узнали новее. Сбой Telegram бросает.
 */
export async function confirmHrUsername(api: ConnectionApi): Promise<string | null | undefined> {
    if (!current?.enabled) return undefined;
    const asked = current;
    const askedAt = Date.now();
    const { user } = await askOnce(asked.id, api);
    if (current !== asked || user.id !== HR_BUSINESS_TELEGRAM_ID) return undefined;
    const username = user.username ?? null;
    if (username !== current.username) setCurrent({ ...current, username, seenAt: askedAt });
    return username;
}

/**
 * Состояние подтверждено Telegram: подключили, выключили, сменили ник или бот перезапустился.
 * `previous` — прежнее состояние, в том числе до перезапуска; `null` — подключения ещё не было.
 * Не бросает и не ждёт вебапп.
 */
export function onConnectionChanged(connection: AdConnection, previous: AdConnection | null): void {
    deliver(connection);
    noticeConnection(connection, previous);
}

/** Дождаться записи в базу. Не бросает. */
export function connectionSaved(): Promise<void> {
    return saving;
}

const isHr = ({ user }: BusinessConnection): boolean => {
    if (user.id === HR_BUSINESS_TELEGRAM_ID) return true;
    logger.warn({ event: "hr_intake.connection_rejected" }, "Business connection of another account ignored");
    return false;
};
const timeout = () => new DOMException("Timed out", "TimeoutError");

function fresh(id: string): boolean | undefined {
    const answer = known.get(id);
    return answer && answer.until > Date.now() ? answer.allowed : undefined;
}

function remember(id: string, allowed: boolean, until: number): boolean {
    if (known.size >= MAX_KNOWN && !known.has(id)) known.delete(known.keys().next().value!);
    known.set(id, { allowed, until });
    return allowed;
}

async function ask(id: string, api: ConnectionApi): Promise<boolean> {
    await loadStored();
    for (let attempt = 0; ; attempt++) {
        let failure: unknown;
        try {
            const connection = await askOnce(id, api);
            // Обновление, пришедшее за это время, новее ответа.
            const decided = fresh(id);
            if (decided !== undefined) return decided;
            const ours = isHr(connection);
            const allowed = remember(id, ours && connection.is_enabled, Infinity);
            if (ours) accept(connection, Date.now(), false);
            return allowed;
        } catch (error) {
            failure = error;
        }
        const decided = fresh(id);
        if (decided !== undefined) return decided;
        if (GONE.includes((failure as { error_code?: number } | null)?.error_code ?? 0)) {
            logger.warn({ event: "hr_intake.connection_gone" }, "Telegram does not know this business connection");
            // И уже выключенное: до вебаппа оно могло не дойти, прежде чем бот перезапустился.
            if (current?.id === id) setCurrent({ ...current, enabled: false });
            return remember(id, false, Date.now() + UNCONFIRMED_MS);
        }
        const reason = describeError(failure);
        if (current?.id === id && current.enabled) {
            logger.warn({ event: "hr_intake.connection_unconfirmed", reason }, "Telegram did not answer, using the stored HR connection");
            return remember(id, true, Date.now() + UNCONFIRMED_MS);
        }
        const pauseMs = LOOKUP_PAUSES_MS[attempt];
        if (pauseMs === undefined) throw failure;
        logger.warn({ event: "hr_intake.connection_lookup_failed", reason, pauseMs }, "Business connection lookup failed, will retry");
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
}

/** autoRetry сам ждёт 429 и 5xx сколько угодно: попытку обрываем мы. */
async function askOnce(id: string, api: ConnectionApi): Promise<BusinessConnection> {
    const controller = new AbortController();
    const connection = await within(
        api.getBusinessConnection(id, controller.signal as Parameters<Api["getBusinessConnection"]>[1]),
        LOOKUP_TIMEOUT_MS,
    );
    if (connection) return connection;
    controller.abort();
    throw timeout();
}

/** HR переподключает бота: у старого и нового подключения разные id, а порядок событий любой. */
function accept({ id, user, is_enabled: enabled, rights }: BusinessConnection, seenAt: number, fromUpdate: boolean): void {
    // Прав боту не нужно: о выданных узнают админы.
    const granted = Object.entries(rights ?? {}).filter(([, on]) => on).map(([name]) => name);
    logger.info({ event: "hr_intake.connection", fromUpdate, enabled, rights: granted }, "HR business connection");
    if (current !== null && current.id !== id) {
        // Выключили не то, которое действует.
        if (!enabled && current.enabled) return;
        if (!fromUpdate && currentFromUpdate && current.enabled) return;
    }
    currentFromUpdate = fromUpdate;
    setCurrent({ id, telegramId: String(user.id), username: user.username ?? null, enabled, seenAt });
    // У выключенного подключения бот ничего сделать не может.
    noticeRights(String(user.id), enabled ? granted : []);
}

function setCurrent(next: HrConnection): void {
    const previous = current;
    current = next;
    saving = saving
        .then(() => systemStateRepository.setJson(STATE_KEY, next))
        .catch((error: unknown) => logger.error({ event: "hr_intake.connection_not_saved", reason: describeError(error) }, "HR connection not saved"));
    onConnectionChanged(publicState(next), previous && publicState(previous));
}

const publicState = ({ telegramId, username, enabled }: HrConnection): AdConnection => ({ telegramId, username, enabled });

/** Один раз за запуск; сбой базы — пробуем при следующем вопросе. */
function loadStored(): Promise<void> {
    loading ??= systemStateRepository.getJson<HrConnection>(STATE_KEY).then(
        (stored) => {
            // Аккаунт HR в настройках мог смениться.
            if (current === null && stored?.telegramId === String(HR_BUSINESS_TELEGRAM_ID)) current = stored;
        },
        (error: unknown) => {
            loading = null;
            logger.warn({ event: "hr_intake.connection_not_loaded", reason: describeError(error) }, "Stored HR connection not loaded");
        },
    );
    return loading;
}

let undelivered: AdConnection | null = null;
let delivering = false;

function deliver(connection: AdConnection): void {
    undelivered = connection;
    void deliverLatest();
}

/** По одному запросу: иначе опоздавшее старое состояние легло бы поверх нового. */
async function deliverLatest(): Promise<void> {
    if (delivering) return;
    delivering = true;
    for (let failures = 0; undelivered !== null; ) {
        const connection: AdConnection = undelivered;
        try {
            await awsBusinessClient.putAdConnection(connection);
            failures = 0;
            if (undelivered === connection) undelivered = null;
        } catch (error) {
            const delayMs = REPORT_RETRY_MS[failures++] ?? REPORT_RETRY_LATER_MS;
            logger.warn({ reason: describeError(error), delayMs }, "HR connection state not delivered, will retry");
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
    }
    delivering = false;
}
