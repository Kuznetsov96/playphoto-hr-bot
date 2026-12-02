import { createHash } from "node:crypto";
import type { SeekerChat } from "@prisma/client";
import logger from "../core/logger.js";
import { parseChatLink } from "./links.js";
import type { IncomingChatMessage } from "./pipeline.js";
import { DUPLICATE_CHAT_DETAIL, ReaderFatalError, ReaderFloodWait } from "./reader.js";
import type { ChatInfo, JoinResult, ReaderPort } from "./reader.js";
import type { ChatStatePatch, SeekerRepository } from "./repository.js";

const DAY_MS = 86_400_000;

/** Тексти, якими читач редагує повідомлення «Вступаємо…» в особистому чаті. */
export const SEEKER_CHAT_TEXTS = {
    joined: "Вступили, читаємо з цієї хвилини",
    awaiting: "Чат закритий, чекаємо схвалення адміна",
    failed: (reason: string) => `Не вийшло: ${reason}`,
    left: "Вийшли з чату",
} as const;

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
type ActionsRepo = ChatRepo & Pick<SeekerRepository, "pendingChatActions">;
type Edit = (chatId: string, text: string) => Promise<void>;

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
        const reason = r.detail ?? "невідома причина";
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
export async function processChatActions(
    repo: ActionsRepo,
    reader: ReaderPort,
    opts: { maxJoinsPerDay: number; now: () => Date; edit: Edit; pacing: JoinPacing },
): Promise<void> {
    const nowMs = opts.now().getTime();
    const floodUntil = await opts.pacing.floodUntil();
    if (floodUntil !== null && nowMs < floodUntil) return;

    const pending = await repo.pendingChatActions();

    const leaving = pending.find((c) => c.state === "PENDING_LEAVE");
    if (leaving) {
        if (leaving.tgChatId !== null) {
            try {
                await reader.leave(leaving.tgChatId);
            } catch (err) {
                if (err instanceof ReaderFloodWait) {
                    await opts.pacing.setFloodUntil(nowMs + err.seconds * 1000);
                    logger.warn({ event: "seeker.flood_wait", seconds: err.seconds, op: "leave" }, "seeker flood wait");
                    return;
                }
                if (err instanceof ReaderFatalError) throw err;
                // Невідома помилка: не повторюємо кожні 5 с — рядок закриваємо, читати чат ми вже не будемо.
                logger.warn({ event: "seeker.chat.leave_failed", chatId: leaving.id, error: err instanceof Error ? err.message : String(err) }, "seeker leave failed");
                await repo.setChatState(leaving.id, "LEFT", { stateDetail: "не вдалося вийти з чату" });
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
    if (recent.length >= opts.maxJoinsPerDay) return;
    if (recent.length && nowMs - Math.max(...recent) < MIN_JOIN_GAP_MS) return;

    // Рахуємо кожну спробу, навіть невдалу: для Telegram це все одно запит на вступ.
    await opts.pacing.recordJoin(nowMs);
    let result: JoinResult;
    try {
        result = await reader.join(link, (tgChatId) => takenByOther(repo, tgChatId, joining.id));
    } catch (err) {
        if (err instanceof ReaderFloodWait) {
            await opts.pacing.setFloodUntil(nowMs + err.seconds * 1000);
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

// ---------- які повідомлення пускати в конвеєр ----------

const INVITE_CHECK_GAP_MS = 5 * 60_000;

export interface ChatRouter {
    /** Перечитати з бази, які чати читаємо і на які чекаємо схвалення. */
    refresh(): Promise<void>;
    /** null — чат не наш (або на паузі): у конвеєр не йде. Назва чату — з бази, як у знахідках. */
    accept(m: IncomingChatMessage): IncomingChatMessage | null;
    /** Помітили чат (повідомлення чи UpdateChannel): якщо на нього чекали — тепер JOINED. */
    onChatSeen(tgChatId: bigint, source: "message" | "update"): Promise<void>;
}

/**
 * Фільтр у пам'яті: повідомлення з чужих діалогів відсіюються без запиту до бази.
 * Схвалення заявки: публічний чат знаємо за tgChatId; для запрошення — на UpdateChannel перевіряємо запрошення
 * (лише читання, не частіше раз на 5 хв на рядок).
 */
export function createChatRouter(
    repo: ChatRepo & Pick<SeekerRepository, "chatsInStates">,
    reader: Pick<ReaderPort, "checkInvite">,
    opts: { now: () => Date; edit: Edit },
): ChatRouter {
    let joined = new Map<string, string | null>();
    let awaiting = new Map<string, SeekerChat>();
    let invites: { chat: SeekerChat; hash: string }[] = [];
    const lastCheck = new Map<string, number>();
    let checksBlockedUntil = 0;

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
        logger.info({ event: "seeker.chat.approved", chatId: chat.id }, "seeker join approved");
    }

    return {
        async refresh() {
            const rows = await repo.chatsInStates(["JOINED", "AWAITING_APPROVAL"]);
            const nextJoined = new Map<string, string | null>();
            const nextAwaiting = new Map<string, SeekerChat>();
            const nextInvites: { chat: SeekerChat; hash: string }[] = [];
            for (const row of rows) {
                if (row.state === "JOINED") {
                    if (row.active && row.tgChatId !== null) nextJoined.set(String(row.tgChatId), row.title);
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
                await markJoined(known, { tgChatId });
                return;
            }
            if (source !== "update" || invites.length === 0) return;
            const nowMs = opts.now().getTime();
            if (nowMs < checksBlockedUntil) return;
            for (const inv of [...invites]) {
                const last = lastCheck.get(inv.chat.id);
                if (last !== undefined && nowMs - last < INVITE_CHECK_GAP_MS) continue;
                lastCheck.set(inv.chat.id, nowMs);
                let info: ChatInfo | null;
                try {
                    info = await reader.checkInvite(inv.hash);
                } catch (err) {
                    if (err instanceof ReaderFloodWait) {
                        checksBlockedUntil = nowMs + err.seconds * 1000;
                        return;
                    }
                    if (err instanceof ReaderFatalError) throw err;
                    logger.warn({ event: "seeker.chat.invite_check_failed", chatId: inv.chat.id, error: err instanceof Error ? err.message : String(err) }, "seeker invite check failed");
                    continue;
                }
                if (info) await markJoined(inv.chat, info);
            }
        },
    };
}
