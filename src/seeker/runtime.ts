import { createHash } from "node:crypto";
import type { SeekerChat } from "@prisma/client";
import logger from "../core/logger.js";
import { parseChatLink } from "./links.js";
import type { IncomingChatMessage } from "./pipeline.js";
import { DUPLICATE_CHAT_DETAIL, ReaderFatalError, ReaderFloodWait } from "./reader.js";
import type { ChatInfo, JoinResult, ReaderPort } from "./reader.js";
import type { ChatStatePatch, SeekerRepository } from "./repository.js";
import { SEEKER_CHAT_TEXTS, queuedDetail, queuedText, queuedUntil } from "./views.js";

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
}

const JOINS_KEY = "seeker:joins";
const FLOOD_KEY = "seeker:flood-until";

/** Спроби вступу й FLOOD_WAIT у Redis: перезапуск процесу їх не скидає. */
export function createJoinPacing(redis: SeekerRedis): JoinPacing {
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
        async floodUntil() {
            const raw = await redis.get(FLOOD_KEY);
            const n = raw === null ? NaN : Number(raw);
            return Number.isFinite(n) ? n : null;
        },
        async setFloodUntil(atMs) {
            await redis.set(FLOOD_KEY, String(atMs));
        },
    };
}

// ---------- черга вступів і виходів ----------

export const MIN_JOIN_GAP_MS = 60_000;

type ChatRepo = Pick<SeekerRepository, "chatByTgId" | "setChatState">;
type ActionsRepo = ChatRepo & Pick<SeekerRepository, "pendingChatActions" | "setQueuedDetail">;
type Edit = (chatId: string, text: string) => Promise<void>;

/** Кінець очікування — від моменту відповіді Telegram (а не початку проходу) плюс запас. */
function floodEnd(now: () => Date, err: ReaderFloodWait): number {
    return now().getTime() + err.seconds * 1000 + FLOOD_MARGIN_MS;
}

/** Новим повідомленням: старе «Joining…» зазвичай далеко вгорі. Збій лише в журнал, стан уже записано. */
async function safeSend(send: Edit | undefined, chatId: string, text: string): Promise<void> {
    if (!send) return;
    try {
        await send(chatId, text);
    } catch (err) {
        logger.warn({ event: "seeker.chat.send_failed", chatId, error: err instanceof Error ? err.message : String(err) }, "seeker chat notice failed");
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

async function recordJoinResult(repo: ChatRepo, chat: SeekerChat, result: JoinResult, edit: Edit): Promise<void> {
    let r = result;
    if (r.state !== "FAILED" && r.tgChatId !== undefined && (await claimTgChatId(repo, r.tgChatId, chat.id))) {
        r = { state: "FAILED", detail: DUPLICATE_CHAT_DETAIL };
    }
    if (r.state === "FAILED") {
        const reason = r.detail ?? "unknown reason";
        await repo.setChatState(chat.id, "FAILED", { stateDetail: reason });
        await safeEdit(edit, chat.id, SEEKER_CHAT_TEXTS.failed(reason));
        return;
    }
    await repo.setChatState(chat.id, r.state, infoPatch(r));
    await safeEdit(edit, chat.id, r.state === "JOINED" ? SEEKER_CHAT_TEXTS.joined : SEEKER_CHAT_TEXTS.awaiting);
    logger.info({ event: "seeker.chat.join_result", chatId: chat.id, state: r.state }, "seeker join result");
}

/**
 * Один прохід (раз на 5 с): щонайбільше один вихід і один вступ.
 * Вступ — не частіше раз на хвилину і не більше maxJoinsPerDay за ковзну добу; після FLOOD_WAIT — нічого до його кінця.
 * AWAITING_APPROVAL не чіпаємо: схвалення помічає createChatRouter.
 */
/** Estimate changes smaller than this do not re-edit the message. */
const QUEUE_REEDIT_MS = 10 * 60_000;

/**
 * When each queued join (in queue order) can first be attempted: not before FLOOD_WAIT ends, the 60 s gap,
 * and a free slot in the rolling 24 h window (the N-th queued row takes the N-th freed slot).
 */
export function estimateJoinTimes(count: number, recent: number[], floodUntil: number | null, nowMs: number, max: number): number[] {
    const times = [...recent].sort((a, b) => a - b);
    const out: number[] = [];
    for (let i = 0; i < count; i++) {
        let t = Math.max(nowMs, floodUntil ?? 0, times.length ? times[times.length - 1]! + MIN_JOIN_GAP_MS : 0);
        for (;;) {
            const window = times.filter((s) => s > t - DAY_MS);
            if (window.length < max) break;
            t = window[window.length - max]! + DAY_MS;
        }
        out.push(t);
        times.push(t);
    }
    return out;
}

/** Tells each queued person once (and again only if the estimate moves a lot) why the join is waiting. */
async function announceQueue(
    repo: ActionsRepo,
    pending: SeekerChat[],
    recent: number[],
    floodUntil: number | null,
    opts: { maxJoinsPerDay: number; now: () => Date; edit: Edit },
): Promise<void> {
    const nowMs = opts.now().getTime();
    const rows = pending.filter((c) => c.state === "PENDING_JOIN");
    const estimates = estimateJoinTimes(rows.length, recent, floodUntil, nowMs, opts.maxJoinsPerDay);
    for (const [i, row] of rows.entries()) {
        const until = estimates[i]!;
        const known = queuedUntil(row.stateDetail);
        if (known !== null && Math.abs(until - known) < QUEUE_REEDIT_MS) continue;
        const flooded = floodUntil !== null && floodUntil > nowMs && recent.length < opts.maxJoinsPerDay;
        // The recruiter may have deleted the chat since the list was read: then nothing is written or edited.
        if (!(await repo.setQueuedDetail(row.id, queuedDetail(until)))) continue;
        await safeEdit(opts.edit, row.id, flooded ? queuedText.flood(until, nowMs) : queuedText.limit(opts.maxJoinsPerDay, until, nowMs));
    }
}

export async function processChatActions(
    repo: ActionsRepo,
    reader: ReaderPort,
    opts: { maxJoinsPerDay: number; now: () => Date; edit: Edit; pacing: JoinPacing },
): Promise<void> {
    const nowMs = opts.now().getTime();
    const floodUntil = await opts.pacing.floodUntil();
    if (floodUntil !== null && nowMs < floodUntil) {
        const waiting = await repo.pendingChatActions();
        await announceQueue(repo, waiting, await opts.pacing.joinsSince(nowMs - DAY_MS), floodUntil, opts);
        return;
    }

    const pending = await repo.pendingChatActions();

    const leaving = pending.find((c) => c.state === "PENDING_LEAVE");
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

    const joining = pending.find((c) => c.state === "PENDING_JOIN");
    if (!joining) return;

    const link = parseChatLink(joining.inviteLink);
    if (link.kind === "invalid") {
        await recordJoinResult(repo, joining, { state: "FAILED", detail: link.reasonUk }, opts.edit);
        return;
    }

    const recent = await opts.pacing.joinsSince(nowMs - DAY_MS);
    if (recent.length >= opts.maxJoinsPerDay) {
        await announceQueue(repo, pending, recent, floodUntil, opts);
        return;
    }
    if (recent.length && nowMs - Math.max(...recent) < MIN_JOIN_GAP_MS) return;

    // Рахуємо кожну спробу, навіть невдалу: для Telegram це все одно запит на вступ.
    await opts.pacing.recordJoin(nowMs);
    let result: JoinResult;
    try {
        result = await reader.join(link, (tgChatId) => takenByOther(repo, tgChatId, joining.id));
    } catch (err) {
        if (err instanceof ReaderFloodWait) {
            await opts.pacing.setFloodUntil(floodEnd(opts.now, err));
            logger.warn({ event: "seeker.flood_wait", seconds: err.seconds, op: "join" }, "seeker flood wait");
            return;
        }
        if (err instanceof ReaderFatalError) throw err;
        // Збій зв'язку тощо: рядок лишається в черзі, наступна спроба — не раніше ніж за хвилину.
        logger.warn({ event: "seeker.chat.join_error", chatId: joining.id, error: err instanceof Error ? err.message : String(err) }, "seeker join error");
        return;
    }
    await recordJoinResult(repo, joining, result, opts.edit);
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

const INVITE_CHECK_GAP_MS = 5 * 60_000;
/** Не більше одного CheckChatInvite на хвилину на всі рядки разом. */
const INVITE_CHECK_GLOBAL_GAP_MS = 60_000;
/** Заявку, яку адмін не схвалив за 14 днів, більше не чекаємо. */
export const APPROVAL_WAIT_MS = 14 * DAY_MS;

export interface ChatRouter {
    /** Перечитати з бази, які чати читаємо і на які чекаємо схвалення; прострочені заявки → FAILED. */
    refresh(): Promise<void>;
    /** null — чат не наш (або на паузі): у конвеєр не йде. Назва чату — з бази, як у знахідках. */
    accept(m: IncomingChatMessage): IncomingChatMessage | null;
    /** Помітили чат: повідомлення з чату, якого чекали, — JOINED; UpdateChannel — лише після перевірки членства. */
    onChatSeen(tgChatId: bigint, source: "message" | "update"): Promise<void>;
}

/**
 * Фільтр у пам'яті: повідомлення з чужих діалогів відсіюються без запиту до бази.
 * Схвалення заявки: повідомлення з відомого чату — доказ; на UpdateChannel перевіряємо членство (channels.GetChannels)
 * або, якщо чат відомий лише за запрошенням, запрошення (обидва лише читання): не частіше раз на 5 хв на рядок
 * і раз на хвилину загалом; FLOOD_WAIT — спільний із вступами (Redis).
 */
export function createChatRouter(
    repo: ChatRepo & Pick<SeekerRepository, "chatsInStates">,
    reader: Pick<ReaderPort, "checkInvite" | "checkMembership">,
    opts: { now: () => Date; edit: Edit; send?: Edit; pacing: JoinPacing },
): ChatRouter {
    let joined = new Map<string, string | null>();
    let awaiting = new Map<string, SeekerChat>();
    let invites: { chat: SeekerChat; hash: string }[] = [];
    const lastCheck = new Map<string, number>();
    let lastGlobalCheck = -Infinity;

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
        if (chat.active) joined.set(String(info.tgChatId), info.title ?? chat.title);
        await safeEdit(opts.edit, chat.id, SEEKER_CHAT_TEXTS.joined);
        await safeSend(opts.send, chat.id, `Approved: ${chatNoticeLabel(chat, info.title)} — reading from now on`);
        logger.info({ event: "seeker.chat.approved", chatId: chat.id }, "seeker join approved");
    }

    /**
     * Запит-перевірка (запрошення чи членство) з межами: раз на хвилину загалом, раз на 5 хв на рядок,
     * не під час FLOOD_WAIT (спільний із вступами). null — перевірки не було або вона нічого не дала.
     */
    async function limitedCheck(chat: SeekerChat, op: string, check: () => Promise<ChatInfo | null>): Promise<ChatInfo | null> {
        const nowMs = opts.now().getTime();
        if (nowMs - lastGlobalCheck < INVITE_CHECK_GLOBAL_GAP_MS) return null;
        if (nowMs - (lastCheck.get(chat.id) ?? -Infinity) < INVITE_CHECK_GAP_MS) return null;
        const floodUntil = await opts.pacing.floodUntil();
        if (floodUntil !== null && nowMs < floodUntil) return null;
        lastGlobalCheck = nowMs;
        lastCheck.set(chat.id, nowMs);
        try {
            return await check();
        } catch (err) {
            if (err instanceof ReaderFloodWait) {
                await opts.pacing.setFloodUntil(floodEnd(opts.now, err));
                logger.warn({ event: "seeker.flood_wait", seconds: err.seconds, op }, "seeker flood wait");
                return null;
            }
            if (err instanceof ReaderFatalError) throw err;
            logger.warn({ event: `seeker.chat.${op}_failed`, chatId: chat.id, error: err instanceof Error ? err.message : String(err) }, "seeker chat check failed");
            return null;
        }
    }

    return {
        async refresh() {
            const rows = await repo.chatsInStates(["JOINED", "AWAITING_APPROVAL"]);
            const nowMs = opts.now().getTime();
            const nextJoined = new Map<string, string | null>();
            const nextAwaiting = new Map<string, SeekerChat>();
            const nextInvites: { chat: SeekerChat; hash: string }[] = [];
            for (const row of rows) {
                if (row.state === "JOINED") {
                    if (row.active && row.tgChatId !== null) nextJoined.set(String(row.tgChatId), row.title);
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
            awaiting = nextAwaiting;
            invites = nextInvites;
        },

        accept(m) {
            const key = String(m.tgChatId);
            if (!joined.has(key)) return null;
            const title = joined.get(key);
            return title ? { ...m, chatTitle: title } : m;
        },

        async onChatSeen(tgChatId, source) {
            const key = String(tgChatId);
            if (joined.has(key)) return;
            const known = awaiting.get(key);
            if (known) {
                // Повідомлення з чату — доказ членства. UpdateChannel буває й на відхилену заявку чи зміну назви:
                // тоді перевіряємо членство запитом (лише читання), з тими самими межами частоти.
                if (source === "message") {
                    await markJoined(known, { tgChatId });
                    return;
                }
                const info = await limitedCheck(known, "check_membership", () => reader.checkMembership(tgChatId));
                if (info && awaiting.has(key)) await markJoined(known, info);
                return;
            }
            if (source !== "update" || invites.length === 0) return;
            const nowMs = opts.now().getTime();
            // Один рядок за раз: той, який найдовше не перевіряли.
            const due = invites
                .filter((i) => nowMs - (lastCheck.get(i.chat.id) ?? -Infinity) >= INVITE_CHECK_GAP_MS)
                .sort((a, b) => (lastCheck.get(a.chat.id) ?? -Infinity) - (lastCheck.get(b.chat.id) ?? -Infinity))[0];
            if (!due) return;
            const info = await limitedCheck(due.chat, "check_invite", () => reader.checkInvite(due.hash));
            if (info) await markJoined(due.chat, info);
        },
    };
}
