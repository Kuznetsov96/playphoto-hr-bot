import logger from "../core/logger.js";
import prisma from "../db/core.js";
import { systemStateRepository } from "../repositories/system-state-repository.js";
import { AwsBusinessApiError, type AwsBusinessClient } from "../services/aws-business-client.js";
import { redrawsSoFar, showChange, StaleCardError } from "./card-delivery.js";
import type { ChangedCards } from "./contract.js";
import { isServerError, type PrivateApi } from "./hr-chat.js";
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
/** Столько проходов подряд Telegram отвечает 5xx на одну карточку — дальше остальных она не держит. */
const MAX_FAILED_PASSES = 10;

type ChangesClient = Pick<AwsBusinessClient, "changedAdCards">;
type State = { cursor: string };
/** Сбои подряд: одно и то же состояние одной карточки. После перезапуска счёт начинается заново. */
type Failures = Map<string, number>;

/** Один проход; звать раз в минуту. Не бросает: что не вышло, доведёт следующий. */
export function createCardSync(api: PrivateApi, client: ChangesClient): () => Promise<void> {
    let problem: string | null = null;
    const failures: Failures = new Map();
    return async () => {
        try {
            await sync(api, client, failures);
            if (problem !== null) logger.info({ event: "ad_card_changes.recovered" }, "HR cards follow the web app again");
            problem = null;
        } catch (error) {
            const reason = describeError(error);
            if (reason !== problem) logger.warn({ event: "ad_card_changes.failed", reason }, "HR cards not updated from the web app, will retry");
            problem = reason;
        }
    };
}

async function sync(api: PrivateApi, client: ChangesClient, failures: Failures): Promise<void> {
    const met = new Set<string>();
    let cursor = (await systemStateRepository.getJson<State>(KEY))?.cursor ?? null;
    let edits = 0;
    for (let page = 0; page < MAX_PAGES && edits < MAX_EDITS; page++) {
        const seen = redrawsSoFar();
        const answer = await read(client, cursor, MAX_EDITS - edits);
        let unfinished: unknown = null;
        // Изменилось дважды — показываем последнее.
        for (const item of new Map(answer.cards.map((change) => [change.publicId, change])).values()) {
            const key = JSON.stringify(item.card);
            met.add(key);
            if ((failures.get(key) ?? 0) >= MAX_FAILED_PASSES) continue;
            try {
                edits += await show(api, item, seen);
                failures.delete(key);
            } catch (error) {
                // Остальное касается всего чата или базы: следующую карточку пробовать незачем.
                if (!isServerError(error) && !(error instanceof StaleCardError)) throw error;
                if (isServerError(error)) {
                    const passes = (failures.get(key) ?? 0) + 1;
                    failures.set(key, passes);
                    if (passes >= MAX_FAILED_PASSES) {
                        logger.error({ event: "ad_card_changes.card_skipped", publicId: item.card.publicId, passes }, "Telegram keeps failing on this HR card, going past it");
                        continue;
                    }
                }
                unfinished = error;
            }
        }
        if (unfinished !== null) throw unfinished;
        // Только теперь: сбой посреди страницы повторит её всю, а уже показанное второй раз не правится.
        if (answer.cursor !== cursor) await systemStateRepository.setJson(KEY, { cursor: answer.cursor } satisfies State);
        cursor = answer.cursor;
        if (!answer.more) break;
    }
    // Лента ушла дальше: вернётся то же состояние — пробуем снова.
    for (const key of failures.keys()) if (!met.has(key)) failures.delete(key);
}

/** Сколько карточек исправлено. */
async function show(api: PrivateApi, { publicId, card }: ChangedCards["cards"][number], seen: number): Promise<number> {
    // После слияния у карточки ещё прежнее обращение.
    const ids = [publicId, card.publicId];
    const dialogs = await prisma.hrDialog.findMany({ where: { enquiryPublicId: { in: ids } }, select: { telegramId: true } });
    let edits = 0;
    for (const { telegramId } of dialogs) if (await showChange(api, telegramId, ids, card, seen)) edits++;
    return edits;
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
