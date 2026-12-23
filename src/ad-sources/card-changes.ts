import { GrammyError } from "grammy";
import logger from "../core/logger.js";
import prisma from "../db/core.js";
import { systemStateRepository } from "../repositories/system-state-repository.js";
import { AwsBusinessApiError, type AwsBusinessClient } from "../services/aws-business-client.js";
import { CardEditError, catchUp, redrawsSoFar, showChange, StaleCardError } from "./card-delivery.js";
import type { ChangedCards } from "./contract.js";
import { isUnreachable, type PrivateApi } from "./hr-chat.js";
import { describeError } from "./outbox.js";

/**
 * Решение, источник или контакты изменили в вебаппе: карточка HR должна это показать, а имя «не
 * кандидата» — исчезнуть. Вебапп отдаёт изменения после курсора и может повторять последние.
 */

const KEY = "ad_card_changes";
/** Правок за один проход: в один чат Telegram принимает примерно столько в минуту. */
const MAX_EDITS = 20;
/** Изменения людей без карточки правок не тратят, но и читать их без конца незачем. */
const MAX_PAGES = 10;
/** Столько проходов подряд не правится одна карточка — и её откладываем, чтобы не держала остальные. */
const MAX_FAILED_PASSES = 10;
/** Отложенные: паузы растут, дальше раз в час, пока карточка не исправлена. */
const RETRY_MS = [5, 15, 60].map((minutes) => minutes * 60_000);
const MAX_RETRIES_PER_PASS = 5;
/** Telegram молчит столько раз подряд — дальше в этом проходе не ждём: каждое ожидание задерживает напоминание. */
const MAX_SILENT = 3;
/** Вебапп работает, а эту карточку столько раз не отдал: с нашими паузами это около суток. */
const MAX_UNREAD = 24;
/** Полон — курсор стоит, пока не освободится место: молча не теряем никого. */
const MAX_POSTPONED = 100;

type ChangesClient = Pick<AwsBusinessClient, "changedAdCards" | "pushAdTouch">;
/** Только id обращения: нынешнюю карточку перед повтором спросим заново. `at` — когда пробовать, мс; `unread` — сколько раз вебапп её не отдал. */
type Postponed = { publicId: string; tries: number; at: number; unread?: number };
/** Курсор и отложенные пишутся вместе: иначе падение между записями потеряло бы карточку. */
type State = { cursor: string | null; postponed: Postponed[] };
/** Сбои подряд на одном и том же состоянии карточки. */
type Failure = { publicId: string; passes: number };
/** `webWorks` — прошлое чтение ленты удалось: иначе непрочитанная карточка ни при чём. */
type Memory = { failures: Map<string, Failure>; listFull: boolean; webWorks: boolean };

const save = ({ cursor, postponed }: State): Promise<void> =>
    systemStateRepository.setJson(KEY, postponed.length > 0 ? { cursor, postponed } : { cursor });
const retryAt = (tries: number): number => Date.now() + (RETRY_MS[tries] ?? RETRY_MS.at(-1)!);

/** Один проход; звать раз в минуту. Не бросает: что не вышло, доведёт следующий. */
export function createCardSync(api: PrivateApi, client: ChangesClient): () => Promise<void> {
    let problem: string | null = null;
    // После перезапуска счёт сбоев начинается заново; отложенные лежат в базе.
    const memory: Memory = { failures: new Map(), listFull: false, webWorks: false };
    return async () => {
        try {
            const stored = await systemStateRepository.getJson<Partial<State>>(KEY);
            const state: State = { cursor: stored?.cursor ?? null, postponed: stored?.postponed ?? [] };
            await retryPostponed(api, client, state, memory);
            await followFeed(api, client, state, memory);
            if (problem !== null) logger.info({ event: "ad_card_changes.recovered" }, "HR cards follow the web app again");
            problem = null;
        } catch (error) {
            const reason = describeError(error instanceof CardEditError ? error.cause : error);
            if (reason !== problem) logger.warn({ event: "ad_card_changes.failed", reason }, "HR cards not updated from the web app, will retry");
            problem = reason;
        }
    };
}

/** Telegram не ответил: дошло ли, неизвестно. На 5xx он ответил — ждать не пришлось. */
const isSilence = ({ cause }: CardEditError): boolean => !(cause instanceof GrammyError);

/** Ленту не держит: бросает только то, что касается всего чата. */
async function retryPostponed(api: PrivateApi, client: ChangesClient, state: State, { webWorks }: Memory): Promise<void> {
    const due = state.postponed.filter(({ at }) => at <= Date.now()).slice(0, MAX_RETRIES_PER_PASS);
    let silent = 0;
    for (const { publicId, tries, unread = 0 } of due) {
        let next: Postponed | null = null;
        try {
            if (await catchUp(api, client, publicId)) {
                logger.info({ event: "ad_card_changes.card_caught_up", publicId }, "Postponed HR card is up to date");
            } else {
                logger.warn({ event: "ad_card_changes.card_gone", publicId }, "Postponed HR card no longer exists for the bot");
            }
            silent = 0;
        } catch (error) {
            if (error instanceof CardEditError) {
                next = { publicId, tries: tries + 1, at: retryAt(tries + 1) };
                silent = isSilence(error) ? silent + 1 : 0;
                logger.warn({ event: "ad_card_changes.retry_failed", publicId, tries: tries + 1, reason: describeError(error.cause) }, "Postponed HR card still not edited");
            } else if (error instanceof GrammyError || isUnreachable(error)) {
                throw error;
            } else {
                next = unreadable({ publicId, tries, at: 0, unread }, describeError(error), webWorks);
            }
        }
        state.postponed = state.postponed.flatMap((item) => item.publicId === publicId ? next ?? [] : item);
        await save(state);
        if (silent >= MAX_SILENT) return;
    }
}

/** Вебапп не отдал карточку. Лежит весь — ждём сколько нужно; не отдаёт одну её — в конце концов сдаёмся, `null`. */
function unreadable(item: Postponed, reason: string, webWorks: boolean): Postponed | null {
    const before = item.unread ?? 0;
    if (!webWorks) return { ...item, at: retryAt(0) };
    const { publicId } = item;
    if (before + 1 >= MAX_UNREAD) {
        logger.error({ event: "ad_card_changes.card_dropped", publicId, reason }, "The web app never returned this HR card, it may be out of date");
        return null;
    }
    if (before === 0) logger.warn({ event: "ad_card_changes.card_unreadable", publicId, reason }, "The web app does not return this postponed HR card, will retry");
    return { ...item, unread: before + 1, at: retryAt(before) };
}

async function followFeed(api: PrivateApi, client: ChangesClient, state: State, memory: Memory): Promise<void> {
    const { failures } = memory;
    const met = new Set<string>();
    let edits = 0;
    for (let page = 0; page < MAX_PAGES && edits < MAX_EDITS; page++) {
        const seen = redrawsSoFar();
        memory.webWorks = false;
        const answer = await read(client, state.cursor, MAX_EDITS - edits);
        memory.webWorks = true;
        const failed = new Map<string, CardEditError>();
        let stale: StaleCardError | null = null;
        let silent = 0;
        // Изменилось дважды — показываем последнее.
        for (const item of new Map(answer.cards.map((change) => [change.publicId, change])).values()) {
            // Отложенную доведёт повтор: он спросит нынешнее состояние.
            if (state.postponed.some(({ publicId }) => publicId === item.publicId || publicId === item.card.publicId)) continue;
            if (silent >= MAX_SILENT) break;
            const key = JSON.stringify(item.card);
            met.add(key);
            // После слияния одна карточка бывает на странице дважды: под прежним id и под новым.
            if (failed.has(key)) continue;
            try {
                const shown = await show(api, item, seen);
                edits += shown.edits;
                if (shown.edits > 0) silent = 0;
                if (shown.failed) throw shown.failed;
                failures.delete(key);
            } catch (error) {
                if (error instanceof CardEditError) {
                    failures.set(key, { publicId: item.card.publicId, passes: (failures.get(key)?.passes ?? 0) + 1 });
                    failed.set(key, error);
                    silent = isSilence(error) ? silent + 1 : 0;
                } else if (error instanceof StaleCardError) {
                    stale = error;
                } else {
                    // Касается всего чата или базы: следующую карточку пробовать незачем.
                    throw error;
                }
            }
        }
        const hopeless = [...failed.keys()].flatMap((key) => {
            const failure = failures.get(key)!;
            return failure.passes >= MAX_FAILED_PASSES ? [{ key, ...failure }] : [];
        });
        const added = hopeless.slice(0, MAX_POSTPONED - state.postponed.length);
        const full = added.length < hopeless.length;
        if (full && !memory.listFull) {
            logger.error({ event: "ad_card_changes.list_full", limit: MAX_POSTPONED }, "Too many HR cards cannot be edited, changes wait until there is room");
        }
        memory.listFull = full;
        // Страница пройдена, когда каждая карточка показана или отложена. Иначе она повторится вся, а
        // уже показанное второй раз не правится. Отложенные её больше не держат, поэтому пишем их сразу.
        const finished = stale === null && silent < MAX_SILENT && added.length === failed.size;
        const cursor = finished ? answer.cursor : state.cursor;
        if (cursor !== state.cursor || added.length > 0) {
            state.postponed = [...state.postponed, ...added.map(({ publicId }) => ({ publicId, tries: 0, at: retryAt(0) }))];
            state.cursor = cursor;
            await save(state);
        }
        for (const { key, publicId, passes } of added) {
            failures.delete(key);
            logger.error({ event: "ad_card_changes.card_postponed", publicId, passes }, "Telegram keeps failing on this HR card, will retry it separately");
        }
        if (stale !== null) throw stale;
        if (!finished) throw [...failed.values()].at(-1)!;
        if (!answer.more) break;
    }
    // Лента ушла дальше: вернётся то же состояние — считаем заново.
    for (const key of failures.keys()) if (!met.has(key)) failures.delete(key);
}

/** Сколько карточек исправлено. Слили двух людей — карточек две, и сбой одной вторую не держит. */
async function show(
    api: PrivateApi, { publicId, card }: ChangedCards["cards"][number], seen: number,
): Promise<{ edits: number; failed: CardEditError | null }> {
    // После слияния у карточки ещё прежнее обращение.
    const ids = [publicId, card.publicId];
    const dialogs = await prisma.hrDialog.findMany({ where: { enquiryPublicId: { in: ids } }, select: { telegramId: true } });
    let edits = 0;
    let failed: CardEditError | null = null;
    for (const { telegramId } of dialogs) {
        try {
            if (await showChange(api, telegramId, ids, card, seen)) edits++;
        } catch (error) {
            if (!(error instanceof CardEditError)) throw error;
            failed = error;
        }
    }
    return { edits, failed };
}

async function read(client: ChangesClient, cursor: string | null, limit: number): ReturnType<ChangesClient["changedAdCards"]> {
    try {
        return await client.changedAdCards(cursor, limit);
    } catch (error) {
        if (cursor === null || !(error instanceof AwsBusinessApiError) || error.code !== "AD_CURSOR_INVALID") throw error;
        logger.error({ event: "ad_card_changes.cursor_lost" }, "The web app does not know our cursor, changes before now may be missed");
        return client.changedAdCards(null, limit);
    }
}
