import logger from "../core/logger.js";
import prisma from "../db/core.js";
import { systemStateRepository } from "../repositories/system-state-repository.js";
import { AwsBusinessApiError, type AwsBusinessClient } from "../services/aws-business-client.js";
import { redrawsSoFar, showChange } from "./card-delivery.js";
import type { PrivateApi } from "./hr-chat.js";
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

type ChangesClient = Pick<AwsBusinessClient, "changedAdCards">;
type State = { cursor: string };

/** Один проход; звать раз в минуту. Не бросает: что не вышло, доведёт следующий. */
export function createCardSync(api: PrivateApi, client: ChangesClient): () => Promise<void> {
    let problem: string | null = null;
    return async () => {
        try {
            await sync(api, client);
            if (problem !== null) logger.info({ event: "ad_card_changes.recovered" }, "HR cards follow the web app again");
            problem = null;
        } catch (error) {
            const reason = describeError(error);
            if (reason !== problem) logger.warn({ event: "ad_card_changes.failed", reason }, "HR cards not updated from the web app, will retry");
            problem = reason;
        }
    };
}

async function sync(api: PrivateApi, client: ChangesClient): Promise<void> {
    let cursor = (await systemStateRepository.getJson<State>(KEY))?.cursor ?? null;
    let edits = 0;
    for (let page = 0; page < MAX_PAGES && edits < MAX_EDITS; page++) {
        const seen = redrawsSoFar();
        const answer = await read(client, cursor, MAX_EDITS - edits);
        // Изменилось дважды — показываем последнее.
        for (const { publicId, card } of new Map(answer.cards.map((item) => [item.publicId, item])).values()) {
            // После слияния у карточки ещё прежнее обращение.
            const dialogs = await prisma.hrDialog.findMany({ where: { enquiryPublicId: { in: [publicId, card.publicId] } }, select: { telegramId: true } });
            for (const { telegramId } of dialogs) if (await showChange(api, telegramId, [publicId, card.publicId], card, seen)) edits++;
        }
        // Только теперь: сбой посреди страницы повторит её всю, а уже показанное второй раз не правится.
        if (answer.cursor !== cursor) await systemStateRepository.setJson(KEY, { cursor: answer.cursor } satisfies State);
        cursor = answer.cursor;
        if (!answer.more) return;
    }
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
