import { createHash } from "node:crypto";
import type { SeekerChat } from "@prisma/client";
import logger from "../core/logger.js";
import { parseChatLink } from "./links.js";
import type { IncomingChatMessage } from "./pipeline.js";
import { DUPLICATE_CHAT_DETAIL, ReaderFatalError, ReaderFloodWait, ReaderRestricted } from "./reader.js";
import type { ChatInfo, HistoryItem, HistoryResult, InspectResult, JoinResult, ReaderPort } from "./reader.js";
import type { HistoryGate } from "./history-gate.js";
import type { ChatStatePatch, SeekerRepository } from "./repository.js";
import {
    CHANNEL_DETAIL, PAUSED_QUEUE_DETAIL, RECHECK_DETAIL, REMOVED_DETAIL, SEEKER_CHAT_TEXTS, isRemovedFailure, queuedDetail, queuedText, queuedUntil, radarNotices,
} from "./views.js";
import {
    JOIN_GAP_MIN_MS, estimateJoinTimes, inJoinWindow, nextWindowStart, randomCheckGapMs, randomJoinGapMs, randomWindowJitterMs,
} from "./join-window.js";
import type { Random } from "./join-window.js";

const DAY_MS = 86_400_000;

export { SEEKER_CHAT_TEXTS };

/** Запас понад FLOOD_WAIT: годинники сервера й наш розходяться. */
export const FLOOD_MARGIN_MS = 2_000;

// ---------- Redis: замок, зупинка, темп вступів ----------

/** Те, що рантайм бере з ioredis. */
export interface SeekerRedis {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<unknown>;
    set(key: string, value: string, px: "PX", ms: number, nx: "NX"): Promise<unknown>;
    set(key: string, value: string, nx: "NX"): Promise<unknown>;
    del(key: string): Promise<number>;
    exists(key: string): Promise<number>;
    eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

export const LOCK_KEY = "seeker:lock";
export const LOCK_TTL_MS = 60_000;
export const LOCK_RENEW_MS = 20_000;

// Скрипти Redis (Lua, сталий текст): продовжити/зняти замок лише якщо він досі наш.
export const RENEW_LOCK_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;
export const RELEASE_LOCK_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

/** Один процес із сесією: SET seeker:lock <holder> NX PX 60000. */
export async function acquireLock(redis: SeekerRedis, holder: string): Promise<boolean> {
    return (await redis.set(LOCK_KEY, holder, "PX", LOCK_TTL_MS, "NX")) === "OK";
}

/** Продовження раз на 20 с; false — замок уже не наш, читача треба зупинити. */
export async function renewLock(redis: SeekerRedis, holder: string): Promise<boolean> {
    return Number(await redis.eval(RENEW_LOCK_SCRIPT, 1, LOCK_KEY, holder, LOCK_TTL_MS)) === 1;
}

export async function releaseLock(redis: SeekerRedis, holder: string): Promise<boolean> {
    return Number(await redis.eval(RELEASE_LOCK_SCRIPT, 1, LOCK_KEY, holder)) === 1;
}

/** Ключ зупинки прив'язаний до сесії: нова сесія — новий ключ, читач стартує знову. */
export function haltKey(session: string): string {
    return "seeker:halted:" + createHash("sha256").update(session).digest("hex").slice(0, 16);
}

export const DEFAULT_MAX_JOINS_PER_DAY = 10;
const MAX_JOINS_LIMIT = 20;

/** SEEKER_MAX_JOINS_PER_DAY: ціле, обрізається до 1..20; відсутнє чи хибне — 10 (invalid: true лише для хибного). */
export function parseMaxJoinsPerDay(raw: string | undefined): { value: number; invalid: boolean } {
    const s = raw?.trim() ?? "";
    if (!s) return { value: DEFAULT_MAX_JOINS_PER_DAY, invalid: false };
    if (!/^-?\d+$/.test(s)) return { value: DEFAULT_MAX_JOINS_PER_DAY, invalid: true };
    return { value: Math.min(MAX_JOINS_LIMIT, Math.max(1, Number(s))), invalid: false };
}

/** SEEKER_TG_API_ID — додатне ціле; інакше null (seeker-main зупиняється з логом). */
export function parseApiId(raw: string | undefined): number | null {
    const s = raw?.trim() ?? "";
    if (!/^\d+$/.test(s)) return null;
    const n = Number(s);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export interface JoinPacing {
    joinsSince(sinceMs: number): Promise<number[]>;
    recordJoin(atMs: number): Promise<void>;
    floodUntil(): Promise<number | null>;
    setFloodUntil(atMs: number): Promise<void>;
    /** Наступний дозволений вступ (випадкова пауза 4–15 хв або ранок + 0–30 хв): рестарт його не скорочує. */
    nextJoinAt(): Promise<number | null>;
    setNextJoinAt(atMs: number): Promise<void>;
    /** Telegram обмежив акаунт для вступів (PEER_FLOOD тощо): вступи стоять до цього моменту. */
    restrictedUntil(): Promise<number | null>;
    setRestrictedUntil(atMs: number): Promise<void>;
}

const JOINS_KEY = "seeker:joins";
const FLOOD_KEY = "seeker:flood-until";
const NEXT_JOIN_KEY = "seeker:next-join-at";
const RESTRICTED_KEY = "seeker:joins-restricted-until";

/** Спроби вступу й FLOOD_WAIT у Redis: перезапуск процесу їх не скидає. */
export function createJoinPacing(redis: SeekerRedis): JoinPacing {
    async function num(key: string): Promise<number | null> {
        const raw = await redis.get(key);
        const n = raw === null ? NaN : Number(raw);
        return Number.isFinite(n) ? n : null;
    }
    async function all(): Promise<number[]> {
        const raw = await redis.get(JOINS_KEY);
        if (!raw) return [];
        try {
            const parsed: unknown = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed.filter((n): n is number => typeof n === "number") : [];
        } catch {
            return [];
        }
    }
    return {
        async joinsSince(sinceMs) {
            return (await all()).filter((t) => t > sinceMs);
        },
        async recordJoin(atMs) {
            const kept = (await all()).filter((t) => t > atMs - DAY_MS);
            kept.push(atMs);
            await redis.set(JOINS_KEY, JSON.stringify(kept));
        },
        floodUntil: () => num(FLOOD_KEY),
        async setFloodUntil(atMs) {
            await redis.set(FLOOD_KEY, String(atMs));
        },
        nextJoinAt: () => num(NEXT_JOIN_KEY),
        async setNextJoinAt(atMs) {
            await redis.set(NEXT_JOIN_KEY, String(atMs));
        },
        restrictedUntil: () => num(RESTRICTED_KEY),
        async setRestrictedUntil(atMs) {
            await redis.set(RESTRICTED_KEY, String(atMs));
        },
    };
}

// ---------- черга вступів і виходів ----------

/** Нижня межа паузи між вступами (до першого запису seeker:next-join-at після викату — від останньої спроби). */
export const MIN_JOIN_GAP_MS = JOIN_GAP_MIN_MS;
/** Вступи стоять стільки після PEER_FLOOD / USER_RESTRICTED / FLOOD_PREMIUM_WAIT. */
export const RESTRICTED_PAUSE_MS = DAY_MS;

type ChatRepo = Pick<SeekerRepository, "chatByTgId" | "setChatState">;
type ActionsRepo = ChatRepo & Pick<SeekerRepository, "pendingChatActions" | "setQueuedDetail" | "listCities">;
type Edit = (chatId: string, text: string) => Promise<void>;
/** Нове повідомлення тому, хто додав чат; captcha — з кнопкою «I passed the captcha». */
export type Send = (chatId: string, text: string, opts?: { captcha?: boolean }) => Promise<void>;
/** Повідомлення в групу Talent Radar; captchaChatId — з кнопкою для цього рядка. */
export type NotifyGroup = (text: string, opts?: { captchaChatId?: string }) => Promise<void>;

/** Спільна межа для всіх перевірок-читань (запрошення, членство, перевірка перед вступом): одна на хвилину. */
export const CHECK_GLOBAL_GAP_MS = 60_000;

export interface CheckLimiter {
    take(nowMs: number): boolean;
}

export function createCheckLimiter(gapMs = CHECK_GLOBAL_GAP_MS): CheckLimiter {
    let last = -Infinity;
    return {
        take(nowMs) {
            if (nowMs - last < gapMs) return false;
            last = nowMs;
            return true;
        },
    };
}

/** Кінець очікування — від моменту відповіді Telegram (а не початку проходу) плюс запас. */
function floodEnd(now: () => Date, err: ReaderFloodWait): number {
    return now().getTime() + err.seconds * 1000 + FLOOD_MARGIN_MS;
}

/** Новим повідомленням: старе «Joining…» зазвичай далеко вгорі. Збій лише в журнал, стан уже записано. */
async function safeSend(send: Send | undefined, chatId: string, text: string, opts?: { captcha?: boolean }): Promise<void> {
    if (!send) return;
    try {
        await send(chatId, text, opts);
    } catch (err) {
        logger.warn({ event: "seeker.chat.send_failed", chatId, error: err instanceof Error ? err.message : String(err) }, "seeker chat notice failed");
    }
}

async function safeGroup(notify: NotifyGroup | undefined, text: string, opts?: { captchaChatId?: string }): Promise<void> {
    if (!notify) return;
    try {
        await notify(text, opts);
    } catch (err) {
        logger.warn({ event: "seeker.group.notice_failed", error: err instanceof Error ? err.message : String(err) }, "seeker group notice failed");
    }
}

function chatNoticeLabel(chat: SeekerChat, title?: string | null): string {
    const name = title ?? chat.title ?? (chat.username ? `@${chat.username}` : "chat");
    return `${name} · ${chat.city}`;
}

async function safeEdit(edit: Edit, chatId: string, text: string): Promise<void> {
    try {
        await edit(chatId, text);
    } catch (err) {
        logger.warn({ event: "seeker.chat.edit_failed", chatId, error: err instanceof Error ? err.message : String(err) }, "seeker chat edit failed");
    }
}

/** Чи читає цей чат інший рядок (не вийшли й не провалились). */
async function takenByOther(repo: ChatRepo, tgChatId: bigint, selfId: string): Promise<boolean> {
    const other = await repo.chatByTgId(tgChatId);
    return !!other && other.id !== selfId && other.state !== "LEFT" && other.state !== "FAILED";
}

/** Звільняє tgChatId у старого рядка (вийшли/провалились), щоб чат можна було додати знову. true — чат зайнятий. */
async function claimTgChatId(repo: ChatRepo, tgChatId: bigint, selfId: string): Promise<boolean> {
    const other = await repo.chatByTgId(tgChatId);
    if (!other || other.id === selfId) return false;
    if (other.state === "LEFT" || other.state === "FAILED") {
        await repo.setChatState(other.id, other.state, { tgChatId: null });
        return false;
    }
    return true;
}

function infoPatch(info: { tgChatId?: bigint; title?: string; username?: string | null }): ChatStatePatch {
    const patch: ChatStatePatch = { stateDetail: null };
    if (info.tgChatId !== undefined) patch.tgChatId = info.tgChatId;
    if (info.title !== undefined) patch.title = info.title;
    if (info.username !== undefined) patch.username = info.username;
    return patch;
}

/** Записує підсумок і редагує повідомлення «Joining…». Повертає записаний стан. */
async function recordJoinResult(repo: ChatRepo, chat: SeekerChat, result: JoinResult, edit: Edit): Promise<JoinResult["state"]> {
    let r = result;
    if (r.state !== "FAILED" && r.tgChatId !== undefined && (await claimTgChatId(repo, r.tgChatId, chat.id))) {
        r = { state: "FAILED", detail: DUPLICATE_CHAT_DETAIL };
    }
    if (r.state === "FAILED") {
        const reason = r.detail ?? "unknown reason";
        await repo.setChatState(chat.id, "FAILED", { stateDetail: reason });
        await safeEdit(edit, chat.id, SEEKER_CHAT_TEXTS.failed(reason));
        return "FAILED";
    }
    await repo.setChatState(chat.id, r.state, infoPatch(r));
    await safeEdit(edit, chat.id, r.state === "JOINED" ? SEEKER_CHAT_TEXTS.joined : SEEKER_CHAT_TEXTS.awaiting);
    logger.info({ event: "seeker.chat.join_result", chatId: chat.id, state: r.state }, "seeker join result");
    return r.state;
}

/** Estimate changes smaller than this do not re-edit the message. */
const QUEUE_REEDIT_MS = 10 * 60_000;
/** A row due within this is about to be attempted: no queue message. */
const QUEUE_ANNOUNCE_MIN_MS = 60_000;

type QueueReason = "restricted" | "flood" | "limit" | "window" | "gap";

/** Tells each queued person once (and again only if the estimate moves a lot) why the join is waiting and until about when. */
async function announceQueue(
    repo: ActionsRepo,
    rows: SeekerChat[],
    estimates: number[],
    reason: QueueReason,
    opts: { maxJoinsPerDay: number; now: () => Date; edit: Edit },
): Promise<void> {
    const nowMs = opts.now().getTime();
    for (const [i, row] of rows.entries()) {
        const until = estimates[i]!;
        if (until - nowMs < QUEUE_ANNOUNCE_MIN_MS) continue;
        const known = queuedUntil(row.stateDetail);
        if (known !== null && Math.abs(until - known) < QUEUE_REEDIT_MS) continue;
        // The recruiter may have deleted the chat since the list was read: then nothing is written or edited.
        if (!(await repo.setQueuedDetail(row.id, queuedDetail(until)))) continue;
        const text =
            reason === "restricted" ? queuedText.restricted(until, nowMs)
            : reason === "flood" ? queuedText.flood(until, nowMs)
            : reason === "limit" ? queuedText.limit(opts.maxJoinsPerDay, until, nowMs)
            : reason === "window" ? queuedText.window(until, nowMs)
            : queuedText.generic(until, nowMs);
        await safeEdit(opts.edit, row.id, text);
    }
}

export interface ActionsOpts {
    maxJoinsPerDay: number;
    now: () => Date;
    edit: Edit;
    send?: Send;
    notifyGroup?: NotifyGroup;
    pacing: JoinPacing;
    /** Спільна з роутером межа перевірок-читань. */
    limiter: CheckLimiter;
    random?: Random;
    /** Рядки, уже перевірені «а чи ми вже там» у цьому процесі (id → коли). */
    prechecked?: Map<string, number>;
}

/** Чат-трансляція: FAILED без вступу; якщо акаунт уже в ньому (і його не читає інший рядок) — виходимо. */
async function failChannel(repo: ActionsRepo, reader: ReaderPort, row: SeekerChat, member: boolean, tgChatId: bigint | undefined, opts: ActionsOpts): Promise<void> {
    await recordJoinResult(repo, row, { state: "FAILED", detail: CHANNEL_DETAIL }, opts.edit);
    if (!member || tgChatId === undefined || (await takenByOther(repo, tgChatId, row.id))) return;
    try {
        await reader.leave(tgChatId);
        logger.info({ event: "seeker.chat.left_channel", chatId: row.id }, "seeker left a broadcast channel");
    } catch (err) {
        if (err instanceof ReaderFloodWait) {
            await opts.pacing.setFloodUntil(floodEnd(opts.now, err));
            return;
        }
        if (err instanceof ReaderFatalError) throw err;
        logger.warn({ event: "seeker.chat.leave_channel_failed", chatId: row.id, error: err instanceof Error ? err.message : String(err) }, "seeker could not leave a channel");
    }
}

/**
 * Результат перевірки без вступу. true — рядок закрито (member → JOINED, канал, дубль, помилка посилання);
 * false — треба вступати (joinable).
 */
async function applyInspect(repo: ActionsRepo, reader: ReaderPort, row: SeekerChat, res: InspectResult, opts: ActionsOpts): Promise<boolean> {
    switch (res.kind) {
        case "member":
            await recordJoinResult(repo, row, { state: "JOINED", ...res.info }, opts.edit);
            logger.info({ event: "seeker.chat.already_member", chatId: row.id }, "seeker already a member, joined without a join request");
            return true;
        case "channel":
            await failChannel(repo, reader, row, res.member, res.info?.tgChatId, opts);
            return true;
        case "duplicate":
            await recordJoinResult(repo, row, { state: "FAILED", detail: DUPLICATE_CHAT_DETAIL }, opts.edit);
            return true;
        case "failed":
            await recordJoinResult(repo, row, { state: "FAILED", detail: res.detail }, opts.edit);
            return true;
        case "joinable":
            return false;
    }
}

/** Зупинка вступів на добу після обмеження акаунта; у групу — одне повідомлення на паузу. */
async function restrict(err: ReaderRestricted, opts: ActionsOpts): Promise<void> {
    const nowMs = opts.now().getTime();
    const was = await opts.pacing.restrictedUntil();
    const until = nowMs + RESTRICTED_PAUSE_MS;
    await opts.pacing.setRestrictedUntil(until);
    logger.warn({ event: "seeker.joins_restricted", code: err.code, until }, "seeker joins paused: account restricted");
    if (was === null || was <= nowMs) await safeGroup(opts.notifyGroup, radarNotices.restricted(until, nowMs));
}

/** Перевірка-читання з обробкою FLOOD_WAIT / обмеження. null — перевірки не було чи вона зірвалась. */
async function guardedInspect(reader: ReaderPort, repo: ActionsRepo, row: SeekerChat, link: Exclude<ReturnType<typeof parseChatLink>, { kind: "invalid" }>, opts: ActionsOpts): Promise<InspectResult | null> {
    try {
        return await reader.inspect(link, (tgChatId) => takenByOther(repo, tgChatId, row.id));
    } catch (err) {
        if (err instanceof ReaderFloodWait) {
            await opts.pacing.setFloodUntil(floodEnd(opts.now, err));
            logger.warn({ event: "seeker.flood_wait", seconds: err.seconds, op: "inspect" }, "seeker flood wait");
            return null;
        }
        if (err instanceof ReaderRestricted) {
            await restrict(err, opts);
            return null;
        }
        if (err instanceof ReaderFatalError) throw err;
        logger.warn({ event: "seeker.chat.inspect_error", chatId: row.id, error: err instanceof Error ? err.message : String(err) }, "seeker inspect error");
        return null;
    }
}

/** «I passed the captcha»: лише перевірка членства. Не в чаті — знову FAILED з кнопкою, вступу немає (капча вигнала б знову). */
async function recheckRemoved(repo: ActionsRepo, reader: ReaderPort, row: SeekerChat, opts: ActionsOpts): Promise<void> {
    const link = parseChatLink(row.inviteLink);
    if (link.kind === "invalid") {
        await recordJoinResult(repo, row, { state: "FAILED", detail: link.reasonUk }, opts.edit);
        return;
    }
    const res = await guardedInspect(reader, repo, row, link, opts);
    if (!res) return;
    if (res.kind === "member") {
        if ((await recordJoinResult(repo, row, { state: "JOINED", ...res.info }, opts.edit)) === "JOINED") {
            const label = chatNoticeLabel(row, res.info.title);
            await safeSend(opts.send, row.id, radarNotices.back(label));
            await safeGroup(opts.notifyGroup, radarNotices.back(label));
            logger.info({ event: "seeker.chat.back", chatId: row.id, via: "recheck" }, "seeker back in a chat");
        }
        return;
    }
    if (res.kind === "joinable") {
        await repo.setChatState(row.id, "FAILED", { stateDetail: REMOVED_DETAIL });
        const label = chatNoticeLabel(row, row.title ?? res.target.info?.title ?? (res.target.kind === "invite" ? res.target.title : undefined));
        await safeSend(opts.send, row.id, radarNotices.stillRemoved(label), { captcha: true });
        await safeGroup(opts.notifyGroup, radarNotices.stillRemoved(label), { captchaChatId: row.id });
        return;
    }
    await applyInspect(repo, reader, row, res, opts);
    const detail = res.kind === "failed" ? res.detail : res.kind === "channel" ? CHANNEL_DETAIL : DUPLICATE_CHAT_DETAIL;
    await safeSend(opts.send, row.id, `${chatNoticeLabel(row)}: ${SEEKER_CHAT_TEXTS.failed(detail)}`);
}

/**
 * Один прохід (раз на 5 с): щонайбільше один вихід і одна дія з Telegram для вступу.
 * Перед вступом — завжди перевірка-читання (ResolveUsername + GetChannels або CheckChatInvite): уже в чаті — JOINED без
 * вступу, ліміту й паузи; канал — FAILED без вступу. Сам вступ — лише 09:00–22:00 Києва, через випадкові 4–15 хв,
 * не більше maxJoinsPerDay за ковзну добу, не під час FLOOD_WAIT і не протягом доби після обмеження акаунта.
 * Рядки призупиненого чату чи міста не вступають і лишаються в черзі. AWAITING_APPROVAL не чіпаємо (createChatRouter).
 */
export async function processChatActions(repo: ActionsRepo, reader: ReaderPort, opts: ActionsOpts): Promise<void> {
    const random = opts.random ?? Math.random;
    const nowMs = opts.now().getTime();
    const pending = await repo.pendingChatActions();
    const floodUntil = await opts.pacing.floodUntil();
    const flooded = floodUntil !== null && nowMs < floodUntil;

    const leaving = flooded ? undefined : pending.find((c) => c.state === "PENDING_LEAVE");
    if (leaving) {
        if (leaving.tgChatId !== null) {
            try {
                await reader.leave(leaving.tgChatId);
            } catch (err) {
                if (err instanceof ReaderFloodWait) {
                    await opts.pacing.setFloodUntil(floodEnd(opts.now, err));
                    logger.warn({ event: "seeker.flood_wait", seconds: err.seconds, op: "leave" }, "seeker flood wait");
                    return;
                }
                if (err instanceof ReaderFatalError) throw err;
                // Невідома помилка: не повторюємо кожні 5 с — рядок закриваємо, читати чат ми вже не будемо.
                logger.warn({ event: "seeker.chat.leave_failed", chatId: leaving.id, error: err instanceof Error ? err.message : String(err) }, "seeker leave failed");
                await repo.setChatState(leaving.id, "LEFT", { stateDetail: "could not leave the chat" });
                return;
            }
        }
        await repo.setChatState(leaving.id, "LEFT", { stateDetail: null });
        await safeEdit(opts.edit, leaving.id, SEEKER_CHAT_TEXTS.left);
        logger.info({ event: "seeker.chat.left", chatId: leaving.id }, "seeker left chat");
    }

    const joins = pending.filter((c) => c.state === "PENDING_JOIN");
    if (!joins.length) return;
    const pausedCities = new Set((await repo.listCities()).filter((c) => !c.active).map((c) => c.city));
    const rechecks = joins.filter((c) => c.stateDetail === RECHECK_DETAIL);
    const waiting = joins.filter((c) => c.stateDetail !== RECHECK_DETAIL);
    const queue = waiting.filter((c) => c.active && !pausedCities.has(c.city));
    const paused = waiting.filter((c) => !c.active || pausedCities.has(c.city));

    for (const row of paused) {
        if (row.stateDetail === PAUSED_QUEUE_DETAIL) continue;
        if (await repo.setQueuedDetail(row.id, PAUSED_QUEUE_DETAIL)) await safeEdit(opts.edit, row.id, queuedText.paused);
    }

    const recent = await opts.pacing.joinsSince(nowMs - DAY_MS);
    const restrictedUntil = await opts.pacing.restrictedUntil();
    const restricted = restrictedUntil !== null && nowMs < restrictedUntil;
    const storedNext = await opts.pacing.nextJoinAt();
    const nextJoinAt = storedNext ?? (recent.length ? Math.max(...recent) + MIN_JOIN_GAP_MS : null);
    const notBefore = Math.max(nextJoinAt ?? 0, restricted ? restrictedUntil : 0, flooded ? floodUntil : 0);
    const announce = async (reason: QueueReason) => {
        const estimates = estimateJoinTimes({ count: queue.length, recent, notBefore, nowMs, max: opts.maxJoinsPerDay });
        await announceQueue(repo, queue, estimates, reason, opts);
    };

    if (flooded) {
        await announce(restricted && restrictedUntil >= floodUntil ? "restricted" : "flood");
        return;
    }

    // «I passed the captcha» — першочергово, лише читання.
    const recheck = rechecks[0];
    if (recheck) {
        if (opts.limiter.take(nowMs)) {
            opts.prechecked?.delete(recheck.id);
            await recheckRemoved(repo, reader, recheck, opts);
        }
        return;
    }

    const head = queue[0];
    if (!head) return;
    const headLink = parseChatLink(head.inviteLink);
    if (headLink.kind === "invalid") {
        await recordJoinResult(repo, head, { state: "FAILED", detail: headLink.reasonUk }, opts.edit);
        return;
    }

    const windowOpen = inJoinWindow(nowMs);
    const limitReached = recent.length >= opts.maxJoinsPerDay;
    if (restricted || limitReached || !windowOpen || nowMs < notBefore) {
        if (!windowOpen) {
            // Ранок + випадкові 0–30 хв, записано в Redis: перезапуск не перекидає жереб.
            const opening = nextWindowStart(nowMs);
            if ((nextJoinAt ?? 0) < opening) await opts.pacing.setNextJoinAt(opening + randomWindowJitterMs(random));
        }
        const reason: QueueReason = restricted ? "restricted" : limitReached ? "limit" : !windowOpen ? "window" : "gap";
        await announce(reason);
        await precheckOne(repo, reader, queue, opts);
        return;
    }

    if (!opts.limiter.take(nowMs)) return;
    const res = await guardedInspect(reader, repo, head, headLink, opts);
    if (!res) return;
    if (await applyInspect(repo, reader, head, res, opts)) {
        opts.prechecked?.delete(head.id);
        return;
    }
    if (res.kind !== "joinable") return;

    // Рахуємо кожну спробу вступу, навіть невдалу: для Telegram це все одно запит на вступ. Перевірки — не рахуємо.
    const attemptAt = opts.now().getTime();
    await opts.pacing.recordJoin(attemptAt);
    await opts.pacing.setNextJoinAt(attemptAt + randomJoinGapMs(random));
    let result: JoinResult;
    try {
        result = await reader.join(res.target);
    } catch (err) {
        if (err instanceof ReaderFloodWait) {
            await opts.pacing.setFloodUntil(floodEnd(opts.now, err));
            logger.warn({ event: "seeker.flood_wait", seconds: err.seconds, op: "join" }, "seeker flood wait");
            return;
        }
        if (err instanceof ReaderRestricted) {
            await restrict(err, opts);
            return;
        }
        if (err instanceof ReaderFatalError) throw err;
        // Збій зв'язку тощо: рядок лишається в черзі, наступна спроба — після нової паузи.
        logger.warn({ event: "seeker.chat.join_error", chatId: head.id, error: err instanceof Error ? err.message : String(err) }, "seeker join error");
        return;
    }
    opts.prechecked?.delete(head.id);
    await recordJoinResult(repo, head, result, opts.edit);
}

/**
 * Поки черга чекає — одна перевірка-читання «а чи акаунт уже там» на рядок за процес (спільна межа раз на хвилину).
 * Так чат, у який зайшли руками з телефона, стає JOINED одразу, без вступу й без місця в ліміті.
 */
async function precheckOne(repo: ActionsRepo, reader: ReaderPort, queue: SeekerChat[], opts: ActionsOpts): Promise<void> {
    const prechecked = opts.prechecked;
    if (!prechecked) return;
    const row = queue.find((r) => !prechecked.has(r.id));
    if (!row) return;
    const link = parseChatLink(row.inviteLink);
    if (link.kind === "invalid") return;
    const nowMs = opts.now().getTime();
    if (!opts.limiter.take(nowMs)) return;
    prechecked.set(row.id, nowMs);
    const res = await guardedInspect(reader, repo, row, link, opts);
    if (res && (await applyInspect(repo, reader, row, res, opts))) prechecked.delete(row.id);
}

/** Через 90 днів текст і автор знахідки обнуляються; рядок лишається для лічильників. */
export const PURGE_AFTER_DAYS = 90;

export async function purgeOld(repo: Pick<SeekerRepository, "purgeOlderThan">, now: Date): Promise<number> {
    return repo.purgeOlderThan(new Date(now.getTime() - PURGE_AFTER_DAYS * DAY_MS));
}

export const PURGE_INTERVAL_MS = DAY_MS;

/**
 * Очищення раз на добу (і одразу на старті) — незалежно від замка й підключення читача:
 * персональні дані мають зникати й тоді, коли пошук вимкнено чи зупинено.
 */
export function schedulePurge(purge: () => Promise<void>, intervalMs = PURGE_INTERVAL_MS): () => void {
    const run = () =>
        void purge().catch((err) =>
            logger.error({ event: "seeker.purge_failed", error: err instanceof Error ? err.message : String(err) }, "seeker purge failed"),
        );
    const timer = setInterval(run, intervalMs);
    run();
    return () => clearInterval(timer);
}

// ---------- які повідомлення пускати в конвеєр ----------

/** Заявку, яку адмін не схвалив за 14 днів, більше не чекаємо. */
export const APPROVAL_WAIT_MS = 14 * DAY_MS;

export interface ChatRouter {
    /** Перечитати з бази, які чати читаємо, на які чекаємо схвалення і з яких акаунт вигнали; прострочені заявки → FAILED. */
    refresh(): Promise<void>;
    /** null — чат не наш (або на паузі): у конвеєр не йде. Назва чату — з бази, як у знахідках. */
    accept(m: IncomingChatMessage): IncomingChatMessage | null;
    /** Чат читається (JOINED, зокрема на паузі): для курсора останнього повідомлення. */
    knows(tgChatId: bigint): boolean;
    /**
     * Помітили чат. Повідомлення — доказ членства: заявка схвалена (JOINED) або акаунт повернувся у чат, звідки його
     * вигнали — лише якщо повідомлення надіслано ПІСЛЯ того, як ми записали видалення (dateMs). UpdateChannel /
     * «видалено акаунт» — перевірка членства запитом-читанням: читаний чат без членства → FAILED «Removed…».
     */
    onChatSeen(tgChatId: bigint, source: "message" | "update", dateMs?: number): Promise<void>;
    /** Раз на прохід: спершу відкладені перевірки (свіжі вступи, відмовлені межею, «Back in» без підтвердження), далі одна читаного чату раз на 4–9 хв. */
    periodicCheck(): Promise<void>;
    /** Вигнали з чату (перевірка, догін): FAILED і два нових повідомлення. */
    removed(chat: SeekerChat): Promise<void>;
}

type RouterRepo = ChatRepo & Pick<SeekerRepository, "chatsInStates" | "markRemoved" | "restoreRemoved">;

type CheckResult<T> = { ran: false } | { ran: true; value: T | null };

/**
 * Фільтр у пам'яті: повідомлення з чужих діалогів відсіюються без запиту до бази.
 * Перевірки (запрошення, членство) — лише читання: раз на випадкові 4–9 хв на рядок і раз на хвилину загалом
 * (спільно з перевірками перед вступом); FLOOD_WAIT — спільний із вступами (Redis).
 */
export function createChatRouter(
    repo: RouterRepo,
    reader: Pick<ReaderPort, "checkInvite" | "checkMembership" | "memberState" | "inspect">,
    opts: { now: () => Date; edit: Edit; send?: Send; notifyGroup?: NotifyGroup; pacing: JoinPacing; limiter: CheckLimiter; random?: Random },
): ChatRouter {
    const random = opts.random ?? Math.random;
    let joined = new Map<string, string | null>();
    let reading = new Map<string, SeekerChat>();
    let awaiting = new Map<string, SeekerChat>();
    let gone = new Map<string, SeekerChat>();
    let invites: { chat: SeekerChat; hash: string }[] = [];
    /** Не раніше цього моменту рядок перевіряємо знову (випадково 4–9 хв після попередньої перевірки). */
    const nextCheck = new Map<string, number>();
    const lastPeriodic = new Map<string, number>();
    let nextPeriodicAt: number | null = null;
    /** Відкладені перевірки членства: id рядка → не раніше. Ідуть першими в periodicCheck. */
    const pending = new Map<string, number>();
    /** Чату немає серед діалогів — наступна перевірка через посилання (inspect). */
    const needsInspect = new Set<string>();
    /** Повернулись за повідомленням: у групу «Back in …» — лише після підтвердження запитом. */
    const backUnconfirmed = new Set<string>();
    /** Коли ми записали видалення (мс); після рестарту — updatedAt рядка FAILED. */
    const removedAt = new Map<string, number>();
    let seenIds: Set<string> | null = null;

    const nowMs = () => opts.now().getTime();
    nextPeriodicAt = nowMs() + randomCheckGapMs(random);

    async function markJoined(chat: SeekerChat, info: ChatInfo): Promise<void> {
        awaiting.delete(String(info.tgChatId));
        if (chat.tgChatId !== null) awaiting.delete(String(chat.tgChatId));
        invites = invites.filter((i) => i.chat.id !== chat.id);
        if (await claimTgChatId(repo, info.tgChatId, chat.id)) {
            await repo.setChatState(chat.id, "FAILED", { stateDetail: DUPLICATE_CHAT_DETAIL });
            await safeEdit(opts.edit, chat.id, SEEKER_CHAT_TEXTS.failed(DUPLICATE_CHAT_DETAIL));
            return;
        }
        await repo.setChatState(chat.id, "JOINED", infoPatch(info));
        track({ ...chat, state: "JOINED", tgChatId: info.tgChatId, title: info.title ?? chat.title });
        // Капча-боти виганяють за кілька хвилин: свіжий чат перевіряємо раніше за чергу.
        pending.set(chat.id, nowMs() + randomCheckGapMs(random));
        await safeEdit(opts.edit, chat.id, SEEKER_CHAT_TEXTS.joined);
        const text = `Approved: ${chatNoticeLabel(chat, info.title)} — reading from now on`;
        await safeSend(opts.send, chat.id, text);
        await safeGroup(opts.notifyGroup, text);
        logger.info({ event: "seeker.chat.approved", chatId: chat.id }, "seeker join approved");
    }

    function track(chat: SeekerChat): void {
        if (chat.tgChatId === null) return;
        const key = String(chat.tgChatId);
        reading.set(key, chat);
        if (chat.active) joined.set(key, chat.title);
    }

    function untrack(tgChatId: bigint | null): void {
        if (tgChatId === null) return;
        joined.delete(String(tgChatId));
        reading.delete(String(tgChatId));
    }

    /**
     * Акаунт повернувся в чат, звідки його вигнали: JOINED і «Back in …» тому, хто додав.
     * У групу — лише коли членство підтверджено запитом (confirmed); інакше підтвердимо найближчою перевіркою.
     */
    async function markBack(chat: SeekerChat, info: ChatInfo, confirmed: boolean): Promise<void> {
        gone.delete(String(info.tgChatId));
        if (!(await repo.restoreRemoved(chat.id, REMOVED_DETAIL, infoPatch(info)))) return;
        removedAt.delete(chat.id);
        track({ ...chat, state: "JOINED", stateDetail: null, title: info.title ?? chat.title });
        const label = chatNoticeLabel(chat, info.title);
        await safeSend(opts.send, chat.id, radarNotices.back(label));
        if (confirmed) await safeGroup(opts.notifyGroup, radarNotices.back(label));
        else {
            backUnconfirmed.add(chat.id);
            pending.set(chat.id, nowMs());
        }
        logger.info({ event: "seeker.chat.back", chatId: chat.id, confirmed }, "seeker back in a chat");
    }

    async function removed(chat: SeekerChat): Promise<void> {
        untrack(chat.tgChatId);
        pending.delete(chat.id);
        needsInspect.delete(chat.id);
        backUnconfirmed.delete(chat.id);
        if (!(await repo.markRemoved(chat.id, REMOVED_DETAIL))) return;
        removedAt.set(chat.id, nowMs());
        if (chat.tgChatId !== null) gone.set(String(chat.tgChatId), { ...chat, state: "FAILED", stateDetail: REMOVED_DETAIL });
        const label = chatNoticeLabel(chat);
        await safeSend(opts.send, chat.id, radarNotices.removed(label), { captcha: true });
        await safeGroup(opts.notifyGroup, radarNotices.removed(label), { captchaChatId: chat.id });
        logger.warn({ event: "seeker.chat.removed", chatId: chat.id }, "seeker reader was removed from a chat");
    }

    /**
     * Запит-перевірка з межами: раз на хвилину загалом, не під час FLOOD_WAIT. ran: false — межа не пустила;
     * value: null — перевірка зірвалась (або сама нічого не знайшла).
     */
    async function guardedCheck<T>(chatId: string, op: string, check: () => Promise<T>): Promise<CheckResult<T>> {
        const at = nowMs();
        const floodUntil = await opts.pacing.floodUntil();
        if (floodUntil !== null && at < floodUntil) return { ran: false };
        if (!opts.limiter.take(at)) return { ran: false };
        nextCheck.set(chatId, at + randomCheckGapMs(random));
        try {
            return { ran: true, value: await check() };
        } catch (err) {
            if (err instanceof ReaderFloodWait) {
                await opts.pacing.setFloodUntil(floodEnd(opts.now, err));
                logger.warn({ event: "seeker.flood_wait", seconds: err.seconds, op }, "seeker flood wait");
                return { ran: true, value: null };
            }
            if (err instanceof ReaderFatalError) throw err;
            logger.warn({ event: `seeker.chat.${op}_failed`, chatId, error: err instanceof Error ? err.message : String(err) }, "seeker chat check failed");
            return { ran: true, value: null };
        }
    }
    const value = <T,>(r: CheckResult<T>): T | null => (r.ran ? r.value : null);

    const due = (chatId: string, at: number) => at >= (nextCheck.get(chatId) ?? -Infinity);

    /** Підсумок перевірки читаного чату: member (у т.ч. підтвердження «Back in»), removed, unknown. */
    async function settleReading(chat: SeekerChat, state: "member" | "removed" | "unknown", info?: ChatInfo): Promise<void> {
        if (state === "removed") {
            if (chat.tgChatId !== null && reading.has(String(chat.tgChatId))) await removed(chat);
            return;
        }
        if (state === "member" && backUnconfirmed.delete(chat.id)) {
            await safeGroup(opts.notifyGroup, radarNotices.back(chatNoticeLabel(chat, info?.title)));
        }
    }

    /** Членство читаного чату; чату немає серед діалогів — наступна перевірка через посилання. */
    async function checkReading(chat: SeekerChat): Promise<boolean> {
        if (needsInspect.has(chat.id)) return inspectReading(chat);
        const r = await guardedCheck(chat.id, "member_state", () => reader.memberState(chat.tgChatId!));
        if (!r.ran) return false;
        const st = r.value;
        if (st?.state === "unknown" && st.reason === "no_entity") {
            needsInspect.add(chat.id);
            pending.set(chat.id, nowMs());
            return true;
        }
        if (st) await settleReading(chat, st.state, st.state === "member" ? st.info : undefined);
        return true;
    }

    /** Після рестарту чату, звідки вигнали, немає в діалогах: inspect за посиланням (лише читання). */
    async function inspectReading(chat: SeekerChat): Promise<boolean> {
        const link = parseChatLink(chat.inviteLink);
        if (link.kind === "invalid") {
            needsInspect.delete(chat.id);
            return true;
        }
        const r = await guardedCheck(chat.id, "inspect_member", () => reader.inspect(link));
        if (!r.ran) return false;
        needsInspect.delete(chat.id);
        const res = r.value;
        if (res?.kind === "joinable") await settleReading(chat, "removed");
        else if (res?.kind === "member") await settleReading(chat, "member", res.info);
        return true;
    }

    /** Рядок «вигнали»: членство підтверджено запитом — повертаємо з «Back in» і в групу. */
    async function checkGone(chat: SeekerChat): Promise<boolean> {
        const r = await guardedCheck(chat.id, "member_state", () => reader.memberState(chat.tgChatId!));
        if (!r.ran) return false;
        const st = r.value;
        if (st?.state === "member" && chat.tgChatId !== null && gone.has(String(chat.tgChatId))) await markBack(chat, st.info, true);
        return true;
    }

    const byId = (id: string): SeekerChat | undefined => [...reading.values()].find((c) => c.id === id) ?? [...gone.values()].find((c) => c.id === id);

    return {
        async refresh() {
            const rows = await repo.chatsInStates(["JOINED", "AWAITING_APPROVAL", "FAILED"]);
            const at = nowMs();
            const nextJoined = new Map<string, string | null>();
            const nextReading = new Map<string, SeekerChat>();
            const nextAwaiting = new Map<string, SeekerChat>();
            const nextGone = new Map<string, SeekerChat>();
            const nextInvites: { chat: SeekerChat; hash: string }[] = [];
            for (const row of rows) {
                if (row.state === "FAILED") {
                    if (isRemovedFailure(row) && row.tgChatId !== null) {
                        nextGone.set(String(row.tgChatId), row);
                        // Після рестарту — updatedAt (markRemoved його ставить; пізніші правки лише посувають уперед — суворіше).
                        if (!removedAt.has(row.id)) removedAt.set(row.id, row.updatedAt.getTime());
                    }
                    continue;
                }
                if (row.state === "JOINED") {
                    if (row.tgChatId !== null) {
                        nextReading.set(String(row.tgChatId), row);
                        if (row.active) nextJoined.set(String(row.tgChatId), row.title);
                        // Щойно вступили (не на першому читанні): капча може вигнати за хвилини — перевірити раніше.
                        if (seenIds && !seenIds.has(row.id) && !pending.has(row.id)) pending.set(row.id, at + randomCheckGapMs(random));
                    }
                    continue;
                }
                // updatedAt — момент переходу в AWAITING_APPROVAL (пізніші правки лише подовжують очікування).
                if (at - row.updatedAt.getTime() > APPROVAL_WAIT_MS) {
                    await repo.setChatState(row.id, "FAILED", { stateDetail: SEEKER_CHAT_TEXTS.approvalExpired });
                    await safeEdit(opts.edit, row.id, SEEKER_CHAT_TEXTS.failed(SEEKER_CHAT_TEXTS.approvalExpired));
                    await safeSend(opts.send, row.id, `Not approved in 14 days: ${chatNoticeLabel(row)}`);
                    logger.info({ event: "seeker.chat.approval_expired", chatId: row.id }, "seeker join request expired");
                    continue;
                }
                if (row.tgChatId !== null) nextAwaiting.set(String(row.tgChatId), row);
                else {
                    const link = parseChatLink(row.inviteLink);
                    if (link.kind === "invite") nextInvites.push({ chat: row, hash: link.hash });
                }
            }
            joined = nextJoined;
            reading = nextReading;
            awaiting = nextAwaiting;
            gone = nextGone;
            invites = nextInvites;
            seenIds = new Set([...nextReading.values(), ...nextGone.values()].map((r) => r.id));
            for (const id of pending.keys()) if (!seenIds.has(id)) pending.delete(id);
        },

        accept(m) {
            const key = String(m.tgChatId);
            if (!joined.has(key)) return null;
            const title = joined.get(key);
            return title ? { ...m, chatTitle: title } : m;
        },

        knows(tgChatId) {
            return reading.has(String(tgChatId));
        },

        removed,

        async onChatSeen(tgChatId, source, dateMs) {
            const key = String(tgChatId);
            const at = nowMs();
            const read = reading.get(key);
            if (read) {
                // Повідомлення — доказ членства. UpdateChannel буває і на зміну назви — перевіряємо, з межами частоти.
                if (source === "message" || !due(read.id, at)) return;
                // Межа не пустила — не губимо: перевіримо першочергово в periodicCheck.
                if (!(await checkReading(read))) pending.set(read.id, Math.min(pending.get(read.id) ?? Infinity, at));
                return;
            }
            const lost = gone.get(key);
            if (lost) {
                if (source === "message") {
                    // Повідомлення, надіслане до того, як ми записали видалення, нічого не доводить.
                    const since = removedAt.get(lost.id) ?? lost.updatedAt.getTime();
                    if (dateMs === undefined || dateMs <= since) return;
                    await markBack(lost, { tgChatId }, false);
                    return;
                }
                if (!due(lost.id, at)) return;
                if (!(await checkGone(lost))) pending.set(lost.id, Math.min(pending.get(lost.id) ?? Infinity, at));
                return;
            }
            const known = awaiting.get(key);
            if (known) {
                // Повідомлення з чату — доказ членства. UpdateChannel буває й на відхилену заявку чи зміну назви:
                // тоді перевіряємо членство запитом (лише читання), з тими самими межами частоти.
                if (source === "message") {
                    await markJoined(known, { tgChatId });
                    return;
                }
                if (!due(known.id, at)) return;
                const info = value(await guardedCheck(known.id, "check_membership", () => reader.checkMembership(tgChatId)));
                if (info && awaiting.has(key)) await markJoined(known, info);
                return;
            }
            if (source !== "update" || invites.length === 0) return;
            // Один рядок за раз: той, який найдовше не перевіряли.
            const next = invites
                .filter((i) => due(i.chat.id, at))
                .sort((a, b) => (nextCheck.get(a.chat.id) ?? -Infinity) - (nextCheck.get(b.chat.id) ?? -Infinity))[0];
            if (!next) return;
            const info = value(await guardedCheck(next.chat.id, "check_invite", () => reader.checkInvite(next.hash)));
            if (info) await markJoined(next.chat, info);
        },

        async periodicCheck() {
            const at = nowMs();
            // Відкладені — першими (найраніші), кожна в межах спільного ліміту.
            const first = [...pending.entries()].filter(([, t]) => t <= at).sort((a, b) => a[1] - b[1])[0];
            if (first) {
                const chat = byId(first[0]);
                if (!chat || chat.tgChatId === null) {
                    pending.delete(first[0]);
                    return;
                }
                const ran = reading.has(String(chat.tgChatId)) ? await checkReading(chat) : await checkGone(chat);
                if (ran && !needsInspect.has(chat.id)) pending.delete(chat.id);
                if (ran) lastPeriodic.set(chat.id, at);
                return;
            }
            if (nextPeriodicAt === null) nextPeriodicAt = at + randomCheckGapMs(random);
            if (at < nextPeriodicAt || reading.size === 0) return;
            const chat = [...reading.values()].sort((a, b) => (lastPeriodic.get(a.id) ?? -Infinity) - (lastPeriodic.get(b.id) ?? -Infinity))[0]!;
            if (!(await checkReading(chat))) return; // межа чи FLOOD_WAIT — спробуємо наступного проходу
            lastPeriodic.set(chat.id, at);
            nextPeriodicAt = at + randomCheckGapMs(random);
        },
    };
}

// ---------- догін пропущеного після перепідключення і опитування ----------

export const CATCH_UP_LIMIT = 100;
export const CATCH_UP_MAX_AGE_MS = 12 * 60 * 60_000;
export const CATCH_UP_PAUSE_MIN_MS = 2_000;
export const CATCH_UP_PAUSE_MAX_MS = 6_000;
/** Найбільше повідомлень одного чату за один догін чи опитування (5 сторінок GetHistory). */
export const CHAT_READ_CAP = 500;

const HOUR_MS = 60 * 60_000;
export const DEFAULT_POLL_PER_HOUR = 60;
const POLL_PER_HOUR_MIN = 10;
const POLL_PER_HOUR_MAX = 120;

/** SEEKER_POLL_PER_HOUR: ціле, обрізається до 10..120; відсутнє чи хибне — 60 (invalid: true лише для хибного). */
export function parsePollPerHour(raw: string | undefined): { value: number; invalid: boolean } {
    const s = raw?.trim() ?? "";
    if (!s) return { value: DEFAULT_POLL_PER_HOUR, invalid: false };
    if (!/^-?\d+$/.test(s)) return { value: DEFAULT_POLL_PER_HOUR, invalid: true };
    return { value: Math.min(POLL_PER_HOUR_MAX, Math.max(POLL_PER_HOUR_MIN, Number(s))), invalid: false };
}

type HistoryCall = (minId: number, beforeId?: number) => Promise<HistoryResult | "budget">;

export type FetchResult =
    | { kind: "removed"; code: string; requests: number }
    /** Межа запитів: нічого не оброблено, курсор стоїть; needed — скільки місць дочекатися перед повтором. */
    | { kind: "budget"; requests: number; needed: number }
    | { kind: "ok"; items: HistoryItem[]; truncated: boolean; requests: number };

const MAX_PAGES = Math.ceil(CHAT_READ_CAP / CATCH_UP_LIMIT);

/**
 * Нове над курсором: найновіша сторінка (100), і поки сторінка повна, не дійшли до курсора, до межі 12 год чи до cap —
 * наступна, старіша (offset_id). Повертає від старших до новіших; понад cap — лише найновіші cap (truncated).
 * Курсора немає (чат ще нічого не дав) — одна найновіша сторінка. З gate увесь прохід тримає межу (між сторінками
 * 2–6 с); межа вичерпалась посеред проходу — budget: часткові сторінки відкидаються, курсор не рухається.
 */
export async function fetchSince(
    reader: Pick<ReaderPort, "history">,
    tgChatId: bigint,
    cursor: number | null,
    o: { now: () => Date; gate?: HistoryGate; cap?: number },
): Promise<FetchResult> {
    if (!o.gate) return fetchPages(reader, tgChatId, cursor, o, async () => true);
    return o.gate.exclusive((take) => fetchPages(reader, tgChatId, cursor, o, take));
}

async function fetchPages(
    reader: Pick<ReaderPort, "history">,
    tgChatId: bigint,
    cursor: number | null,
    o: { now: () => Date; cap?: number },
    take: () => Promise<boolean>,
): Promise<FetchResult> {
    const cap = o.cap ?? CHAT_READ_CAP;
    const call: HistoryCall = async (minId, beforeId) => {
        if (!(await take())) return "budget";
        return beforeId === undefined ? reader.history(tgChatId, minId, CATCH_UP_LIMIT) : reader.history(tgChatId, minId, CATCH_UP_LIMIT, beforeId);
    };
    const floor = cursor ?? 0;
    const oldest = o.now().getTime() - CATCH_UP_MAX_AGE_MS;
    const first = await call(floor);
    if (first === "budget") return { kind: "budget", requests: 0, needed: 1 };
    let requests = 1;
    if (first.kind === "removed") return { kind: "removed", code: first.code, requests };
    const all = new Map<number, HistoryItem>();
    const add = (items: HistoryItem[]) => {
        for (const it of items) if (it.id > floor) all.set(it.id, it);
    };
    add(first.items);
    let page = first.items;
    let truncated = false;
    while (cursor !== null && page.length >= CATCH_UP_LIMIT) {
        const lowest = Math.min(...page.map((it) => it.id));
        if (lowest <= floor + 1 || page.some((it) => it.dateMs < oldest)) break;
        if (all.size >= cap) {
            truncated = true;
            break;
        }
        const next = await call(floor, lowest);
        // Посеред проходу межа скінчилась: нічого не обробляємо, повтор — коли влізе весь прохід.
        if (next === "budget") return { kind: "budget", requests, needed: MAX_PAGES };
        requests++;
        if (next.kind === "removed") return { kind: "removed", code: next.code, requests };
        page = next.items.filter((it) => it.id < lowest);
        add(page);
        if (page.length === 0) break;
    }
    let items = [...all.values()].sort((a, b) => a.id - b.id);
    if (items.length > cap) {
        items = items.slice(-cap);
        truncated = true;
    }
    return { kind: "ok", items, truncated, requests };
}

/**
 * Від старших до новіших через feed; старші за 12 год і службові лише посувають курсор. Збій feed — стоп на
 * останньому обробленому. Курсор у базі посувається лише вперед.
 */
async function feedItems(
    repo: Pick<SeekerRepository, "bumpLastSeen">,
    row: SeekerChat,
    cursor: number,
    items: HistoryItem[],
    o: { feed: (m: IncomingChatMessage) => Promise<unknown>; now: () => Date; stopped: () => boolean; event: string; halt?: (result: unknown) => boolean },
): Promise<{ done: number; fed: number; broke: boolean; results: unknown[] }> {
    const oldest = o.now().getTime() - CATCH_UP_MAX_AGE_MS;
    let done = cursor;
    let fed = 0;
    let broke = false;
    const results: unknown[] = [];
    for (const it of items) {
        if (it.id <= cursor) continue;
        if (o.stopped()) {
            broke = true;
            break;
        }
        if (it.message && it.dateMs >= oldest) {
            try {
                const result = await o.feed(it.message);
                // Повідомлення не можна обробити зараз (чат ще не відомий роутеру): стоп, курсор перед ним.
                if (o.halt?.(result)) {
                    broke = true;
                    break;
                }
                results.push(result);
                fed++;
            } catch (err) {
                // Без тексту повідомлення: лише id і причина.
                logger.warn({ event: o.event, chatId: row.id, messageId: it.id, error: err instanceof Error ? err.message : String(err) }, "seeker history message failed");
                broke = true;
                break;
            }
        }
        done = it.id;
    }
    if (done > cursor) await repo.bumpLastSeen(row.tgChatId!, done);
    return { done, fed, broke, results };
}

/** Курсори догону: tgChatId (рядок) → id останнього обробленого повідомлення. */
export type Cursors = Map<string, number>;

export interface CatchUpResult {
    chats: number;
    fed: number;
    /** Чати, які не догнали до кінця (збій конвеєра, FLOOD_WAIT, зупинка, межа запитів): курсор, з якого продовжити. */
    leftover: Cursors;
}

/**
 * Для кожного читаного активного чату (випадковий порядок, пауза 2–6 с між чатами) — messages.GetHistory від курсора
 * (знімок на момент обриву, cursors; без знімка — lastSeenMessageId з бази): сторінками по 100 (fetchSince), щонайбільше
 * 500 і не старші 12 год, від старших до новіших — через звичайний конвеєр (дублі відсікає унікальність chat+message).
 * Курсора немає — чат не доганяємо. Збій конвеєра на повідомленні — курсор чату стоїть на останньому обробленому,
 * чат іде в leftover, переходимо до наступного. gate — спільна з опитуванням межа GetHistory.
 */
export async function catchUpChats(
    repo: Pick<SeekerRepository, "chatsInStates" | "listCities" | "bumpLastSeen">,
    reader: Pick<ReaderPort, "history">,
    opts: {
        feed: (m: IncomingChatMessage) => Promise<unknown>;
        onRemoved: (chat: SeekerChat) => Promise<void>;
        now: () => Date;
        sleep: (ms: number) => Promise<void>;
        stopped: () => boolean;
        pacing: JoinPacing;
        random?: Random;
        cursors?: Cursors;
        gate?: HistoryGate;
        /** Чати, які зараз читає опитування (або догін): той самий чат паралельно не читаємо. */
        locks?: Set<string>;
    },
): Promise<CatchUpResult> {
    const random = opts.random ?? Math.random;
    const cursorOf = (r: SeekerChat): number | null =>
        opts.cursors ? (r.tgChatId === null ? null : opts.cursors.get(String(r.tgChatId)) ?? null) : r.lastSeenMessageId;
    const pausedCities = new Set((await repo.listCities()).filter((c) => !c.active).map((c) => c.city));
    const rows = (await repo.chatsInStates(["JOINED"])).filter((r) => r.active && r.tgChatId !== null && cursorOf(r) !== null && !pausedCities.has(r.city));
    // Випадковий порядок (Фішер–Єйтс).
    for (let i = rows.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [rows[i], rows[j]] = [rows[j]!, rows[i]!];
    }
    const leftover: Cursors = new Map();
    let chats = 0;
    let fed = 0;
    let halt = false;
    for (const [i, row] of rows.entries()) {
        const key = String(row.tgChatId);
        const cursor = cursorOf(row)!;
        if (halt) {
            leftover.set(key, cursor);
            continue;
        }
        if (i > 0) await opts.sleep(Math.round(CATCH_UP_PAUSE_MIN_MS + random() * (CATCH_UP_PAUSE_MAX_MS - CATCH_UP_PAUSE_MIN_MS)));
        const floodUntil = await opts.pacing.floodUntil();
        if (opts.stopped() || (floodUntil !== null && opts.now().getTime() < floodUntil)) {
            halt = true;
            leftover.set(key, cursor);
            continue;
        }
        if (opts.locks?.has(key)) {
            // Чат саме опитується — доженемо наступним догоном.
            leftover.set(key, cursor);
            continue;
        }
        opts.locks?.add(key);
        try {
            const r = await catchUpOne(repo, reader, row, cursor, opts);
            if (r.halt) halt = true;
            if (r.leftover !== null) leftover.set(key, r.leftover);
            if (r.read) chats++;
            fed += r.fed;
            if (r.overBudget) logger.warn({ event: "seeker.catch_up.over_budget", chats: rows.length - i }, "seeker catch-up hit the hourly history budget");
        } finally {
            opts.locks?.delete(key);
        }
    }
    logger.info({ event: "seeker.catch_up.done", chats, fed, leftover: leftover.size }, "seeker catch-up done");
    return { chats, fed, leftover };
}

async function catchUpOne(
    repo: Pick<SeekerRepository, "bumpLastSeen">,
    reader: Pick<ReaderPort, "history">,
    row: SeekerChat,
    cursor: number,
    opts: { feed: (m: IncomingChatMessage) => Promise<unknown>; onRemoved: (chat: SeekerChat) => Promise<void>; now: () => Date; stopped: () => boolean; pacing: JoinPacing; gate?: HistoryGate },
): Promise<{ halt: boolean; leftover: number | null; read: boolean; fed: number; overBudget: boolean }> {
    const out = { halt: false, leftover: null as number | null, read: false, fed: 0, overBudget: false };
    {
        let res: FetchResult;
        try {
            res = await fetchSince(reader, row.tgChatId!, cursor, { now: opts.now, ...(opts.gate ? { gate: opts.gate } : {}) });
        } catch (err) {
            if (err instanceof ReaderFatalError) throw err;
            out.leftover = cursor;
            if (err instanceof ReaderFloodWait) {
                await opts.pacing.setFloodUntil(floodEnd(opts.now, err));
                logger.warn({ event: "seeker.flood_wait", seconds: err.seconds, op: "history" }, "seeker flood wait");
                out.halt = true;
                return out;
            }
            logger.warn({ event: "seeker.catch_up.failed", chatId: row.id, error: err instanceof Error ? err.message : String(err) }, "seeker catch-up failed for a chat");
            return out;
        }
        if (res.kind === "budget") {
            // Межа запитів вичерпана: решту доженемо наступного разу.
            out.halt = true;
            out.overBudget = true;
            out.leftover = cursor;
            return out;
        }
        out.read = true;
        if (res.kind === "removed") {
            await opts.onRemoved(row);
            return out;
        }
        if (res.truncated) logger.warn({ event: "seeker.poll.truncated", source: "catch_up", chatId: row.id, cap: CHAT_READ_CAP, newest: res.items.at(-1)?.id ?? null }, "seeker history truncated at the per-run cap");
        const r = await feedItems(repo, row, cursor, res.items, { feed: opts.feed, now: opts.now, stopped: opts.stopped, event: "seeker.catch_up.feed_failed" });
        out.fed = r.fed;
        if (r.broke) out.leftover = r.done;
    }
    return out;
}

/** Чати для опитування: JOINED, увімкнені, з tgChatId, місто не на паузі. */
export async function pollableChats(repo: Pick<SeekerRepository, "chatsInStates" | "listCities">): Promise<SeekerChat[]> {
    const paused = new Set((await repo.listCities()).filter((c) => !c.active).map((c) => c.city));
    return (await repo.chatsInStates(["JOINED"])).filter((row) => row.active && row.tgChatId !== null && !paused.has(row.city));
}

export const DELIVERED_TTL_MS = 13 * 60 * 60_000;
export const DELIVERED_MAX_PER_CHAT = 1000;

/**
 * Id повідомлень, які вже прийшли живим потоком (чи догоном), по чатах: опитування їх не обробляє вдруге і не рахує
 * пропущеними. На чат — не більше 1000 і не старші 13 год.
 */
export function createDeliveredIds(o: { ttlMs?: number; maxPerChat?: number } = {}) {
    const ttl = o.ttlMs ?? DELIVERED_TTL_MS;
    const max = o.maxPerChat ?? DELIVERED_MAX_PER_CHAT;
    const byChat = new Map<string, Map<number, number>>();
    return {
        mark(key: string, id: number, atMs: number): void {
            let ids = byChat.get(key);
            if (!ids) {
                ids = new Map();
                byChat.set(key, ids);
            }
            ids.delete(id);
            ids.set(id, atMs);
            // Map зберігає порядок вставки: найстаріші — першими.
            for (const [old, at] of ids) {
                if (ids.size <= max && at > atMs - ttl) break;
                ids.delete(old);
            }
        },
        has(key: string, id: number, nowMs: number): boolean {
            const at = byChat.get(key)?.get(id);
            return at !== undefined && at > nowMs - ttl;
        },
        size: (key: string) => byChat.get(key)?.size ?? 0,
    };
}

/**
 * Курсори опитування: до якого id історію прочитано GetHistory без пропусків. Окремо від lastSeen (його посувають
 * живі повідомлення): живе 110 не ховає пропущені 101–109. null — чат ще нічого не дав (одна найновіша сторінка).
 */
export function createPollCursors() {
    const cursors = new Map<string, number | null>();
    return {
        /** Старт сесії: з бази, якщо курсора ще немає. */
        seed(key: string, fromDb: number | null): void {
            if (!cursors.has(key)) cursors.set(key, fromDb);
        },
        /** Перед першим живим повідомленням чату (напр. щойно вступили посеред сесії): значення до того, як живі його посунули. */
        beforeLive(key: string, previous: number | null): void {
            if (!cursors.has(key)) cursors.set(key, previous);
        },
        /** Курсор для опитування; чату ще немає — з бази. */
        cursorFor(key: string, fromDb: number | null): number | null {
            return cursors.has(key) ? cursors.get(key)! : fromDb;
        },
        /** Після повного проходу — лише вперед. */
        advance(key: string, to: number | null): void {
            if (to === null) return;
            const cur = cursors.get(key);
            if (cur === undefined || cur === null || to > cur) cursors.set(key, to);
        },
    };
}

export type PollOutcome =
    /** cursor — до якого id історію прочитано без пропусків (курсор опитування). */
    | { kind: "ok"; fetched: number; missed: number; requests: number; truncated: boolean; cursor: number | null }
    | { kind: "removed" }
    | { kind: "flood"; until: number }
    | { kind: "budget"; needed: number }
    /** Чат саме читає догін. */
    | { kind: "busy" }
    | { kind: "failed" };

/**
 * Що опитування зробило з повідомленням: missed — живий потік його не приносив (оброблено); seen — уже приходило
 * (не обробляємо вдруге); unknown — чат ще не відомий роутеру: стоп, курсор перед цим повідомленням.
 */
export type PollFeedResult = "missed" | "seen" | "unknown";

/**
 * Опитування одного чату тим самим шляхом, що й догін: fetchSince від курсора опитування (cursor; без нього —
 * lastSeenMessageId), feed від старших до новіших. FLOOD_WAIT — спільний із вступами (Redis). Курсор у базі — лише вперед.
 */
export async function pollChat(
    repo: Pick<SeekerRepository, "bumpLastSeen">,
    reader: Pick<ReaderPort, "history">,
    row: SeekerChat,
    opts: {
        feed: (m: IncomingChatMessage) => Promise<PollFeedResult>;
        onRemoved: (chat: SeekerChat) => Promise<void>;
        now: () => Date;
        stopped: () => boolean;
        pacing: JoinPacing;
        gate: HistoryGate;
        cursor?: number | null;
        locks?: Set<string>;
    },
): Promise<PollOutcome> {
    const key = String(row.tgChatId);
    if (opts.locks?.has(key)) return { kind: "busy" };
    opts.locks?.add(key);
    try {
        return await pollLocked(repo, reader, row, opts);
    } finally {
        opts.locks?.delete(key);
    }
}

async function pollLocked(
    repo: Pick<SeekerRepository, "bumpLastSeen">,
    reader: Pick<ReaderPort, "history">,
    row: SeekerChat,
    opts: Parameters<typeof pollChat>[3],
): Promise<PollOutcome> {
    const cursor = opts.cursor !== undefined ? opts.cursor : row.lastSeenMessageId;
    let res: FetchResult;
    try {
        res = await fetchSince(reader, row.tgChatId!, cursor, { now: opts.now, gate: opts.gate });
    } catch (err) {
        if (err instanceof ReaderFatalError) throw err;
        if (err instanceof ReaderFloodWait) {
            const until = floodEnd(opts.now, err);
            await opts.pacing.setFloodUntil(until);
            logger.warn({ event: "seeker.flood_wait", seconds: err.seconds, op: "poll" }, "seeker flood wait");
            return { kind: "flood", until };
        }
        logger.warn({ event: "seeker.poll.failed", chatId: row.id, error: err instanceof Error ? err.message : String(err) }, "seeker poll failed for a chat");
        return { kind: "failed" };
    }
    if (res.kind === "budget") return { kind: "budget", needed: res.needed };
    if (res.kind === "removed") {
        await opts.onRemoved(row);
        return { kind: "removed" };
    }
    if (res.truncated) logger.warn({ event: "seeker.poll.truncated", source: "poll", chatId: row.id, cap: CHAT_READ_CAP, newest: res.items.at(-1)?.id ?? null }, "seeker history truncated at the per-run cap");
    const r = await feedItems(repo, row, cursor ?? 0, res.items, {
        feed: opts.feed, now: opts.now, stopped: opts.stopped, event: "seeker.poll.feed_failed", halt: (x) => x === "unknown",
    });
    const missed = r.results.filter((x) => x === "missed").length;
    return { kind: "ok", fetched: r.fed, missed, requests: res.requests, truncated: res.truncated, cursor: r.done > (cursor ?? 0) ? r.done : cursor };
}

/** Найменший курсор із двох знімків: догін починається з найранішого пропущеного. */
export function mergeCursors(into: Cursors | null, add: Cursors): Cursors {
    const out = new Map(into ?? []);
    for (const [k, v] of add) out.set(k, Math.min(out.get(k) ?? Infinity, v));
    return out;
}

export const CATCH_UP_MIN_GAP_MS = 2 * 60_000;
export const CATCH_UP_MAX_GAP_MS = 15 * 60_000;
/** Обрив коротший за це догону не запускає (знімок лишається до наступного). */
export const SHORT_DISCONNECT_MS = 30_000;

/**
 * Коли доганяти. Знімок курсорів — на старті сесії і в мить обриву (живі повідомлення його не посувають).
 * Один догін за раз; запит під час догону чи в межах паузи — один «хвостовий» догін потім. Пауза між догонами
 * 2 хв, при частих обривах удвічі довша, до 15 хв; після тиші — знову 2 хв. Недогнане (leftover) повертається в знімок.
 */
export function createCatchUpScheduler(o: {
    run: (from: Cursors) => Promise<Cursors>;
    now: () => number;
    schedule: (fn: () => void, ms: number) => void;
}) {
    let from: Cursors | null = null;
    let running = false;
    let trailing = false;
    let timer = false;
    let lastRun = -Infinity;
    let gap = CATCH_UP_MIN_GAP_MS;
    let disconnectedAt: number | null = null;

    function start(): void {
        const snap = from!;
        from = null;
        running = true;
        lastRun = o.now();
        o.run(snap)
            .then((left) => {
                if (left.size) from = mergeCursors(from, left);
            })
            .catch((err) => {
                // Невідомий збій — повертаємо знімок цілком, наступний догін продовжить.
                from = mergeCursors(from, snap);
                logger.warn({ event: "seeker.catch_up.crashed", error: err instanceof Error ? err.message : String(err) }, "seeker catch-up crashed");
            })
            .finally(() => {
                running = false;
                if (trailing) {
                    trailing = false;
                    request();
                }
            });
    }

    function request(): void {
        if (!from || from.size === 0) return;
        if (running) {
            trailing = true;
            return;
        }
        const now = o.now();
        if (now - lastRun >= CATCH_UP_MAX_GAP_MS) gap = CATCH_UP_MIN_GAP_MS; // тиша — пауза знову коротка
        const wait = lastRun + gap - now;
        if (wait > 0) {
            // Часті обриви: наступна пауза довша.
            gap = Math.min(gap * 2, CATCH_UP_MAX_GAP_MS);
            trailing = true;
            if (!timer) {
                timer = true;
                o.schedule(() => {
                    timer = false;
                    if (trailing && !running) {
                        trailing = false;
                        request();
                    }
                }, lastRun + gap - now);
            }
            return;
        }
        start();
    }

    return {
        /** Нова сесія читача: курсори з бази. */
        begin(cursors: Cursors): void {
            from = mergeCursors(from, cursors);
            request();
        },
        disconnected(cursors: Cursors): void {
            if (disconnectedAt === null) disconnectedAt = o.now();
            from = mergeCursors(from, cursors);
        },
        connected(): void {
            const since = disconnectedAt;
            disconnectedAt = null;
            if (since === null || o.now() - since < SHORT_DISCONNECT_MS) return;
            request();
        },
        state: () => ({ running, trailing, gap, pending: from }),
    };
}
