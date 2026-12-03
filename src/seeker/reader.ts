import { Api, TelegramClient, helpers, utils } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { NewMessage, Raw } from "telegram/events/index.js";
import type { NewMessageEvent } from "telegram/events/index.js";
import { LogLevel } from "telegram/extensions/Logger.js";
import { UpdateConnectionState } from "telegram/network/index.js";
import logger from "../core/logger.js";
import type { ParsedChatLink } from "./links.js";
import { DUPLICATE_CHAT_DETAIL } from "./views.js";
import type { IncomingChatMessage } from "./pipeline.js";

/**
 * Читач міських чатів: акаунт користувача (MTProto) лише читає.
 * Ніколи не пише, не реагує, не пересилає, не відмічає прочитаним, не «друкує» і не змінює статус онлайн —
 * це гарантує guardInvoke: будь-який запит поза ALLOWED_REQUESTS відхиляється ще до мережі.
 */

/** Коди, після яких сесія мертва: читач зупиняється і не перепідключається. */
export const FATAL_SESSION_CODES = [
    "AUTH_KEY_UNREGISTERED",
    "USER_DEACTIVATED",
    "USER_DEACTIVATED_BAN",
    "SESSION_REVOKED",
    "AUTH_KEY_DUPLICATED",
] as const;

export { DUPLICATE_CHAT_DETAIL };

export class ReaderFatalError extends Error {
    readonly code: string;
    constructor(code: string) {
        super(`Seeker reader session is unusable: ${code}`);
        this.name = "ReaderFatalError";
        this.code = code;
    }
}

export class ReaderFloodWait extends Error {
    readonly seconds: number;
    constructor(seconds: number) {
        super(`Telegram asked to wait ${seconds}s`);
        this.name = "ReaderFloodWait";
        this.seconds = seconds;
    }
}

/**
 * Telegram обмежив акаунт для вступів (PEER_FLOOD, USER_RESTRICTED, FLOOD_PREMIUM_WAIT_*): вступи стоять 24 год,
 * читання триває. Не мертва сесія.
 */
export class ReaderRestricted extends Error {
    readonly code: string;
    constructor(code: string) {
        super(`Telegram restricted joins for the reader account: ${code}`);
        this.name = "ReaderRestricted";
        this.code = code;
    }
}

/** Запит-читання не відповів за REQUEST_TIMEOUT_MS (мертвий клієнт, завислий зв'язок). Не мертва сесія. */
export class ReaderTimeout extends Error {
    readonly request: string;
    constructor(request: string) {
        super(`Telegram did not answer ${request} in time`);
        this.name = "ReaderTimeout";
        this.request = request;
    }
}

/** Скільки чекати відповіді на запит-читання. */
export const REQUEST_TIMEOUT_MS = 45_000;
/** Запити-читання з межею часу: завислий GetHistory не тримає спільну межу запитів для наступних сесій. */
export const TIMED_REQUESTS: ReadonlySet<string> = new Set(["messages.GetHistory", "channels.GetChannels", "contacts.ResolveUsername", "messages.CheckChatInvite"]);

/** Обіцянка з межею часу: після ms — ReaderTimeout (у журнал лише назва запиту). Таймер прибирається. */
export function withRequestTimeout<T>(p: Promise<T>, request: string, ms = REQUEST_TIMEOUT_MS): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            logger.warn({ event: "seeker.request.timeout", request }, "seeker reader request timed out");
            reject(new ReaderTimeout(request));
        }, ms);
        timer.unref?.();
    });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Чату немає ні в кеші сутностей, ні в діалогах (уже завантажених): після рестарту так виглядає чат, звідки вигнали. */
export class ReaderNoEntity extends Error {
    constructor(channelId: string) {
        super(`chat ${channelId} is not among the reader's dialogs`);
        this.name = "ReaderNoEntity";
    }
}

export interface ChatInfo {
    tgChatId: bigint;
    title?: string;
    username?: string | null;
}

export interface JoinResult {
    state: "JOINED" | "AWAITING_APPROVAL" | "FAILED";
    tgChatId?: bigint;
    title?: string;
    username?: string | null;
    detail?: string;
}

/** Що відомо про чат до вступу (лише читання: ResolveUsername + GetChannels або CheckChatInvite). */
export type JoinTarget =
    | { kind: "channel"; channelId: string; accessHash: string; info: ChatInfo }
    | { kind: "invite"; hash: string; info: ChatInfo | null; title?: string };

export type InspectResult =
    /** Акаунт уже в чаті (зайшли руками з телефона чи раніше): вступ не потрібен. */
    | { kind: "member"; info: ChatInfo }
    /** Канал-трансляція, не чат. member — акаунт у ньому (тоді вийти). */
    | { kind: "channel"; info: ChatInfo | null; member: boolean }
    /** Той самий чат уже читає інший рядок. */
    | { kind: "duplicate"; tgChatId: bigint }
    | { kind: "failed"; detail: string }
    /** Треба вступати: JoinChannel / ImportChatInvite. */
    | { kind: "joinable"; target: JoinTarget };

/** unknown + reason "no_entity": чату немає серед діалогів — перевірити через посилання (inspect). */
export type MemberState = { state: "member"; info: ChatInfo } | { state: "removed"; code: string } | { state: "unknown"; reason?: "no_entity" };

/** Повідомлення з історії чату (догін після перепідключення). message = null — службове/порожнє, лише id. */
export interface HistoryItem {
    id: number;
    dateMs: number;
    message: IncomingChatMessage | null;
}

export type HistoryResult = { kind: "ok"; items: HistoryItem[] } | { kind: "removed"; code: string };

export interface ReaderHooks {
    /** Сесія перестала працювати поза join/leave (перевірка стану, помилка циклу оновлень). */
    onFatal?: (err: ReaderFatalError) => void;
    /** Будь-яке повідомлення з групи або UpdateChannel: так помічаємо схвалення заявки на вступ. */
    /** dateMs — коли надіслано повідомлення (лише для source "message"). */
    onChatSeen?: (tgChatId: bigint, source: "message" | "update", dateMs?: number) => void | Promise<void>;
    /** Зв'язок обірвався: зафіксувати курсори догону, поки живі повідомлення їх не посунули. */
    onDisconnected?: () => void;
    /** GramJS сам перепідключився після обриву (не перший connect): час догнати пропущене. */
    onReconnected?: () => void;
}

export interface ReaderPort {
    start(onMessage: (m: IncomingChatMessage) => Promise<void>, hooks?: ReaderHooks): Promise<void>;
    /**
     * Лише читання: чи акаунт уже в чаті, чи це канал, чи вступати. guard(tgChatId) = true — чат уже читає інший рядок.
     * Вступу тут немає ніколи.
     */
    inspect(link: ParsedChatLink, guard?: (tgChatId: bigint) => Promise<boolean>): Promise<InspectResult>;
    /** Єдиний запит-вступ: JoinChannel або ImportChatInvite за результатом inspect. */
    join(target: JoinTarget): Promise<JoinResult>;
    leave(tgChatId: bigint): Promise<void>;
    /** Лише читання: якщо акаунт уже в чаті за цим запрошенням — дані чату, інакше null. */
    checkInvite(hash: string): Promise<ChatInfo | null>;
    /** Лише читання (channels.GetChannels): акаунт у цьому каналі/супергрупі — дані чату, інакше (left, недоступний) null. */
    checkMembership(tgChatId: bigint): Promise<ChatInfo | null>;
    /**
     * Лише читання (channels.GetChannels / messages.GetChats): member, removed (left, ChannelForbidden/ChatForbidden,
     * CHANNEL_PRIVATE, USER_BANNED_IN_CHANNEL) або unknown (не вдалося з'ясувати — нічого не робимо).
     */
    memberState(tgChatId: bigint): Promise<MemberState>;
    /**
     * Лише читання (messages.GetHistory, не відмічає прочитаним): повідомлення з id > minId, найновіші limit.
     * beforeId — лише з id < beforeId (offset_id): наступна, старіша сторінка того самого проміжку.
     */
    history(tgChatId: bigint, minId: number, limit: number, beforeId?: number): Promise<HistoryResult>;
    stop(): Promise<void>;
}

/** Єдині запити, які дозволено слати від імені акаунта. Решта (надсилання, прочитання, статус) — заборонені. */
export const ALLOWED_REQUESTS: ReadonlySet<string> = new Set([
    "updates.GetState",
    "users.GetUsers",
    "channels.GetChannels",
    "messages.GetChats",
    "messages.GetDialogs",
    // Догін пропущеного після перепідключення. Лише читання: прочитаним відмічає messages.ReadHistory/channels.ReadHistory.
    "messages.GetHistory",
    "contacts.ResolveUsername",
    "messages.CheckChatInvite",
    "channels.JoinChannel",
    "messages.ImportChatInvite",
    "channels.LeaveChannel",
    "messages.DeleteChatUser",
]);

type InvokeFn = (request: unknown, ...rest: unknown[]) => Promise<unknown>;

/** Підміняє client.invoke: заборонений запит відхиляється до мережі. GramJS усередині теж ходить через client.invoke. */
export function guardInvoke(client: { invoke: (...args: never[]) => Promise<unknown> }): void {
    const target = client as unknown as { invoke: InvokeFn };
    const original = target.invoke.bind(client);
    target.invoke = (request, ...rest) => {
        const name = isObj(request) && typeof request.className === "string" ? request.className : String(request);
        if (!ALLOWED_REQUESTS.has(name)) {
            logger.error({ event: "seeker.reader.blocked_request", request: name }, "seeker reader blocked a request");
            return Promise.reject(new Error(`seeker reader blocked request ${name}`));
        }
        return original(request, ...rest);
    };
}

// ---------- чисті функції над об'єктами GramJS ----------

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
    return typeof v === "object" && v !== null;
}

/** big-integer / bigint / number / рядок → bigint. */
function toBig(v: unknown): bigint | null {
    if (v === null || v === undefined) return null;
    const s = typeof v === "bigint" ? v.toString() : String(v);
    return /^-?\d+$/.test(s) ? BigInt(s) : null;
}

/** Ідентифікатор чату як у Bot API: канал/супергрупа -100<id>, звичайна група -<id>, особистий чат — null. */
export function chatIdOfPeer(peer: unknown): bigint | null {
    if (!isObj(peer)) return null;
    if (peer.className === "PeerChannel") {
        const id = toBig(peer.channelId);
        return id === null || id <= 0n ? null : BigInt(`-100${id}`);
    }
    if (peer.className === "PeerChat") {
        const id = toBig(peer.chatId);
        return id === null || id <= 0n ? null : -id;
    }
    return null;
}

function usernameOf(entity: Obj): string | null {
    if (typeof entity.username === "string" && entity.username) return entity.username;
    if (Array.isArray(entity.usernames)) {
        for (const u of entity.usernames) {
            if (isObj(u) && typeof u.username === "string" && u.username && u.active !== false) return u.username;
        }
    }
    return null;
}

/** Повідомлення з групи → вхід конвеєра. Особисті, власні, службові й порожні — null. Мережі не торкається. */
export function toIncoming(event: unknown): IncomingChatMessage | null {
    if (!isObj(event) || !isObj(event.message)) return null;
    const msg = event.message;
    if (msg.className !== "Message" || msg.action) return null;
    if (msg.out === true) return null;
    if (typeof msg.id !== "number") return null;
    const tgChatId = chatIdOfPeer(msg.peerId);
    if (tgChatId === null) return null;
    const text = typeof msg.message === "string" ? msg.message : "";
    if (!text.trim()) return null;

    // Автор — лише людина (PeerUser). Від імені каналу чи анонімний адмін — без автора.
    const from = msg.fromId;
    const authorTgId = isObj(from) && from.className === "PeerUser" ? toBig(from.userId) : null;
    const sender = msg.sender ?? msg._sender;
    const user = authorTgId !== null && isObj(sender) && sender.className === "User" ? sender : null;
    const authorName = user
        ? [user.firstName, user.lastName].filter((p): p is string => typeof p === "string" && p.trim() !== "").join(" ")
        : "";
    const chat = msg.chat ?? msg._chat;
    const chatTitle = isObj(chat) && typeof chat.title === "string" ? chat.title : "";

    return {
        tgChatId,
        messageId: msg.id,
        authorTgId,
        authorIsBot: user?.bot === true,
        authorName,
        authorUsername: user ? usernameOf(user) : null,
        text,
        chatTitle,
        ...(typeof msg.date === "number" ? { dateMs: msg.date * 1000 } : {}),
    };
}

export type TelegramErrorKind =
    | { kind: "flood"; seconds: number }
    | { kind: "restricted"; code: string }
    | { kind: "fatal"; code: string }
    | { kind: "rpc"; code: string }
    | { kind: "other" };

const FLOOD_FALLBACK_SECONDS = 300;

/**
 * Обмеження акаунта для вступів. Увага: GramJS 2.26.22 (errors/RPCErrorList.js) перетворює FLOOD_PREMIUM_WAIT_N
 * на FloodWaitError з errorMessage "FLOOD" — тоді це звичайне очікування на N секунд; сирий код ловимо на випадок
 * іншого шляху чи версії.
 */
export const RESTRICTED_CODES: readonly string[] = ["PEER_FLOOD", "USER_RESTRICTED"];
const isRestrictedCode = (code: string) => RESTRICTED_CODES.includes(code) || code.startsWith("FLOOD_PREMIUM_WAIT");

export function classifyTelegramError(err: unknown): TelegramErrorKind {
    if (!isObj(err)) return { kind: "other" };
    const code = err.errorMessage;
    if (typeof code === "string" && isRestrictedCode(code)) return { kind: "restricted", code };
    if (code === "FLOOD" || (typeof code === "string" && code.startsWith("FLOOD_WAIT"))) {
        const seconds = typeof err.seconds === "number" && err.seconds > 0 ? err.seconds : FLOOD_FALLBACK_SECONDS;
        return { kind: "flood", seconds };
    }
    if (typeof code === "string" && code) {
        return (FATAL_SESSION_CODES as readonly string[]).includes(code) ? { kind: "fatal", code } : { kind: "rpc", code };
    }
    return { kind: "other" };
}

/** Помилка Telegram → помилка читача: FloodWait і мертва сесія — окремі класи, решта як є. */
function rethrow(err: unknown): never {
    const c = classifyTelegramError(err);
    if (c.kind === "flood") throw new ReaderFloodWait(c.seconds);
    if (c.kind === "fatal") throw new ReaderFatalError(c.code);
    if (c.kind === "restricted") throw new ReaderRestricted(c.code);
    throw err;
}

/**
 * Сервер «забув» ключ авторизації (транспортний -404): GramJS лише шле UpdateConnectionState(broken)
 * і перепідключається з тим самим ключем без кінця. Для нас це мертва сесія.
 */
export function connectionStateFatal(update: unknown): ReaderFatalError | null {
    return isObj(update) && update.state === UpdateConnectionState.broken ? new ReaderFatalError("AUTH_KEY_BROKEN") : null;
}

export const HEALTH_FAILS_FATAL = 3;

/** Перевірки стану поспіль: код мертвої сесії — одразу кінець, інші помилки — після трьох поспіль. */
export function createHealthTracker(limit = HEALTH_FAILS_FATAL): { ok(): void; fail(err: unknown): ReaderFatalError | null } {
    let fails = 0;
    return {
        ok() {
            fails = 0;
        },
        fail(err) {
            const c = classifyTelegramError(err);
            if (c.kind === "fatal") return new ReaderFatalError(c.code);
            fails++;
            return fails >= limit ? new ReaderFatalError("HEALTH_CHECK_FAILED") : null;
        },
    };
}

const JOIN_FAILURE_UK: Record<string, string> = {
    INVITE_HASH_EXPIRED: "the link has expired",
    INVITE_HASH_INVALID: "the link is invalid",
    INVITE_HASH_EMPTY: "the link is invalid",
    USERNAME_NOT_OCCUPIED: "no chat with this username",
    USERNAME_INVALID: "no chat with this username",
    CHANNEL_PRIVATE: "the chat is closed to the reader account",
    CHANNEL_INVALID: "the chat is unavailable",
    CHANNELS_TOO_MUCH: "the reader account is in too many chats",
    USERS_TOO_MUCH: "the chat has too many members",
    USER_BANNED_IN_CHANNEL: "the reader account is banned in this chat",
};

export function joinFailureUk(code: string): string {
    return JOIN_FAILURE_UK[code] ?? `Telegram replied ${code}`;
}

/** Уже не в чаті — вихід вважаємо виконаним. */
const ALREADY_OUT = new Set(["USER_NOT_PARTICIPANT", "CHANNEL_PRIVATE", "CHAT_ID_INVALID", "CHANNEL_INVALID", "PEER_ID_INVALID"]);

function chatInfo(chat: unknown): ChatInfo | null {
    if (chat instanceof Api.Channel) {
        return { tgChatId: BigInt(`-100${chat.id.toString()}`), title: chat.title, username: usernameOf(chat as unknown as Obj) };
    }
    if (chat instanceof Api.Chat) {
        return { tgChatId: -BigInt(chat.id.toString()), title: chat.title, username: null };
    }
    return null;
}

const failed = (detail: string, tgChatId?: bigint): JoinResult => (tgChatId === undefined ? { state: "FAILED", detail } : { state: "FAILED", detail, tgChatId });

function withInfo(state: "JOINED" | "AWAITING_APPROVAL", info: ChatInfo | null, title?: string): JoinResult {
    const r: JoinResult = { state };
    if (info) {
        r.tgChatId = info.tgChatId;
        if (info.username !== undefined) r.username = info.username;
    }
    const t = info?.title ?? title;
    if (t !== undefined) r.title = t;
    return r;
}

/** Службове повідомлення «видалено учасника» саме про цей акаунт. */
export function removedSelf(message: unknown, selfId: string | null): message is { peerId: unknown } {
    if (selfId === null || !isObj(message) || message.className !== "MessageService" || !isObj(message.action)) return false;
    return message.action.className === "MessageActionChatDeleteUser" && String(message.action.userId) === selfId;
}

/** Канал-трансляція (не мегагрупа). */
function isBroadcast(chat: unknown): boolean {
    return (chat instanceof Api.Channel || chat instanceof Api.ChannelForbidden) && chat.broadcast === true && chat.megagroup !== true;
}

const rpcCode = (err: unknown): string | null => {
    const c = classifyTelegramError(err);
    return c.kind === "rpc" ? c.code : null;
};

const isReaderError = (err: unknown) =>
    err instanceof ReaderFloodWait || err instanceof ReaderFatalError || err instanceof ReaderRestricted || err instanceof ReaderTimeout;

/** Коди, після яких акаунт точно не читає чат: його вигнали чи заблокували. */
export const REMOVED_CODES: ReadonlySet<string> = new Set(["CHANNEL_PRIVATE", "USER_BANNED_IN_CHANNEL"]);

/** Відповідь messages.GetHistory → елементи догону. Мережі не торкається. */
export function historyItems(res: unknown): HistoryItem[] {
    if (!isObj(res) || !Array.isArray(res.messages)) return [];
    const users = new Map<string, unknown>();
    const chats = new Map<string, unknown>();
    for (const u of Array.isArray(res.users) ? res.users : []) if (isObj(u) && u.id !== undefined) users.set(String(u.id), u);
    for (const c of Array.isArray(res.chats) ? res.chats : []) if (isObj(c) && c.id !== undefined) chats.set(String(c.id), c);
    const out: HistoryItem[] = [];
    for (const m of res.messages) {
        if (!isObj(m) || typeof m.id !== "number" || typeof m.date !== "number") continue;
        const from = m.fromId;
        const peer = m.peerId;
        const sender = isObj(from) && from.className === "PeerUser" ? users.get(String(from.userId)) : undefined;
        const chatKey = isObj(peer) ? (peer.className === "PeerChannel" ? String(peer.channelId) : peer.className === "PeerChat" ? String(peer.chatId) : null) : null;
        // Простий об'єкт: у сирій відповіді invoke у Message немає _sender/_chat, toIncoming читає sender/chat.
        const plain = {
            className: m.className, id: m.id, out: m.out, action: m.action, peerId: peer, fromId: from, message: m.message,
            sender: sender ?? null, chat: chatKey === null ? null : chats.get(chatKey) ?? null,
        };
        out.push({ id: m.id, dateMs: m.date * 1000, message: toIncoming({ message: plain }) });
    }
    return out;
}

const HEALTH_CHECK_MS = 15 * 60_000;

export function createGramJsReader(cfg: { apiId: number; apiHash: string; session: string; requestTimeoutMs?: number }): ReaderPort {
    // floodSleepThreshold: 0 — GramJS сам не спить і не повторює запит на FLOOD_WAIT; рішення — за рантаймом.
    const client = new TelegramClient(new StringSession(cfg.session), cfg.apiId, cfg.apiHash, { floodSleepThreshold: 0 });
    client.setLogLevel(LogLevel.WARN);
    guardInvoke(client);

    let stopped = false;
    let health: NodeJS.Timeout | undefined;
    let queue: Promise<void> = Promise.resolve();
    let dialogsLoaded = false;

    async function invoke<R>(request: Api.AnyRequest): Promise<R> {
        try {
            const name = (request as { className?: string }).className ?? "";
            const pending = client.invoke(request) as Promise<unknown>;
            return (await (TIMED_REQUESTS.has(name) ? withRequestTimeout(pending, name, cfg.requestTimeoutMs) : pending)) as R;
        } catch (err) {
            rethrow(err);
        }
    }

    /** Доступ до каналу. Після рестарту кеш сутностей порожній — тоді один раз за процес завантажуємо діалоги. */
    async function inputChannel(channelId: bigint): Promise<Api.TypeInputChannel> {
        const peer = new Api.PeerChannel({ channelId: helpers.returnBigInt(channelId.toString()) });
        const noEntity = (err: unknown): never => {
            // Не помилка Telegram (GramJS: «Could not find the input entity») — чату немає серед діалогів.
            if (classifyTelegramError(err).kind === "other" && !isReaderError(err)) throw new ReaderNoEntity(channelId.toString());
            rethrow(err);
        };
        try {
            return utils.getInputChannel(await client.getInputEntity(peer));
        } catch (err) {
            if (dialogsLoaded) noEntity(err);
            dialogsLoaded = true;
            try {
                await client.getDialogs({});
            } catch (e) {
                rethrow(e);
            }
            try {
                return utils.getInputChannel(await client.getInputEntity(peer));
            } catch (e) {
                return noEntity(e);
            }
        }
    }

    /** Чи акаунт досі в чаті. Будь-яка невизначеність — unknown: рядок не чіпаємо. */
    async function memberState(tgChatId: bigint): Promise<MemberState> {
        const s = tgChatId.toString();
        try {
            if (s.startsWith("-100")) {
                const id = s.slice(4);
                const chat = await getChannel(await inputChannel(BigInt(id)), id);
                if (chat instanceof Api.ChannelForbidden) return { state: "removed", code: "CHANNEL_FORBIDDEN" };
                if (!chat) return { state: "unknown" };
                if (chat.left) return { state: "removed", code: "LEFT" };
                return { state: "member", info: chatInfo(chat)! };
            }
            if (tgChatId >= 0n) return { state: "unknown" };
            const res = await invoke<Api.messages.TypeChats>(new Api.messages.GetChats({ id: [helpers.returnBigInt((-tgChatId).toString())] }));
            const id = (-tgChatId).toString();
            const chat = res.chats.find((c) => (c instanceof Api.Chat || c instanceof Api.ChatForbidden) && c.id.toString() === id);
            if (chat instanceof Api.ChatForbidden) return { state: "removed", code: "CHAT_FORBIDDEN" };
            if (!(chat instanceof Api.Chat) || chat.deactivated) return { state: "unknown" };
            if (chat.left) return { state: "removed", code: "LEFT" };
            return { state: "member", info: chatInfo(chat)! };
        } catch (err) {
            if (isReaderError(err)) throw err;
            if (err instanceof ReaderNoEntity) return { state: "unknown", reason: "no_entity" };
            const c = classifyTelegramError(err);
            if (c.kind === "rpc" && REMOVED_CODES.has(c.code)) return { state: "removed", code: c.code };
            if (c.kind === "flood") throw new ReaderFloodWait(c.seconds);
            if (c.kind === "fatal") throw new ReaderFatalError(c.code);
            // Немає сутності в кеші (після рестарту чат зник із діалогів), CHANNEL_INVALID тощо — не знаємо.
            logger.warn({ event: "seeker.reader.member_state_unknown", tgChatId: s, error: err instanceof Error ? err.message : String(err) }, "seeker membership unknown");
            return { state: "unknown" };
        }
    }

    /** channels.GetChannels (лише читання) для одного каналу: повний конструктор Channel / ChannelForbidden або null. */
    async function getChannel(channel: Api.TypeInputChannel, id: string): Promise<Api.Channel | Api.ChannelForbidden | null> {
        const res = await invoke<Api.messages.TypeChats>(new Api.channels.GetChannels({ id: [channel] }));
        const chat = res.chats.find((c) => (c instanceof Api.Channel || c instanceof Api.ChannelForbidden) && c.id.toString() === id);
        return chat instanceof Api.Channel || chat instanceof Api.ChannelForbidden ? chat : null;
    }

    async function inspectPublic(username: string, guard?: (id: bigint) => Promise<boolean>): Promise<InspectResult> {
        const res = await invoke<Api.contacts.ResolvedPeer>(new Api.contacts.ResolveUsername({ username }));
        if (!(res.peer instanceof Api.PeerChannel)) return { kind: "failed", detail: "this is not a group chat" };
        const peerId = res.peer.channelId.toString();
        const resolved = res.chats.find((c) => (c instanceof Api.Channel || c instanceof Api.ChannelForbidden) && c.id.toString() === peerId);
        if (resolved instanceof Api.ChannelForbidden) return { kind: "failed", detail: joinFailureUk("CHANNEL_PRIVATE") };
        if (!(resolved instanceof Api.Channel)) return { kind: "failed", detail: "could not read the chat" };
        if (isBroadcast(resolved)) return { kind: "channel", info: chatInfo(resolved), member: !resolved.left };
        const inputChannel = new Api.InputChannel({ channelId: resolved.id, accessHash: resolved.accessHash ?? helpers.returnBigInt(0) });
        // Членство — за повним конструктором із channels.GetChannels (лише читання), а не лише за прапорцем із ResolveUsername.
        let full: Api.Channel | Api.ChannelForbidden | null = null;
        try {
            full = await getChannel(inputChannel, peerId);
        } catch (err) {
            // Відмова GetChannels (напр. застарілий хеш) — не причина провалити рядок: лишаємось на даних ResolveUsername.
            if (isReaderError(err) || classifyTelegramError(err).kind !== "rpc") throw err;
        }
        const chat = full ?? resolved;
        if (chat instanceof Api.ChannelForbidden) return { kind: "failed", detail: joinFailureUk("CHANNEL_PRIVATE") };
        if (isBroadcast(chat)) return { kind: "channel", info: chatInfo(chat), member: !chat.left };
        const info = chatInfo(chat)!;
        if (guard && (await guard(info.tgChatId))) return { kind: "duplicate", tgChatId: info.tgChatId };
        if (!chat.left) return { kind: "member", info };
        return {
            kind: "joinable",
            target: { kind: "channel", channelId: chat.id.toString(), accessHash: (chat.accessHash ?? resolved.accessHash ?? helpers.returnBigInt(0)).toString(), info },
        };
    }

    async function inspectInvite(hash: string, guard?: (id: bigint) => Promise<boolean>): Promise<InspectResult> {
        const invite = await invoke<Api.TypeChatInvite>(new Api.messages.CheckChatInvite({ hash }));
        if (invite instanceof Api.ChatInviteAlready || invite instanceof Api.ChatInvitePeek) {
            const already = invite instanceof Api.ChatInviteAlready;
            if (isBroadcast(invite.chat)) return { kind: "channel", info: chatInfo(invite.chat), member: already };
            const known = chatInfo(invite.chat);
            if (known && guard && (await guard(known.tgChatId))) return { kind: "duplicate", tgChatId: known.tgChatId };
            if (already) return known ? { kind: "member", info: known } : { kind: "failed", detail: "could not read the chat" };
            return { kind: "joinable", target: { kind: "invite", hash, info: known } };
        }
        if (invite instanceof Api.ChatInvite && invite.broadcast && !invite.megagroup) return { kind: "channel", info: null, member: false };
        const target: JoinTarget = { kind: "invite", hash, info: null };
        if (invite instanceof Api.ChatInvite) target.title = invite.title;
        return { kind: "joinable", target };
    }

    async function joinTarget(target: JoinTarget): Promise<JoinResult> {
        if (target.kind === "channel") {
            try {
                await invoke(new Api.channels.JoinChannel({
                    channel: new Api.InputChannel({ channelId: helpers.returnBigInt(target.channelId), accessHash: helpers.returnBigInt(target.accessHash) }),
                }));
            } catch (err) {
                if (rpcCode(err) === "INVITE_REQUEST_SENT") return withInfo("AWAITING_APPROVAL", target.info);
                throw err;
            }
            return withInfo("JOINED", target.info);
        }
        let updates: Api.TypeUpdates;
        try {
            updates = await invoke<Api.TypeUpdates>(new Api.messages.ImportChatInvite({ hash: target.hash }));
        } catch (err) {
            const code = rpcCode(err);
            if (code === "INVITE_REQUEST_SENT") return withInfo("AWAITING_APPROVAL", target.info, target.title);
            if (code === "USER_ALREADY_PARTICIPANT" && target.info) return withInfo("JOINED", target.info, target.title);
            throw err;
        }
        const chats = "chats" in updates ? updates.chats : [];
        const joined = chats.map(chatInfo).find((c): c is ChatInfo => c !== null) ?? target.info;
        return joined ? withInfo("JOINED", joined, target.title) : failed("could not read the chat");
    }

    return {
        async start(onMessage, hooks = {}) {
            client.onError = async (err: Error) => {
                const c = classifyTelegramError(err);
                if (c.kind === "fatal") hooks.onFatal?.(new ReaderFatalError(c.code));
                else logger.warn({ event: "seeker.reader.client_error", error: err?.message }, "seeker reader client error");
            };
            // Мертва сесія може проявитися вже на connect; перевірка — users.GetUsers(self), лише читання.
            let selfId: string | null = null;
            try {
                await client.connect();
                const me = await client.getMe();
                selfId = isObj(me) && me.id !== undefined ? String(me.id) : null;
            } catch (err) {
                rethrow(err);
            }

            const seenNow = async (tgChatId: bigint, source: "message" | "update", dateMs?: number) => {
                try {
                    await hooks.onChatSeen?.(tgChatId, source, dateMs);
                } catch (err) {
                    if (err instanceof ReaderFatalError) hooks.onFatal?.(err);
                    else logger.warn({ event: "seeker.reader.chat_seen_failed", error: String(err) }, "seeker chat seen hook failed");
                }
            };
            const seen = (tgChatId: bigint, source: "message" | "update") => void seenNow(tgChatId, source);

            client.addEventHandler(async (event: NewMessageEvent) => {
                if (stopped) return;
                const tgChatId = chatIdOfPeer(event.message?.peerId);
                if (tgChatId === null) return; // особисті повідомлення ігноруємо повністю
                const m = toIncoming(event);
                const date = event.message?.date;
                const dateMs = typeof date === "number" ? date * 1000 : undefined;
                // Черга: спершу «чат помічено» (схвалення заявки чи повернення після видалення стає JOINED),
                // потім конвеєр — тож повідомлення, що повернуло чат, обробляється вже як з читаного чату.
                queue = queue
                    .then(async () => {
                        if (stopped) return;
                        await seenNow(tgChatId, "message", dateMs);
                        if (m && !stopped) await onMessage(m);
                    })
                    .catch((err) => logger.error({ event: "seeker.pipeline.failed", error: err instanceof Error ? err.message : String(err) }, "seeker pipeline failed"));
            }, new NewMessage({}));

            client.addEventHandler(async (update: unknown) => {
                if (stopped) return;
                if (update instanceof Api.UpdateChannel) {
                    const tgChatId = chatIdOfPeer({ className: "PeerChannel", channelId: update.channelId });
                    if (tgChatId !== null) seen(tgChatId, "update");
                    return;
                }
                // Службове «акаунт видалили з групи» (NewMessage службових не віддає): перевірити членство.
                if ((update instanceof Api.UpdateNewMessage || update instanceof Api.UpdateNewChannelMessage) && removedSelf(update.message, selfId)) {
                    const tgChatId = chatIdOfPeer(update.message.peerId);
                    if (tgChatId !== null) seen(tgChatId, "update");
                }
            }, new Raw({ types: [Api.UpdateChannel, Api.UpdateNewMessage, Api.UpdateNewChannelMessage] }));

            let wasDisconnected = false;
            client.addEventHandler(async (update: unknown) => {
                if (stopped) return;
                const fatal = connectionStateFatal(update);
                if (fatal) {
                    hooks.onFatal?.(fatal);
                    return;
                }
                if (!isObj(update)) return;
                if (update.state === UpdateConnectionState.disconnected) {
                    if (!wasDisconnected) hooks.onDisconnected?.();
                    wasDisconnected = true;
                } else if (update.state === UpdateConnectionState.connected && wasDisconnected) {
                    wasDisconnected = false;
                    hooks.onReconnected?.();
                }
            }, new Raw({ types: [UpdateConnectionState as never] }));

            // Відкликану сесію видно лише на запиті; GramJS сам ковтає помилки свого GetState.
            const tracker = createHealthTracker();
            health = setInterval(() => {
                client.invoke(new Api.updates.GetState()).then(
                    () => tracker.ok(),
                    (err) => {
                        logger.warn({ event: "seeker.reader.health_failed", error: err instanceof Error ? err.message : String(err) }, "seeker reader health check failed");
                        const fatal = tracker.fail(err);
                        if (fatal) hooks.onFatal?.(fatal);
                    },
                );
            }, HEALTH_CHECK_MS);
            health.unref();
        },

        async inspect(link, guard) {
            if (link.kind === "invalid") return { kind: "failed", detail: link.reasonUk };
            try {
                return link.kind === "public" ? await inspectPublic(link.username, guard) : await inspectInvite(link.hash, guard);
            } catch (err) {
                if (isReaderError(err)) throw err;
                const c = classifyTelegramError(err);
                if (c.kind === "rpc") return { kind: "failed", detail: joinFailureUk(c.code) };
                rethrow(err);
            }
        },

        async join(target) {
            try {
                return await joinTarget(target);
            } catch (err) {
                if (isReaderError(err)) throw err;
                const c = classifyTelegramError(err);
                if (c.kind === "rpc") return failed(joinFailureUk(c.code));
                rethrow(err);
            }
        },

        async leave(tgChatId) {
            try {
                const s = tgChatId.toString();
                if (s.startsWith("-100")) {
                    const channel = await inputChannel(BigInt(s.slice(4)));
                    await invoke(new Api.channels.LeaveChannel({ channel }));
                } else if (tgChatId < 0n) {
                    await invoke(new Api.messages.DeleteChatUser({ chatId: helpers.returnBigInt((-tgChatId).toString()), userId: new Api.InputUserSelf() }));
                }
            } catch (err) {
                if (err instanceof ReaderFloodWait || err instanceof ReaderFatalError) throw err;
                const c = classifyTelegramError(err);
                if (c.kind === "rpc" && ALREADY_OUT.has(c.code)) return;
                rethrow(err);
            }
        },

        async checkInvite(hash) {
            const invite = await invoke<Api.TypeChatInvite>(new Api.messages.CheckChatInvite({ hash }));
            return invite instanceof Api.ChatInviteAlready ? chatInfo(invite.chat) : null;
        },

        async checkMembership(tgChatId) {
            const st = await memberState(tgChatId);
            return st.state === "member" ? st.info : null;
        },

        memberState,

        async history(tgChatId, minId, limit, beforeId) {
            let peer: Api.TypeInputPeer;
            const s = tgChatId.toString();
            try {
                if (s.startsWith("-100")) {
                    const ch = await inputChannel(BigInt(s.slice(4)));
                    if (!(ch instanceof Api.InputChannel)) return { kind: "ok", items: [] };
                    peer = new Api.InputPeerChannel({ channelId: ch.channelId, accessHash: ch.accessHash });
                } else if (tgChatId < 0n) {
                    peer = new Api.InputPeerChat({ chatId: helpers.returnBigInt((-tgChatId).toString()) });
                } else {
                    return { kind: "ok", items: [] };
                }
                const res = await invoke<Api.messages.TypeMessages>(new Api.messages.GetHistory({
                    peer, offsetId: beforeId ?? 0, offsetDate: 0, addOffset: 0, limit, maxId: 0, minId, hash: helpers.returnBigInt(0),
                }));
                return { kind: "ok", items: historyItems(res) };
            } catch (err) {
                if (isReaderError(err)) throw err;
                const c = classifyTelegramError(err);
                if (c.kind === "rpc" && REMOVED_CODES.has(c.code)) return { kind: "removed", code: c.code };
                rethrow(err);
            }
        },

        async stop() {
            stopped = true;
            if (health) clearInterval(health);
            try {
                await client.destroy();
            } catch (err) {
                logger.warn({ event: "seeker.reader.stop_failed", error: err instanceof Error ? err.message : String(err) }, "seeker reader stop failed");
            }
        },
    };
}
