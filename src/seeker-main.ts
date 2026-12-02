import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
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
import { createGramJsReader } from "./seeker/reader.js";
import { seekerRepository } from "./seeker/repository.js";
import { createChatRouter, createJoinPacing, parseApiId, parseMaxJoinsPerDay, processChatActions, purgeOld, schedulePurge } from "./seeker/runtime.js";
import type { ChatRouter } from "./seeker/runtime.js";
import { superviseSeeker } from "./seeker/supervisor.js";
import { renderHitCard } from "./seeker/views.js";

/**
 * Окремий контейнер читача Talent Radar. Акаунт користувача сидить у міських чатах і лише читає їх.
 * Цикл (замок, підключення, черга) — у seeker/supervisor.ts; очищення 90 днів — свій таймер тут, за будь-якого стану.
 */


const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

let stopPurge: () => void = () => {};

let wakeStop: () => void = () => {};
const stopSignal = new Promise<void>((resolve) => {
    wakeStop = resolve;
});

async function shutdown(code = 0): Promise<never> {
    stopPurge();
    await prisma.$disconnect().catch(() => {});
    await redis.quit().catch(() => {});
    process.exit(code);
}

async function main(): Promise<void> {
    process.once("SIGTERM", () => wakeStop());
    process.once("SIGINT", () => wakeStop());

    // Персональні дані старші 90 днів прибираються навіть коли пошук вимкнено, зупинено чи немає зв'язку.
    stopPurge = schedulePurge(async () => {
        const purged = await purgeOld(seekerRepository, new Date());
        logger.info({ event: "seeker.purge", purged }, "seeker purge done");
    });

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

    const joinLimit = parseMaxJoinsPerDay(SEEKER_CONFIG.maxJoinsPerDay);
    if (joinLimit.invalid) logger.warn({ event: "seeker.config_join_limit_invalid", value: SEEKER_CONFIG.maxJoinsPerDay }, "SEEKER_MAX_JOINS_PER_DAY is invalid, using the default");
    const maxJoinsPerDay = joinLimit.value;
    const holder = `${hostname()}:${process.pid}:${randomUUID()}`;
    const api = new Api(BOT_TOKEN);
    api.config.use(autoRetry());
    const html = { parse_mode: "HTML" as const, link_preview_options: { is_disabled: true } };
    const home = new InlineKeyboard().text("To settings", "sk:home");

    /** Редагує особисте повідомлення «Вступаємо…» того, хто додав чат. Лише Bot API. */
    const edit = async (chatId: string, text: string) => {
        const chat = await seekerRepository.getChat(chatId);
        if (!chat?.requestChatId || !chat.requestMessageId) return;
        await api.editMessageText(Number(chat.requestChatId), chat.requestMessageId, text, { reply_markup: home }).catch((err) => {
            if (!errText(err).includes("message is not modified")) throw err;
        });
    };

    /** Новим повідомленням тому, хто додав чат: підсумок очікування схвалення. Лише Bot API. */
    const send = async (chatId: string, text: string) => {
        const chat = await seekerRepository.getChat(chatId);
        if (!chat?.requestChatId) return;
        await api.sendMessage(Number(chat.requestChatId), text, { reply_markup: home });
    };

    const classify = createClassifier(new AnthropicBedrock({ awsRegion: SEEKER_CONFIG.bedrockRegion, maxRetries: 6 }), SEEKER_CONFIG.bedrockModel);
    const deps: PipelineDeps = {
        repo: seekerRepository,
        classify,
        resolveAuthor,
        ourCities: loadOurCities,
        now: () => new Date(),
        notifier: {
            async send(hit) {
                const card = renderHitCard(hit);
                const msg = await api.sendMessage(groupChatId, card.text, { ...html, reply_markup: card.reply_markup });
                return msg.message_id;
            },
            async appendRepeat(hit) {
                // Уже відмічену картку (згорнуту) не розгортаємо назад.
                if (hit.groupMessageId === null || hit.status !== "NEW") return;
                const card = renderHitCard(hit);
                await api.editMessageText(groupChatId, hit.groupMessageId, card.text, { ...html, reply_markup: card.reply_markup }).catch((err) => {
                    if (!errText(err).includes("message is not modified")) throw err;
                });
            },
        },
    };

    const pacing = createJoinPacing(redis);
    // Роутер — на кожне підключення свій (він ходить у checkInvite свого читача).
    let router: ChatRouter | null = null;

    await superviseSeeker({
        redis,
        holder,
        session,
        stopSignal,
        createReader: () => createGramJsReader({ apiId, apiHash, session }),
        async startReader(reader, hooks) {
            const r = createChatRouter(seekerRepository, reader, { now: () => new Date(), edit, send, pacing });
            router = r;
            await r.refresh();
            await reader.start(
                async (m) => {
                    const accepted = r.accept(m);
                    if (!accepted) return;
                    const result = await handleIncoming(accepted, deps);
                    if (result === "notified") logger.info({ event: "seeker.hit.notified", tgChatId: String(m.tgChatId) }, "seeker hit");
                },
                { onFatal: hooks.onFatal, onChatSeen: (tgChatId, source) => r.onChatSeen(tgChatId, source) },
            );
        },
        async actionsPass(reader) {
            await processChatActions(seekerRepository, reader, { maxJoinsPerDay, now: () => new Date(), edit, pacing });
            await router?.refresh();
        },
        async notifyGroup(text) {
            await api.sendMessage(groupChatId, text);
        },
    });

    // Зупинка після фатальної помилки — тиша до SIGTERM, без перезапусків контейнера.
    await stopSignal;
    return shutdown();
}

main().catch((err) => {
    logger.fatal({ event: "seeker.crashed", error: errText(err) }, "seeker crashed");
    void shutdown(1);
});
