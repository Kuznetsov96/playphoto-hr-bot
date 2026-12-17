import type { Api } from "grammy";
import type { Prisma, SupportAiDraft, SupportThread } from "@prisma/client";
import { SUPPORT_AI } from "../../config.js";
import logger from "../../core/logger.js";
import prisma from "../../db/core.js";
import { supportThreadRepository } from "../../repositories/support-thread-repository.js";
import { isStoredAcknowledgement } from "../../utils/support-thread-format.js";
import { supportAiClient } from "./bedrock.js";
import { buildContext, ThreadNotFound, type DraftContext } from "./context.js";
import { applyAutopilot, defaultAutopilotDeps, type AutopilotReason } from "./autopilot.js";
import { defaultCopilotDeps, showCopilotDraft, VOICE_HINT } from "./copilot.js";
import { draft, type DraftResult, type DraftUsage } from "./drafter.js";
import { enforceGuardrails, loadTeamNames } from "./guardrails.js";
import { cityOf, defaultMassEventDeps, noteMassEvent } from "./mass-events.js";
import { loadKnowledge } from "./knowledge.js";
import { claimPending, onStaffQuestion, type SupportAiJobData } from "./scheduler.js";
import { DEFAULT_SETTINGS, loadSettings, resolveMode, type SupportAiSettings } from "./settings.js";

/**
 * Одна job теми (spec 2026-12-16 «Потік», уточнення 8–9): контекст → модель → жорсткі
 * правила → повторна перевірка «людина вже відповіла / прийшло нове» → Copilot чи Autopilot.
 */

/** Job старша за це від останнього IN: Autopilot — утримання без моделі, Copilot — відкинути. */
export const STALE_MS = 2 * 60_000;
/**
 * Повідомлення старше за годину (worker лежав, черга після вмикання прапорця): Copilot-job
 * відкидається як OUTDATED. Autopilot-job — ні: 6-годинне підтвердження їй не надсилалось,
 * тож до доби вона дає звичайне утримання (шлях застарілої job), щоб не було тиші.
 */
export const MAX_AGE_MS = 60 * 60_000;
/** Старше за добу — OUTDATED і в Autopilot: утримання вже нічого не пояснить. */
export const MAX_HOLD_AGE_MS = 24 * 60 * 60_000;
/** Контекст і модель разом, від початку job. */
export const BUDGET_MS = 30_000;
export { VOICE_HINT };
/** `model` рядка, коли модель не викликалась (голосове, застаріла job). */
export const NO_MODEL = "none";

export type GuardedDraft = DraftResult & { flagged: string[] };
export type IncomingRow = { topicMessageId: number; createdAt: Date; text: string | null; mediaKind: string | null };
export type { AutopilotReason };
export type DraftOutcome = "PENDING" | "SHOWN" | "SENT_AS_IS" | "AUTO_SENT" | "AUTO_REVERTED" | "HELD" | "SUPERSEDED" | "DISMISSED" | "OUTDATED" | "FAILED";

export type WorkerDeps = {
    api: Api;
    model: string;
    now: () => Date;
    loadSettings: () => Promise<SupportAiSettings>;
    findThread(id: string): Promise<SupportThread | null>;
    /** Тригерні повідомлення фотографині (IN) за номерами копій у темі. */
    triggerMessages(threadId: string, topicMessageIds: number[]): Promise<{ text: string | null; mediaKind: string | null }[]>;
    /** IN теми з номером у темі більшим за `afterTopicMessageId` (номер зростає з кожним повідомленням чату), від старих. */
    incomingAfter(threadId: string, afterTopicMessageId: number): Promise<IncomingRow[]>;
    createDraft(data: Prisma.SupportAiDraftUncheckedCreateInput): Promise<SupportAiDraft>;
    /** Перехід з PENDING (див. `claimPending`); false — рядок уже закрито. */
    claimPending(id: string, next: DraftOutcome): Promise<boolean>;
    buildContext(threadId: string, mode: "COPILOT" | "AUTOPILOT", api: Api, now: Date): Promise<DraftContext>;
    /** `signal` спрацьовує, коли вичерпано бюджет: запит до Bedrock скасовується. */
    draft(ctx: DraftContext, signal: AbortSignal): Promise<{ result: DraftResult; usage: DraftUsage; latencyMs: number }>;
    teamNames(photographerFirstName: string | null): Promise<string[]>;
    /** Нове IN прийшло, поки job виконувалась, а дебаунс його не підхопив. */
    reschedule(threadId: string, topicMessageIds: number[], at: Date): Promise<void>;
    /** Task 7: чернетка чи підказка в темі; ставить SHOWN. */
    onCopilot(row: SupportAiDraft, result: GuardedDraft, thread: SupportThread): Promise<void>;
    /**
     * Task 8: автовідповідь чи утримання; ставить AUTO_SENT / HELD. `result` null — без моделі.
     * `opts.followUp` — job «не допомогло» (scheduler): лише термінове утримання й черговий.
     */
    onAutopilot(row: SupportAiDraft, result: GuardedDraft | null, thread: SupportThread, reason: AutopilotReason, opts?: { followUp: true }): Promise<void>;
    /** Task 9: масова подія (світло / тривога); не кидає. Відсутній — подія не рахується. */
    noteMassEvent?(type: "power_outage" | "air_alert", threadId: string, city: string, now: Date): Promise<void>;
    budgetMs?: number;
};

export function defaultWorkerDeps(api: Api): WorkerDeps {
    return {
        api,
        model: SUPPORT_AI.model,
        now: () => new Date(),
        loadSettings,
        findThread: id => supportThreadRepository.findById(id),
        triggerMessages: (threadId, topicMessageIds) => prisma.supportMessageLink.findMany({
            where: { threadId, direction: "IN", topicMessageId: { in: topicMessageIds } },
            select: { text: true, mediaKind: true },
        }),
        incomingAfter: (threadId, afterTopicMessageId) => prisma.supportMessageLink.findMany({
            where: { threadId, direction: "IN", topicMessageId: { gt: afterTopicMessageId } },
            orderBy: { topicMessageId: "asc" },
            select: { topicMessageId: true, createdAt: true, text: true, mediaKind: true },
        }),
        createDraft: data => prisma.supportAiDraft.create({ data }),
        claimPending: (id, next) => claimPending(id, next),
        buildContext: (threadId, mode, contextApi, now) => buildContext(threadId, mode, contextApi, now),
        draft: async (ctx, signal) => draft(ctx, { client: supportAiClient(), model: SUPPORT_AI.model, knowledge: await loadKnowledge(), signal }),
        teamNames: loadTeamNames,
        reschedule: async (threadId, topicMessageIds, at) => {
            await onStaffQuestion(threadId, topicMessageIds, at);
        },
        noteMassEvent: async (type, threadId, city, now) => noteMassEvent(type, threadId, city, now, await defaultMassEventDeps(api)),
        onCopilot: (row, result, thread) => showCopilotDraft(row, result, thread, defaultCopilotDeps(api, (id, next) => claimPending(id, next))),
        async onAutopilot(row, result, thread, reason, opts) {
            const outcome = await applyAutopilot(api, thread, result, row, new Date(), reason, defaultAutopilotDeps(api, (id, next) => claimPending(id, next)), opts);
            logger.info({ draftId: row.id, threadId: row.threadId, reason, outcome, followUp: opts?.followUp ?? false }, "Support AI autopilot done");
        },
    };
}

const VOICE_KINDS = new Set(["voice", "video_note"]);

/** Лише голосові чи кружечки без жодного слова — модель їх не почує. */
function isVoiceOnly(triggers: { text: string | null; mediaKind: string | null }[]): boolean {
    return triggers.length > 0 && triggers.every(t => !t.text && t.mediaKind !== null && VOICE_KINDS.has(t.mediaKind));
}

const VOICE_DRAFT: GuardedDraft = {
    reply: null,
    hint: VOICE_HINT,
    category: "other",
    needsHuman: true,
    urgency: "normal",
    sensitive: false,
    confidence: "low",
    massEvent: null,
    flagged: [],
};

/** Те саме правило «дякую», що в afterStaffDelivery, — на збереженому тексті й виді вкладення. */
export { isStoredAcknowledgement };

/** Нові питання (не «дякую») після тригерних повідомлень. */
async function newerQuestions(deps: WorkerDeps, threadId: string, topicMessageIds: number[]): Promise<IncomingRow[]> {
    if (topicMessageIds.length === 0) return [];
    const rows = await deps.incomingAfter(threadId, Math.max(...topicMessageIds));
    return rows.filter(row => !isStoredAcknowledgement(row));
}

class BudgetExceeded extends Error {
    constructor(ms: number) {
        super(`Support AI draft exceeded ${ms} ms`);
        this.name = "BudgetExceeded";
    }
}

async function withinBudget<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new BudgetExceeded(ms));
        }, ms);
    });
    try {
        return await Promise.race([work(controller.signal), deadline]);
    } finally {
        clearTimeout(timer);
    }
}

export async function processSupportAiJob(job: SupportAiJobData, deps: WorkerDeps): Promise<void> {
    const { threadId, topicMessageIds } = job;
    const now = deps.now();
    const triggeredAt = new Date(job.triggeredAt);
    // Режим — з моменту повідомлення (scheduler); job без нього — режим зараз.
    const mode = job.mode ?? resolveMode(now, await deps.loadSettings().catch(error => {
        logger.warn({ err: error, threadId }, "Support AI settings unreadable; using defaults");
        return DEFAULT_SETTINGS;
    }));

    const thread = await deps.findThread(threadId);
    if (!thread || thread.status === "ARCHIVED") return;
    // Вона дописала, а дебаунс цього не підхопив (job уже чекала worker): ця job — про старе.
    // Нова job з новими повідомленнями, без моделі тут. Раніше за перевірку відповіді людини:
    // питання після відповіді теж має дістати чернетку.
    const newer = await newerQuestions(deps, threadId, topicMessageIds);
    if (newer.length > 0) {
        logger.info({ threadId, newer: newer.length }, "Support AI job superseded by newer messages; rescheduled");
        await deps.reschedule(threadId, newer.map(row => row.topicMessageId), newer.at(-1)!.createdAt);
        return;
    }
    // Відповідь людини після тригера, а job не знялась (вже виконувалась): моделі не питаємо.
    if (thread.lastSupportAt && thread.lastSupportAt > triggeredAt) {
        logger.info({ threadId }, "Support AI job dropped: a human already replied");
        return;
    }

    const base = { threadId, mode, triggerTopicMessageIds: topicMessageIds };
    // «Не допомогло» (scheduler): прапорець іде в Autopilot на кожному шляху — модель, застаріла, голосове, збій.
    const autopilot = (row: SupportAiDraft, result: GuardedDraft | null, t: SupportThread, reason: AutopilotReason) =>
        job.followUp ? deps.onAutopilot(row, result, t, reason, { followUp: true }) : deps.onAutopilot(row, result, t, reason);

    const age = now.getTime() - triggeredAt.getTime();
    if (age > MAX_HOLD_AGE_MS || (age > MAX_AGE_MS && mode === "COPILOT")) {
        logger.warn({ threadId, triggeredAt: job.triggeredAt, mode }, "Support AI job too old; dropped as outdated");
        await deps.createDraft({ ...base, outcome: "OUTDATED", model: NO_MODEL, resolvedAt: now });
        return;
    }

    // Autopilot від 2 хв до доби — утримання без моделі (повторні перевірки «людина в розмові» — в autopilot).
    if (age > STALE_MS) {
        if (mode === "COPILOT") {
            logger.info({ threadId, triggeredAt: job.triggeredAt }, "Support AI job stale; dropped in Copilot");
            return;
        }
        const row = await deps.createDraft({ ...base, outcome: "PENDING", model: NO_MODEL });
        await handOver(deps, row, () => autopilot(row, null, thread, "stale"));
        return;
    }

    if (isVoiceOnly(await deps.triggerMessages(threadId, topicMessageIds))) {
        const row = await deps.createDraft({
            ...base, outcome: "PENDING", model: NO_MODEL,
            category: VOICE_DRAFT.category, urgency: VOICE_DRAFT.urgency, confidence: VOICE_DRAFT.confidence,
            needsHuman: true, reply: null, hint: VOICE_HINT,
        });
        await handOver(deps, row, () => mode === "COPILOT"
            ? deps.onCopilot(row, VOICE_DRAFT, thread)
            : autopilot(row, null, thread, "voice"));
        return;
    }

    let drafted: { result: GuardedDraft; usage: DraftUsage; latencyMs: number; city: string };
    try {
        drafted = await withinBudget(deps.budgetMs ?? BUDGET_MS, async signal => {
            const ctx = await deps.buildContext(threadId, mode, deps.api, now);
            const out = await deps.draft(ctx, signal);
            const names = await deps.teamNames(ctx.person.firstName);
            return { ...out, result: enforceGuardrails(out.result, names), city: cityOf(ctx.schedule?.today?.location ?? ctx.person?.homeLocation) };
        });
    } catch (error) {
        if (error instanceof ThreadNotFound) {
            logger.warn({ threadId }, "Support AI job skipped: thread has no person");
            return;
        }
        logger.warn({ err: error, threadId, mode }, "Support AI draft failed");
        const row = await deps.createDraft({ ...base, outcome: "FAILED", model: deps.model, resolvedAt: deps.now() });
        if (mode === "AUTOPILOT") await handOver(deps, row, () => autopilot(row, null, thread, "failed"));
        return;
    }

    // Поки модель думала: відповіла людина чи фотографиня дописала — чернетка вже не про те.
    const fresh = (await deps.findThread(threadId)) ?? thread;
    const newerAfterDraft = await newerQuestions(deps, threadId, topicMessageIds);
    const humanReplied = Boolean(fresh.lastSupportAt && fresh.lastSupportAt > triggeredAt);
    const newerIncoming = newerAfterDraft.length > 0;
    const outdated = humanReplied || newerIncoming;

    const { result, usage, latencyMs } = drafted;
    if (result.massEvent && deps.noteMassEvent) {
        await deps.noteMassEvent(result.massEvent, threadId, drafted.city, now).catch(error => {
            logger.warn({ err: error, threadId }, "Support AI mass event note failed");
        });
    }
    const row = await deps.createDraft({
        ...base,
        outcome: outdated ? "OUTDATED" : "PENDING",
        ...(outdated ? { resolvedAt: deps.now() } : {}),
        category: result.category,
        urgency: result.urgency,
        sensitive: result.sensitive,
        confidence: result.confidence,
        needsHuman: result.needsHuman,
        // Причини жорстких правил без тексту: Send відмовляє, тижневий звіт рахує.
        flags: result.flagged,
        reply: result.reply,
        hint: result.hint,
        model: deps.model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadInputTokens,
        cacheWriteTokens: usage.cacheCreationInputTokens,
        latencyMs,
    });

    if (outdated) {
        logger.info({ threadId, draftId: row.id, humanReplied, newerIncoming }, "Support AI draft outdated before showing");
        // Питання після відповіді людини теж отримає чернетку: наступна job сама відкине старе.
        if (newerIncoming) await deps.reschedule(threadId, newerAfterDraft.map(row => row.topicMessageId), newerAfterDraft.at(-1)!.createdAt);
        return;
    }

    await handOver(deps, row, () => mode === "COPILOT"
        ? deps.onCopilot(row, result, fresh)
        : autopilot(row, result, fresh, "drafted"));
}

/** Збій показу не повторює job: повтор знову викликав би модель і дав би другу чернетку. */
async function handOver(deps: WorkerDeps, row: SupportAiDraft, handler: () => Promise<void>): Promise<void> {
    try {
        await handler();
    } catch (error) {
        logger.error({ err: error, draftId: row.id, threadId: row.threadId }, "Support AI draft could not be handed over");
        // Лише якщо обробник не встиг забрати рядок: SUPERSEDED/OUTDATED не перетираємо.
        await deps.claimPending(row.id, "FAILED").catch(markError => {
            logger.error({ err: markError, draftId: row.id }, "Support AI draft could not be marked failed");
        });
    }
}
