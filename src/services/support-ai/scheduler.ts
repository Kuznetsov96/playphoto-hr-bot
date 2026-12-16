import type { JobsOptions } from "bullmq";
import { SUPPORT_AI } from "../../config.js";
import logger from "../../core/logger.js";
import { supportAiQueue } from "../../core/queue.js";
import prisma from "../../db/core.js";

/**
 * Тригер помічника (spec 2026-12-16 «Тригер і дебаунс»): одна відкладена job на тему,
 * нове повідомлення фотографині переставляє таймер, відповідь людини знімає job і
 * згортає показану чернетку.
 */

export const SUPPORT_AI_JOB = "support-ai-draft";
export const DEBOUNCE_MS = 20_000;
export const DRAFTS_PER_HOUR = 6;
const HOUR_MS = 3_600_000;

export type SupportAiJobData = { threadId: string; triggeredAt: string; topicMessageIds: number[] };

/** Згорнута чернетка: що зробити з її повідомленням у темі. */
export type CollapsedDraft = { id: string; threadId: string; topicMessageId: number | null };

export type SchedulerDeps = {
    enabled: () => boolean;
    now: () => Date;
    queue: {
        add(name: string, data: SupportAiJobData, opts: JobsOptions): Promise<unknown>;
        getDeduplicationJobId(id: string): Promise<string | null>;
        getJob(jobId: string): Promise<{ data: SupportAiJobData } | undefined>;
        remove(jobId: string): Promise<number>;
    };
    threads: {
        findById(id: string): Promise<{ id: string; userId: string; status: string } | null>;
        isPersonActive(userId: string): Promise<boolean>;
    };
    drafts: {
        countSince(threadId: string, since: Date): Promise<number>;
        listShown(threadId: string): Promise<{ id: string; threadId: string; topicMessageId: number | null; triggerTopicMessageIds: number[] }[]>;
        resolve(id: string, data: { outcome: string; resolvedAt: Date; humanReplyText?: string | null }): Promise<void>;
    };
    /** Повідомлення чернетки в темі → рядок `✖ superseded` / outdated. Малює Copilot (Task 7). */
    collapse(draft: CollapsedDraft, outcome: "SUPERSEDED" | "OUTDATED"): Promise<void>;
};

const defaultDeps: SchedulerDeps = {
    enabled: () => SUPPORT_AI.enabled,
    now: () => new Date(),
    queue: supportAiQueue as unknown as SchedulerDeps["queue"],
    threads: {
        findById: id => prisma.supportThread.findUnique({ where: { id }, select: { id: true, userId: true, status: true } }),
        async isPersonActive(userId) {
            const staff = await prisma.staffProfile.findUnique({ where: { userId }, select: { isActive: true } });
            return staff?.isActive ?? false;
        },
    },
    drafts: {
        countSince: (threadId, since) => prisma.supportAiDraft.count({ where: { threadId, createdAt: { gte: since } } }),
        listShown: threadId => prisma.supportAiDraft.findMany({
            where: { threadId, outcome: "SHOWN" },
            select: { id: true, threadId: true, topicMessageId: true, triggerTopicMessageIds: true },
        }),
        async resolve(id, data) {
            await prisma.supportAiDraft.update({ where: { id }, data });
        },
    },
    async collapse(draft, outcome) {
        logger.info({ draftId: draft.id, threadId: draft.threadId, outcome }, "Support AI draft collapsed (no topic view yet)");
    },
};

export function supportAiJobKey(threadId: string): string {
    return `support-ai:${threadId}`;
}

/**
 * Дебаунс засобами bullmq. Власний jobId `support-ai:<id>` bullmq не приймає (двокрапка),
 * а повторний add з тим самим jobId ігнорується — тому дедуплікація:
 * - `replace`: відкладену job з тим самим id видалено, нова стає на її місце з новою
 *   затримкою 20 с — таймер з нуля;
 * - `keepLastIfActive`: поки job уже виконується, наступна зберігається (остання перемагає)
 *   і стає в чергу, коли поточна завершиться; ключ живе весь цикл job, `ttl` не потрібен.
 */
export function supportAiJobOptions(threadId: string): JobsOptions {
    return {
        delay: DEBOUNCE_MS,
        deduplication: { id: supportAiJobKey(threadId), replace: true, keepLastIfActive: true },
        attempts: 2,
        backoff: { type: "fixed", delay: 5_000 },
        removeOnComplete: 100,
        removeOnFail: 100,
    };
}

function withDeps(overrides: Partial<SchedulerDeps>): SchedulerDeps {
    return { ...defaultDeps, ...overrides };
}

/** Питання фотографині (не «дякую»): поставити чи переставити job теми. */
export async function onStaffQuestion(
    threadId: string,
    topicMessageIds: number[],
    at: Date,
    overrides: Partial<SchedulerDeps> = {},
): Promise<void> {
    const deps = withDeps(overrides);
    if (!deps.enabled()) return;
    const thread = await deps.threads.findById(threadId);
    if (!thread || thread.status === "ARCHIVED") return;
    if (!(await deps.threads.isPersonActive(thread.userId))) return;

    const since = new Date(deps.now().getTime() - HOUR_MS);
    const recent = await deps.drafts.countSince(threadId, since);
    if (recent >= DRAFTS_PER_HOUR) {
        logger.info({ threadId, recent }, "Support AI hourly draft cap reached; waiting for a human");
        return;
    }

    // Серія повідомлень — одна job: тригерні повідомлення накопичуються, час — останнього.
    const key = supportAiJobKey(threadId);
    const previousId = await deps.queue.getDeduplicationJobId(key);
    const previous = previousId ? await deps.queue.getJob(previousId) : undefined;
    const ids = [...new Set([...(previous?.data.topicMessageIds ?? []), ...topicMessageIds])];

    await deps.queue.add(SUPPORT_AI_JOB, { threadId, triggeredAt: at.toISOString(), topicMessageIds: ids }, supportAiJobOptions(threadId));
}

/** Будь-яке доставлене повідомлення команди: job знімається, показана чернетка згортається. */
export async function onHumanReply(threadId: string, text: string | null, overrides: Partial<SchedulerDeps> = {}): Promise<void> {
    const deps = withDeps(overrides);
    if (!deps.enabled()) return;

    const jobId = await deps.queue.getDeduplicationJobId(supportAiJobKey(threadId));
    // Job, що вже виконується, не знімається (remove → 0): її відкине повторна перевірка у worker.
    // Job, що встигла зникнути, — помилка bullmq; чернетку однаково згортаємо.
    if (jobId) {
        await deps.queue.remove(jobId).catch(error => {
            logger.warn({ err: error, threadId, jobId }, "Support AI job could not be removed");
            return 0;
        });
    }

    const now = deps.now();
    for (const draft of await deps.drafts.listShown(threadId)) {
        await deps.drafts.resolve(draft.id, { outcome: "SUPERSEDED", resolvedAt: now, humanReplyText: text });
        await deps.collapse(draft, "SUPERSEDED");
    }
}

/** Фотографиня виправила повідомлення: показана чернетка застаріла, рахуємо заново. */
export async function onStaffEdited(threadId: string, overrides: Partial<SchedulerDeps> = {}): Promise<void> {
    const deps = withDeps(overrides);
    if (!deps.enabled()) return;

    const shown = await deps.drafts.listShown(threadId);
    if (shown.length === 0) return;
    const now = deps.now();
    for (const draft of shown) {
        await deps.drafts.resolve(draft.id, { outcome: "OUTDATED", resolvedAt: now });
        await deps.collapse(draft, "OUTDATED");
    }
    const ids = [...new Set(shown.flatMap(draft => draft.triggerTopicMessageIds))];
    await onStaffQuestion(threadId, ids, now, overrides);
}
