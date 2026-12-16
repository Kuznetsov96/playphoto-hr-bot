import { Worker } from 'bullmq';
import { QUEUES, defaultQueue, supportAiQueue } from '../core/queue.js';
import { redis } from '../core/redis.js';
import logger from '../core/logger.js';
import { broadcastService } from '../services/broadcast.js';
import { Bot } from 'grammy';
import { autoRetry } from '@grammyjs/auto-retry';
import process from 'process';
import { sendDailyIncomeReport } from '../services/finance-report.js';
import { logBusinessEvent } from '../core/log-events.js';
import { installBlocklistOutgoingGuard } from "../services/telegram-blocklist-outgoing.js";
import { SUPPORT_AI } from "../config.js";

/** Bedrock дає 10 запитів/хв на модель: черга тримає 8, із запасом. */
export const SUPPORT_AI_LIMITER = { max: 8, duration: 60_000 } as const;
/** Дві теми одночасно: одна повільна модель (до 30 с) не тримає решту. Ліміт вище — спільний. */
export const SUPPORT_AI_CONCURRENCY = 2;

/**
 * Прапорець вимкнено: черга помічника спорожняється, щоб після вмикання не прийшли
 * відповіді на старі повідомлення. Збій лише журналюється — старт бота не зупиняється.
 */
export async function clearSupportAiQueue(queue: Pick<typeof supportAiQueue, 'obliterate'> = supportAiQueue): Promise<void> {
    try {
        await queue.obliterate({ force: true });
    } catch (err) {
        logger.error({ err }, 'support-ai queue could not be cleared');
    }
}

const connection = redis;

export const startWorkers = () => {
    logBusinessEvent({
        event: "workers.registry.started",
        actorType: "system",
        actorRole: "system",
        result: "started",
        module: "workers",
        operation: "startWorkers",
    });

    const defaultWorker = new Worker(QUEUES.DEFAULT, async job => {
        logger.info({ jobId: job.id, name: job.name }, 'Processing job');
        if (job.name === 'replacement-dispatch-wave') {
            const bot = new Bot(process.env.BOT_TOKEN!);
            installBlocklistOutgoingGuard(bot.api);
            const { replacementService } = await import('../services/replacement-service.js');
            await replacementService.dispatchNextWave(bot.api, job.data.requestId);
        }
        if (job.name === 'recruiting-mirror-push') {
            // Ошибка пробрасывается — ретраями (attempts/backoff из джоба)
            // управляет BullMQ; финально упавший джоб остаётся в failed.
            const { processCandidateMirrorPush } = await import('../services/recruiting-mirror/push-service.js');
            await processCandidateMirrorPush(job.data.candidateId);
        }
        if (job.name === 'support-ai-retention') {
            const { purgeSupportAiTexts } = await import('../services/support-ai/retention.js');
            await purgeSupportAiTexts();
        }
        if (job.name === 'support-ai-sunday' && SUPPORT_AI.enabled) {
            const { postSundayWaitingList } = await import('../services/support-ai/sunday-digest.js');
            const sundayBot = new Bot(process.env.BOT_TOKEN!);
            installBlocklistOutgoingGuard(sundayBot.api);
            await postSundayWaitingList(sundayBot.api, new Date());
        }
        if (job.name === 'announcement-sync') {
            // Ошибка пробрасывается — ретраи (attempts/backoff) ведёт BullMQ.
            const { processAnnouncementSync } = await import('../services/announcement-sync.js');
            await processAnnouncementSync(job.data.broadcastId);
        }
    }, { connection });

    // Щодня о 03:30 за Києвом: тексти розмов і чернеток старші за 180 днів зникають.
    defaultQueue.upsertJobScheduler('support-ai-retention', { pattern: '30 3 * * *', tz: 'Europe/Kyiv' }, { name: 'support-ai-retention' })
        .catch(err => logger.error({ err }, 'support-ai-retention schedule failed'));

    // Неділя 10:00 за Києвом: список тем, що чекають із п'ятниці/суботи. Без прапорця помічника — не реєструємо.
    if (SUPPORT_AI.enabled) {
        defaultQueue.upsertJobScheduler('support-ai-sunday', { pattern: '0 10 * * 0', tz: 'Europe/Kyiv' }, { name: 'support-ai-sunday' })
            .catch(err => logger.error({ err }, 'support-ai-sunday schedule failed'));
    } else {
        // Прапорець вимкнено — старий розклад із Redis не лишається.
        defaultQueue.removeJobScheduler('support-ai-sunday')
            .catch(err => logger.error({ err }, 'support-ai-sunday unschedule failed'));
    }

    const broadcastWorker = new Worker(QUEUES.BROADCAST, async job => {
        logger.info({ jobId: job.id }, 'Processing broadcast');
        try {
            // autoRetry, как в core/bot.ts: 429 на большой рассылке ждёт retry_after, а не валит доставки.
            const broadcastBot = new Bot(process.env.BOT_TOKEN!);
            broadcastBot.api.config.use(autoRetry());
            installBlocklistOutgoingGuard(broadcastBot.api);
            await broadcastService.processBroadcast(job.data, broadcastBot.api);
            logger.info({ jobId: job.id }, '✅ Broadcast job done');
        } catch (e) {
            logger.error({ err: e }, '❌ Broadcast job failed');
            throw e;
        }
    }, { connection });


    const reportsWorker = new Worker(QUEUES.REPORTS, async job => {
        // We need a full bot instance for some methods if they rely on bot.api, but services mostly take bot instance.
        // Actually sendDailyIncomeReport takes (bot: Bot<MyContext>).
        // Constructing a new Bot instance is cheap.
        const bot = new Bot(process.env.BOT_TOKEN!);
        installBlocklistOutgoingGuard(bot.api);

        logger.info({ jobId: job.id, name: job.name }, 'Processing report');

        try {
            if (job.name === 'send-daily-income') {
                await sendDailyIncomeReport(bot as any, job.data.chatId);
            }
            logger.info({ jobId: job.id }, '✅ Report job done');
        } catch (e) {
            logger.error({ err: e }, '❌ Report job failed');
            throw e;
        }
    }, { connection });

    const workers = [defaultWorker, broadcastWorker, reportsWorker];

    // Помічник підтримки: без прапорця черга не обробляється зовсім.
    if (SUPPORT_AI.enabled) {
        const supportAiBot = new Bot(process.env.BOT_TOKEN!);
        installBlocklistOutgoingGuard(supportAiBot.api);
        workers.push(new Worker(QUEUES.SUPPORT_AI, async job => {
            const { processSupportAiJob, defaultWorkerDeps } = await import('../services/support-ai/worker.js');
            await processSupportAiJob(job.data, defaultWorkerDeps(supportAiBot.api));
        }, { connection, limiter: SUPPORT_AI_LIMITER, concurrency: SUPPORT_AI_CONCURRENCY }));
    } else {
        void clearSupportAiQueue();
    }

    workers.forEach(worker => {
        worker.on('completed', job => {
            logger.info({ jobId: job.id }, '✅ Job completed');
        });

        worker.on('failed', (job, err) => {
            logger.error({ jobId: job?.id, err }, '❌ Job failed');
        });
    });

    logBusinessEvent({
        event: "workers.registry.completed",
        actorType: "system",
        actorRole: "system",
        result: "success",
        module: "workers",
        operation: "startWorkers",
        safeContext: { workerCount: workers.length },
    });

    return workers;
};
