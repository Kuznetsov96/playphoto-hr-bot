import { afterEach, describe, expect, it, vi } from "vitest";
import type { ParsedChatLink } from "../links.js";
import type { IncomingChatMessage } from "../pipeline.js";
import type { ChatInfo, JoinResult, ReaderPort } from "../reader.js";

vi.mock("../../db/core.js", () => ({ default: {} }));

const { ReaderFatalError, ReaderFloodWait } = await import("../reader.js");
const {
    acquireLock, renewLock, releaseLock, haltKey, parseApiId, createJoinPacing, processChatActions, purgeOld, schedulePurge, PURGE_INTERVAL_MS,
    createChatRouter, RENEW_LOCK_SCRIPT, RELEASE_LOCK_SCRIPT, estimateJoinTimes, parseMaxJoinsPerDay,
} = await import("../runtime.js");

const T0 = new Date("2026-12-02T10:00:00Z").getTime();
const MIN = 60_000;
const DAY = 86_400_000;

/** Redis у пам'яті: лише те, що використовує рантайм. */
class FakeRedis {
    store = new Map<string, string>();
    async get(key: string) { return this.store.get(key) ?? null; }
    async set(key: string, value: string, ...args: (string | number)[]) {
        if (args.includes("NX") && this.store.has(key)) return null;
        this.store.set(key, value);
        return "OK";
    }
    async del(key: string) { return this.store.delete(key) ? 1 : 0; }
    async exists(key: string) { return this.store.has(key) ? 1 : 0; }
    async eval(script: string, _n: number, key: string, holder: string) {
        if (this.store.get(key) !== holder) return 0;
        if (script === RENEW_LOCK_SCRIPT) return 1;
        if (script === RELEASE_LOCK_SCRIPT) { this.store.delete(key); return 1; }
        throw new Error("unknown script");
    }
}

type Row = {
    id: string; tgChatId: bigint | null; username: string | null; title: string | null; inviteLink: string; city: string;
    active: boolean; state: string; stateDetail: string | null; createdAt: Date; updatedAt: Date;
};

function chatRow(over: Partial<Row> & { id: string }): Row {
    return {
        tgChatId: null, username: null, title: null, inviteLink: `https://t.me/chat_${over.id}`, city: "Lviv",
        active: true, state: "PENDING_JOIN", stateDetail: null, createdAt: new Date(T0), updatedAt: new Date(T0), ...over,
    };
}

function makeRepo(rows: Row[]) {
    const repo = {
        rows,
        pendingChatActions: vi.fn(async () => rows.filter((r) => r.state === "PENDING_JOIN" || r.state === "PENDING_LEAVE")),
        chatsInStates: vi.fn(async (states: string[]) => rows.filter((r) => states.includes(r.state))),
        chatByTgId: vi.fn(async (tg: bigint) => rows.find((r) => r.tgChatId === tg) ?? null),
        getChat: vi.fn(async (id: string) => rows.find((r) => r.id === id) ?? null),
        setQueuedDetail: vi.fn(async (id: string, stateDetail: string) => {
            const r = rows.find((x) => x.id === id);
            if (!r || r.state !== "PENDING_JOIN") return false;
            r.stateDetail = stateDetail;
            return true;
        }),
        setChatState: vi.fn(async (id: string, state: string, patch: Partial<Row> = {}) => {
            const r = rows.find((x) => x.id === id)!;
            if (patch.tgChatId != null && rows.some((x) => x.id !== id && x.tgChatId === patch.tgChatId)) throw new Error("P2002 unique tgChatId");
            Object.assign(r, { state }, patch);
        }),
        purgeOlderThan: vi.fn(async () => 0),
    };
    return repo;
}

function makeReader(join: (link: ParsedChatLink, guard?: (id: bigint) => Promise<boolean>) => Promise<JoinResult>) {
    return {
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
        join: vi.fn(join),
        leave: vi.fn(async () => {}),
        checkInvite: vi.fn(async (_hash: string): Promise<ChatInfo | null> => null),
        checkMembership: vi.fn(async (_tgChatId: bigint): Promise<ChatInfo | null> => null),
    } satisfies ReaderPort;
}

function setup(rows: Row[], join: Parameters<typeof makeReader>[0] = async () => ({ state: "JOINED", tgChatId: -1001n, title: "Львів чат", username: "lviv_chat" })) {
    const redis = new FakeRedis();
    const repo = makeRepo(rows);
    const reader = makeReader(join);
    const edit = vi.fn(async (_chatId: string, _text: string) => {});
    let now = T0;
    const run = () => processChatActions(repo as never, reader, { maxJoinsPerDay: 5, now: () => new Date(now), edit, pacing: createJoinPacing(redis) });
    return { redis, repo, reader, edit, run, advance: (ms: number) => { now += ms; }, setNow: (ms: number) => { now = ms; } };
}

describe("lock", () => {
    it("second lock holder is refused", async () => {
        const redis = new FakeRedis();
        expect(await acquireLock(redis, "a")).toBe(true);
        expect(await acquireLock(redis, "b")).toBe(false);
        expect(redis.store.get("seeker:lock")).toBe("a");
    });

    it("renews and releases only for the holder", async () => {
        const redis = new FakeRedis();
        await acquireLock(redis, "a");
        expect(await renewLock(redis, "b")).toBe(false);
        expect(await renewLock(redis, "a")).toBe(true);
        expect(await releaseLock(redis, "b")).toBe(false);
        expect(redis.store.get("seeker:lock")).toBe("a");
        expect(await releaseLock(redis, "a")).toBe(true);
        expect(redis.store.has("seeker:lock")).toBe(false);
    });
});

describe("processChatActions", () => {
    it("joins pending chat and records JOINED", async () => {
        const s = setup([chatRow({ id: "c1", inviteLink: "https://t.me/lviv_chat" })]);
        await s.run();
        expect(s.reader.join).toHaveBeenCalledWith({ kind: "public", username: "lviv_chat" }, expect.any(Function));
        expect(s.repo.rows[0]).toMatchObject({ state: "JOINED", tgChatId: -1001n, title: "Львів чат", username: "lviv_chat", stateDetail: null });
        expect(s.edit).toHaveBeenCalledWith("c1", "Joined, reading from now on");
    });

    it("records AWAITING_APPROVAL and tells the person", async () => {
        const s = setup([chatRow({ id: "c1" })], async () => ({ state: "AWAITING_APPROVAL", tgChatId: -1002n, title: "Закритий" }));
        await s.run();
        expect(s.repo.rows[0]).toMatchObject({ state: "AWAITING_APPROVAL", tgChatId: -1002n });
        expect(s.edit).toHaveBeenCalledWith("c1", "The chat is closed, waiting for admin approval");
    });

    it("records FAILED with the reason", async () => {
        const s = setup([chatRow({ id: "c1", inviteLink: "https://t.me/+abc" })], async () => ({ state: "FAILED", detail: "the link has expired" }));
        await s.run();
        expect(s.repo.rows[0]).toMatchObject({ state: "FAILED", stateDetail: "the link has expired" });
        expect(s.edit).toHaveBeenCalledWith("c1", "Failed: the link has expired");
    });

    it("an unparsable stored link fails without touching Telegram or the daily count", async () => {
        const s = setup([chatRow({ id: "c1", inviteLink: "nonsense" })]);
        await s.run();
        expect(s.reader.join).not.toHaveBeenCalled();
        expect(s.repo.rows[0]).toMatchObject({ state: "FAILED", stateDetail: "not a chat link" });
        expect(await createJoinPacing(s.redis).joinsSince(T0 - DAY)).toEqual([]);
    });

    it("sixth join in a day waits for tomorrow", async () => {
        const rows = Array.from({ length: 6 }, (_, i) => chatRow({ id: `c${i}`, createdAt: new Date(T0 + i) }));
        let n = 0;
        const s = setup(rows, async () => ({ state: "JOINED", tgChatId: BigInt(-1000 - ++n), title: `Чат ${n}` }));
        for (let i = 0; i < 10; i++) {
            await s.run();
            s.advance(2 * MIN);
        }
        expect(s.reader.join).toHaveBeenCalledTimes(5);
        expect(rows[5]!.state).toBe("PENDING_JOIN");

        // Перезапуск процесу лічильник не скидає: він у Redis.
        s.setNow(T0 + DAY - MIN);
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(5);

        s.setNow(T0 + DAY + 1);
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(6);
        expect(rows[5]!.state).toBe("JOINED");
    });

    it("keeps at least a minute between two joins", async () => {
        const s = setup([chatRow({ id: "c1" }), chatRow({ id: "c2", createdAt: new Date(T0 + 1) })], async () => ({
            state: "FAILED", detail: "x",
        }));
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(1);
        s.advance(30_000);
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(1);
        s.advance(30_000);
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(2);
    });

    it("flood wait postpones without retry before seconds", async () => {
        let flood = true;
        const s = setup([chatRow({ id: "c1" }), chatRow({ id: "c2", state: "PENDING_LEAVE", tgChatId: -1009n })], async () => {
            if (flood) throw new ReaderFloodWait(300);
            return { state: "JOINED", tgChatId: -1001n, title: "Львів" };
        });
        s.reader.leave.mockImplementationOnce(async () => { throw new ReaderFloodWait(300); });
        await s.run();
        expect(s.repo.rows[0]!.state).toBe("PENDING_JOIN");
        expect(s.edit).not.toHaveBeenCalled();
        const calls = () => s.reader.join.mock.calls.length + s.reader.leave.mock.calls.length;
        const before = calls();

        flood = false;
        s.advance(301_999);
        await s.run();
        expect(calls()).toBe(before);

        s.advance(1);
        await s.run();
        expect(s.reader.leave).toHaveBeenCalledTimes(2);
        expect(s.repo.rows[1]!.state).toBe("LEFT");
        expect(s.repo.rows[0]!.state).toBe("JOINED");
    });

    it("flood wait counts from when Telegram answered, not from the start of the pass", async () => {
        let first = true;
        const s = setup([chatRow({ id: "c1" })], async () => {
            if (first) {
                first = false;
                s.advance(10_000); // запит ішов 10 с
                throw new ReaderFloodWait(300);
            }
            return { state: "JOINED", tgChatId: -1001n, title: "Львів" };
        });
        await s.run();
        s.setNow(T0 + 311_000);
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(1);
        s.setNow(T0 + 312_000);
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(2);
    });

    it("leave request leaves and marks LEFT", async () => {
        const s = setup([chatRow({ id: "c1", state: "PENDING_LEAVE", tgChatId: -1001n })]);
        await s.run();
        expect(s.reader.leave).toHaveBeenCalledWith(-1001n);
        expect(s.repo.rows[0]!.state).toBe("LEFT");
        expect(s.edit).toHaveBeenCalledWith("c1", "Left the chat");
    });

    it("a chat we never entered is marked LEFT without calling Telegram", async () => {
        const s = setup([chatRow({ id: "c1", state: "PENDING_LEAVE", tgChatId: null })]);
        await s.run();
        expect(s.reader.leave).not.toHaveBeenCalled();
        expect(s.repo.rows[0]!.state).toBe("LEFT");
    });

    it("a chat another row already reads is FAILED, not joined twice", async () => {
        const rows = [chatRow({ id: "old", state: "JOINED", tgChatId: -1001n }), chatRow({ id: "c1", inviteLink: "https://t.me/lviv_chat" })];
        const s = setup(rows, async (_link, guard) => {
            expect(await guard!(-1001n)).toBe(true);
            expect(await guard!(-1005n)).toBe(false);
            return { state: "FAILED", tgChatId: -1001n, detail: "Already added" };
        });
        await s.run();
        expect(rows[1]).toMatchObject({ state: "FAILED", stateDetail: "Already added", tgChatId: null });
        expect(rows[0]).toMatchObject({ state: "JOINED", tgChatId: -1001n });
        expect(s.edit).toHaveBeenCalledWith("c1", "Failed: Already added");
    });

    it("a join that lands in a chat another row reads (invite link) is FAILED without a unique crash", async () => {
        const rows = [chatRow({ id: "old", state: "JOINED", tgChatId: -1001n }), chatRow({ id: "c1", inviteLink: "https://t.me/+hash" })];
        const s = setup(rows, async () => ({ state: "JOINED", tgChatId: -1001n, title: "Львів" }));
        await s.run();
        expect(rows[1]).toMatchObject({ state: "FAILED", stateDetail: "Already added", tgChatId: null });
    });

    it("a chat deleted earlier can be added again", async () => {
        const rows = [chatRow({ id: "old", state: "LEFT", tgChatId: -1001n }), chatRow({ id: "c1" })];
        const s = setup(rows);
        await s.run();
        expect(rows[0]).toMatchObject({ state: "LEFT", tgChatId: null });
        expect(rows[1]).toMatchObject({ state: "JOINED", tgChatId: -1001n });
    });

    it("a fatal session error propagates and leaves the row untouched", async () => {
        const s = setup([chatRow({ id: "c1" })], async () => { throw new ReaderFatalError("AUTH_KEY_UNREGISTERED"); });
        await expect(s.run()).rejects.toBeInstanceOf(ReaderFatalError);
        expect(s.repo.rows[0]!.state).toBe("PENDING_JOIN");
    });

    it("a failed edit does not lose the state", async () => {
        const s = setup([chatRow({ id: "c1" })]);
        s.edit.mockRejectedValueOnce(new Error("message to edit not found"));
        await s.run();
        expect(s.repo.rows[0]!.state).toBe("JOINED");
    });
});

describe("purgeOld", () => {
    it("purge nulls text and author older than 90 days and keeps the row", async () => {
        const hits = [
            { id: "old", createdAt: new Date(T0 - 91 * DAY), text: "Шукаю роботу", authorTgId: 1n, authorName: "Оля", authorUsername: "olya" },
            { id: "new", createdAt: new Date(T0 - 89 * DAY), text: "Шукаю роботу", authorTgId: 2n, authorName: "Іра", authorUsername: "ira" },
        ];
        const repo = {
            purgeOlderThan: vi.fn(async (cutoff: Date) => {
                const old = hits.filter((h) => h.createdAt < cutoff);
                for (const h of old) Object.assign(h, { text: null, authorTgId: null, authorName: null, authorUsername: null });
                return old.length;
            }),
        };
        expect(await purgeOld(repo as never, new Date(T0))).toBe(1);
        expect(repo.purgeOlderThan).toHaveBeenCalledWith(new Date(T0 - 90 * DAY));
        expect(hits).toHaveLength(2);
        expect(hits[0]).toMatchObject({ text: null, authorTgId: null, authorName: null, authorUsername: null });
        expect(hits[1]).toMatchObject({ text: "Шукаю роботу", authorTgId: 2n });
    });
});

describe("schedulePurge", () => {
    afterEach(() => { vi.useRealTimers(); });

    it("purges at start and every 24 h without any reader, until stopped", async () => {
        vi.useFakeTimers();
        const purge = vi.fn(async () => {});
        const stop = schedulePurge(purge);
        await vi.advanceTimersByTimeAsync(0);
        expect(purge).toHaveBeenCalledTimes(1);
        expect(PURGE_INTERVAL_MS).toBe(DAY);
        await vi.advanceTimersByTimeAsync(DAY);
        expect(purge).toHaveBeenCalledTimes(2);
        stop();
        await vi.advanceTimersByTimeAsync(3 * DAY);
        expect(purge).toHaveBeenCalledTimes(2);
    });

    it("a failed purge does not stop the schedule", async () => {
        vi.useFakeTimers();
        const purge = vi.fn(async () => { throw new Error("db down"); });
        const stop = schedulePurge(purge);
        await vi.advanceTimersByTimeAsync(DAY);
        expect(purge).toHaveBeenCalledTimes(2);
        stop();
    });
});

describe("haltKey and config", () => {
    it("haltKey differs per session", () => {
        const a = haltKey("session-a");
        expect(a).toMatch(/^seeker:halted:[0-9a-f]{16}$/);
        expect(haltKey("session-b")).not.toBe(a);
        expect(haltKey("session-a")).toBe(a);
        expect(a).not.toContain("session-a");
    });

    it("parseApiId accepts only a positive integer", () => {
        expect(parseApiId("123456")).toBe(123456);
        expect(parseApiId(" 42 ")).toBe(42);
        for (const bad of [undefined, "", "abc", "0", "-5", "1.5", "12abc"]) expect(parseApiId(bad)).toBeNull();
    });
});

describe("createChatRouter", () => {
    const msg = (over: Partial<IncomingChatMessage> = {}): IncomingChatMessage => ({
        tgChatId: -1001n, messageId: 1, authorTgId: 5n, authorIsBot: false, authorName: "Оля", authorUsername: null,
        text: "Шукаю роботу", chatTitle: "назва з Telegram", ...over,
    });

    function routerSetup(rows: Row[]) {
        const repo = makeRepo(rows);
        const reader = makeReader(async () => ({ state: "FAILED", detail: "x" }));
        const edit = vi.fn(async () => {});
        const send = vi.fn(async (_chatId: string, _text: string) => {});
        let now = T0;
        const redis = new FakeRedis();
        const pacing = createJoinPacing(redis);
        const router = createChatRouter(repo as never, reader, { now: () => new Date(now), edit, send, pacing });
        return { repo, reader, edit, send, router, redis, pacing, advance: (ms: number) => { now += ms; } };
    }

    it("passes only messages from active joined chats, with the stored title", async () => {
        const s = routerSetup([
            chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, title: "Львів робота" }),
            chatRow({ id: "c2", state: "JOINED", tgChatId: -1002n, active: false }),
            chatRow({ id: "c3", state: "FAILED", tgChatId: -1003n }),
        ]);
        await s.router.refresh();
        expect(s.router.accept(msg())).toMatchObject({ chatTitle: "Львів робота" });
        expect(s.router.accept(msg({ tgChatId: -1002n }))).toBeNull();
        expect(s.router.accept(msg({ tgChatId: -1003n }))).toBeNull();
        expect(s.router.accept(msg({ tgChatId: -1777n }))).toBeNull();
    });

    it("an awaiting chat that shows up becomes JOINED and the person is told", async () => {
        const s = routerSetup([chatRow({ id: "c1", state: "AWAITING_APPROVAL", tgChatId: -1001n })]);
        await s.router.refresh();
        await s.router.onChatSeen(-1001n, "message");
        expect(s.repo.rows[0]).toMatchObject({ state: "JOINED", stateDetail: null });
        expect(s.edit).toHaveBeenCalledWith("c1", "Joined, reading from now on");
        expect(s.router.accept(msg())).not.toBeNull();
        await s.router.onChatSeen(-1001n, "message");
        expect(s.edit).toHaveBeenCalledTimes(1);
    });

    it("an UpdateChannel for an awaiting chat without membership does not mark it joined", async () => {
        const s = routerSetup([chatRow({ id: "c1", state: "AWAITING_APPROVAL", tgChatId: -1001n })]);
        await s.router.refresh();
        await s.router.onChatSeen(-1001n, "update");
        expect(s.reader.checkMembership).toHaveBeenCalledWith(-1001n);
        expect(s.repo.rows[0]!.state).toBe("AWAITING_APPROVAL");
        expect(s.edit).not.toHaveBeenCalled();
        expect(s.router.accept(msg())).toBeNull();
    });

    it("an UpdateChannel for an awaiting chat is confirmed through membership, rate-limited like invite checks", async () => {
        const s = routerSetup([
            chatRow({ id: "c1", state: "AWAITING_APPROVAL", tgChatId: -1001n }),
            chatRow({ id: "c2", state: "AWAITING_APPROVAL", inviteLink: "https://t.me/+hash2" }),
        ]);
        await s.router.refresh();
        await s.router.onChatSeen(-1001n, "update");
        // Загальна межа: раз на хвилину на всі перевірки (і членства, і запрошень).
        await s.router.onChatSeen(-1005n, "update");
        expect(s.reader.checkMembership).toHaveBeenCalledTimes(1);
        expect(s.reader.checkInvite).not.toHaveBeenCalled();
        s.advance(MIN);
        await s.router.onChatSeen(-1001n, "update");
        expect(s.reader.checkMembership).toHaveBeenCalledTimes(1); // той самий рядок — не частіше раз на 5 хв
        s.advance(5 * MIN);
        s.reader.checkMembership.mockResolvedValueOnce({ tgChatId: -1001n, title: "Схвалили", username: null });
        await s.router.onChatSeen(-1001n, "update");
        expect(s.reader.checkMembership).toHaveBeenCalledTimes(2);
        expect(s.repo.rows[0]).toMatchObject({ state: "JOINED", title: "Схвалили" });
        expect(s.edit).toHaveBeenCalledWith("c1", "Joined, reading from now on");
    });

    it("a flood wait from the membership check is shared with joins", async () => {
        const s = routerSetup([chatRow({ id: "c1", state: "AWAITING_APPROVAL", tgChatId: -1001n })]);
        await s.router.refresh();
        s.reader.checkMembership.mockRejectedValueOnce(new ReaderFloodWait(600));
        await s.router.onChatSeen(-1001n, "update");
        expect(await s.pacing.floodUntil()).toBe(T0 + 602_000);
        expect(s.repo.rows[0]!.state).toBe("AWAITING_APPROVAL");
        s.advance(6 * MIN);
        await s.router.onChatSeen(-1001n, "update");
        expect(s.reader.checkMembership).toHaveBeenCalledTimes(1);
        // Повідомлення з чату — доказ і без запиту.
        await s.router.onChatSeen(-1001n, "message");
        expect(s.repo.rows[0]!.state).toBe("JOINED");
    });

    it("an approved invite chat is found through the invite, at most once per five minutes", async () => {
        const s = routerSetup([chatRow({ id: "c1", state: "AWAITING_APPROVAL", inviteLink: "https://t.me/+hash1" })]);
        await s.router.refresh();
        s.reader.checkInvite.mockResolvedValueOnce(null as never);
        await s.router.onChatSeen(-1005n, "update");
        await s.router.onChatSeen(-1005n, "update");
        expect(s.reader.checkInvite).toHaveBeenCalledTimes(1);
        await s.router.onChatSeen(-1005n, "message");
        expect(s.reader.checkInvite).toHaveBeenCalledTimes(1);

        s.advance(5 * MIN);
        s.reader.checkInvite.mockResolvedValueOnce({ tgChatId: -1005n, title: "Закритий", username: null } as never);
        await s.router.onChatSeen(-1005n, "update");
        expect(s.reader.checkInvite).toHaveBeenCalledWith("hash1");
        expect(s.repo.rows[0]).toMatchObject({ state: "JOINED", tgChatId: -1005n, title: "Закритий" });
        expect(s.edit).toHaveBeenCalledWith("c1", "Joined, reading from now on");
    });

    it("a flood wait from the invite check is shared with joins and survives a restart", async () => {
        const s = routerSetup([chatRow({ id: "c1", state: "AWAITING_APPROVAL", inviteLink: "https://t.me/+hash1" })]);
        await s.router.refresh();
        s.reader.checkInvite.mockRejectedValueOnce(new ReaderFloodWait(600));
        await s.router.onChatSeen(-1005n, "update");
        expect(await s.pacing.floodUntil()).toBe(T0 + 602_000);

        // Новий роутер (перезапуск) теж не перевіряє до кінця очікування.
        const again = createChatRouter(s.repo as never, s.reader, { now: () => new Date(T0 + 601_000), edit: s.edit, pacing: createJoinPacing(s.redis) });
        await again.refresh();
        await again.onChatSeen(-1006n, "update");
        expect(s.reader.checkInvite).toHaveBeenCalledTimes(1);
    });

    it("checks at most one invite per minute across all rows", async () => {
        const rows = [1, 2, 3].map((i) => chatRow({ id: `c${i}`, state: "AWAITING_APPROVAL", inviteLink: `https://t.me/+hash${i}`, updatedAt: new Date(T0) }));
        const s = routerSetup(rows);
        await s.router.refresh();
        await s.router.onChatSeen(-1005n, "update");
        await s.router.onChatSeen(-1006n, "update");
        expect(s.reader.checkInvite).toHaveBeenCalledTimes(1);
        s.advance(59_000);
        await s.router.onChatSeen(-1007n, "update");
        expect(s.reader.checkInvite).toHaveBeenCalledTimes(1);
        s.advance(1_000);
        await s.router.onChatSeen(-1008n, "update");
        expect(s.reader.checkInvite).toHaveBeenCalledTimes(2);
        expect(s.reader.checkInvite.mock.calls.map((c) => c[0])).toEqual(["hash1", "hash2"]);
    });

    it("a request not approved in 14 days is FAILED and no longer checked", async () => {
        const rows = [
            chatRow({ id: "old", state: "AWAITING_APPROVAL", inviteLink: "https://t.me/+hashOld", updatedAt: new Date(T0 - 15 * DAY) }),
            chatRow({ id: "pub", state: "AWAITING_APPROVAL", tgChatId: -1009n, updatedAt: new Date(T0 - 15 * DAY) }),
            chatRow({ id: "fresh", state: "AWAITING_APPROVAL", inviteLink: "https://t.me/+hashNew", updatedAt: new Date(T0 - 13 * DAY) }),
        ];
        const s = routerSetup(rows);
        await s.router.refresh();
        expect(rows[0]).toMatchObject({ state: "FAILED", stateDetail: "Admin did not approve within 14 days" });
        expect(rows[1]).toMatchObject({ state: "FAILED", stateDetail: "Admin did not approve within 14 days" });
        expect(rows[2]!.state).toBe("AWAITING_APPROVAL");
        expect(s.edit).toHaveBeenCalledWith("old", "Failed: Admin did not approve within 14 days");
        expect(s.edit).toHaveBeenCalledWith("pub", "Failed: Admin did not approve within 14 days");
        await s.router.onChatSeen(-1005n, "update");
        expect(s.reader.checkInvite.mock.calls.map((c) => c[0])).toEqual(["hashNew"]);
    });

    it("a new message tells the person about approval, and a failed send never blocks the state", async () => {
        const rows = [chatRow({ id: "c1", state: "AWAITING_APPROVAL", tgChatId: -1001n, city: "Sambir", title: "Bukovel Robota" })];
        const s = routerSetup(rows);
        s.send.mockRejectedValueOnce(new Error("blocked"));
        await s.router.refresh();
        await s.router.onChatSeen(-1001n, "message");
        expect(s.repo.rows[0]!.state).toBe("JOINED");
        expect(s.send).toHaveBeenCalledWith("c1", "Approved: Bukovel Robota · Sambir — reading from now on");
    });

    it("a new message tells the person the request expired", async () => {
        const rows = [chatRow({ id: "old", state: "AWAITING_APPROVAL", city: "Sambir", title: "Bukovel Robota", inviteLink: "https://t.me/+h", updatedAt: new Date(T0 - 15 * DAY) })];
        const s = routerSetup(rows);
        await s.router.refresh();
        expect(rows[0]!.state).toBe("FAILED");
        expect(s.send).toHaveBeenCalledWith("old", "Not approved in 14 days: Bukovel Robota · Sambir");
    });
});

describe("queued joins", () => {
    const queuedEdits = (s: { edit: { mock: { calls: unknown[][] } } }) => s.edit.mock.calls.filter((c) => String(c[1]).startsWith("Queued"));

    it("estimateJoinTimes: the N-th queued row takes the N-th freed slot", () => {
        const recent = [T0, T0 + 2 * MIN, T0 + 4 * MIN, T0 + 6 * MIN, T0 + 8 * MIN];
        const now = T0 + 10 * MIN;
        expect(estimateJoinTimes(3, recent, null, now, 5)).toEqual([T0 + DAY, T0 + 2 * MIN + DAY, T0 + 4 * MIN + DAY]);
        expect(estimateJoinTimes(1, [], null, now, 5)).toEqual([now]);
        expect(estimateJoinTimes(1, [T0], T0 + 20 * MIN, now, 5)).toEqual([T0 + 20 * MIN]);
    });

    it("daily limit: the waiting row is told once with the expected time, not every pass", async () => {
        const rows = Array.from({ length: 6 }, (_, i) => chatRow({ id: `d${i}`, createdAt: new Date(T0 + i) }));
        let n = 0;
        const s = setup(rows, async () => ({ state: "JOINED", tgChatId: BigInt(-2000 - ++n), title: `Chat ${n}` }));
        for (let i = 0; i < 12; i++) {
            await s.run();
            s.advance(2 * MIN);
        }
        const q = queuedEdits(s);
        expect(q).toHaveLength(1);
        expect(q[0]).toEqual(["d5", "Queued — daily join limit reached (5 per day). Will join at about 12:00 tomorrow (Kyiv time)."]);
        expect(rows[5]!.stateDetail).toBe(`queued:${T0 + DAY}`);
        // Once a slot frees up the row joins and the marker is cleared.
        s.setNow(T0 + DAY + 1);
        await s.run();
        expect(rows[5]).toMatchObject({ state: "JOINED", stateDetail: null });
    });

    it("flood wait: queued rows get the wait-based message once", async () => {
        const s = setup([chatRow({ id: "f1" })], async () => { throw new ReaderFloodWait(300); });
        await s.run();
        expect(queuedEdits(s)).toHaveLength(0);
        s.advance(2 * MIN);
        await s.run();
        s.advance(MIN);
        await s.run();
        const q = queuedEdits(s);
        expect(q).toHaveLength(1);
        expect(q[0]![1]).toBe("Queued — Telegram asked us to wait. Will try at about 12:05 (Kyiv time).");
    });

    it("re-edits only when the estimate moves a lot", async () => {
        const rows = [chatRow({ id: "g1", stateDetail: `queued:${T0 + 5 * MIN}` })];
        const s = setup(rows, async () => ({ state: "FAILED", detail: "x" }));
        await s.redis.set("seeker:joins", JSON.stringify([T0 - 1000, T0 - 2000, T0 - 3000, T0 - 4000, T0 + 4 * MIN]));
        await s.run();
        expect(queuedEdits(s)).toHaveLength(1);
        expect(rows[0]!.stateDetail).toBe(`queued:${T0 - 4000 + DAY}`);
        s.advance(2 * MIN);
        await s.run();
        expect(queuedEdits(s)).toHaveLength(1);
    });

    it("a chat deleted while the queue notice is prepared is not revived and not edited", async () => {
        const rows = [chatRow({ id: "r1" })];
        const s = setup(rows, async () => ({ state: "FAILED", detail: "x" }));
        await s.redis.set("seeker:joins", JSON.stringify([T0 - 1000, T0 - 2000, T0 - 3000, T0 - 4000, T0 - 5000, T0 - 6000, T0 - 7000, T0 - 8000, T0 - 9000, T0 - 10000]));
        const original = s.repo.pendingChatActions.getMockImplementation()!;
        s.repo.pendingChatActions.mockImplementationOnce(async () => {
            const read = (await original()).map((r) => ({ ...r }));
            rows[0]!.state = "PENDING_LEAVE"; // the recruiter deleted the chat right after the list was read
            return read;
        });
        s.setNow(T0);
        await s.run();
        expect(rows[0]!.state).toBe("PENDING_LEAVE");
        expect(queuedEdits(s)).toHaveLength(0);
    });
});

describe("parseMaxJoinsPerDay", () => {
    it("defaults to 10 when unset, clamps to 1..20, and flags garbage without throwing", () => {
        expect(parseMaxJoinsPerDay(undefined)).toEqual({ value: 10, invalid: false });
        expect(parseMaxJoinsPerDay("  ")).toEqual({ value: 10, invalid: false });
        expect(parseMaxJoinsPerDay("7")).toEqual({ value: 7, invalid: false });
        expect(parseMaxJoinsPerDay("0")).toEqual({ value: 1, invalid: false });
        expect(parseMaxJoinsPerDay("-3")).toEqual({ value: 1, invalid: false });
        expect(parseMaxJoinsPerDay("50")).toEqual({ value: 20, invalid: false });
        expect(parseMaxJoinsPerDay("abc")).toEqual({ value: 10, invalid: true });
        expect(parseMaxJoinsPerDay("2.5")).toEqual({ value: 10, invalid: true });
    });

    it("the queue estimate follows the configured limit", () => {
        const recent = Array.from({ length: 10 }, (_, i) => T0 + i * 2 * MIN);
        expect(estimateJoinTimes(1, recent, null, T0 + 30 * MIN, 10)).toEqual([T0 + DAY]);
        expect(estimateJoinTimes(1, recent.slice(0, 5), null, T0 + 30 * MIN, 10)).toEqual([T0 + 30 * MIN]);
    });
});
