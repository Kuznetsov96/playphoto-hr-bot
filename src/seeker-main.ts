import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import { autoRetry } from "@grammyjs/auto-retry";
import { Api, InlineKeyboard } from "grammy";
import { ADMIN_IDS, BOT_TOKEN, SEEKER_CONFIG, SEEKER_ENABLED } from "./config.js";
import logger from "./core/logger.js";
import redis from "./core/redis.js";
import prisma from "./db/core.js";
import { resolveAuthor } from "./seeker/author.js";
import { createClassifier } from "./seeker/classifier.js";
import { loadOurCities } from "./seeker/cities.js";
import { createGroupHealth } from "./seeker/group-health.js";
import { handleIncoming } from "./seeker/pipeline.js";
import type { IncomingChatMessage, PipelineDeps } from "./seeker/pipeline.js";
import { ReaderFatalError, createGramJsReader } from "./seeker/reader.js";
import { seekerRepository } from "./seeker/repository.js";
import {
    catchUpChats, createCatchUpScheduler, createChatRouter, createCheckLimiter, createDeliveredIds, createJoinPacing, createPollCursors, parseApiId, parseMaxJoinsPerDay, parsePollPerHour,
    pollChat, pollableChats, processChatActions, purgeOld, schedulePurge,
} from "./seeker/runtime.js";
import type { ChatRouter, Cursors, NotifyGroup, Send } from "./seeker/runtime.js";
import { createHistoryGate, createRedisStampStore } from "./seeker/history-gate.js";
import { createPoller } from "./seeker/poller.js";
import type { Poller } from "./seeker/poller.js";
import { createSeekerStats, scheduleStats } from "./seeker/stats.js";
import type { StatsSource } from "./seeker/stats.js";
import type { ReaderPort } from "./seeker/reader.js";
import { superviseSeeker } from "./seeker/supervisor.js";
import { captchaKeyboard, renderHitCard } from "./seeker/views.js";

/**
 * Окремий контейнер читача Talent Radar. Акаунт користувача сидить у міських чатах і лише читає їх.
 * Цикл (замок, підключення, черга) — у seeker/supervisor.ts; очищення 90 днів — свій таймер тут, за будь-якого стану.
 */


const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

let stopPurge: () => void = () => {};
let stopStats: () => void = () => {};

let wakeStop: () => void = () => {};
const stopSignal = new Promise<void>((resolve) => {
    wakeStop = resolve;
});

async function shutdown(code = 0): Promise<never> {
    stopPurge();
    stopStats();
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
    const pollLimit = parsePollPerHour(SEEKER_CONFIG.pollPerHour);
    if (pollLimit.invalid) logger.warn({ event: "seeker.config_poll_limit_invalid", value: SEEKER_CONFIG.pollPerHour }, "SEEKER_POLL_PER_HOUR is invalid, using the default");
    // Одна межа GetHistory на процес (догін і опитування): переживає перепідключення, щоб рестарт сесії не обнуляв годину.
    // Мітки запитів — у Redis: цикл рестартів не множить трафік GetHistory.
    const historyGate = createHistoryGate({ budget: pollLimit.value, now: () => Date.now(), store: createRedisStampStore(redis) });
    const stats = createSeekerStats();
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

    /** Новим повідомленням тому, хто додав чат (схвалення, вигнали, повернулись). Лише Bot API. */
    const send: Send = async (chatId, text, opts) => {
        const chat = await seekerRepository.getChat(chatId);
        if (!chat?.requestChatId) return;
        const kb = opts?.captcha ? captchaKeyboard(chatId).row().text("To settings", "sk:home") : home;
        await api.sendMessage(Number(chat.requestChatId), text, { reply_markup: kb, link_preview_options: { is_disabled: true } });
    };

    /** Повідомлення в групу Talent Radar. Лише Bot API. */
    const notifyGroup: NotifyGroup = async (text, opts) => {
        await api.sendMessage(groupChatId, text, {
            link_preview_options: { is_disabled: true },
            ...(opts?.captchaChatId ? { reply_markup: captchaKeyboard(opts.captchaChatId) } : {}),
        });
    };

    const groupHealth = createGroupHealth({ redis, adminIds: ADMIN_IDS, dm: (userId, text) => api.sendMessage(userId, text) });

    const classify = createClassifier(new AnthropicBedrock({ awsRegion: SEEKER_CONFIG.bedrockRegion, maxRetries: 6 }), SEEKER_CONFIG.bedrockModel);
    const deps: PipelineDeps = {
        repo: seekerRepository,
        classify,
        resolveAuthor,
        ourCities: loadOurCities,
        now: () => new Date(),
        stats,
        notifier: {
            async send(hit) {
                const card = renderHitCard(hit);
                try {
                    const msg = await api.sendMessage(groupChatId, card.text, { ...html, reply_markup: card.reply_markup });
                    groupHealth.ok();
                    return msg.message_id;
                } catch (err) {
                    await groupHealth.failed(err);
                    throw err;
                }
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
    const random = Math.random;
    // Роутер і межа перевірок — на кожне підключення свої (вони ходять у запити свого читача).
    let router: ChatRouter | null = null;
    let limiter = createCheckLimiter();
    // Рядки, перевірені «а чи ми вже там» (на процес; рестарт перевіряє ще раз — з тією ж межею раз на хвилину).
    const prechecked = new Map<string, number>();

    /** Курсор догону: пишемо в базу лише коли id більший за відомий. */
    const lastSeen = new Map<string, number>();
    const bumpLastSeen = async (tgChatId: bigint, messageId: number) => {
        const key = String(tgChatId);
        if ((lastSeen.get(key) ?? 0) >= messageId) return;
        lastSeen.set(key, messageId);
        await seekerRepository.bumpLastSeen(tgChatId, messageId).catch((err) =>
            logger.warn({ event: "seeker.last_seen_failed", error: errText(err) }, "seeker last seen update failed"),
        );
    };

    /**
     * Курсор опитування: до якого id історію прочитано GetHistory без пропусків (у пам'яті, на старті — з бази).
     * Окремо від lastSeen: живе повідомлення 110 не ховає пропущені 101–109.
     */
    const pollCursor = createPollCursors();
    /** Що вже прийшло живим потоком чи догоном: опитування не обробляє вдруге і не рахує пропущеним. */
    const delivered = createDeliveredIds();
    /** Чати, які саме читає догін чи опитування: той самий чат паралельно не читаємо. */
    const historyLocks = new Set<string>();

    /** Зупинені читачі: догін старого підключення не ходить у мертвий клієнт. */
    const stoppedReaders = new WeakSet<object>();

    /** Поточна сесія: догін іде через її читача й роутер; зупинена сесія — догін повертає знімок у чергу. */
    let current: { reader: ReaderPort; router: ChatRouter; poller: Poller; onFatal: (err: ReaderFatalError) => void; stopped: () => boolean } | null = null;
    /** Опитувачі за читачем: зупинка читача зупиняє і його опитування. */
    const pollers = new WeakMap<object, Poller>();

    const catchUp = createCatchUpScheduler({
        now: () => Date.now(),
        schedule: (fn, ms) => {
            setTimeout(fn, ms).unref();
        },
        async run(from) {
            const s = current;
            if (!s || s.stopped()) return from;
            try {
                const res = await catchUpChats(seekerRepository, s.reader, {
                    feed: (m) => processMessage(s.router, m, "catch_up"),
                    gate: historyGate,
                    locks: historyLocks,
                    onRemoved: (chat) => s.router.removed(chat),
                    now: () => new Date(),
                    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
                    stopped: s.stopped,
                    pacing,
                    random,
                    cursors: from,
                });
                return res.leftover;
            } catch (err) {
                if (err instanceof ReaderFatalError) {
                    s.onFatal(err);
                    return from;
                }
                throw err;
            }
        },
    });

    /**
     * Живі повідомлення, догін і опитування — одна черга: повідомлення обробляються по одному.
     * Для опитування: seen — уже приходило живим потоком чи догоном (конвеєр удруге не запускається); unknown — чат ще
     * не відомий роутеру (не обробляємо, курсор опитування стоїть); processed — оброблено.
     */
    let chain: Promise<unknown> = Promise.resolve();
    const processMessage = (r: ChatRouter, m: IncomingChatMessage, source: StatsSource): Promise<"processed" | "seen" | "unknown"> => {
        const run = async (): Promise<"processed" | "seen" | "unknown"> => {
            const key = String(m.tgChatId);
            const at = Date.now();
            if (source === "poll") {
                if (delivered.has(key, m.messageId, at)) return "seen";
                if (!r.knows(m.tgChatId)) return "unknown";
            }
            if (r.knows(m.tgChatId)) {
                stats.message(m.tgChatId, source);
                if (source !== "poll") delivered.mark(key, m.messageId, at);
                // Чат, якого опитування ще не бачило (щойно вступили): курсор — до того, як живі повідомлення посунуть lastSeen.
                if (source === "live") pollCursor.beforeLive(key, lastSeen.get(key) ?? null);
                if (source === "live") current?.poller.noteLive(m.tgChatId, at);
            }
            const accepted = r.accept(m);
            if (accepted) {
                const result = await handleIncoming(accepted, deps);
                if (result === "notified") logger.info({ event: "seeker.hit.notified", tgChatId: key, source }, "seeker hit");
            }
            // Чат на паузі теж посуваємо: після Resume пропущене за паузу не доганяється.
            if (r.knows(m.tgChatId)) await bumpLastSeen(m.tgChatId, m.messageId);
            return "processed";
        };
        const next = chain.then(run);
        chain = next.catch(() => {});
        return next;
    };

    stopStats = scheduleStats(() => {
        const snap = stats.flush({ cursors: lastSeen, bands: current && !current.stopped() ? current.poller.bands() : new Map() });
        void historyGate.used(Date.now()).then(
            (historyPerHour) => logger.info({ event: "seeker.stats", chats: snap.chats, totals: snap.totals, historyPerHour }, "seeker hourly stats"),
            () => logger.info({ event: "seeker.stats", chats: snap.chats, totals: snap.totals, historyPerHour: null }, "seeker hourly stats"),
        );
    });

    await superviseSeeker({
        redis,
        holder,
        session,
        stopSignal,
        createReader: () => {
            const reader = createGramJsReader({ apiId, apiHash, session });
            const stop = reader.stop.bind(reader);
            reader.stop = async () => {
                stoppedReaders.add(reader);
                pollers.get(reader)?.stop();
                await stop();
            };
            return reader;
        },
        async startReader(reader, hooks) {
            limiter = createCheckLimiter();
            const r = createChatRouter(seekerRepository, reader, { now: () => new Date(), edit, send, notifyGroup, pacing, limiter, random });
            router = r;
            await r.refresh();
            // Знімок курсорів до першого живого повідомлення цієї сесії: з нього доганяємо обрив між сесіями.
            const fromDb: Cursors = new Map();
            for (const row of await seekerRepository.chatsInStates(["JOINED"])) {
                if (row.tgChatId === null || row.lastSeenMessageId === null) continue;
                const key = String(row.tgChatId);
                fromDb.set(key, row.lastSeenMessageId);
                if ((lastSeen.get(key) ?? 0) < row.lastSeenMessageId) lastSeen.set(key, row.lastSeenMessageId);
                pollCursor.seed(key, row.lastSeenMessageId);
            }
            let stopped = false;
            const isStopped = () => stopped || router !== r || stoppedReaders.has(reader);
            const poller = createPoller({
                gate: historyGate,
                now: () => Date.now(),
                random,
                schedule: (fn, ms) => {
                    const t = setTimeout(fn, ms);
                    t.unref();
                    return t;
                },
                cancel: (h) => clearTimeout(h as NodeJS.Timeout),
                listChats: () => pollableChats(seekerRepository),
                async poll(row) {
                    if (isStopped()) return { kind: "failed" };
                    const key = String(row.tgChatId);
                    const cursor = pollCursor.cursorFor(key, row.lastSeenMessageId);
                    try {
                        const res = await pollChat(seekerRepository, reader, row, {
                            feed: async (m) => {
                                const x = await processMessage(r, m, "poll");
                                return x === "processed" ? "missed" : x;
                            },
                            locks: historyLocks,
                            onRemoved: (chat) => r.removed(chat),
                            now: () => new Date(),
                            stopped: isStopped,
                            pacing,
                            gate: historyGate,
                            cursor,
                        });
                        if (res.kind === "ok") {
                            stats.poll(row.tgChatId!, res.missed);
                            pollCursor.advance(key, res.cursor);
                        }
                        return res;
                    } catch (err) {
                        if (err instanceof ReaderFatalError) {
                            stopped = true;
                            poller.stop();
                            hooks.onFatal(err);
                            return { kind: "failed" };
                        }
                        throw err;
                    }
                },
                floodUntil: () => pacing.floodUntil(),
            });
            pollers.set(reader, poller);
            current = { reader, router: r, poller, onFatal: hooks.onFatal, stopped: isStopped };
            await reader.start(
                (m) => processMessage(r, m, "live").then(() => {}),
                {
                    onFatal: (err) => {
                        stopped = true;
                        poller.stop();
                        hooks.onFatal(err);
                    },
                    onChatSeen: (tgChatId, source, dateMs) => r.onChatSeen(tgChatId, source, dateMs),
                    // Мить обриву: курсори з пам'яті (живі повідомлення після цього знімок не посувають); опитування стоїть.
                    onDisconnected: () => {
                        poller.pause();
                        catchUp.disconnected(new Map(lastSeen));
                    },
                    onReconnected: () => {
                        catchUp.connected();
                        poller.resume();
                    },
                },
            );
            catchUp.begin(fromDb);
            if (!isStopped()) poller.start();
        },
        async actionsPass(reader) {
            await processChatActions(seekerRepository, reader, { maxJoinsPerDay, now: () => new Date(), edit, send, notifyGroup, pacing, limiter, random, prechecked });
            await router?.refresh();
            await router?.periodicCheck();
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
