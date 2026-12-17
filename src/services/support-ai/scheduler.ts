import type { JobsOptions } from "bullmq";
import { SUPPORT_AI } from "../../config.js";
import logger from "../../core/logger.js";
import { supportAiQueue } from "../../core/queue.js";
import prisma from "../../db/core.js";
import { collapseStoredDraft } from "./copilot.js";
import { loadSettings, resolveMode } from "./settings.js";

/**
 * Тригер помічника (spec 2026-12-16 «Тригер і дебаунс»): одна відкладена job на тему,
 * нове повідомлення фотографині переставляє таймер, відповідь людини знімає job і
 * згортає показану чернетку.
 */

export const SUPPORT_AI_JOB = "support-ai-draft";
export const DEBOUNCE_MS = 20_000;
export const DRAFTS_PER_HOUR = 6;
const HOUR_MS = 3_600_000;
/** Утримані чернетки старші за це відповіддю вже не вважаються (і їхні тексти могли бути вичищені). */
export const HELD_REPLY_WINDOW_MS = 7 * 24 * HOUR_MS;
/** Відповідь людини без тексту (фото, кружечок) — щоб утримана чернетка не чекала далі. */
export const NON_TEXT_REPLY = "[media]";

export type SupportAiMode = "COPILOT" | "AUTOPILOT";

/**
 * `mode` — режим на момент повідомлення: job з п'ятниці/суботи, що виконується вже після
 * півночі, лишається Autopilot (утримання чи автовідповідь, бо 6-годинне підтвердження
 * їй не надсилалось). Без `mode` (job, поставлена до цієї версії) — режим на час виконання.
 */
export type SupportAiJobData = {
    threadId: string;
    triggeredAt: string;
    topicMessageIds: number[];
    mode?: SupportAiMode;
    /**
     * Питання після автовідповіді (12 год, людина після неї не відповідала): «не допомогло».
     * Job — Autopilot у будь-який день, кінець — термінове утримання й черговий, автовідповіді немає.
     */
    followUp?: true;
};

/** Автовідповідь у темі за ці 12 год (і без відповіді людини після неї) — наступне питання вже «не допомогло». */
export const FOLLOW_UP_WINDOW_MS = 12 * HOUR_MS;

/**
 * Звідки шукати автовідповідь для «не допомогло»: 12 год тому або остання відповідь людини,
 * що пізніше. Відповідь людини після автовідповіді — розмову вже веде людина (G3).
 */
export function followUpSince(at: Date, lastSupportAt: Date | null): Date {
    const windowStart = new Date(at.getTime() - FOLLOW_UP_WINDOW_MS);
    return lastSupportAt && lastSupportAt > windowStart ? lastSupportAt : windowStart;
}

/** Згорнута чернетка: що зробити з її повідомленням у темі. */
export type CollapsedDraft = { id: string; threadId: string; topicMessageId: number | null };

/** Утримана автопілотом чернетка, на яку ще не відповіла людина (spec «Замір»: humanReplyText). */
export type HeldDraft = CollapsedDraft;

/** Чернетка, ще не закрита: PENDING — модель відповіла, показ іде; SHOWN — у темі. */
export type OpenDraft = CollapsedDraft & { outcome: "PENDING" | "SHOWN"; triggerTopicMessageIds: number[] };

export type SchedulerDeps = {
    enabled: () => boolean;
    now: () => Date;
    queue: {
        add(name: string, data: SupportAiJobData, opts: JobsOptions): Promise<unknown>;
        getDeduplicationJobId(id: string): Promise<string | null>;
        getJob(jobId: string): Promise<{ data: SupportAiJobData; getState(): Promise<string> } | undefined>;
        remove(jobId: string): Promise<number>;
    };
    threads: {
        findById(id: string): Promise<{ id: string; userId: string; status: string; lastSupportAt: Date | null } | null>;
        isPersonActive(userId: string): Promise<boolean>;
    };
    drafts: {
        countSince(threadId: string, since: Date): Promise<number>;
        listOpen(threadId: string): Promise<OpenDraft[]>;
        /** Умовний перехід: лише якщо чернетка досі в `from`. false — її вже взяв хтось інший. */
        resolve(id: string, from: OpenDraft["outcome"], data: { outcome: string; resolvedAt: Date; humanReplyText?: string | null }): Promise<boolean>;
        /** HELD без humanReplyText, створені після `since`. */
        listHeldUnanswered(threadId: string, since: Date): Promise<HeldDraft[]>;
        /** HELD лишається HELD, записується перша відповідь людини; false — вже записано чи закрито. */
        recordHeldReply(id: string, humanReplyText: string): Promise<boolean>;
        /** Час останньої AUTO_SENT теми, створеної не раніше `since`; null — немає. */
        lastAutoReplySince(threadId: string, since: Date): Promise<Date | null>;
        /** Скільки чернеток теми створено строго після `after`. */
        countAfter(threadId: string, after: Date): Promise<number>;
    };
    /** Режим на момент повідомлення (налаштування «Support AI»). */
    mode(at: Date): Promise<SupportAiMode>;
    /** Повідомлення чернетки в темі → один рядок (copilot.ts). Викликається після успішного resolve; немає повідомлення — нічого. */
    collapse(draft: CollapsedDraft, outcome: "SUPERSEDED" | "OUTDATED" | "ANSWERED"): Promise<void>;
};

type DraftTransitions = {
    updateMany(args: { where: { id: string; outcome: string }; data: { outcome: string; resolvedAt?: Date; humanReplyText?: string | null } }): Promise<{ count: number }>;
};

const draftTable = (): DraftTransitions => prisma.supportAiDraft;

/**
 * Контракт для Copilot/Autopilot (Task 7/8): чернетка переходить з PENDING лише через це.
 * false — поки готувався показ, відповіла людина чи прийшло нове повідомлення
 * (рядок уже SUPERSEDED/OUTDATED): не постити в тему, не надсилати фотографині.
 */
export async function claimPending(draftId: string, next: string, table: DraftTransitions = draftTable()): Promise<boolean> {
    const { count } = await table.updateMany({
        where: { id: draftId, outcome: "PENDING" },
        data: { outcome: next, ...(next === "SHOWN" ? {} : { resolvedAt: new Date() }) },
    });
    return count > 0;
}

const defaultDeps: SchedulerDeps = {
    enabled: () => SUPPORT_AI.enabled,
    now: () => new Date(),
    queue: supportAiQueue as unknown as SchedulerDeps["queue"],
    threads: {
        findById: id => prisma.supportThread.findUnique({ where: { id }, select: { id: true, userId: true, status: true, lastSupportAt: true } }),
        async isPersonActive(userId) {
            const staff = await prisma.staffProfile.findUnique({ where: { userId }, select: { isActive: true } });
            return staff?.isActive ?? false;
        },
    },
    drafts: {
        countSince: (threadId, since) => prisma.supportAiDraft.count({ where: { threadId, createdAt: { gte: since } } }),
        listOpen: async threadId => (await prisma.supportAiDraft.findMany({
            where: { threadId, outcome: { in: ["PENDING", "SHOWN"] } },
            select: { id: true, threadId: true, topicMessageId: true, triggerTopicMessageIds: true, outcome: true },
        })) as OpenDraft[],
        async resolve(id, from, data) {
            const { count } = await draftTable().updateMany({ where: { id, outcome: from }, data });
            return count > 0;
        },
        listHeldUnanswered: (threadId, since) => prisma.supportAiDraft.findMany({
            where: { threadId, outcome: "HELD", humanReplyText: null, createdAt: { gte: since } },
            select: { id: true, threadId: true, topicMessageId: true },
        }),
        async recordHeldReply(id, humanReplyText) {
            const { count } = await prisma.supportAiDraft.updateMany({ where: { id, outcome: "HELD", humanReplyText: null }, data: { humanReplyText } });
            return count > 0;
        },
        lastAutoReplySince: async (threadId, since) => (await prisma.supportAiDraft.findFirst({
            where: { threadId, outcome: "AUTO_SENT", createdAt: { gte: since } },
            orderBy: { createdAt: "desc" },
            select: { createdAt: true },
        }))?.createdAt ?? null,
        countAfter: (threadId, after) => prisma.supportAiDraft.count({ where: { threadId, createdAt: { gt: after } } }),
    },
    mode: async at => resolveMode(at, await loadSettings()),
    // Номер повідомлення перечитується після закриття (copilot.collapseStoredDraft):
    // `draft.topicMessageId` з listOpen міг бути ще null.
    collapse: (draft, outcome) => collapseStoredDraft(draft.id, outcome),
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

/**
 * Закрити відкриті чернетки теми. PENDING, яку саме зараз забрав показ (→ SHOWN),
 * закривається як SHOWN — тоді Copilot сам згорне своє повідомлення (Task 7).
 */
async function closeOpenDrafts(
    deps: SchedulerDeps,
    threadId: string,
    outcome: "SUPERSEDED" | "OUTDATED",
    extra: { humanReplyText?: string | null } = {},
): Promise<OpenDraft[]> {
    const open = await deps.drafts.listOpen(threadId);
    const data = { outcome, resolvedAt: deps.now(), ...extra };
    for (const draft of open) {
        let closedFrom: OpenDraft["outcome"] | null = (await deps.drafts.resolve(draft.id, draft.outcome, data)) ? draft.outcome : null;
        if (!closedFrom && draft.outcome === "PENDING" && (await deps.drafts.resolve(draft.id, "SHOWN", data))) closedFrom = "SHOWN";
        if (closedFrom === "SHOWN") await deps.collapse(draft, outcome);
    }
    return open;
}

/** Налаштування не прочитались — Copilot: 6-годинне підтвердження краще за тишу. */
async function modeAt(deps: SchedulerDeps, threadId: string, at: Date): Promise<SupportAiMode> {
    try {
        return await deps.mode(at);
    } catch (error) {
        logger.warn({ err: error, threadId }, "Support AI settings unreadable; job queued as Copilot");
        return "COPILOT";
    }
}

/**
 * «Не допомогло» після автовідповіді. Збій перевірки — ні: режим за днем тижня (Copilot лишає
 * 6-годинне підтвердження, черговий не смикається помилково; у день автопілота autopilot.ts
 * перевіряє ще раз і при збої обирає утримання).
 */
async function followUpAutoReply(deps: SchedulerDeps, threadId: string, at: Date, lastSupportAt: Date | null): Promise<Date | null> {
    try {
        return await deps.drafts.lastAutoReplySince(threadId, followUpSince(at, lastSupportAt));
    } catch (error) {
        logger.warn({ err: error, threadId }, "Support AI could not check for a recent auto-reply; mode by weekday");
        return null;
    }
}

/**
 * Ліміт за годину «не допомогло» минає лише раз на автовідповідь: поки після неї не створено
 * жодної чернетки. Далі — звичайний ліміт (інакше потік повідомлень обходив би його).
 * Збій перевірки — ліміт діє.
 */
async function firstAfterAutoReply(deps: SchedulerDeps, threadId: string, autoSentAt: Date): Promise<boolean> {
    try {
        return (await deps.drafts.countAfter(threadId, autoSentAt)) === 0;
    } catch (error) {
        logger.warn({ err: error, threadId }, "Support AI could not count drafts after the auto-reply; hourly cap applies");
        return false;
    }
}

/**
 * Питання фотографині (не «дякую»): показана чернетка застаріла, job ставиться чи переставляється.
 * Повертає режим поставленої job, null — нічого не поставлено (прапорець, архів, неактивна,
 * ліміт за годину). Лише "AUTOPILOT" знімає 6-годинне підтвердження; помилка черги — кидається.
 */
export async function onStaffQuestion(
    threadId: string,
    topicMessageIds: number[],
    at: Date,
    overrides: Partial<SchedulerDeps> = {},
): Promise<SupportAiMode | null> {
    const deps = withDeps(overrides);
    if (!deps.enabled()) return null;
    const thread = await deps.threads.findById(threadId);
    if (!thread || thread.status === "ARCHIVED") return null;
    // Вона дописала — стара чернетка вже не про те (spec «Межові випадки»).
    await closeOpenDrafts(deps, threadId, "OUTDATED");
    if (!(await deps.threads.isPersonActive(thread.userId))) return null;

    // «Не допомогло» після автовідповіді: перше після неї — до чергового навіть понад ліміт за годину.
    const autoSentAt = await followUpAutoReply(deps, threadId, at, thread.lastSupportAt);
    const followUpNow = autoSentAt !== null;

    // «Не більше 6 за годину; далі тиша до відповіді людини»: відповідь обнуляє лічильник.
    const hourAgo = new Date(deps.now().getTime() - HOUR_MS);
    const since = thread.lastSupportAt && thread.lastSupportAt > hourAgo ? thread.lastSupportAt : hourAgo;
    const recent = await deps.drafts.countSince(threadId, since);
    if (recent >= DRAFTS_PER_HOUR && !(autoSentAt && (await firstAfterAutoReply(deps, threadId, autoSentAt)))) {
        logger.info({ threadId, recent }, "Support AI hourly draft cap reached; waiting for a human");
        return null;
    }

    // Серія повідомлень — одна job: тригерні повідомлення накопичуються, час — останнього.
    const key = supportAiJobKey(threadId);
    const previousId = await deps.queue.getDeduplicationJobId(key);
    const previous = previousId ? await deps.queue.getJob(previousId) : undefined;
    const ids = [...new Set([...(previous?.data.topicMessageIds ?? []), ...topicMessageIds])];
    // Затримка минула, а worker ще не взяв (ліміт черги): replace бачить лише відкладені,
    // і новий add тихо загубився б. Знімаємо її — нова job з усіма повідомленнями.
    // Встигла стати активною (remove → 0) — add збережеться як наступна (keepLastIfActive).
    if (previousId && previous && (await previous.getState()) === "waiting") {
        await deps.queue.remove(previousId).catch(error => {
            logger.warn({ err: error, threadId, jobId: previousId }, "Waiting support AI job could not be removed");
            return 0;
        });
    }

    // Після автовідповіді — «не допомогло» в будь-який день: Autopilot-job (без 6-годинного
    // підтвердження, без тихого шляху), кінець — термінове утримання й черговий.
    const followUp = previous?.data.followUp === true || followUpNow;
    // Серія, що почалась у день автопілота, ним і лишається: підтвердження їй уже не надіслано.
    const mode = followUp || previous?.data.mode === "AUTOPILOT" ? "AUTOPILOT" : await modeAt(deps, threadId, at);
    const data: SupportAiJobData = { threadId, triggeredAt: at.toISOString(), topicMessageIds: ids, mode, ...(followUp ? { followUp: true as const } : {}) };
    await deps.queue.add(SUPPORT_AI_JOB, data, supportAiJobOptions(threadId));
    return mode;
}

/** Будь-яке доставлене повідомлення команди: job знімається, відкриті чернетки згортаються. */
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
    await closeOpenDrafts(deps, threadId, "SUPERSEDED", { humanReplyText: text });
    // Утримані автопілотом: перша відповідь людини — для тижневого звіту, картка в темі — одним рядком.
    const held = await deps.drafts.listHeldUnanswered(threadId, new Date(deps.now().getTime() - HELD_REPLY_WINDOW_MS));
    for (const draft of held) {
        if (await deps.drafts.recordHeldReply(draft.id, text ?? NON_TEXT_REPLY)) await deps.collapse(draft, "ANSWERED");
    }
}

/** Фотографиня виправила повідомлення: відкрита чернетка застаріла, рахуємо заново. */
export async function onStaffEdited(threadId: string, overrides: Partial<SchedulerDeps> = {}): Promise<void> {
    const deps = withDeps(overrides);
    if (!deps.enabled()) return;

    const open = await deps.drafts.listOpen(threadId);
    if (open.length === 0) return;
    const ids = [...new Set(open.flatMap(draft => draft.triggerTopicMessageIds))];
    // onStaffQuestion закриває їх як OUTDATED і ставить нову job.
    await onStaffQuestion(threadId, ids, deps.now(), overrides);
}
