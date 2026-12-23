import type { Api } from "grammy";
import type { BusinessConnection, User } from "grammy/types";
import { HR_BUSINESS_TELEGRAM_ID } from "../config.js";
import logger from "../core/logger.js";
import { awsBusinessClient } from "../services/aws-business-client.js";
import type { AdConnection } from "./contract.js";
import { describeError } from "./outbox.js";

/** Подключение бота к аккаунту HR. Подключить бота к себе может кто угодно, поэтому владелец сверяется всегда. */

const LOOKUP_TIMEOUT_MS = 10_000;
const REPORT_RETRY_MS = [5_000, 30_000, 120_000];
const REPORT_RETRY_LATER_MS = 600_000;
/** Чужих подключений может быть сколько угодно, помнить все незачем. */
const MAX_KNOWN = 1_000;

/** По id подключения: читать ли его сообщения. */
const known = new Map<string, Promise<boolean>>();
let current: AdConnection | null = null;

/** Обновление `business_connection`: включили, изменили или выключили. */
export function takeConnectionUpdate(connection: BusinessConnection): void {
    remember(connection.id, Promise.resolve(inspect(connection, "changed")));
}

/** После перезапуска подключение незнакомо — спрашиваем Telegram. Не ответил — ошибка уходит вызывающему. */
export function isHrConnection(id: string, api: Pick<Api, "getBusinessConnection">): Promise<boolean> {
    const answer = known.get(id);
    if (answer) return answer;
    const lookup = api
        .getBusinessConnection(id, AbortSignal.timeout(LOOKUP_TIMEOUT_MS) as Parameters<Api["getBusinessConnection"]>[1])
        .then((connection) => inspect(connection, "restored"));
    remember(id, lookup);
    lookup.catch(() => { if (known.get(id) === lookup) known.delete(id); });
    return lookup;
}

/** Ник виден в каждом исходящем HR: о его смене Telegram отдельно не сообщает. */
export function noticeHrUsername(user: User): void {
    const username = user.username ?? null;
    if (current === null || current.username === username) return;
    onConnectionChanged({ ...current, username }, "changed");
}

/**
 * Состояние подключения для вебаппа. `restored` — то же подключение, узнанное заново после
 * перезапуска: оповещать о нём некого. Не бросает и не ждёт вебапп.
 */
export function onConnectionChanged(connection: AdConnection, _kind: "changed" | "restored"): void {
    current = connection;
    unreported = connection;
    void report();
}

function remember(id: string, answer: Promise<boolean>): void {
    if (known.size >= MAX_KNOWN) known.delete(known.keys().next().value!);
    known.set(id, answer);
}

function inspect({ user, is_enabled: enabled, rights }: BusinessConnection, kind: "changed" | "restored"): boolean {
    if (user.id !== HR_BUSINESS_TELEGRAM_ID) {
        logger.warn({ event: "hr_intake.connection_rejected" }, "Business connection of another account ignored");
        return false;
    }
    // Прав боту не нужно: названия выданных видны здесь, чтобы их заметили и сняли.
    logger.info({ event: "hr_intake.connection", kind, enabled, rights: Object.keys(rights ?? {}) }, "HR business connection");
    onConnectionChanged({ telegramId: String(user.id), username: user.username ?? null, enabled }, kind);
    return enabled;
}

let unreported: AdConnection | null = null;
let reporting = false;

/** По одному запросу: иначе опоздавшее старое состояние легло бы поверх нового. */
async function report(): Promise<void> {
    if (reporting) return;
    reporting = true;
    for (let failures = 0; unreported !== null; ) {
        const connection: AdConnection = unreported;
        try {
            await awsBusinessClient.putAdConnection(connection);
            failures = 0;
            if (unreported === connection) unreported = null;
        } catch (error) {
            const delayMs = REPORT_RETRY_MS[failures++] ?? REPORT_RETRY_LATER_MS;
            logger.warn({ reason: describeError(error), delayMs }, "HR connection state not delivered, will retry");
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
    }
    reporting = false;
}
