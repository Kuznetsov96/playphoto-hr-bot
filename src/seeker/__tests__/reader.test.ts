import { describe, expect, it, vi } from "vitest";

const {
    toIncoming, chatIdOfPeer, classifyTelegramError, guardInvoke, ALLOWED_REQUESTS, createGramJsReader, ReaderFatalError, ReaderFloodWait,
    connectionStateFatal, createHealthTracker, ReaderRestricted, historyItems, removedSelf, REMOVED_CODES,
} = await import("../reader.js");
const { Api } = await import("telegram");
const { RPCMessageToError } = await import("telegram/errors/index.js");
const { UpdateConnectionState } = await import("telegram/network/index.js");
const { helpers } = await import("telegram");
const helpersBig = (v: string) => helpers.returnBigInt(v);

/** Повідомлення так, як його бачить GramJS (лише поля, які читає toIncoming). */
function event(over: Record<string, unknown> = {}, sender: Record<string, unknown> | null = {
    className: "User", id: "42", firstName: "Олена", lastName: "Коваль", username: "olena_k", bot: false,
}) {
    return {
        message: {
            className: "Message",
            id: 77,
            out: false,
            post: false,
            message: "Шукаю роботу у Львові",
            peerId: { className: "PeerChannel", channelId: "1234567" },
            fromId: { className: "PeerUser", userId: "42" },
            sender,
            chat: { className: "Channel", title: "Робота Львів" },
            ...over,
        },
    };
}

describe("toIncoming", () => {
    it("a text message fills every field", () => {
        expect(toIncoming(event())).toEqual({
            tgChatId: -1001234567n,
            messageId: 77,
            authorTgId: 42n,
            authorIsBot: false,
            authorName: "Олена Коваль",
            authorUsername: "olena_k",
            text: "Шукаю роботу у Львові",
            chatTitle: "Робота Львів",
        });
    });

    it("carries the send time when Telegram gives one", () => {
        expect(toIncoming(event({ date: 1_700_000_000 }))?.dateMs).toBe(1_700_000_000_000);
    });

    it("a photo with a caption gives the caption as text", () => {
        const m = toIncoming(event({ message: "Шукаю роботу, ось я", media: { className: "MessageMediaPhoto" } }));
        expect(m?.text).toBe("Шукаю роботу, ось я");
    });

    it("a photo without a caption is skipped", () => {
        expect(toIncoming(event({ message: "", media: { className: "MessageMediaPhoto" } }))).toBeNull();
    });

    it("a message on behalf of a channel has no author", () => {
        const m = toIncoming(event({ fromId: { className: "PeerChannel", channelId: "999" } }, { className: "Channel", id: "999", title: "Канал" }));
        expect(m).toMatchObject({ authorTgId: null, authorUsername: null });
    });

    it("an anonymous admin has no author", () => {
        const m = toIncoming(event({ fromId: { className: "PeerChannel", channelId: "1234567" } }, { className: "Channel", id: "1234567" }));
        expect(m?.authorTgId).toBeNull();
        expect(toIncoming(event({ fromId: undefined }, null))?.authorTgId).toBeNull();
    });

    it("a service message is skipped", () => {
        expect(toIncoming(event({ className: "MessageService", action: { className: "MessageActionChatAddUser" }, message: undefined }))).toBeNull();
        expect(toIncoming(event({ action: { className: "MessageActionChatJoinedByRequest" } }))).toBeNull();
    });

    it("private chats and our own messages are skipped", () => {
        expect(toIncoming(event({ peerId: { className: "PeerUser", userId: "42" } }))).toBeNull();
        expect(toIncoming(event({ out: true }))).toBeNull();
    });

    it("a basic group gets a negative id; a missing sender still yields a message", () => {
        const m = toIncoming(event({ peerId: { className: "PeerChat", chatId: "555" }, chat: undefined }, null));
        expect(m).toMatchObject({ tgChatId: -555n, authorTgId: 42n, authorName: "", authorUsername: null, chatTitle: "" });
    });

    it("a bot author is marked; a user without a nick uses usernames[]", () => {
        expect(toIncoming(event({}, { className: "User", firstName: "Bot", bot: true }))?.authorIsBot).toBe(true);
        const m = toIncoming(event({}, { className: "User", firstName: "Іра", usernames: [{ username: "ira_x" }] }));
        expect(m).toMatchObject({ authorName: "Іра", authorUsername: "ira_x" });
    });

    it("garbage is null", () => {
        expect(toIncoming(null)).toBeNull();
        expect(toIncoming({})).toBeNull();
        expect(toIncoming({ message: "text" })).toBeNull();
    });

    it("chatIdOfPeer marks channels and basic groups like the Bot API", () => {
        expect(chatIdOfPeer({ className: "PeerChannel", channelId: "77" })).toBe(-10077n);
        expect(chatIdOfPeer({ className: "PeerChat", chatId: { toString: () => "88" } })).toBe(-88n);
        expect(chatIdOfPeer({ className: "PeerUser", userId: "1" })).toBeNull();
    });
});

describe("classifyTelegramError", () => {
    it("flood wait keeps the seconds", () => {
        expect(classifyTelegramError({ errorMessage: "FLOOD", seconds: 321 })).toEqual({ kind: "flood", seconds: 321 });
    });

    it("dead session codes are fatal", () => {
        for (const code of ["AUTH_KEY_UNREGISTERED", "USER_DEACTIVATED", "USER_DEACTIVATED_BAN", "SESSION_REVOKED", "AUTH_KEY_DUPLICATED"]) {
            expect(classifyTelegramError({ errorMessage: code, code: 401 })).toEqual({ kind: "fatal", code });
        }
    });

    it("other RPC errors keep their code", () => {
        expect(classifyTelegramError({ errorMessage: "INVITE_HASH_EXPIRED", code: 400 })).toEqual({ kind: "rpc", code: "INVITE_HASH_EXPIRED" });
        expect(classifyTelegramError(new Error("socket closed"))).toEqual({ kind: "other" });
    });

    it("account restrictions are their own kind (joins pause for a day, not a dead session)", () => {
        for (const code of ["PEER_FLOOD", "USER_RESTRICTED", "FLOOD_PREMIUM_WAIT_60"]) {
            expect(classifyTelegramError({ errorMessage: code, code: 400 })).toEqual({ kind: "restricted", code });
        }
        expect(new ReaderRestricted("PEER_FLOOD").code).toBe("PEER_FLOOD");
    });

    it("errors as GramJS 2.26.22 builds them: PEER_FLOOD keeps its code; FLOOD_PREMIUM_WAIT_N arrives as a plain flood wait", () => {
        const req = new Api.channels.JoinChannel({ channel: new Api.InputChannelEmpty() });
        expect(classifyTelegramError(RPCMessageToError(new Api.RpcError({ errorCode: 400, errorMessage: "PEER_FLOOD" }), req))).toEqual({ kind: "restricted", code: "PEER_FLOOD" });
        expect(classifyTelegramError(RPCMessageToError(new Api.RpcError({ errorCode: 403, errorMessage: "USER_RESTRICTED" }), req))).toEqual({ kind: "restricted", code: "USER_RESTRICTED" });
        expect(classifyTelegramError(RPCMessageToError(new Api.RpcError({ errorCode: 420, errorMessage: "FLOOD_PREMIUM_WAIT_77" }), req))).toEqual({ kind: "flood", seconds: 77 });
        expect(classifyTelegramError(RPCMessageToError(new Api.RpcError({ errorCode: 420, errorMessage: "FLOOD_WAIT_31" }), req))).toEqual({ kind: "flood", seconds: 31 });
        expect(classifyTelegramError(RPCMessageToError(new Api.RpcError({ errorCode: 400, errorMessage: "CHANNEL_PRIVATE" }), req))).toEqual({ kind: "rpc", code: "CHANNEL_PRIVATE" });
        expect(REMOVED_CODES.has("CHANNEL_PRIVATE") && REMOVED_CODES.has("USER_BANNED_IN_CHANNEL")).toBe(true);
    });

    it("errors carry their data", () => {
        expect(new ReaderFloodWait(10).seconds).toBe(10);
        expect(new ReaderFatalError("SESSION_REVOKED").code).toBe("SESSION_REVOKED");
    });
});

describe("guardInvoke", () => {
    const req = (className: string) => ({ className });

    it("never lets the account write, react, mark read, type or go online", async () => {
        const invoke = vi.fn(async (_req: unknown) => "ok");
        const client = { invoke };
        guardInvoke(client);
        for (const name of [
            "messages.SendMessage", "messages.SendMedia", "messages.ForwardMessages", "messages.SendReaction",
            "messages.ReadHistory", "channels.ReadHistory", "messages.ReadMentions", "messages.ReadReactions",
            "messages.SetTyping", "account.UpdateStatus", "messages.ReceivedMessages", "channels.ReadMessageContents",
            "auth.SendCode", "channels.GetMessages",
        ]) {
            await expect(client.invoke(req(name))).rejects.toThrow(/blocked/);
        }
        expect(invoke).not.toHaveBeenCalled();
    });

    it("lets through what the reader needs", async () => {
        const invoke = vi.fn(async (_req: unknown) => "ok");
        const client = { invoke };
        guardInvoke(client);
        for (const name of [
            "contacts.ResolveUsername", "channels.JoinChannel", "messages.ImportChatInvite", "messages.CheckChatInvite", "channels.LeaveChannel", "updates.GetState", "users.GetUsers",
            "channels.GetChannels", "messages.GetChats", "messages.GetHistory",
        ]) {
            await expect(client.invoke(req(name))).resolves.toBe("ok");
        }
        expect(invoke).toHaveBeenCalledTimes(10);
        expect([...ALLOWED_REQUESTS].some((n) => /Send|Read|Typing|UpdateStatus|Forward|Reaction/.test(n))).toBe(false);
    });
});

describe("history and service messages", () => {
    it("historyItems: raw GetHistory answer → messages with author and chat from the lists; service messages keep only id", () => {
        const res = new Api.messages.ChannelMessages({
            pts: 1, count: 3, topics: [],
            messages: [
                new Api.Message({
                    id: 12, date: 1_700_000_000, message: "Шукаю роботу", peerId: new Api.PeerChannel({ channelId: helpersBig("1234567") }),
                    fromId: new Api.PeerUser({ userId: helpersBig("42") }),
                }),
                new Api.MessageService({
                    id: 11, date: 1_699_999_000, peerId: new Api.PeerChannel({ channelId: helpersBig("1234567") }),
                    action: new Api.MessageActionChatJoinedByRequest(),
                }),
                new Api.Message({ id: 10, date: 1_699_998_000, message: "", peerId: new Api.PeerChannel({ channelId: helpersBig("1234567") }) }),
            ],
            chats: [new Api.Channel({ id: helpersBig("1234567"), title: "Робота Львів", photo: new Api.ChatPhotoEmpty(), date: 0, megagroup: true })],
            users: [new Api.User({ id: helpersBig("42"), firstName: "Олена", username: "olena_k" })],
        });
        const items = historyItems(res);
        expect(items.map((i) => [i.id, i.dateMs])).toEqual([[12, 1_700_000_000_000], [11, 1_699_999_000_000], [10, 1_699_998_000_000]]);
        expect(items[0]!.message).toMatchObject({ tgChatId: -1001234567n, messageId: 12, authorTgId: 42n, authorName: "Олена", authorUsername: "olena_k", chatTitle: "Робота Львів" });
        expect(items[1]!.message).toBeNull();
        expect(items[2]!.message).toBeNull();
        expect(historyItems(new Api.messages.MessagesNotModified({ count: 0 }))).toEqual([]);
    });

    it("removedSelf: only «member removed» about this very account", () => {
        const svc = (userId: string) => new Api.MessageService({
            id: 1, date: 0, peerId: new Api.PeerChat({ chatId: helpersBig("5") }), action: new Api.MessageActionChatDeleteUser({ userId: helpersBig(userId) }),
        });
        expect(removedSelf(svc("99"), "99")).toBe(true);
        expect(removedSelf(svc("98"), "99")).toBe(false);
        expect(removedSelf(svc("99"), null)).toBe(false);
        expect(removedSelf(new Api.Message({ id: 1, date: 0, message: "x", peerId: new Api.PeerChat({ chatId: helpersBig("5") }) }), "99")).toBe(false);
    });
});

describe("createGramJsReader", () => {
    it("constructs without touching the network", () => {
        const reader = createGramJsReader({ apiId: 1, apiHash: "hash", session: "" });
        expect(typeof reader.start).toBe("function");
        expect(typeof reader.join).toBe("function");
        expect(typeof reader.leave).toBe("function");
        expect(typeof reader.checkMembership).toBe("function");
        expect(typeof reader.inspect).toBe("function");
        expect(typeof reader.memberState).toBe("function");
        expect(typeof reader.history).toBe("function");
        expect(typeof reader.stop).toBe("function");
    });
});

describe("dead session detection", () => {
    it("a broken connection state (server forgot the auth key) is fatal AUTH_KEY_BROKEN", () => {
        const err = connectionStateFatal(new UpdateConnectionState(UpdateConnectionState.broken));
        expect(err).toBeInstanceOf(ReaderFatalError);
        expect(err?.code).toBe("AUTH_KEY_BROKEN");
        expect(connectionStateFatal({ state: 0 })?.code).toBe("AUTH_KEY_BROKEN");
    });

    it("connected / disconnected states are not fatal", () => {
        expect(connectionStateFatal(new UpdateConnectionState(UpdateConnectionState.disconnected))).toBeNull();
        expect(connectionStateFatal(new UpdateConnectionState(UpdateConnectionState.connected))).toBeNull();
        expect(connectionStateFatal({})).toBeNull();
        expect(connectionStateFatal(null)).toBeNull();
    });

    it("three failed health checks in a row are fatal HEALTH_CHECK_FAILED; a success resets the count", () => {
        const h = createHealthTracker();
        const net = new Error("socket closed");
        expect(h.fail(net)).toBeNull();
        expect(h.fail(net)).toBeNull();
        h.ok();
        expect(h.fail(net)).toBeNull();
        expect(h.fail(net)).toBeNull();
        expect(h.fail(net)?.code).toBe("HEALTH_CHECK_FAILED");
    });

    it("a dead-session code in a health check is fatal at once with its own code", () => {
        const h = createHealthTracker();
        expect(h.fail({ errorMessage: "SESSION_REVOKED", code: 401 })?.code).toBe("SESSION_REVOKED");
    });
});
