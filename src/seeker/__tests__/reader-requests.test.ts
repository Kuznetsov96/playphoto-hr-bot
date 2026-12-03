import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Читач з підміненим TelegramClient.prototype.invoke (мережі немає): які саме запити йдуть у Telegram
 * для перевірки перед вступом, вступу, перевірки членства й догону. Запити все одно проходять guardInvoke.
 */

const { Api, TelegramClient, helpers } = await import("telegram");
const { RPCMessageToError } = await import("telegram/errors/index.js");
const { createGramJsReader, ReaderRestricted, ReaderTimeout } = await import("../reader.js");

const big = (v: string) => helpers.returnBigInt(v);
const rpc = (code: number, message: string, req: unknown) => RPCMessageToError(new Api.RpcError({ errorCode: code, errorMessage: message }), req as never);

function channel(over: Partial<ConstructorParameters<typeof Api.Channel>[0]> = {}) {
    return new Api.Channel({ id: big("777"), accessHash: big("555"), title: "Робота Самбір", photo: new Api.ChatPhotoEmpty(), date: 0, megagroup: true, username: "rabota_sambir", ...over });
}

type Handler = (req: { className: string } & Record<string, unknown>) => unknown;

function withTelegram(handle: Handler, requestTimeoutMs?: number) {
    const calls: string[] = [];
    const requests: Record<string, unknown>[] = [];
    vi.spyOn(TelegramClient.prototype, "invoke").mockImplementation(async function (req: unknown) {
        const r = req as { className: string } & Record<string, unknown>;
        calls.push(r.className);
        requests.push(r);
        const out = handle(r);
        if (out instanceof Error) throw out;
        return out as never;
    });
    const reader = createGramJsReader({ apiId: 1, apiHash: "x", session: "", ...(requestTimeoutMs ? { requestTimeoutMs } : {}) });
    return { reader, calls, requests };
}

afterEach(() => vi.restoreAllMocks());

describe("inspect: read-only checks before any join", () => {
    it("public chat the account is already in (joined by hand): member, no JoinChannel", async () => {
        const t = withTelegram((r) => {
            if (r.className === "contacts.ResolveUsername") return new Api.contacts.ResolvedPeer({ peer: new Api.PeerChannel({ channelId: big("777") }), chats: [channel({ left: true })], users: [] });
            if (r.className === "channels.GetChannels") return new Api.messages.Chats({ chats: [channel({ left: false })] });
            throw new Error(`unexpected ${r.className}`);
        });
        const res = await t.reader.inspect({ kind: "public", username: "rabota_sambir" });
        expect(res).toEqual({ kind: "member", info: { tgChatId: -100777n, title: "Робота Самбір", username: "rabota_sambir" } });
        expect(t.calls).toEqual(["contacts.ResolveUsername", "channels.GetChannels"]);
    });

    it("public chat not joined: joinable; join(target) sends exactly one JoinChannel", async () => {
        const t = withTelegram((r) => {
            if (r.className === "contacts.ResolveUsername") return new Api.contacts.ResolvedPeer({ peer: new Api.PeerChannel({ channelId: big("777") }), chats: [channel({ left: true })], users: [] });
            if (r.className === "channels.GetChannels") return new Api.messages.Chats({ chats: [channel({ left: true })] });
            if (r.className === "channels.JoinChannel") return new Api.Updates({ updates: [], users: [], chats: [], date: 0, seq: 0 });
            throw new Error(`unexpected ${r.className}`);
        });
        const res = await t.reader.inspect({ kind: "public", username: "rabota_sambir" });
        if (res.kind !== "joinable") throw new Error(`expected joinable, got ${res.kind}`);
        expect(t.calls).not.toContain("channels.JoinChannel");
        const joined = await t.reader.join(res.target);
        expect(joined).toMatchObject({ state: "JOINED", tgChatId: -100777n });
        expect(t.calls.filter((c) => c === "channels.JoinChannel")).toHaveLength(1);
        const join = t.requests.find((r) => r.className === "channels.JoinChannel") as { channel: { channelId: unknown; accessHash: unknown } };
        expect(String(join.channel.channelId)).toBe("777");
        expect(String(join.channel.accessHash)).toBe("555");
    });

    it("a broadcast channel is reported before any join; member flag tells whether to leave", async () => {
        const t = withTelegram((r) => {
            if (r.className === "contacts.ResolveUsername") {
                return new Api.contacts.ResolvedPeer({ peer: new Api.PeerChannel({ channelId: big("777") }), chats: [channel({ megagroup: false, broadcast: true, left: false })], users: [] });
            }
            throw new Error(`unexpected ${r.className}`);
        });
        expect(await t.reader.inspect({ kind: "public", username: "news" })).toMatchObject({ kind: "channel", member: true, info: { tgChatId: -100777n } });
        expect(t.calls).toEqual(["contacts.ResolveUsername"]);
    });

    it("invite: ChatInviteAlready → member; ChatInvite broadcast → channel; plain ChatInvite → joinable; never ImportChatInvite", async () => {
        let answer: unknown;
        const t = withTelegram((r) => {
            if (r.className === "messages.CheckChatInvite") return answer;
            throw new Error(`unexpected ${r.className}`);
        });
        answer = new Api.ChatInviteAlready({ chat: channel() });
        expect(await t.reader.inspect({ kind: "invite", hash: "h" })).toMatchObject({ kind: "member", info: { tgChatId: -100777n } });
        answer = new Api.ChatInvite({ title: "Новини", broadcast: true, channel: true, photo: new Api.PhotoEmpty({ id: big("0") }), participantsCount: 1, color: 0 });
        expect(await t.reader.inspect({ kind: "invite", hash: "h" })).toEqual({ kind: "channel", info: null, member: false });
        answer = new Api.ChatInvite({ title: "Закритий", megagroup: true, channel: true, photo: new Api.PhotoEmpty({ id: big("0") }), participantsCount: 1, color: 0 });
        expect(await t.reader.inspect({ kind: "invite", hash: "h" })).toEqual({ kind: "joinable", target: { kind: "invite", hash: "h", info: null, title: "Закритий" } });
        expect(t.calls).toEqual(["messages.CheckChatInvite", "messages.CheckChatInvite", "messages.CheckChatInvite"]);
    });

    it("PEER_FLOOD on a join is ReaderRestricted, not a FAILED row", async () => {
        const t = withTelegram((r) => rpc(400, "PEER_FLOOD", r));
        await expect(t.reader.join({ kind: "invite", hash: "h", info: null })).rejects.toBeInstanceOf(ReaderRestricted);
        const u = withTelegram((r) => rpc(403, "USER_RESTRICTED", r));
        await expect(u.reader.join({ kind: "channel", channelId: "777", accessHash: "555", info: { tgChatId: -100777n } })).rejects.toBeInstanceOf(ReaderRestricted);
    });
});

describe("memberState and history", () => {
    it("ChannelForbidden / left / CHANNEL_PRIVATE are removed; a member is a member; other errors are unknown", async () => {
        let answer: unknown;
        const t = withTelegram((r) => {
            if (r.className === "channels.GetChannels") return answer instanceof Function ? answer(r) : answer;
            throw new Error(`unexpected ${r.className}`);
        });
        answer = new Api.messages.Chats({ chats: [new Api.ChannelForbidden({ id: big("777"), accessHash: big("555"), title: "x", megagroup: true })] });
        expect(await t.reader.memberState(-100777n)).toEqual({ state: "removed", code: "CHANNEL_FORBIDDEN" });
        answer = new Api.messages.Chats({ chats: [channel({ left: true })] });
        expect(await t.reader.memberState(-100777n)).toEqual({ state: "removed", code: "LEFT" });
        answer = new Api.messages.Chats({ chats: [channel()] });
        expect(await t.reader.memberState(-100777n)).toMatchObject({ state: "member", info: { tgChatId: -100777n } });
        // GramJS сам шукає сутність запитом із хешем 0 (кеш порожній у тесті); відмова — на справжньому хеші.
        const realHash = (r: { id: { accessHash: unknown }[] }) => String(r.id[0]!.accessHash) === "555";
        answer = (r: never) => (realHash(r) ? rpc(400, "CHANNEL_PRIVATE", r) : new Api.messages.Chats({ chats: [channel()] }));
        expect(await t.reader.memberState(-100777n)).toEqual({ state: "removed", code: "CHANNEL_PRIVATE" });
        answer = (r: unknown) => rpc(400, "CHANNEL_INVALID", r);
        expect(await t.reader.memberState(-100777n)).toEqual({ state: "unknown" });
        // Лише читання: GetChannels і (коли сутності немає в кеші) один раз GetDialogs.
        expect(t.calls.every((c) => c === "channels.GetChannels" || c === "messages.GetDialogs")).toBe(true);
    });

    it("history is one GetHistory with min_id and limit, never a read receipt", async () => {
        const t = withTelegram((r) => {
            if (r.className === "channels.GetChannels") return new Api.messages.Chats({ chats: [channel()] });
            if (r.className === "messages.GetHistory") {
                return new Api.messages.ChannelMessages({ pts: 1, count: 0, messages: [], chats: [], users: [], topics: [] });
            }
            throw new Error(`unexpected ${r.className}`);
        });
        expect(await t.reader.history(-100777n, 120, 100)).toEqual({ kind: "ok", items: [] });
        const req = t.requests.find((r) => r.className === "messages.GetHistory") as Record<string, unknown>;
        expect(req).toMatchObject({ minId: 120, limit: 100, offsetId: 0, maxId: 0, addOffset: 0 });
        expect(t.calls.some((c) => /Read/.test(c))).toBe(false);
    });

    it("a GetHistory that never answers is rejected with a non-fatal ReaderTimeout", async () => {
        const t = withTelegram((r) => {
            if (r.className === "channels.GetChannels") return new Api.messages.Chats({ chats: [channel()] });
            if (r.className === "messages.GetHistory") return new Promise(() => {});
            throw new Error(`unexpected ${r.className}`);
        }, 30);
        const err = await t.reader.history(-100777n, 1, 100).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ReaderTimeout);
        expect((err as InstanceType<typeof ReaderTimeout>).request).toBe("messages.GetHistory");
    });

    it("read-only checks (GetChannels, ResolveUsername, CheckChatInvite) time out too", async () => {
        const hang = withTelegram(() => new Promise(() => {}), 30);
        await expect(hang.reader.inspect({ kind: "public", username: "x" })).rejects.toBeInstanceOf(ReaderTimeout);
        await expect(hang.reader.checkInvite("abc")).rejects.toBeInstanceOf(ReaderTimeout);
    });

    it("an older page of the same gap is the same GetHistory with offset_id = beforeId", async () => {
        const t = withTelegram((r) => {
            if (r.className === "channels.GetChannels") return new Api.messages.Chats({ chats: [channel()] });
            if (r.className === "messages.GetHistory") {
                return new Api.messages.ChannelMessages({ pts: 1, count: 0, messages: [], chats: [], users: [], topics: [] });
            }
            throw new Error(`unexpected ${r.className}`);
        });
        await t.reader.history(-100777n, 120, 100, 400);
        const req = t.requests.find((r) => r.className === "messages.GetHistory") as Record<string, unknown>;
        expect(req).toMatchObject({ minId: 120, limit: 100, offsetId: 400, maxId: 0, addOffset: 0 });
    });

    it("history of a chat the account was banned from is «removed»", async () => {
        const t = withTelegram((r) => {
            if (r.className === "channels.GetChannels") return new Api.messages.Chats({ chats: [channel()] });
            return rpc(400, "CHANNEL_PRIVATE", r);
        });
        expect(await t.reader.history(-100777n, 1, 100)).toEqual({ kind: "removed", code: "CHANNEL_PRIVATE" });
    });
});

describe("a chat missing from dialogs after a restart", () => {
    it("memberState says unknown with reason no_entity (so the router checks through the link)", async () => {
        const t = withTelegram((r) => {
            if (r.className === "channels.GetChannels") return rpc(400, "CHANNEL_INVALID", r);
            if (r.className === "messages.GetDialogs") return new Api.messages.Dialogs({ dialogs: [], messages: [], chats: [], users: [] });
            throw new Error(`unexpected ${r.className}`);
        });
        vi.spyOn(console, "error").mockImplementation(() => {});
        expect(await t.reader.memberState(-100777n)).toEqual({ state: "unknown", reason: "no_entity" });
        // Діалоги вантажимо один раз за процес; далі — одразу no_entity.
        expect(await t.reader.memberState(-100777n)).toEqual({ state: "unknown", reason: "no_entity" });
        expect(t.calls.filter((c) => c === "messages.GetDialogs")).toHaveLength(1);
        expect(t.calls.every((c) => c === "channels.GetChannels" || c === "messages.GetDialogs")).toBe(true);
    });
});
