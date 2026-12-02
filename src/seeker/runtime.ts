import { createHash } from "node:crypto";
import type { SeekerChat } from "@prisma/client";
import logger from "../core/logger.js";
import { parseChatLink } from "./links.js";
import type { IncomingChatMessage } from "./pipeline.js";
import { DUPLICATE_CHAT_DETAIL, ReaderFatalError, ReaderFloodWait, ReaderRestricted } from "./reader.js";
import type { ChatInfo, InspectResult, JoinResult, ReaderPort } from "./reader.js";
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
     * вигнали (JOINED + «Back in …»). UpdateChannel / «видалено акаунт» — перевірка членства запитом-читанням:
     * читаний чат без членства → FAILED «Removed…» і повідомлення з кнопкою.
     */
    onChatSeen(tgChatId: bigint, source: "message" | "update"): Promise<void>;
    /** Раз на прохід: щонайбільше одна перевірка членства читаного чату раз на випадкові 4–9 хв. */
    periodicCheck(): Promise<void>;
    /** Вигнали з чату (перевірка, догін): FAILED і два нових повідомлення. */
    removed(chat: SeekerChat): Promise<void>;
}

type RouterRepo = ChatRepo & Pick<SeekerRepository, "chatsInStates" | "markRemoved" | "restoreRemoved">;

/**
 * Фільтр у пам'яті: повідомлення з чужих діалогів відсіюються без запиту до бази.
 * Перевірки (запрошення, членство) — лише читання: раз на випадкові 4–9 хв на рядок і раз на хвилину загалом
 * (спільно з перевірками перед вступом); FLOOD_WAIT — спільний із вступами (Redis).
 */
export function createChatRouter(
    repo: RouterRepo,
    reader: Pick<ReaderPort, "checkInvite" | "checkMembership" | "memberState">,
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
        await safeEdit(opts.edit, chat.id, SEEKER_CHAT_TEXTS.joined);
        await safeSend(opts.send, chat.id, `Approved: ${chatNoticeLabel(chat, info.title)} — reading from now on`);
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

    /** Акаунт повернувся в чат, звідки його вигнали: JOINED і «Back in …» тому, хто додав, і в групу. */
    async function markBack(chat: SeekerChat, info: ChatInfo): Promise<void> {
        gone.delete(String(info.tgChatId));
        const patch = infoPatch(info);
        if (!(await repo.restoreRemoved(chat.id, REMOVED_DETAIL, patch))) return;
        track({ ...chat, state: "JOINED", title: info.title ?? chat.title });
        const label = chatNoticeLabel(chat, info.title);
        await safeSend(opts.send, chat.id, radarNotices.back(label));
        await safeGroup(opts.notifyGroup, radarNotices.back(label));
        logger.info({ event: "seeker.chat.back", chatId: chat.id, via: "message" }, "seeker back in a chat");
    }

    async function removed(chat: SeekerChat): Promise<void> {
        untrack(chat.tgChatId);
        if (!(await repo.markRemoved(chat.id, REMOVED_DETAIL))) return;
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
    async function guardedCheck<T>(chatId: string, op: string, check: () => Promise<T>): Promise<{ ran: false } | { ran: true; value: T | null }> {
        const nowMs = opts.now().getTime();
        const floodUntil = await opts.pacing.floodUntil();
        if (floodUntil !== null && nowMs < floodUntil) return { ran: false };
        if (!opts.limiter.take(nowMs)) return { ran: false };
        nextCheck.set(chatId, nowMs + randomCheckGapMs(random));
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
    const value = <T,>(r: { ran: false } | { ran: true; value: T | null }): T | null => (r.ran ? r.value : null);

    const due = (chatId: string, nowMs: number) => nowMs >= (nextCheck.get(chatId) ?? -Infinity);

    return {
        async refresh() {
            const rows = await repo.chatsInStates(["JOINED", "AWAITING_APPROVAL", "FAILED"]);
            const nowMs = opts.now().getTime();
            const nextJoined = new Map<string, string | null>();
            const nextReading = new Map<string, SeekerChat>();
            const nextAwaiting = new Map<string, SeekerChat>();
            const nextGone = new Map<string, SeekerChat>();
            const nextInvites: { chat: SeekerChat; hash: string }[] = [];
            for (const row of rows) {
                if (row.state === "FAILED") {
                    if (isRemovedFailure(row) && row.tgChatId !== null) nextGone.set(String(row.tgChatId), row);
                    continue;
                }
                if (row.state === "JOINED") {
                    if (row.tgChatId !== null) {
                        nextReading.set(String(row.tgChatId), row);
                        if (row.active) nextJoined.set(String(row.tgChatId), row.title);
                    }
                    continue;
                }
                // updatedAt — момент переходу в AWAITING_APPROVAL (пізніші правки лише подовжують очікування).
                if (nowMs - row.updatedAt.getTime() > APPROVAL_WAIT_MS) {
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

        async onChatSeen(tgChatId, source) {
            const key = String(tgChatId);
            const nowMs = opts.now().getTime();
            const read = reading.get(key);
            if (read) {
                // Повідомлення — доказ членства. UpdateChannel буває і на зміну назви — перевіряємо, з межами частоти.
                if (source === "message" || !due(read.id, nowMs)) return;
                const st = value(await guardedCheck(read.id, "member_state", () => reader.memberState(tgChatId)));
                if (st?.state === "removed" && reading.has(key)) await removed(read);
                return;
            }
            const lost = gone.get(key);
            if (lost) {
                if (source === "message") {
                    await markBack(lost, { tgChatId });
                    return;
                }
                if (!due(lost.id, nowMs)) return;
                const st = value(await guardedCheck(lost.id, "member_state", () => reader.memberState(tgChatId)));
                if (st?.state === "member" && gone.has(key)) await markBack(lost, st.info);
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
                if (!due(known.id, nowMs)) return;
                const info = value(await guardedCheck(known.id, "check_membership", () => reader.checkMembership(tgChatId)));
                if (info && awaiting.has(key)) await markJoined(known, info);
                return;
            }
            if (source !== "update" || invites.length === 0) return;
            // Один рядок за раз: той, який найдовше не перевіряли.
            const next = invites
                .filter((i) => due(i.chat.id, nowMs))
                .sort((a, b) => (nextCheck.get(a.chat.id) ?? -Infinity) - (nextCheck.get(b.chat.id) ?? -Infinity))[0];
            if (!next) return;
            const info = value(await guardedCheck(next.chat.id, "check_invite", () => reader.checkInvite(next.hash)));
            if (info) await markJoined(next.chat, info);
        },

        async periodicCheck() {
            const nowMs = opts.now().getTime();
            if (nextPeriodicAt === null) nextPeriodicAt = nowMs + randomCheckGapMs(random);
            if (nowMs < nextPeriodicAt || reading.size === 0) return;
            const chat = [...reading.values()].sort((a, b) => (lastPeriodic.get(a.id) ?? -Infinity) - (lastPeriodic.get(b.id) ?? -Infinity))[0]!;
            const r = await guardedCheck(chat.id, "member_state", () => reader.memberState(chat.tgChatId!));
            if (!r.ran) return; // межа чи FLOOD_WAIT — спробуємо наступного проходу
            lastPeriodic.set(chat.id, nowMs);
            nextPeriodicAt = nowMs + randomCheckGapMs(random);
            const st = r.value;
            if (st?.state === "removed" && chat.tgChatId !== null && reading.has(String(chat.tgChatId))) await removed(chat);
        },
    };
}

// ---------- догін пропущеного після перепідключення ----------

export const CATCH_UP_LIMIT = 100;
export const CATCH_UP_MAX_AGE_MS = 12 * 60 * 60_000;
export const CATCH_UP_PAUSE_MIN_MS = 2_000;
export const CATCH_UP_PAUSE_MAX_MS = 6_000;

/**
 * Для кожного читаного активного чату (випадковий порядок, пауза 2–6 с між чатами) — messages.GetHistory від курсора
 * lastSeenMessageId: щонайбільше 100 повідомлень і не старші 12 год, від старших до новіших — через звичайний конвеєр
 * (дублі відсікає унікальність chat+message). Курсора немає — чат не доганяємо (читаємо з цього моменту).
 */
export async function catchUpChats(
    repo: Pick<SeekerRepository, "chatsInStates" | "listCities" | "bumpLastSeen">,
    reader: Pick<ReaderPort, "history">,
    opts: {
        feed: (m: IncomingChatMessage) => Promise<void>;
        onRemoved: (chat: SeekerChat) => Promise<void>;
        now: () => Date;
        sleep: (ms: number) => Promise<void>;
        stopped: () => boolean;
        pacing: JoinPacing;
        random?: Random;
    },
): Promise<{ chats: number; fed: number }> {
    const random = opts.random ?? Math.random;
    const pausedCities = new Set((await repo.listCities()).filter((c) => !c.active).map((c) => c.city));
    const rows = (await repo.chatsInStates(["JOINED"])).filter(
        (r) => r.active && r.tgChatId !== null && r.lastSeenMessageId !== null && !pausedCities.has(r.city),
    );
    // Випадковий порядок (Фішер–Єйтс).
    for (let i = rows.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [rows[i], rows[j]] = [rows[j]!, rows[i]!];
    }
    let chats = 0;
    let fed = 0;
    for (const [i, row] of rows.entries()) {
        if (i > 0) await opts.sleep(Math.round(CATCH_UP_PAUSE_MIN_MS + random() * (CATCH_UP_PAUSE_MAX_MS - CATCH_UP_PAUSE_MIN_MS)));
        if (opts.stopped()) break;
        const floodUntil = await opts.pacing.floodUntil();
        if (floodUntil !== null && opts.now().getTime() < floodUntil) break;
        let res: Awaited<ReturnType<ReaderPort["history"]>>;
        try {
            res = await reader.history(row.tgChatId!, row.lastSeenMessageId!, CATCH_UP_LIMIT);
        } catch (err) {
            if (err instanceof ReaderFloodWait) {
                await opts.pacing.setFloodUntil(floodEnd(opts.now, err));
                logger.warn({ event: "seeker.flood_wait", seconds: err.seconds, op: "history" }, "seeker flood wait");
                break;
            }
            if (err instanceof ReaderFatalError) throw err;
            logger.warn({ event: "seeker.catch_up.failed", chatId: row.id, error: err instanceof Error ? err.message : String(err) }, "seeker catch-up failed for a chat");
            continue;
        }
        chats++;
        if (res.kind === "removed") {
            await opts.onRemoved(row);
            continue;
        }
        const oldest = opts.now().getTime() - CATCH_UP_MAX_AGE_MS;
        const items = res.items.filter((it) => it.id > row.lastSeenMessageId! && it.dateMs >= oldest).sort((a, b) => a.id - b.id);
        for (const it of items) {
            if (opts.stopped()) break;
            if (!it.message) continue;
            await opts.feed(it.message);
            fed++;
        }
        const maxId = res.items.reduce((m, it) => Math.max(m, it.id), 0);
        if (maxId > row.lastSeenMessageId! && !opts.stopped()) await repo.bumpLastSeen(row.tgChatId!, maxId);
    }
    logger.info({ event: "seeker.catch_up.done", chats, fed }, "seeker catch-up done");
    return { chats, fed };
}
