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

export interface ReaderHooks {
    /** Сесія перестала працювати поза join/leave (перевірка стану, помилка циклу оновлень). */
    onFatal?: (err: ReaderFatalError) => void;
    /** Будь-яке повідомлення з групи або UpdateChannel: так помічаємо схвалення заявки на вступ. */
    onChatSeen?: (tgChatId: bigint, source: "message" | "update") => void | Promise<void>;
}

export interface ReaderPort {
    start(onMessage: (m: IncomingChatMessage) => Promise<void>, hooks?: ReaderHooks): Promise<void>;
    /** guard(tgChatId) = true — чат уже читає інший рядок: не вступаємо вдруге. */
    join(link: ParsedChatLink, guard?: (tgChatId: bigint) => Promise<boolean>): Promise<JoinResult>;
    leave(tgChatId: bigint): Promise<void>;
    /** Лише читання: якщо акаунт уже в чаті за цим запрошенням — дані чату, інакше null. */
    checkInvite(hash: string): Promise<ChatInfo | null>;
    /** Лише читання (channels.GetChannels): акаунт у цьому каналі/супергрупі — дані чату, інакше (left, недоступний) null. */
    checkMembership(tgChatId: bigint): Promise<ChatInfo | null>;
    stop(): Promise<void>;
}

/** Єдині запити, які дозволено слати від імені акаунта. Решта (надсилання, прочитання, статус) — заборонені. */
export const ALLOWED_REQUESTS: ReadonlySet<string> = new Set([
    "updates.GetState",
    "users.GetUsers",
    "channels.GetChannels",
    "messages.GetChats",
    "messages.GetDialogs",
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
    };
}

export type TelegramErrorKind =
    | { kind: "flood"; seconds: number }
    | { kind: "fatal"; code: string }
    | { kind: "rpc"; code: string }
    | { kind: "other" };

const FLOOD_FALLBACK_SECONDS = 300;

export function classifyTelegramError(err: unknown): TelegramErrorKind {
    if (!isObj(err)) return { kind: "other" };
    const code = err.errorMessage;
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

const HEALTH_CHECK_MS = 15 * 60_000;

export function createGramJsReader(cfg: { apiId: number; apiHash: string; session: string }): ReaderPort {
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
            return (await client.invoke(request)) as R;
        } catch (err) {
            rethrow(err);
        }
    }

    /** Доступ до каналу. Після рестарту кеш сутностей порожній — тоді один раз за процес завантажуємо діалоги. */
    async function inputChannel(channelId: bigint): Promise<Api.TypeInputChannel> {
        const peer = new Api.PeerChannel({ channelId: helpers.returnBigInt(channelId.toString()) });
        try {
            return utils.getInputChannel(await client.getInputEntity(peer));
        } catch (err) {
            if (dialogsLoaded) rethrow(err);
            dialogsLoaded = true;
            try {
                await client.getDialogs({});
            } catch (e) {
                rethrow(e);
            }
            return utils.getInputChannel(await client.getInputEntity(peer));
        }
    }

    async function joinPublic(username: string, guard?: (id: bigint) => Promise<boolean>): Promise<JoinResult> {
        const res = await invoke<Api.contacts.ResolvedPeer>(new Api.contacts.ResolveUsername({ username }));
        if (!(res.peer instanceof Api.PeerChannel)) return failed("this is not a group chat");
        const peerId = res.peer.channelId.toString();
        const chat = res.chats.find((c) => c instanceof Api.Channel && c.id.toString() === peerId);
        if (!(chat instanceof Api.Channel)) return failed("could not read the chat");
        if (chat.broadcast && !chat.megagroup) return failed("this is a channel, not a chat");
        const info = chatInfo(chat)!;
        if (guard && (await guard(info.tgChatId))) return failed(DUPLICATE_CHAT_DETAIL, info.tgChatId);
        if (!chat.left) return withInfo("JOINED", info);
        try {
            await invoke(new Api.channels.JoinChannel({
                channel: new Api.InputChannel({ channelId: chat.id, accessHash: chat.accessHash ?? helpers.returnBigInt(0) }),
            }));
        } catch (err) {
            if (classifyTelegramError(err).kind === "rpc" && (err as Obj).errorMessage === "INVITE_REQUEST_SENT") return withInfo("AWAITING_APPROVAL", info);
            throw err;
        }
        return withInfo("JOINED", info);
    }

    async function joinInvite(hash: string, guard?: (id: bigint) => Promise<boolean>): Promise<JoinResult> {
        const invite = await invoke<Api.TypeChatInvite>(new Api.messages.CheckChatInvite({ hash }));
        let known: ChatInfo | null = null;
        if (invite instanceof Api.ChatInviteAlready || invite instanceof Api.ChatInvitePeek) {
            known = chatInfo(invite.chat);
            if (known && guard && (await guard(known.tgChatId))) return failed(DUPLICATE_CHAT_DETAIL, known.tgChatId);
            if (invite instanceof Api.ChatInviteAlready) return known ? withInfo("JOINED", known) : failed("could not read the chat");
        }
        if (invite instanceof Api.ChatInvite && invite.broadcast && !invite.megagroup) return failed("this is a channel, not a chat");
        const title = invite instanceof Api.ChatInvite ? invite.title : undefined;
        let updates: Api.TypeUpdates;
        try {
            updates = await invoke<Api.TypeUpdates>(new Api.messages.ImportChatInvite({ hash }));
        } catch (err) {
            if (classifyTelegramError(err).kind === "rpc" && (err as Obj).errorMessage === "INVITE_REQUEST_SENT") return withInfo("AWAITING_APPROVAL", known, title);
            throw err;
        }
        const chats = "chats" in updates ? updates.chats : [];
        const joined = chats.map(chatInfo).find((c): c is ChatInfo => c !== null) ?? known;
        return joined ? withInfo("JOINED", joined, title) : failed("could not read the chat");
    }

    return {
        async start(onMessage, hooks = {}) {
            client.onError = async (err: Error) => {
                const c = classifyTelegramError(err);
                if (c.kind === "fatal") hooks.onFatal?.(new ReaderFatalError(c.code));
                else logger.warn({ event: "seeker.reader.client_error", error: err?.message }, "seeker reader client error");
            };
            // Мертва сесія може проявитися вже на connect; перевірка — users.GetUsers(self), лише читання.
            try {
                await client.connect();
                await client.getMe();
            } catch (err) {
                rethrow(err);
            }

            const seen = (tgChatId: bigint, source: "message" | "update") => {
                try {
                    void Promise.resolve(hooks.onChatSeen?.(tgChatId, source)).catch((err) => {
                        if (err instanceof ReaderFatalError) hooks.onFatal?.(err);
                        else logger.warn({ event: "seeker.reader.chat_seen_failed", error: String(err) }, "seeker chat seen hook failed");
                    });
                } catch (err) {
                    logger.warn({ event: "seeker.reader.chat_seen_failed", error: String(err) }, "seeker chat seen hook failed");
                }
            };

            client.addEventHandler(async (event: NewMessageEvent) => {
                if (stopped) return;
                const tgChatId = chatIdOfPeer(event.message?.peerId);
                if (tgChatId === null) return; // особисті повідомлення ігноруємо повністю
                seen(tgChatId, "message");
                const m = toIncoming(event);
                if (!m) return;
                // Черга: конвеєр по одному повідомленню, обробник подій GramJS не блокується.
                queue = queue
                    .then(() => (stopped ? undefined : onMessage(m)))
                    .catch((err) => logger.error({ event: "seeker.pipeline.failed", error: err instanceof Error ? err.message : String(err) }, "seeker pipeline failed"));
            }, new NewMessage({}));

            client.addEventHandler(async (update: unknown) => {
                if (stopped || !(update instanceof Api.UpdateChannel)) return;
                const tgChatId = chatIdOfPeer({ className: "PeerChannel", channelId: update.channelId });
                if (tgChatId !== null) seen(tgChatId, "update");
            }, new Raw({ types: [Api.UpdateChannel] }));

            client.addEventHandler(async (update: unknown) => {
                if (stopped) return;
                const fatal = connectionStateFatal(update);
                if (fatal) hooks.onFatal?.(fatal);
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

        async join(link, guard) {
            if (link.kind === "invalid") return failed(link.reasonUk);
            try {
                return link.kind === "public" ? await joinPublic(link.username, guard) : await joinInvite(link.hash, guard);
            } catch (err) {
                if (err instanceof ReaderFloodWait || err instanceof ReaderFatalError) throw err;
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
            const s = tgChatId.toString();
            if (!s.startsWith("-100")) return null; // заявки на вступ бувають лише в супергрупах
            try {
                const channel = await inputChannel(BigInt(s.slice(4)));
                const res = await invoke<Api.messages.TypeChats>(new Api.channels.GetChannels({ id: [channel] }));
                const chat = res.chats.find((c) => c instanceof Api.Channel && `-100${c.id.toString()}` === s);
                if (!(chat instanceof Api.Channel) || chat.left) return null;
                return chatInfo(chat);
            } catch (err) {
                if (err instanceof ReaderFloodWait || err instanceof ReaderFatalError) throw err;
                const c = classifyTelegramError(err);
                if (c.kind === "rpc" && ALREADY_OUT.has(c.code)) return null;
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
