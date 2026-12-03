import { afterEach, describe, expect, it, vi } from "vitest";
import type { ParsedChatLink } from "../links.js";
import type { IncomingChatMessage } from "../pipeline.js";
import type { ChatInfo, HistoryResult, InspectResult, JoinResult, JoinTarget, MemberState, ReaderPort } from "../reader.js";

vi.mock("../../db/core.js", () => ({ default: {} }));

const { ReaderFatalError, ReaderFloodWait, ReaderRestricted, ReaderTimeout } = await import("../reader.js");
const {
    acquireLock, renewLock, releaseLock, haltKey, parseApiId, createJoinPacing, processChatActions, purgeOld, schedulePurge, PURGE_INTERVAL_MS,
    createChatRouter, createCheckLimiter, catchUpChats, createCatchUpScheduler, mergeCursors, RENEW_LOCK_SCRIPT, RELEASE_LOCK_SCRIPT, parseMaxJoinsPerDay,
    fetchSince, pollChat, pollableChats, parsePollPerHour, createDeliveredIds, createPollCursors,
} = await import("../runtime.js");
const { createHistoryGate: makeGate } = await import("../history-gate.js");
/** Межа зі своїм годинником: пауза між запитами посуває лише його (годинник тесту стоїть). */
const createHistoryGate = (budget: number, _now: () => number) => {
    let t = T0;
    return makeGate({ budget, now: () => t, sleep: async (ms) => { t += ms; }, random: () => 0 });
};
const { kyivWallToUtc } = await import("../join-window.js");

const T0 = new Date("2026-12-02T10:00:00Z").getTime(); // 12:00 Київ
const MIN = 60_000;
const DAY = 86_400_000;
const REMOVED = "Removed from the chat (captcha or admin?)";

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
    active: boolean; state: string; stateDetail: string | null; createdAt: Date; updatedAt: Date; lastSeenMessageId: number | null;
};

function chatRow(over: Partial<Row> & { id: string }): Row {
    return {
        tgChatId: null, username: null, title: null, inviteLink: `https://t.me/chat_${over.id}`, city: "Lviv",
        active: true, state: "PENDING_JOIN", stateDetail: null, createdAt: new Date(T0), updatedAt: new Date(T0), lastSeenMessageId: null, ...over,
    };
}

function makeRepo(rows: Row[], cities: { city: string; active: boolean }[] = []) {
    const repo = {
        rows,
        cities,
        pendingChatActions: vi.fn(async () => rows.filter((r) => r.state === "PENDING_JOIN" || r.state === "PENDING_LEAVE")),
        chatsInStates: vi.fn(async (states: string[]) => rows.filter((r) => states.includes(r.state))),
        chatByTgId: vi.fn(async (tg: bigint) => rows.find((r) => r.tgChatId === tg) ?? null),
        getChat: vi.fn(async (id: string) => rows.find((r) => r.id === id) ?? null),
        listCities: vi.fn(async () => cities),
        setQueuedDetail: vi.fn(async (id: string, stateDetail: string | null) => {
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
        markRemoved: vi.fn(async (id: string, detail: string) => {
            const r = rows.find((x) => x.id === id);
            if (!r || r.state !== "JOINED") return false;
            Object.assign(r, { state: "FAILED", stateDetail: detail });
            return true;
        }),
        restoreRemoved: vi.fn(async (id: string, detail: string, patch: Partial<Row>) => {
            const r = rows.find((x) => x.id === id);
            if (!r || r.state !== "FAILED" || r.stateDetail !== detail) return false;
            Object.assign(r, patch, { state: "JOINED", stateDetail: null });
            return true;
        }),
        bumpLastSeen: vi.fn(async (tg: bigint, id: number) => {
            const r = rows.find((x) => x.tgChatId === tg && x.state === "JOINED");
            if (r && (r.lastSeenMessageId === null || r.lastSeenMessageId < id)) r.lastSeenMessageId = id;
        }),
        purgeOlderThan: vi.fn(async () => 0),
    };
    return repo;
}

/** Ціль вступу з посилання — як після inspect «треба вступати». */
const targetOf = (link: ParsedChatLink): JoinTarget =>
    link.kind === "public"
        ? { kind: "channel", channelId: "1", accessHash: "2", info: { tgChatId: -1001n, title: "t" } }
        : { kind: "invite", hash: link.kind === "invite" ? link.hash : "", info: null };

type JoinFn = (target: JoinTarget) => Promise<JoinResult>;
type InspectFn = (link: ParsedChatLink, guard?: (id: bigint) => Promise<boolean>) => Promise<InspectResult>;

function makeReader(join: JoinFn, inspect: InspectFn = async (link) => ({ kind: "joinable", target: targetOf(link) })) {
    return {
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
        inspect: vi.fn(inspect),
        join: vi.fn(join),
        leave: vi.fn(async () => {}),
        checkInvite: vi.fn(async (_hash: string): Promise<ChatInfo | null> => null),
        checkMembership: vi.fn(async (_tgChatId: bigint): Promise<ChatInfo | null> => null),
        memberState: vi.fn(async (_tgChatId: bigint): Promise<MemberState> => ({ state: "unknown" })),
        history: vi.fn(async (_tg: bigint, _min: number, _limit: number): Promise<HistoryResult> => ({ kind: "ok", items: [] })),
    } satisfies ReaderPort;
}

const joinedLviv: JoinFn = async () => ({ state: "JOINED", tgChatId: -1001n, title: "Львів чат", username: "lviv_chat" });

function setup(rows: Row[], join: JoinFn = joinedLviv, o: { inspect?: InspectFn; cities?: { city: string; active: boolean }[]; random?: () => number; max?: number; start?: number } = {}) {
    const redis = new FakeRedis();
    const repo = makeRepo(rows, o.cities ?? []);
    const reader = makeReader(join, o.inspect);
    const edit = vi.fn(async (_chatId: string, _text: string) => {});
    const send = vi.fn(async (_chatId: string, _text: string, _opts?: { captcha?: boolean }) => {});
    const notifyGroup = vi.fn(async (_text: string, _opts?: { captchaChatId?: string }) => {});
    let now = o.start ?? T0;
    let limiter = createCheckLimiter();
    const prechecked = new Map<string, number>();
    let random = o.random ?? (() => 0.5);
    const run = () =>
        processChatActions(repo as never, reader, {
            maxJoinsPerDay: o.max ?? 5, now: () => new Date(now), edit, send, notifyGroup, pacing: createJoinPacing(redis), limiter, random: () => random(), prechecked,
        });
    return {
        redis, repo, reader, edit, send, notifyGroup, run, prechecked,
        pacing: () => createJoinPacing(redis),
        advance: (ms: number) => { now += ms; },
        setNow: (ms: number) => { now = ms; },
        now: () => now,
        setRandom: (r: () => number) => { random = r; },
        /** Як після рестарту: межа перевірок і «вже перевірені» — нові. */
        restart: () => { limiter = createCheckLimiter(); prechecked.clear(); },
    };
}

const queuedEdits = (s: { edit: { mock: { calls: unknown[][] } } }) => s.edit.mock.calls.filter((c) => String(c[1]).startsWith("Queued"));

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
    it("checks first, then joins a pending chat and records JOINED", async () => {
        const s = setup([chatRow({ id: "c1", inviteLink: "https://t.me/lviv_chat" })]);
        await s.run();
        expect(s.reader.inspect).toHaveBeenCalledWith({ kind: "public", username: "lviv_chat" }, expect.any(Function));
        expect(s.reader.join).toHaveBeenCalledTimes(1);
        expect(s.repo.rows[0]).toMatchObject({ state: "JOINED", tgChatId: -1001n, title: "Львів чат", username: "lviv_chat", stateDetail: null });
        expect(s.edit).toHaveBeenCalledWith("c1", "Joined, reading from now on");
        expect(await s.pacing().joinsSince(T0 - DAY)).toEqual([T0]);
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
        expect(s.reader.inspect).not.toHaveBeenCalled();
        expect(s.reader.join).not.toHaveBeenCalled();
        expect(s.repo.rows[0]).toMatchObject({ state: "FAILED", stateDetail: "not a chat link" });
        expect(await s.pacing().joinsSince(T0 - DAY)).toEqual([]);
    });

    it("already a member (joined by hand on the phone): JOINED without a join request, no slot, no gap", async () => {
        const s = setup([chatRow({ id: "c1", inviteLink: "https://t.me/+hash" })], joinedLviv, {
            inspect: async () => ({ kind: "member", info: { tgChatId: -1007n, title: "Капча чат", username: null } }),
        });
        await s.run();
        expect(s.reader.join).not.toHaveBeenCalled();
        expect(s.repo.rows[0]).toMatchObject({ state: "JOINED", tgChatId: -1007n, title: "Капча чат", stateDetail: null });
        expect(s.edit).toHaveBeenCalledWith("c1", "Joined, reading from now on");
        expect(await s.pacing().joinsSince(T0 - DAY)).toEqual([]);
        expect(await s.pacing().nextJoinAt()).toBeNull();
    });

    it("a broadcast channel is FAILED without a join and without a counted attempt", async () => {
        const s = setup([chatRow({ id: "c1" })], joinedLviv, { inspect: async () => ({ kind: "channel", info: { tgChatId: -1009n, title: "Новини" }, member: false }) });
        await s.run();
        expect(s.reader.join).not.toHaveBeenCalled();
        expect(s.reader.leave).not.toHaveBeenCalled();
        expect(s.repo.rows[0]).toMatchObject({ state: "FAILED", stateDetail: "This is a channel, not a chat" });
        expect(s.edit).toHaveBeenCalledWith("c1", "Failed: This is a channel, not a chat");
        expect(await s.pacing().joinsSince(T0 - DAY)).toEqual([]);
    });

    it("a channel the account is already in is left, unless another row reads it", async () => {
        const s = setup([chatRow({ id: "c1" })], joinedLviv, { inspect: async () => ({ kind: "channel", info: { tgChatId: -1009n }, member: true }) });
        await s.run();
        expect(s.reader.leave).toHaveBeenCalledWith(-1009n);

        const t = setup([chatRow({ id: "old", state: "JOINED", tgChatId: -1009n }), chatRow({ id: "c1" })], joinedLviv, {
            inspect: async () => ({ kind: "channel", info: { tgChatId: -1009n }, member: true }),
        });
        await t.run();
        expect(t.repo.rows[1]!.state).toBe("FAILED");
        expect(t.reader.leave).not.toHaveBeenCalled();
    });

    it("random 4–15 min gap between joins, persisted in Redis so a restart does not shorten it", async () => {
        const rows = [chatRow({ id: "c1" }), chatRow({ id: "c2", createdAt: new Date(T0 + 1) })];
        let n = 0;
        const s = setup(rows, async () => ({ state: "JOINED", tgChatId: BigInt(-1100 - ++n) }), { random: () => 0.5 });
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(1);
        expect(await s.pacing().nextJoinAt()).toBe(T0 + 9.5 * MIN);
        s.restart();
        s.setRandom(() => 0); // новий жереб після рестарту нічого не скорочує
        s.setNow(T0 + 9.5 * MIN - 1000);
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(1);
        // c2 перевірено «а чи ми вже там» на попередньому проході: межа перевірок — раз на хвилину.
        s.setNow(T0 + 9.5 * MIN + MIN);
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(2);
        expect(await s.pacing().nextJoinAt()).toBe(T0 + 10.5 * MIN + 4 * MIN);
    });

    it("the gap is uniform between 4 and 15 minutes", async () => {
        for (const [r, gap] of [[0, 4 * MIN], [1, 15 * MIN], [0.25, 6.75 * MIN]] as const) {
            const s = setup([chatRow({ id: "c1" })], joinedLviv, { random: () => r });
            await s.run();
            expect(await s.pacing().nextJoinAt()).toBe(T0 + gap);
        }
    });

    it("joins only 09:00–22:00 Kyiv; outside, the next morning + random 0–30 min, kept across restarts", async () => {
        const night = kyivWallToUtc(2026, 12, 2, 22, 30);
        const s = setup([chatRow({ id: "c1" })], joinedLviv, { start: night, random: () => 0.5 });
        await s.run();
        expect(s.reader.join).not.toHaveBeenCalled();
        const morning = kyivWallToUtc(2026, 12, 3, 9, 0);
        expect(await s.pacing().nextJoinAt()).toBe(morning + 15 * MIN);
        expect(queuedEdits(s).at(-1)![1]).toBe("Queued — the reader joins chats only 09:00–22:00 Kyiv time. Will join at about 09:15 tomorrow (Kyiv time).");

        s.restart();
        s.setRandom(() => 0);
        s.setNow(night + MIN);
        await s.run();
        expect(await s.pacing().nextJoinAt()).toBe(morning + 15 * MIN);
        s.setNow(morning + 14 * MIN);
        await s.run();
        expect(s.reader.join).not.toHaveBeenCalled();
        s.setNow(morning + 15 * MIN);
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(1);
    });

    it("the daily limit stays: the sixth join waits for a free slot", async () => {
        const rows = [chatRow({ id: "c1" })];
        const s = setup(rows);
        await s.redis.set("seeker:joins", JSON.stringify([T0 - 5 * MIN, T0 - 4 * MIN, T0 - 3 * MIN, T0 - 2 * MIN, T0 - 60 * MIN]));
        await s.redis.set("seeker:next-join-at", String(T0 - MIN));
        await s.run();
        expect(s.reader.join).not.toHaveBeenCalled();
        s.setNow(T0 - 60 * MIN + DAY + 1);
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(1);
    });

    it("PEER_FLOOD: joins stop for 24 h, one group notice, reading is not halted", async () => {
        const rows = [chatRow({ id: "c1" }), chatRow({ id: "c2", createdAt: new Date(T0 + 1) })];
        const s = setup(rows, async () => { throw new ReaderRestricted("PEER_FLOOD"); });
        await s.run();
        expect(await s.pacing().restrictedUntil()).toBe(T0 + DAY);
        expect(s.notifyGroup).toHaveBeenCalledTimes(1);
        expect(s.notifyGroup.mock.calls[0]![0]).toBe("Telegram limited the reader account for joining. Joins paused until ~12:00 tomorrow (Kyiv time); reading continues.");
        expect(rows[0]!.state).toBe("PENDING_JOIN");
        for (let i = 0; i < 20; i++) {
            s.advance(60 * MIN);
            await s.run();
        }
        expect(s.reader.join).toHaveBeenCalledTimes(1);
        expect(s.notifyGroup).toHaveBeenCalledTimes(1);
        s.setNow(T0 + DAY + MIN);
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(2);
        // Друге обмеження — нова пауза і нове (одне) повідомлення.
        expect(s.notifyGroup).toHaveBeenCalledTimes(2);
    });

    it("a paused chat or a paused city is never checked or joined; the person is told once; Resume resumes the queue", async () => {
        const rows = [chatRow({ id: "p1", active: false }), chatRow({ id: "p2", city: "Sambir", createdAt: new Date(T0 + 1) })];
        const s = setup(rows, joinedLviv, { cities: [{ city: "Sambir", active: false }] });
        for (let i = 0; i < 3; i++) {
            await s.run();
            s.advance(2 * MIN);
        }
        expect(s.reader.inspect).not.toHaveBeenCalled();
        expect(s.reader.join).not.toHaveBeenCalled();
        expect(rows.map((r) => r.stateDetail)).toEqual(["queued:paused", "queued:paused"]);
        expect(s.edit.mock.calls.filter((c) => c[1] === "Queued — the chat or its city is paused. The reader will join after Resume.")).toHaveLength(2);
        s.repo.cities[0]!.active = true;
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(1);
        expect(rows[1]!.state).toBe("JOINED");
        expect(rows[0]!.state).toBe("PENDING_JOIN");
    });

    it("while the queue waits, one row is checked once: already a member → JOINED without a slot", async () => {
        const rows = [chatRow({ id: "c1", inviteLink: "https://t.me/+h1" }), chatRow({ id: "c2", inviteLink: "https://t.me/+h2", createdAt: new Date(T0 + 1) })];
        const s = setup(rows, joinedLviv, {
            inspect: async (link) => (link.kind === "invite" && link.hash === "h2"
                ? { kind: "member", info: { tgChatId: -1202n, title: "Вручну" } }
                : { kind: "joinable", target: targetOf(link) }),
        });
        await s.redis.set("seeker:next-join-at", String(T0 + 10 * MIN));
        await s.run(); // c1 — не член, лишається в черзі
        expect(s.reader.inspect).toHaveBeenCalledTimes(1);
        expect(rows[0]!.state).toBe("PENDING_JOIN");
        await s.run(); // межа раз на хвилину
        expect(s.reader.inspect).toHaveBeenCalledTimes(1);
        s.advance(MIN);
        await s.run();
        expect(rows[1]).toMatchObject({ state: "JOINED", tgChatId: -1202n });
        s.advance(MIN);
        await s.run(); // c1 уже перевірено в цьому процесі
        expect(s.reader.inspect).toHaveBeenCalledTimes(2);
        expect(s.reader.join).not.toHaveBeenCalled();
        expect(await s.pacing().joinsSince(T0 - DAY)).toEqual([]);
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
        const calls = () => s.reader.inspect.mock.calls.length + s.reader.join.mock.calls.length + s.reader.leave.mock.calls.length;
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

    it("flood wait from a join counts from when Telegram answered", async () => {
        let first = true;
        const s = setup([chatRow({ id: "c1" })], async () => {
            if (first) {
                first = false;
                s.advance(10_000); // запит ішов 10 с
                throw new ReaderFloodWait(900);
            }
            return { state: "JOINED", tgChatId: -1001n, title: "Львів" };
        });
        await s.run();
        expect(await s.pacing().floodUntil()).toBe(T0 + 10_000 + 902_000);
        s.setNow(T0 + 911_000);
        await s.run();
        expect(s.reader.join).toHaveBeenCalledTimes(1);
        s.setNow(T0 + 912_000);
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
        const s = setup(rows, joinedLviv, {
            inspect: async (_link, guard) => {
                expect(await guard!(-1001n)).toBe(true);
                expect(await guard!(-1005n)).toBe(false);
                return { kind: "duplicate", tgChatId: -1001n };
            },
        });
        await s.run();
        expect(s.reader.join).not.toHaveBeenCalled();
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

describe("I passed the captcha (recheck)", () => {
    it("already back in the chat: JOINED, «Back in …» to the person and the group, no join and no slot", async () => {
        const rows = [chatRow({ id: "r1", state: "PENDING_JOIN", stateDetail: "recheck", title: "Робота Самбір", city: "Sambir", tgChatId: -1301n })];
        const s = setup(rows, joinedLviv, { inspect: async () => ({ kind: "member", info: { tgChatId: -1301n, title: "Робота Самбір" } }), start: kyivWallToUtc(2026, 12, 2, 23, 30) });
        await s.run();
        expect(s.reader.join).not.toHaveBeenCalled();
        expect(rows[0]).toMatchObject({ state: "JOINED", stateDetail: null });
        expect(s.send).toHaveBeenCalledWith("r1", "Back in Робота Самбір · Sambir — reading again.", undefined);
        expect(s.notifyGroup).toHaveBeenCalledWith("Back in Робота Самбір · Sambir — reading again.", undefined);
        expect(await s.pacing().joinsSince(T0 - DAY)).toEqual([]);
    });

    it("still not a member: back to FAILED «Removed…» with the button again, never a join", async () => {
        const rows = [chatRow({ id: "r1", state: "PENDING_JOIN", stateDetail: "recheck", title: "Робота Самбір", city: "Sambir", tgChatId: -1301n })];
        const s = setup(rows);
        await s.run();
        expect(s.reader.inspect).toHaveBeenCalledTimes(1);
        expect(s.reader.join).not.toHaveBeenCalled();
        expect(rows[0]).toMatchObject({ state: "FAILED", stateDetail: REMOVED });
        const text = "The reader is still not in Робота Самбір · Sambir. Open the chat on the reader's phone, pass the captcha, then tap the button below.";
        expect(s.send).toHaveBeenCalledWith("r1", text, { captcha: true });
        expect(s.notifyGroup).toHaveBeenCalledWith(text, { captchaChatId: "r1" });
    });
});

describe("queued joins", () => {
    it("daily limit: the waiting row is told once with the expected time, not every pass", async () => {
        const rows = [chatRow({ id: "d1" })];
        const s = setup(rows, joinedLviv);
        await s.redis.set("seeker:joins", JSON.stringify([T0 - 50 * MIN, T0 - 40 * MIN, T0 - 30 * MIN, T0 - 20 * MIN, T0 - 10 * MIN]));
        await s.redis.set("seeker:next-join-at", String(T0 - MIN));
        for (let i = 0; i < 5; i++) {
            await s.run();
            s.advance(2 * MIN);
        }
        const q = queuedEdits(s);
        expect(q).toHaveLength(1);
        expect(q[0]).toEqual(["d1", "Queued — daily join limit reached (5 per day). Will join at about 11:10 tomorrow (Kyiv time)."]);
        expect(rows[0]!.stateDetail).toBe(`queued:${T0 - 50 * MIN + DAY}`);
        s.setNow(T0 - 50 * MIN + DAY + 1);
        await s.run();
        expect(rows[0]).toMatchObject({ state: "JOINED", stateDetail: null });
    });

    it("the gap: rows behind are told about when, roughly a mean gap apart", async () => {
        const rows = [chatRow({ id: "a" }), chatRow({ id: "b", createdAt: new Date(T0 + 1) }), chatRow({ id: "c", createdAt: new Date(T0 + 2) })];
        const s = setup(rows, joinedLviv, { random: () => 0 });
        await s.run(); // a вступає, наступний — через 4 хв
        s.advance(5_000);
        await s.run();
        const q = queuedEdits(s);
        expect(q.map((c) => c[0])).toEqual(["b", "c"]);
        expect(rows[1]!.stateDetail).toBe(`queued:${T0 + 4 * MIN}`);
        expect(rows[2]!.stateDetail).toBe(`queued:${T0 + 4 * MIN + 9.5 * MIN}`);
        expect(q[0]![1]).toBe("Queued — will join at about 12:04 (Kyiv time).");
    });

    it("flood wait: queued rows get the wait-based message once", async () => {
        const s = setup([chatRow({ id: "f1" })], async () => { throw new ReaderFloodWait(1200); });
        await s.run();
        expect(queuedEdits(s)).toHaveLength(0);
        s.advance(2 * MIN);
        await s.run();
        s.advance(MIN);
        await s.run();
        const q = queuedEdits(s);
        expect(q).toHaveLength(1);
        expect(q[0]![1]).toBe("Queued — Telegram asked us to wait. Will try at about 12:20 (Kyiv time).");
    });

    it("a chat deleted while the queue notice is prepared is not revived and not edited", async () => {
        const rows = [chatRow({ id: "r1" })];
        const s = setup(rows, joinedLviv);
        await s.redis.set("seeker:joins", JSON.stringify([T0 - 1000, T0 - 2000, T0 - 3000, T0 - 4000, T0 - 5000]));
        const original = s.repo.pendingChatActions.getMockImplementation()!;
        s.repo.pendingChatActions.mockImplementationOnce(async () => {
            const read = (await original()).map((r) => ({ ...r }));
            rows[0]!.state = "PENDING_LEAVE"; // the recruiter deleted the chat right after the list was read
            return read;
        });
        await s.run();
        expect(rows[0]!.state).toBe("PENDING_LEAVE");
        expect(queuedEdits(s)).toHaveLength(0);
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

    function routerSetup(rows: Row[], random = () => 0) {
        const repo = makeRepo(rows);
        const reader = makeReader(async () => ({ state: "FAILED", detail: "x" }));
        const edit = vi.fn(async () => {});
        const send = vi.fn(async (_chatId: string, _text: string, _opts?: { captcha?: boolean }) => {});
        const notifyGroup = vi.fn(async (_text: string, _opts?: { captchaChatId?: string }) => {});
        let now = T0;
        const redis = new FakeRedis();
        const pacing = createJoinPacing(redis);
        const limiter = createCheckLimiter();
        const router = createChatRouter(repo as never, reader, { now: () => new Date(now), edit, send, notifyGroup, pacing, limiter, random });
        return { repo, reader, edit, send, notifyGroup, router, redis, pacing, advance: (ms: number) => { now += ms; } };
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
        expect(s.router.knows(-1002n)).toBe(true); // курсор догону рухаємо й на паузі
        expect(s.router.knows(-1003n)).toBe(false);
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

    it("checks are rate-limited: once a minute overall, a random 4–9 min per row", async () => {
        const s = routerSetup([
            chatRow({ id: "c1", state: "AWAITING_APPROVAL", tgChatId: -1001n }),
            chatRow({ id: "c2", state: "AWAITING_APPROVAL", inviteLink: "https://t.me/+hash2" }),
        ], () => 0.5); // 6,5 хв на рядок
        await s.router.refresh();
        await s.router.onChatSeen(-1001n, "update");
        await s.router.onChatSeen(-1005n, "update");
        expect(s.reader.checkMembership).toHaveBeenCalledTimes(1);
        expect(s.reader.checkInvite).not.toHaveBeenCalled();
        s.advance(6 * MIN);
        await s.router.onChatSeen(-1001n, "update");
        expect(s.reader.checkMembership).toHaveBeenCalledTimes(1);
        s.advance(MIN / 2);
        s.reader.checkMembership.mockResolvedValueOnce({ tgChatId: -1001n, title: "Схвалили", username: null });
        await s.router.onChatSeen(-1001n, "update");
        expect(s.reader.checkMembership).toHaveBeenCalledTimes(2);
        expect(s.repo.rows[0]).toMatchObject({ state: "JOINED", title: "Схвалили" });
    });

    it("a flood wait from a check is shared with joins", async () => {
        const s = routerSetup([chatRow({ id: "c1", state: "AWAITING_APPROVAL", tgChatId: -1001n })]);
        await s.router.refresh();
        s.reader.checkMembership.mockRejectedValueOnce(new ReaderFloodWait(600));
        await s.router.onChatSeen(-1001n, "update");
        expect(await s.pacing.floodUntil()).toBe(T0 + 602_000);
        s.advance(6 * MIN);
        await s.router.onChatSeen(-1001n, "update");
        expect(s.reader.checkMembership).toHaveBeenCalledTimes(1);
        await s.router.onChatSeen(-1001n, "message");
        expect(s.repo.rows[0]!.state).toBe("JOINED");
    });

    it("an approved invite chat is found through the invite", async () => {
        const s = routerSetup([chatRow({ id: "c1", state: "AWAITING_APPROVAL", inviteLink: "https://t.me/+hash1" })]);
        await s.router.refresh();
        await s.router.onChatSeen(-1005n, "update");
        await s.router.onChatSeen(-1005n, "update");
        expect(s.reader.checkInvite).toHaveBeenCalledTimes(1);
        s.advance(4 * MIN);
        s.reader.checkInvite.mockResolvedValueOnce({ tgChatId: -1005n, title: "Закритий", username: null } as never);
        await s.router.onChatSeen(-1005n, "update");
        expect(s.reader.checkInvite).toHaveBeenCalledWith("hash1");
        expect(s.repo.rows[0]).toMatchObject({ state: "JOINED", tgChatId: -1005n, title: "Закритий" });
    });

    it("a request not approved in 14 days is FAILED and the person is told", async () => {
        const rows = [chatRow({ id: "old", state: "AWAITING_APPROVAL", city: "Sambir", title: "Bukovel Robota", inviteLink: "https://t.me/+h", updatedAt: new Date(T0 - 15 * DAY) })];
        const s = routerSetup(rows);
        await s.router.refresh();
        expect(rows[0]).toMatchObject({ state: "FAILED", stateDetail: "Admin did not approve within 14 days" });
        expect(s.send).toHaveBeenCalledWith("old", "Not approved in 14 days: Bukovel Robota · Sambir", undefined);
    });

    it("removed from a read chat (UpdateChannel → membership check): FAILED, the person and the group get the captcha notice", async () => {
        const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, title: "Робота Самбір", city: "Sambir" })];
        const s = routerSetup(rows);
        await s.router.refresh();
        s.reader.memberState.mockResolvedValueOnce({ state: "removed", code: "CHANNEL_FORBIDDEN" });
        await s.router.onChatSeen(-1001n, "update");
        expect(s.reader.memberState).toHaveBeenCalledWith(-1001n);
        expect(rows[0]).toMatchObject({ state: "FAILED", stateDetail: REMOVED, tgChatId: -1001n });
        const text = "Removed from Робота Самбір · Sambir. Open the chat on the reader's phone, pass the captcha, then tap the button below.";
        expect(s.send).toHaveBeenCalledWith("c1", text, { captcha: true });
        expect(s.notifyGroup).toHaveBeenCalledWith(text, { captchaChatId: "c1" });
        expect(s.router.accept(msg())).toBeNull();
    });

    it("an unknown membership answer changes nothing; a message from a read chat costs no request", async () => {
        const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n })];
        const s = routerSetup(rows);
        await s.router.refresh();
        await s.router.onChatSeen(-1001n, "message");
        expect(s.reader.memberState).not.toHaveBeenCalled();
        await s.router.onChatSeen(-1001n, "update");
        expect(s.reader.memberState).toHaveBeenCalledTimes(1);
        expect(rows[0]!.state).toBe("JOINED");
        expect(s.notifyGroup).not.toHaveBeenCalled();
    });

    it("periodic membership check: one chat per random 4–9 min, removal detected", async () => {
        const rows = [chatRow({ id: "a", state: "JOINED", tgChatId: -1001n }), chatRow({ id: "b", state: "JOINED", tgChatId: -1002n, active: false })];
        const s = routerSetup(rows); // random 0 → 4 хв
        await s.router.refresh();
        await s.router.periodicCheck();
        expect(s.reader.memberState).not.toHaveBeenCalled();
        s.advance(4 * MIN - 1);
        await s.router.periodicCheck();
        expect(s.reader.memberState).not.toHaveBeenCalled();
        s.advance(1);
        await s.router.periodicCheck();
        await s.router.periodicCheck();
        expect(s.reader.memberState).toHaveBeenCalledTimes(1);
        s.advance(4 * MIN);
        s.reader.memberState.mockResolvedValueOnce({ state: "removed", code: "LEFT" });
        await s.router.periodicCheck();
        expect(s.reader.memberState.mock.calls.map((c) => c[0])).toEqual([-1001n, -1002n]);
        expect(rows[1]).toMatchObject({ state: "FAILED", stateDetail: REMOVED });
        expect(s.notifyGroup).toHaveBeenCalledTimes(1);
    });

    it("a message sent after the removal brings the chat back: JOINED, DM «Back in …», the message is read; the group only after a confirming check", async () => {
        const rows = [chatRow({ id: "c1", state: "FAILED", stateDetail: REMOVED, tgChatId: -1001n, title: "Робота Самбір", city: "Sambir", updatedAt: new Date(T0) })];
        const s = routerSetup(rows);
        await s.router.refresh();
        expect(s.router.accept(msg())).toBeNull();
        await s.router.onChatSeen(-1001n, "message", T0 + 30_000);
        expect(rows[0]).toMatchObject({ state: "JOINED", stateDetail: null });
        expect(s.send).toHaveBeenCalledWith("c1", "Back in Робота Самбір · Sambir — reading again.", undefined);
        expect(s.notifyGroup).not.toHaveBeenCalled();
        expect(s.router.accept(msg())).toMatchObject({ chatTitle: "Робота Самбір" });
        await s.router.onChatSeen(-1001n, "message", T0 + 40_000);
        expect(s.send).toHaveBeenCalledTimes(1);
        // Підтвердження: одна перевірка членства (через межу) — тоді і в групу.
        s.reader.memberState.mockResolvedValueOnce({ state: "member", info: { tgChatId: -1001n, title: "Робота Самбір" } });
        await s.router.periodicCheck();
        expect(s.reader.memberState).toHaveBeenCalledTimes(1);
        expect(s.notifyGroup).toHaveBeenCalledWith("Back in Робота Самбір · Sambir — reading again.", undefined);
    });

    it("a message sent before the removal was recorded (or without a date) proves nothing", async () => {
        const rows = [chatRow({ id: "c1", state: "FAILED", stateDetail: REMOVED, tgChatId: -1001n, updatedAt: new Date(T0) })];
        const s = routerSetup(rows);
        await s.router.refresh();
        await s.router.onChatSeen(-1001n, "message", T0 - 1000);
        await s.router.onChatSeen(-1001n, "message", T0);
        await s.router.onChatSeen(-1001n, "message");
        expect(rows[0]!.state).toBe("FAILED");
        expect(s.send).not.toHaveBeenCalled();
    });

    it("removed in this process: an old message queued behind the removal does not flip it back", async () => {
        const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, updatedAt: new Date(T0 - DAY) })];
        const s = routerSetup(rows);
        await s.router.refresh();
        s.advance(10 * MIN);
        s.reader.memberState.mockResolvedValueOnce({ state: "removed", code: "LEFT" });
        await s.router.onChatSeen(-1001n, "update");
        expect(rows[0]!.state).toBe("FAILED");
        await s.router.onChatSeen(-1001n, "message", T0 + 5 * MIN); // надіслано до того, як ми помітили
        expect(rows[0]!.state).toBe("FAILED");
    });

    it("an unconfirmed return that the check finds removed again is reported removed, never «Back in» to the group", async () => {
        const rows = [chatRow({ id: "c1", state: "FAILED", stateDetail: REMOVED, tgChatId: -1001n, updatedAt: new Date(T0) })];
        const s = routerSetup(rows);
        await s.router.refresh();
        await s.router.onChatSeen(-1001n, "message", T0 + 1000);
        s.reader.memberState.mockResolvedValueOnce({ state: "removed", code: "LEFT" });
        await s.router.periodicCheck();
        expect(rows[0]).toMatchObject({ state: "FAILED", stateDetail: REMOVED });
        expect(s.notifyGroup.mock.calls.every((c) => !String(c[0]).startsWith("Back in"))).toBe(true);
    });

    it("approval is announced to the group too", async () => {
        const rows = [chatRow({ id: "c1", state: "AWAITING_APPROVAL", tgChatId: -1001n, title: "Закритий", city: "Lviv" })];
        const s = routerSetup(rows);
        await s.router.refresh();
        await s.router.onChatSeen(-1001n, "message", T0);
        expect(s.notifyGroup).toHaveBeenCalledWith("Approved: Закритий · Lviv — reading from now on", undefined);
    });

    it("an UpdateChannel check refused by the limit is not lost: periodicCheck serves it first", async () => {
        const rows = [chatRow({ id: "a", state: "JOINED", tgChatId: -1001n }), chatRow({ id: "b", state: "JOINED", tgChatId: -1002n })];
        const s = routerSetup(rows);
        await s.router.refresh();
        await s.router.onChatSeen(-1001n, "update"); // бере межу
        await s.router.onChatSeen(-1002n, "update"); // межа не пустила
        expect(s.reader.memberState.mock.calls.map((c) => c[0])).toEqual([-1001n]);
        s.advance(MIN);
        s.reader.memberState.mockResolvedValueOnce({ state: "removed", code: "LEFT" });
        await s.router.periodicCheck();
        expect(s.reader.memberState.mock.calls.map((c) => c[0])).toEqual([-1001n, -1002n]);
        expect(rows[1]!.state).toBe("FAILED");
    });

    it("a fresh join is checked within 4–9 min (captcha kicks), before the regular round", async () => {
        const rows = [chatRow({ id: "old", state: "JOINED", tgChatId: -1001n }), chatRow({ id: "new", state: "PENDING_JOIN" })];
        const s = routerSetup(rows);
        await s.router.refresh();
        Object.assign(rows[1]!, { state: "JOINED", tgChatId: -1002n });
        await s.router.refresh();
        s.advance(4 * MIN);
        await s.router.periodicCheck();
        expect(s.reader.memberState.mock.calls.map((c) => c[0])).toEqual([-1002n]);
    });

    it("after a restart a chat missing from dialogs is checked through its link: joinable → removed", async () => {
        const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, inviteLink: "https://t.me/rabota" })];
        const s = routerSetup(rows);
        await s.router.refresh();
        s.advance(4 * MIN);
        s.reader.memberState.mockResolvedValueOnce({ state: "unknown", reason: "no_entity" });
        await s.router.periodicCheck();
        expect(rows[0]!.state).toBe("JOINED");
        await s.router.periodicCheck(); // межа раз на хвилину
        expect(s.reader.inspect).not.toHaveBeenCalled();
        s.advance(MIN);
        s.reader.inspect.mockResolvedValueOnce({ kind: "joinable", target: { kind: "channel", channelId: "1", accessHash: "2", info: { tgChatId: -1001n } } });
        await s.router.periodicCheck();
        expect(s.reader.inspect).toHaveBeenCalledWith({ kind: "public", username: "rabota" });
        expect(rows[0]).toMatchObject({ state: "FAILED", stateDetail: REMOVED });
    });

    it("…and member → stays reading", async () => {
        const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, inviteLink: "https://t.me/+abc" })];
        const s = routerSetup(rows);
        await s.router.refresh();
        s.advance(4 * MIN);
        s.reader.memberState.mockResolvedValueOnce({ state: "unknown", reason: "no_entity" });
        await s.router.periodicCheck();
        s.advance(MIN);
        s.reader.inspect.mockResolvedValueOnce({ kind: "member", info: { tgChatId: -1001n } });
        await s.router.periodicCheck();
        expect(s.reader.inspect).toHaveBeenCalledWith({ kind: "invite", hash: "abc" });
        expect(rows[0]!.state).toBe("JOINED");
        expect(s.notifyGroup).not.toHaveBeenCalled();
    });

    it("other FAILED rows never come back by a message", async () => {
        const rows = [chatRow({ id: "c1", state: "FAILED", stateDetail: "the link has expired", tgChatId: -1001n })];
        const s = routerSetup(rows);
        await s.router.refresh();
        await s.router.onChatSeen(-1001n, "message");
        expect(rows[0]!.state).toBe("FAILED");
        expect(s.router.accept(msg())).toBeNull();
    });
});

describe("catchUpChats", () => {
    const NOW = T0;
    const item = (id: number, ageMs: number, text: string | null = `msg ${id}`) => ({
        id, dateMs: NOW - ageMs,
        message: text === null ? null : { tgChatId: -1001n, messageId: id, authorTgId: 5n, authorIsBot: false, authorName: "Оля", authorUsername: null, text, chatTitle: "" },
    });

    function catchSetup(rows: Row[], cities: { city: string; active: boolean }[] = []) {
        const repo = makeRepo(rows, cities);
        const reader = makeReader(joinedLviv);
        const fed: IncomingChatMessage[] = [];
        const removed = vi.fn(async () => {});
        const sleep = vi.fn(async (_ms: number) => {});
        const redis = new FakeRedis();
        const pacing = createJoinPacing(redis);
        let stop = false;
        const run = (random = () => 0) =>
            catchUpChats(repo as never, reader, {
                feed: async (m) => { fed.push(m); }, onRemoved: removed, now: () => new Date(NOW), sleep, stopped: () => stop, pacing, random,
            });
        return { repo, reader, fed, removed, sleep, pacing, run, stop: () => { stop = true; } };
    }

    it("reads newer than the cursor, at most 100, only the last 12 h, oldest first, then moves the cursor", async () => {
        const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, lastSeenMessageId: 50 })];
        const s = catchSetup(rows);
        s.reader.history.mockResolvedValueOnce({ kind: "ok", items: [item(55, MIN), item(54, 13 * 60 * MIN), item(53, 2 * MIN, null), item(52, 3 * MIN), item(50, 4 * MIN)] });
        const r = await s.run();
        expect(s.reader.history).toHaveBeenCalledWith(-1001n, 50, 100);
        expect(s.fed.map((m) => m.messageId)).toEqual([52, 55]);
        expect(rows[0]!.lastSeenMessageId).toBe(55);
        expect(r).toMatchObject({ chats: 1, fed: 2 });
        expect(r.leftover.size).toBe(0);
    });

    it("a failing message stops that chat at the last processed id and moves on; nothing is lost", async () => {
        const rows = [chatRow({ id: "a", state: "JOINED", tgChatId: -1001n, lastSeenMessageId: 10 }), chatRow({ id: "b", state: "JOINED", tgChatId: -1002n, lastSeenMessageId: 20 })];
        const s = catchSetup(rows);
        s.reader.history.mockImplementation(async (tg) => ({
            kind: "ok",
            items: tg === -1001n ? [item(11, MIN), item(12, MIN), item(13, MIN)] : [item(21, MIN)],
        }));
        const feed = vi.fn(async (m: IncomingChatMessage) => {
            if (m.messageId === 12) throw new Error("bedrock down");
        });
        const r = await catchUpChats(s.repo as never, s.reader, {
            feed, onRemoved: async () => {}, now: () => new Date(NOW), sleep: async () => {}, stopped: () => false, pacing: s.pacing, random: () => 0,
        });
        expect(feed.mock.calls.map((c) => c[0].messageId).sort()).toEqual([11, 12, 21]);
        expect(rows[0]!.lastSeenMessageId).toBe(11);
        expect(rows[1]!.lastSeenMessageId).toBe(21);
        expect([...r.leftover]).toEqual([["-1001", 11]]);
    });

    it("the snapshot cursor wins over a cursor that live messages already moved", async () => {
        const rows = [chatRow({ id: "a", state: "JOINED", tgChatId: -1001n, lastSeenMessageId: 90 })];
        const s = catchSetup(rows);
        await catchUpChats(s.repo as never, s.reader, {
            feed: async () => {}, onRemoved: async () => {}, now: () => new Date(NOW), sleep: async () => {}, stopped: () => false, pacing: s.pacing,
            cursors: new Map([["-1001", 50]]),
        });
        expect(s.reader.history).toHaveBeenCalledWith(-1001n, 50, 100);
    });

    it("no cursor, a paused chat or a paused city: nothing is fetched", async () => {
        const rows = [
            chatRow({ id: "n", state: "JOINED", tgChatId: -1001n, lastSeenMessageId: null }),
            chatRow({ id: "p", state: "JOINED", tgChatId: -1002n, lastSeenMessageId: 5, active: false }),
            chatRow({ id: "s", state: "JOINED", tgChatId: -1003n, lastSeenMessageId: 5, city: "Sambir" }),
        ];
        const s = catchSetup(rows, [{ city: "Sambir", active: false }]);
        await s.run();
        expect(s.reader.history).not.toHaveBeenCalled();
    });

    it("random order with a 2–6 s pause between chats", async () => {
        const rows = [1, 2, 3].map((i) => chatRow({ id: `c${i}`, state: "JOINED", tgChatId: BigInt(-1000 - i), lastSeenMessageId: 1 }));
        const s = catchSetup(rows);
        await s.run(() => 0.99);
        expect(s.reader.history).toHaveBeenCalledTimes(3);
        expect(s.sleep).toHaveBeenCalledTimes(2);
        for (const [ms] of s.sleep.mock.calls) {
            expect(ms).toBeGreaterThanOrEqual(2000);
            expect(ms).toBeLessThanOrEqual(6000);
        }
    });

    it("a chat the reader was removed from is handed to onRemoved; a flood wait stops the catch-up", async () => {
        const rows = [chatRow({ id: "a", state: "JOINED", tgChatId: -1001n, lastSeenMessageId: 1 }), chatRow({ id: "b", state: "JOINED", tgChatId: -1002n, lastSeenMessageId: 1 })];
        const s = catchSetup(rows);
        s.reader.history.mockResolvedValueOnce({ kind: "removed", code: "CHANNEL_PRIVATE" }).mockRejectedValueOnce(new ReaderFloodWait(30));
        await s.run();
        expect(s.removed).toHaveBeenCalledTimes(1);
        expect(await s.pacing.floodUntil()).toBe(NOW + 32_000);
    });

    it("the same message from history and live is notified once (unique chat+message)", async () => {
        const { handleIncoming } = await import("../pipeline.js");
        const hits: { chatId: string; tgMessageId: number; groupMessageId: number | null; id: string }[] = [];
        const notifier = { send: vi.fn(async () => 9), appendRepeat: vi.fn(async () => {}) };
        const deps = {
            repo: {
                chatByTgId: async () => ({ id: "c1", active: true, state: "JOINED", city: "Lviv" }),
                isCityActive: async () => true,
                recentHitByAuthor: async () => null,
                insertHit: async (d: { chatId: string; tgMessageId: number }) => {
                    if (hits.some((h) => h.chatId === d.chatId && h.tgMessageId === d.tgMessageId)) return null;
                    const row = { ...d, id: `h${hits.length}`, groupMessageId: null, repeatChatTitles: [] };
                    hits.push(row);
                    return row;
                },
                setGroupMessageId: async () => {},
                deleteHit: async () => {},
            },
            classify: async () => ({ kind: "seeker", cityKey: null }),
            resolveAuthor: async () => ({ status: "NEW" }),
            ourCities: async () => [{ key: "Lviv", uk: "Львів" }],
            notifier,
            now: () => new Date(NOW),
        } as never;
        const live = item(60, MIN, "Шукаю роботу у Львові").message!;
        await handleIncoming(live, deps);
        const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, lastSeenMessageId: 59 })];
        const s = catchSetup(rows);
        s.reader.history.mockResolvedValueOnce({ kind: "ok", items: [item(60, MIN, "Шукаю роботу у Львові")] });
        await catchUpChats(s.repo as never, s.reader, {
            feed: async (m) => { await handleIncoming(m, deps); }, onRemoved: async () => {}, now: () => new Date(NOW), sleep: async () => {}, stopped: () => false, pacing: s.pacing,
        });
        expect(notifier.send).toHaveBeenCalledTimes(1);
    });
});

describe("polling: paging, dedupe, flood", () => {
    const NOW = T0;
    const msg = (id: number, ageMs = MIN, text = `msg ${id}`) => ({
        id, dateMs: NOW - ageMs,
        message: { tgChatId: -1001n, messageId: id, authorTgId: 5n, authorIsBot: false, authorName: "Оля", authorUsername: null, text, chatTitle: "" },
    });
    /** Чат із повідомленнями 1..top; GetHistory як у Telegram: id > minId, id < beforeId, найновіші limit, від новіших. */
    function chatHistory(top: number, ageOf: (id: number) => number = () => MIN) {
        return vi.fn(async (_tg: bigint, minId: number, limit: number, beforeId?: number): Promise<HistoryResult> => {
            const out = [];
            for (let id = Math.min(top, (beforeId ?? Infinity) - 1); id > minId && out.length < limit; id--) out.push(msg(id, ageOf(id)));
            return { kind: "ok", items: out };
        });
    }
    const now = () => new Date(NOW);

    it("more than 100 new messages: pages back to the cursor, then feeds oldest first", async () => {
        const reader = { history: chatHistory(1600) };
        const r = await fetchSince(reader, -1001n, 1350, { now });
        expect(reader.history.mock.calls.map((c) => c.slice(1))).toEqual([[1350, 100], [1350, 100, 1501], [1350, 100, 1401]]);
        expect(r).toMatchObject({ kind: "ok", truncated: false, requests: 3 });
        if (r.kind !== "ok") throw new Error();
        expect(r.items.map((i) => i.id)).toEqual(Array.from({ length: 250 }, (_, i) => 1351 + i));
    });

    it("stops at the per-run cap (500): newest 500, truncated, cursor moves to the newest processed", async () => {
        const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, lastSeenMessageId: 10 })];
        const repo = makeRepo(rows);
        const reader = { history: chatHistory(5000) };
        const fed: number[] = [];
        const res = await pollChat(repo as never, reader, rows[0] as never, {
            feed: async (m) => { fed.push(m.messageId); return "missed"; }, onRemoved: async () => {}, now, stopped: () => false,
            pacing: createJoinPacing(new FakeRedis()), gate: createHistoryGate(60, () => NOW),
        });
        expect(reader.history).toHaveBeenCalledTimes(5);
        expect(res).toEqual({ kind: "ok", fetched: 500, missed: 500, requests: 5, truncated: true, cursor: 5000 });
        expect(fed[0]).toBe(4501);
        expect(fed.at(-1)).toBe(5000);
        expect(fed).toEqual([...fed].sort((a, b) => a - b));
        expect(rows[0]!.lastSeenMessageId).toBe(5000);
    });

    it("stops paging at the 12 h window", async () => {
        const reader = { history: chatHistory(1000, (id) => (id <= 850 ? 13 * 60 * MIN : MIN)) };
        const r = await fetchSince(reader, -1001n, 1, { now });
        expect(reader.history).toHaveBeenCalledTimes(2);
        if (r.kind !== "ok") throw new Error();
        expect(r.items).toHaveLength(200);
    });

    it("no cursor yet: one newest page only", async () => {
        const reader = { history: chatHistory(1000) };
        const r = await fetchSince(reader, -1001n, null, { now });
        expect(reader.history).toHaveBeenCalledTimes(1);
        expect(reader.history).toHaveBeenCalledWith(-1001n, 0, 100);
        expect(r).toMatchObject({ kind: "ok", truncated: false });
    });

    it("budget ends mid-pass: nothing is fed, the cursor stays, the retry waits until the whole pass fits", async () => {
        let t = NOW;
        const gate = makeGate({ budget: 10, now: () => t, sleep: async (ms) => { t += ms; }, random: () => 0 });
        // Чверть бюджету (5 за 15 хв): 3 уже взято — на прохід лишилось 2 сторінки.
        for (let i = 0; i < 3; i++) await gate.exclusive((take) => take());
        const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, lastSeenMessageId: 10 })];
        const reader = { history: chatHistory(5000) };
        const fed: number[] = [];
        const res = await pollChat(makeRepo(rows) as never, reader, rows[0] as never, {
            feed: async (m) => { fed.push(m.messageId); return "missed"; }, onRemoved: async () => {}, now: () => new Date(t), stopped: () => false,
            pacing: createJoinPacing(new FakeRedis()), gate,
        });
        expect(res).toEqual({ kind: "budget", needed: 5 });
        expect(reader.history).toHaveBeenCalledTimes(2);
        expect(fed).toEqual([]);
        expect(rows[0]!.lastSeenMessageId).toBe(10);
        expect(await gate.nextFreeAt(t, 5)).toBeGreaterThanOrEqual(NOW + 15 * MIN);
        // Над межею — жодного GetHistory.
        expect(await fetchSince(reader, -1001n, 10, { now, gate })).toEqual({ kind: "budget", requests: 0, needed: 1 });
        expect(reader.history).toHaveBeenCalledTimes(2);
    });

    it("pages of one pass are 2–6 s apart", async () => {
        let t = NOW;
        const at: number[] = [];
        const gate = makeGate({ budget: 60, now: () => t, sleep: async (ms) => { t += ms; }, random: () => 0.25 });
        const history = chatHistory(5000);
        const reader = { history: vi.fn(async (...a: Parameters<typeof history>) => { at.push(t); return history(...a); }) };
        await fetchSince(reader, -1001n, 4000, { now, gate });
        expect(at).toHaveLength(5);
        expect(at.slice(1).map((x, i) => x - at[i]!)).toEqual([3000, 3000, 3000, 3000]);
    });

    it("a chat that the catch-up is reading is not polled at the same time, and vice versa", async () => {
        const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, lastSeenMessageId: 10 })];
        const locks = new Set(["-1001"]);
        const reader = { history: chatHistory(20) };
        const res = await pollChat(makeRepo(rows) as never, reader, rows[0] as never, {
            feed: async () => "missed", onRemoved: async () => {}, now, stopped: () => false, pacing: createJoinPacing(new FakeRedis()),
            gate: createHistoryGate(60, () => NOW), locks,
        });
        expect(res).toEqual({ kind: "busy" });
        const r = await catchUpChats(makeRepo(rows) as never, reader, {
            feed: async () => {}, onRemoved: async () => {}, now, sleep: async () => {}, stopped: () => false, pacing: createJoinPacing(new FakeRedis()), locks,
        });
        expect(reader.history).not.toHaveBeenCalled();
        expect([...r.leftover]).toEqual([["-1001", 10]]);
    });

    it("live 110 does not hide missed 101–109: the poll cursor and delivered ids decide, not the newest live id", async () => {
        const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, lastSeenMessageId: 110 })];
        const delivered = createDeliveredIds();
        delivered.mark("-1001", 110, NOW);
        const processed: number[] = [];
        const reader = { history: chatHistory(110) };
        const res = await pollChat(makeRepo(rows) as never, reader, rows[0] as never, {
            feed: async (m) => {
                if (delivered.has("-1001", m.messageId, NOW)) return "seen";
                processed.push(m.messageId);
                return "missed";
            },
            onRemoved: async () => {}, now, stopped: () => false, pacing: createJoinPacing(new FakeRedis()), gate: createHistoryGate(60, () => NOW),
            cursor: 100,
        });
        expect(reader.history).toHaveBeenCalledWith(-1001n, 100, 100);
        expect(processed).toEqual([101, 102, 103, 104, 105, 106, 107, 108, 109]);
        expect(res).toMatchObject({ kind: "ok", missed: 9, fetched: 10, cursor: 110 });
        // Курсор у базі лише вперед.
        expect(rows[0]!.lastSeenMessageId).toBe(110);
    });

    it("a chat the router does not know yet: stop before it, the poll cursor does not move", async () => {
        const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, lastSeenMessageId: 5 })];
        const res = await pollChat(makeRepo(rows) as never, { history: chatHistory(9) }, rows[0] as never, {
            feed: async () => "unknown", onRemoved: async () => {}, now, stopped: () => false, pacing: createJoinPacing(new FakeRedis()),
            gate: createHistoryGate(60, () => NOW), cursor: 5,
        });
        expect(res).toMatchObject({ kind: "ok", missed: 0, fetched: 0, cursor: 5 });
        expect(rows[0]!.lastSeenMessageId).toBe(5);
    });

    it("a timed-out GetHistory releases the gate and the chat lock; the pass fails without moving cursors", async () => {
        const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, lastSeenMessageId: 10 })];
        const gate = createHistoryGate(60, () => NOW);
        const locks = new Set<string>();
        const reader = { history: vi.fn(async (): Promise<HistoryResult> => { throw new ReaderTimeout("messages.GetHistory"); }) };
        const res = await pollChat(makeRepo(rows) as never, reader, rows[0] as never, {
            feed: async () => "missed", onRemoved: async () => {}, now, stopped: () => false, pacing: createJoinPacing(new FakeRedis()), gate, locks, cursor: 10,
        });
        expect(res).toEqual({ kind: "failed" });
        expect(locks.size).toBe(0);
        expect(rows[0]!.lastSeenMessageId).toBe(10);
        // Межа вільна: наступний прохід іде одразу.
        expect(await gate.exclusive(async (take) => take())).toBe(true);
        const r = await catchUpChats(makeRepo(rows) as never, reader, {
            feed: async () => {}, onRemoved: async () => {}, now, sleep: async () => {}, stopped: () => false, pacing: createJoinPacing(new FakeRedis()), gate, locks,
        });
        expect([...r.leftover]).toEqual([["-1001", 10]]);
        expect(locks.size).toBe(0);
        expect(await gate.exclusive(async (take) => take())).toBe(true);
    });

    it("poll cursor of a chat joined mid-session: taken before live messages moved lastSeen; only forward after a pass", () => {
        const c = createPollCursors();
        c.seed("old", 50);
        c.seed("old", 70); // уже є — база не перезаписує
        expect(c.cursorFor("old", 999)).toBe(50);
        // Щойно вступили: перше живе повідомлення 120, до нього lastSeen не було — опитування почне з найновішої сторінки.
        c.beforeLive("new", null);
        c.beforeLive("new", 120);
        expect(c.cursorFor("new", 125)).toBeNull();
        c.advance("new", 130);
        c.advance("new", 100);
        expect(c.cursorFor("new", 125)).toBe(130);
        // Курсора немає зовсім — з бази.
        expect(c.cursorFor("unseen", 7)).toBe(7);
    });

    it("delivered ids: bounded to 1000 per chat and 13 h", () => {
        const d = createDeliveredIds();
        for (let i = 1; i <= 1200; i++) d.mark("a", i, NOW);
        expect(d.size("a")).toBe(1000);
        expect(d.has("a", 100, NOW)).toBe(false);
        expect(d.has("a", 1200, NOW)).toBe(true);
        expect(d.has("a", 1200, NOW + 13 * 60 * MIN)).toBe(false);
        d.mark("a", 5000, NOW + 14 * 60 * MIN);
        expect(d.size("a")).toBe(1);
    });

    it("a flood wait from a poll sets the shared flood-until (joins wait too)", async () => {
        const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, lastSeenMessageId: 10 })];
        const pacing = createJoinPacing(new FakeRedis());
        const reader = { history: vi.fn(async (): Promise<HistoryResult> => { throw new ReaderFloodWait(40); }) };
        const res = await pollChat(makeRepo(rows) as never, reader, rows[0] as never, {
            feed: async () => "missed", onRemoved: async () => {}, now, stopped: () => false, pacing, gate: createHistoryGate(60, () => NOW),
        });
        expect(res).toEqual({ kind: "flood", until: NOW + 42_000 });
        expect(await pacing.floodUntil()).toBe(NOW + 42_000);
    });

    it("only JOINED, active chats of active cities are polled", async () => {
        const rows = [
            chatRow({ id: "ok", state: "JOINED", tgChatId: -1001n }),
            chatRow({ id: "paused", state: "JOINED", tgChatId: -1002n, active: false }),
            chatRow({ id: "city", state: "JOINED", tgChatId: -1003n, city: "Sambir" }),
            chatRow({ id: "awaiting", state: "AWAITING_APPROVAL", tgChatId: -1004n }),
            chatRow({ id: "failed", state: "FAILED", tgChatId: -1005n }),
        ];
        const list = await pollableChats(makeRepo(rows, [{ city: "Sambir", active: false }]) as never);
        expect(list.map((r) => r.id)).toEqual(["ok"]);
    });

    it("live then poll, and poll then live: one notification (real handleIncoming)", async () => {
        const { handleIncoming } = await import("../pipeline.js");
        for (const order of ["live-first", "poll-first"] as const) {
            const hits: { chatId: string; tgMessageId: number }[] = [];
            const notifier = { send: vi.fn(async () => 9), appendRepeat: vi.fn(async () => {}) };
            const deps = {
                repo: {
                    chatByTgId: async () => ({ id: "c1", active: true, state: "JOINED", city: "Lviv" }),
                    isCityActive: async () => true,
                    recentHitByAuthor: async () => null,
                    insertHit: async (d: { chatId: string; tgMessageId: number }) => {
                        if (hits.some((h) => h.chatId === d.chatId && h.tgMessageId === d.tgMessageId)) return null;
                        const row = { ...d, id: `h${hits.length}`, groupMessageId: null, repeatChatTitles: [] };
                        hits.push(row);
                        return row;
                    },
                    setGroupMessageId: async () => {},
                    deleteHit: async () => {},
                },
                classify: async () => ({ kind: "seeker", cityKey: null }),
                resolveAuthor: async () => ({ status: "NEW" }),
                ourCities: async () => [{ key: "Lviv", uk: "Львів" }],
                notifier,
                now,
            } as never;
            const live = msg(60, MIN, "Шукаю роботу у Львові").message;
            const rows = [chatRow({ id: "c1", state: "JOINED", tgChatId: -1001n, lastSeenMessageId: 59 })];
            const reader = { history: vi.fn(async (): Promise<HistoryResult> => ({ kind: "ok", items: [msg(60, MIN, "Шукаю роботу у Львові")] })) };
            const poll = () => pollChat(makeRepo(rows) as never, reader, rows[0] as never, {
                feed: async (m) => ((await handleIncoming(m, deps)) === "duplicate" ? "seen" : "missed"), onRemoved: async () => {}, now, stopped: () => false,
                pacing: createJoinPacing(new FakeRedis()), gate: createHistoryGate(60, () => NOW), cursor: 59,
            });
            if (order === "live-first") {
                await handleIncoming(live, deps);
                await poll();
            } else {
                await poll();
                await handleIncoming(live, deps);
            }
            expect(notifier.send).toHaveBeenCalledTimes(1);
        }
    });

    it("SEEKER_POLL_PER_HOUR: default 60, clamped to 10..120, garbage flagged", () => {
        expect(parsePollPerHour(undefined)).toEqual({ value: 60, invalid: false });
        expect(parsePollPerHour("5")).toEqual({ value: 10, invalid: false });
        expect(parsePollPerHour("500")).toEqual({ value: 120, invalid: false });
        expect(parsePollPerHour("30")).toEqual({ value: 30, invalid: false });
        expect(parsePollPerHour("x")).toEqual({ value: 60, invalid: true });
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
});

describe("createCatchUpScheduler", () => {
    function sched() {
        let now = T0;
        const timers: { at: number; fn: () => void }[] = [];
        const runs: Map<string, number>[] = [];
        let finish: ((left: Map<string, number>) => void) | null = null;
        const sch = createCatchUpScheduler({
            now: () => now,
            schedule: (fn, ms) => timers.push({ at: now + ms, fn }),
            run: (from) => {
                runs.push(from);
                return new Promise((resolve) => { finish = resolve; });
            },
        });
        const flush = () => new Promise((r) => setTimeout(r, 0));
        return {
            sch, runs, timers, flush,
            advance: async (ms: number) => {
                now += ms;
                for (const t of timers.splice(0).filter((x) => { if (x.at <= now) return true; timers.push(x); return false; })) t.fn();
                await flush();
            },
            finish: async (left = new Map<string, number>()) => { finish!(left); await flush(); },
        };
    }
    const snap = (k: string, v: number) => new Map([[k, v]]);

    it("snapshot at disconnect is used, not cursors moved by live messages later", async () => {
        const t = sched();
        t.sch.begin(snap("a", 10));
        await t.finish();
        t.sch.disconnected(snap("a", 20));
        await t.advance(5 * MIN);
        t.sch.connected();
        expect(t.runs.at(-1)).toEqual(snap("a", 20));
    });

    it("a reconnect during a running catch-up gives exactly one trailing catch-up", async () => {
        const t = sched();
        t.sch.begin(snap("a", 10));
        t.sch.disconnected(snap("a", 15));
        await t.advance(MIN);
        t.sch.connected();
        t.sch.disconnected(snap("b", 5));
        await t.advance(MIN);
        t.sch.connected();
        expect(t.runs).toHaveLength(1);
        await t.finish();
        await t.advance(5 * MIN);
        expect(t.runs).toHaveLength(2);
        expect(t.runs[1]).toEqual(new Map([["a", 15], ["b", 5]]));
    });

    it("leftover goes back into the next snapshot", async () => {
        const t = sched();
        t.sch.begin(snap("a", 10));
        await t.finish(snap("a", 11));
        t.sch.disconnected(snap("b", 3));
        await t.advance(3 * MIN);
        t.sch.connected();
        expect(t.runs[1]).toEqual(new Map([["a", 11], ["b", 3]]));
    });

    it("disconnects shorter than 30 s do not start a catch-up (the snapshot waits for the next one)", async () => {
        const t = sched();
        t.sch.begin(snap("a", 1));
        await t.finish();
        await t.advance(10 * MIN);
        t.sch.disconnected(snap("a", 7));
        await t.advance(29_000);
        t.sch.connected();
        expect(t.runs).toHaveLength(1);
        t.sch.disconnected(snap("a", 9));
        await t.advance(31_000);
        t.sch.connected();
        expect(t.runs).toHaveLength(2);
        expect(t.runs[1]).toEqual(snap("a", 7));
    });

    it("flapping grows the pause up to 15 min, quiet resets it to 2 min", async () => {
        const t = sched();
        t.sch.begin(snap("a", 1));
        await t.finish();
        for (let i = 0; i < 6; i++) {
            t.sch.disconnected(snap("a", 1));
            await t.advance(40_000);
            t.sch.connected();
        }
        expect(t.sch.state().gap).toBe(15 * MIN);
        expect(t.runs).toHaveLength(1);
        await t.advance(16 * MIN);
        expect(t.runs).toHaveLength(2);
        await t.finish();
        await t.advance(20 * MIN);
        t.sch.disconnected(snap("a", 2));
        await t.advance(40_000);
        t.sch.connected();
        expect(t.runs).toHaveLength(3);
        expect(t.sch.state().gap).toBe(2 * MIN);
    });

    it("mergeCursors keeps the earliest cursor", () => {
        expect(mergeCursors(snap("a", 5), new Map([["a", 3], ["b", 9]]))).toEqual(new Map([["a", 3], ["b", 9]]));
        expect(mergeCursors(null, snap("a", 5))).toEqual(snap("a", 5));
    });
});
