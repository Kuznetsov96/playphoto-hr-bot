import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import { autoRetry } from "@grammyjs/auto-retry";
import { Api, InlineKeyboard } from "grammy";
import { BOT_TOKEN, SEEKER_CONFIG, SEEKER_ENABLED } from "./config.js";
import logger from "./core/logger.js";
import redis from "./core/redis.js";
import prisma from "./db/core.js";
import { resolveAuthor } from "./seeker/author.js";
import { createClassifier } from "./seeker/classifier.js";
import { loadOurCities } from "./seeker/cities.js";
import { handleIncoming } from "./seeker/pipeline.js";
import type { PipelineDeps } from "./seeker/pipeline.js";
import { createGramJsReader, ReaderFatalError } from "./seeker/reader.js";
import type { ReaderPort } from "./seeker/reader.js";
import { seekerRepository } from "./seeker/repository.js";
import {
    LOCK_RENEW_MS, acquireLock, createChatRouter, createJoinPacing, haltKey, parseApiId, processChatActions, purgeOld,
    releaseLock, renewLock,
} from "./seeker/runtime.js";
import { renderHitCard } from "./seeker/views.js";

/**
 * Окремий контейнер читача Talent Radar. Акаунт користувача сидить у міських чатах і лише читає їх.
 * Без замка Redis до Telegram не підключаємось; мертва сесія — одне повідомлення в групу і тиша до SIGTERM.
 */

const SEEKER_MAX_JOINS_PER_DAY = 5;
const ACTIONS_EVERY_MS = 5_000;
const PURGE_EVERY_MS = 24 * 60 * 60_000;
const LOCK_RETRY_MS = 15_000;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

let stopping = false;
let wakeStop: () => void = () => {};
const stopSignal = new Promise<void>((resolve) => {
    wakeStop = resolve;
});

/** Пауза, яку перериває SIGTERM. */
function pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        void stopSignal.then(() => {
            clearTimeout(t);
            resolve();
        });
    });
}

async function shutdown(code = 0): Promise<never> {
    await prisma.$disconnect().catch(() => {});
    await redis.quit().catch(() => {});
    process.exit(code);
}

async function main(): Promise<void> {
    process.once("SIGTERM", () => { stopping = true; wakeStop(); });
    process.once("SIGINT", () => { stopping = true; wakeStop(); });

    if (!SEEKER_ENABLED) {
        logger.info({ event: "seeker.disabled" }, "seeker disabled, idle until stop");
        await stopSignal;
        return shutdown();
    }

    const apiId = parseApiId(SEEKER_CONFIG.tgApiId);
    const { tgApiHash: apiHash, tgSession: session, chatId: groupChatId } = SEEKER_CONFIG;
    const missing = [
        apiId === null && "SEEKER_TG_API_ID",
        !apiHash && "SEEKER_TG_API_HASH",
        !session && "SEEKER_TG_SESSION",
        !groupChatId && "SEEKER_CHAT_ID",
    ].filter(Boolean);
    if (apiId === null || !apiHash || !session || !groupChatId) {
        // Без перезапусків у циклі: чекаємо, поки виправлять секрети і перевикотять.
        logger.error({ event: "seeker.config_invalid", missing }, "seeker config invalid, idle until stop");
        await stopSignal;
        return shutdown(0);
    }

    const halt = haltKey(session);
    if (await redis.exists(halt)) {
        logger.warn({ event: "seeker.halted" }, "seeker halted for this session, idle until stop");
        await stopSignal;
        return shutdown();
    }

    const holder = `${hostname()}:${process.pid}:${randomUUID()}`;
    while (!stopping && !(await acquireLock(redis, holder))) {
        logger.info({ event: "seeker.lock_busy" }, "seeker lock held by another process, waiting");
        await pause(LOCK_RETRY_MS);
    }
    if (stopping) return shutdown();
    logger.info({ event: "seeker.lock_acquired" }, "seeker lock acquired");

    const api = new Api(BOT_TOKEN);
    api.config.use(autoRetry());
    const html = { parse_mode: "HTML" as const, link_preview_options: { is_disabled: true } };
    const home = new InlineKeyboard().text("До налаштувань", "sk:home");

    /** Редагує особисте повідомлення «Вступаємо…» того, хто додав чат. Лише Bot API. */
    const edit = async (chatId: string, text: string) => {
        const chat = await seekerRepository.getChat(chatId);
        if (!chat?.requestChatId || !chat.requestMessageId) return;
        await api.editMessageText(Number(chat.requestChatId), chat.requestMessageId, text, { reply_markup: home }).catch((err) => {
            if (!errText(err).includes("message is not modified")) throw err;
        });
    };

    const reader: ReaderPort = createGramJsReader({ apiId, apiHash, session });
    const router = createChatRouter(seekerRepository, reader, { now: () => new Date(), edit });
    const pacing = createJoinPacing(redis);
    const timers: NodeJS.Timeout[] = [];
    let finished = false;

    async function finish(reason: string): Promise<void> {
        if (finished) return;
        finished = true;
        for (const t of timers) clearInterval(t);
        await reader.stop();
        await releaseLock(redis, holder).catch((err) => logger.warn({ event: "seeker.lock_release_failed", error: errText(err) }, "seeker lock release failed"));
        logger.info({ event: "seeker.stopped", reason }, "seeker stopped");
    }

    async function haltReader(err: ReaderFatalError): Promise<void> {
        if (finished) return;
        logger.error({ event: "seeker.fatal", code: err.code }, "seeker session unusable, halting");
        // NX: повідомлення в групу — лише один раз на сесію, навіть після перезапусків.
        const first = (await redis.set(halt, JSON.stringify({ code: err.code, at: new Date().toISOString() }), "NX").catch(() => null)) === "OK";
        if (first) {
            await api
                .sendMessage(groupChatId!, `Читач відключився, пошук зупинено. Причина: ${err.code}`)
                .catch((e) => logger.error({ event: "seeker.fatal_notice_failed", error: errText(e) }, "seeker fatal notice failed"));
        }
        await finish("fatal");
    }

    const classify = createClassifier(new AnthropicBedrockMantle({ awsRegion: SEEKER_CONFIG.bedrockRegion }), SEEKER_CONFIG.bedrockModel);
    const deps: PipelineDeps = {
        repo: seekerRepository,
        classify,
        resolveAuthor,
        ourCities: loadOurCities,
        now: () => new Date(),
        notifier: {
            async send(hit) {
                const card = renderHitCard(hit);
                const msg = await api.sendMessage(groupChatId!, card.text, { ...html, reply_markup: card.reply_markup });
                return msg.message_id;
            },
            async appendRepeat(hit) {
                // Уже відмічену картку (згорнуту) не розгортаємо назад.
                if (hit.groupMessageId === null || hit.status !== "NEW") return;
                const card = renderHitCard(hit);
                await api.editMessageText(groupChatId!, hit.groupMessageId, card.text, { ...html, reply_markup: card.reply_markup }).catch((err) => {
                    if (!errText(err).includes("message is not modified")) throw err;
                });
            },
        },
    };

    // Замок: продовження раз на 20 с; не вдалося (чужий або Redis недоступний) — читач зупиняється негайно.
    timers.push(setInterval(() => {
        renewLock(redis, holder)
            .then((ok) => (ok ? undefined : Promise.reject(new Error("lock is not ours"))))
            .catch((err) => {
                logger.error({ event: "seeker.lock_lost", error: errText(err) }, "seeker lock lost, stopping reader");
                void finish("lock_lost");
            });
    }, LOCK_RENEW_MS));

    await router.refresh();
    try {
        await reader.start(
            async (m) => {
                const accepted = router.accept(m);
                if (!accepted) return;
                const result = await handleIncoming(accepted, deps);
                if (result === "notified") logger.info({ event: "seeker.hit.notified", tgChatId: String(m.tgChatId) }, "seeker hit");
            },
            {
                onFatal: (err) => void haltReader(err),
                onChatSeen: (tgChatId, source) => router.onChatSeen(tgChatId, source),
            },
        );
    } catch (err) {
        if (err instanceof ReaderFatalError) await haltReader(err);
        else {
            logger.error({ event: "seeker.start_failed", error: errText(err) }, "seeker reader failed to start");
            await finish("start_failed");
            return shutdown(1);
        }
    }

    if (!finished) {
        logger.info({ event: "seeker.ready" }, "seeker connected and listening");

        let actionsRunning = false;
        const runActions = async () => {
            if (actionsRunning || finished) return;
            actionsRunning = true;
            try {
                await processChatActions(seekerRepository, reader, { maxJoinsPerDay: SEEKER_MAX_JOINS_PER_DAY, now: () => new Date(), edit, pacing });
                await router.refresh();
            } catch (err) {
                if (err instanceof ReaderFatalError) await haltReader(err);
                else logger.error({ event: "seeker.actions_failed", error: errText(err) }, "seeker chat actions failed");
            } finally {
                actionsRunning = false;
            }
        };
        const runPurge = async () => {
            try {
                const purged = await purgeOld(seekerRepository, new Date());
                logger.info({ event: "seeker.purge", purged }, "seeker purge done");
            } catch (err) {
                logger.error({ event: "seeker.purge_failed", error: errText(err) }, "seeker purge failed");
            }
        };
        timers.push(setInterval(() => void runActions(), ACTIONS_EVERY_MS));
        timers.push(setInterval(() => void runPurge(), PURGE_EVERY_MS));
        void runPurge();
    }

    await stopSignal;
    await finish("signal");
    return shutdown();
}

main().catch((err) => {
    logger.fatal({ event: "seeker.crashed", error: errText(err) }, "seeker crashed");
    void shutdown(1);
});
