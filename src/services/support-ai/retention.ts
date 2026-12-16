import logger from "../../core/logger.js";
import { SupportThreadRepository } from "../../repositories/support-thread-repository.js";

export const SUPPORT_AI_TEXT_RETENTION_DAYS = 180;

/** Обнуляє text / reply / humanReplyText старші за 180 днів; рядки й пари лишаються. */
export async function purgeSupportAiTexts(
    now: Date = new Date(),
    repo: Pick<SupportThreadRepository, "purgeTextsOlderThan"> = new SupportThreadRepository(),
) {
    const border = new Date(now.getTime() - SUPPORT_AI_TEXT_RETENTION_DAYS * 86_400_000);
    const result = await repo.purgeTextsOlderThan(border);
    logger.info({ ...result, border }, "Support AI texts purged");
    return result;
}
