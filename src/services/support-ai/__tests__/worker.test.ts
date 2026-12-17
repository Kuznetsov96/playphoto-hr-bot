import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../core/logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../db/core.js", () => ({ default: {} }));
vi.mock("../../../core/queue.js", () => ({ supportAiQueue: {} }));
vi.mock("../../../repositories/support-thread-repository.js", () => ({ supportThreadRepository: {} }));
vi.mock("../../support-thread-runtime.js", () => ({ threadPeople: {} }));
vi.mock("../../aws-business-client.js", () => ({ awsBusinessClient: {} }));

const { processSupportAiJob, STALE_MS, MAX_AGE_MS, MAX_HOLD_AGE_MS, VOICE_HINT } = await import("../worker.js");
const { ThreadNotFound } = await import("../context.js");
const { DEFAULT_SETTINGS } = await import("../settings.js");
type WorkerDeps = import("../worker.js").WorkerDeps;
type DraftResult = import("../drafter.js").DraftResult;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const NOW = new Date("2026-12-16T12:00:30Z"); // середа: за розкладом — Copilot
const TRIGGERED = new Date("2026-12-16T12:00:05Z");
const job = (over: Partial<{ triggeredAt: string; topicMessageIds: number[]; mode: "COPILOT" | "AUTOPILOT"; followUp: true }> = {}) => ({
    threadId: "t1",
    triggeredAt: TRIGGERED.toISOString(),
    topicMessageIds: [101, 102],
    ...over,
});

const result: DraftResult = {
    reply: "Перевір, чи є папір у лотку 💛",
    hint: "Printer paused: PAPER_OUT likely.",
    category: "printer",
    needsHuman: false,
    urgency: "urgent",
    sensitive: false,
    confidence: "high",
    massEvent: null,
};

const autopilotToday = { ...DEFAULT_SETTINGS, autopilotToday: { day: "2026-12-16", on: true } };

function setup(opts: {
    settings?: Any;
    threadAfter?: Any;
    /** Відповіді incomingAfter по черзі: перша — перевірка на початку job, друга — після моделі. */
    incoming?: Any[][];
    triggers?: { text: string | null; mediaKind: string | null }[];
    draft?: (ctx?: Any, signal?: AbortSignal) => Promise<Any>;
    budgetMs?: number;
} = {}) {
    const thread: Any = { id: "t1", userId: "u1", status: "WAITING", lastSupportAt: new Date("2026-12-16T11:00:00Z") };
    let reads = 0;
    let incomingReads = 0;
    const rows: Any[] = [];
    const deps: WorkerDeps = {
        api: {} as Any,
        model: "eu.anthropic.claude-sonnet-4-6",
        now: () => NOW,
        loadSettings: vi.fn(async () => opts.settings ?? DEFAULT_SETTINGS),
        findThread: vi.fn(async () => (reads++ === 0 ? thread : { ...thread, ...opts.threadAfter })),
        triggerMessages: vi.fn(async () => opts.triggers ?? [{ text: "Принтер не друкує", mediaKind: null }]),
        incomingAfter: vi.fn(async () => (opts.incoming ?? [])[incomingReads++] ?? []),
        createDraft: vi.fn(async (data: Any) => {
            const row = { id: `d${rows.length + 1}`, ...data };
            rows.push(row);
            return row;
        }),
        claimPending: vi.fn(async () => true),
        buildContext: vi.fn(async () => ({ person: { firstName: "Олена" } }) as Any),
        draft: vi.fn(opts.draft ?? (async () => ({
            result,
            usage: { inputTokens: 1200, outputTokens: 90, cacheReadInputTokens: 1000, cacheCreationInputTokens: 300 },
            latencyMs: 4100,
        }))),
        teamNames: vi.fn(async () => ["рина"]),
        reschedule: vi.fn(async () => undefined),
        onCopilot: vi.fn(async () => undefined),
        onAutopilot: vi.fn(async () => undefined),
        ...(opts.budgetMs ? { budgetMs: opts.budgetMs } : {}),
    };
    return { deps, thread, rows };
}

beforeEach(() => vi.clearAllMocks());

describe("processSupportAiJob", () => {
    it("copilot: draft row with model numbers goes to the Copilot handler", async () => {
        const { deps, rows } = setup();
        await processSupportAiJob(job(), deps);
        expect(deps.buildContext).toHaveBeenCalledWith("t1", "COPILOT", deps.api, NOW);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            threadId: "t1", mode: "COPILOT", triggerTopicMessageIds: [101, 102], outcome: "PENDING",
            category: "printer", urgency: "urgent", sensitive: false, confidence: "high", needsHuman: false,
            reply: result.reply, hint: result.hint, model: "eu.anthropic.claude-sonnet-4-6",
            inputTokens: 1200, outputTokens: 90, cacheReadTokens: 1000, cacheWriteTokens: 300, latencyMs: 4100,
        });
        expect(deps.onCopilot).toHaveBeenCalledWith(rows[0], { ...result, flagged: [] }, expect.objectContaining({ id: "t1" }));
        expect(deps.onAutopilot).not.toHaveBeenCalled();
    });

    it("guardrails run on the model result before it is stored or shown", async () => {
        const { deps, rows } = setup({ draft: async () => ({ result: { ...result, reply: "Напиши Рині" }, usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }, latencyMs: 1 }) });
        await processSupportAiJob(job(), deps);
        expect(deps.teamNames).toHaveBeenCalledWith("Олена");
        expect(rows[0].needsHuman).toBe(true);
        expect((deps.onCopilot as Any).mock.calls[0][1].flagged).toContain("person_name");
        // Причини зберігаються на рядку (без тексту): Send їх перевіряє, звіт рахує.
        expect(rows[0].flags).toEqual(["person_name"]);
    });

    it("a clean draft stores empty flags", async () => {
        const { deps, rows } = setup();
        await processSupportAiJob(job(), deps);
        expect(rows[0].flags).toEqual([]);
    });

    it("autopilot day: the result goes to the Autopilot handler", async () => {
        const { deps, rows } = setup({ settings: autopilotToday });
        await processSupportAiJob(job(), deps);
        expect(rows[0].mode).toBe("AUTOPILOT");
        expect(deps.onAutopilot).toHaveBeenCalledWith(rows[0], { ...result, flagged: [] }, expect.objectContaining({ id: "t1" }), "drafted");
        expect(deps.onCopilot).not.toHaveBeenCalled();
    });

    it("settings unreadable — falls back to the defaults instead of failing", async () => {
        const { deps } = setup();
        (deps.loadSettings as Any).mockRejectedValueOnce(new Error("db down"));
        await processSupportAiJob(job(), deps);
        expect(deps.onCopilot).toHaveBeenCalledTimes(1);
    });
});

describe("mass events", () => {
    const massDraft = async () => ({
        result: { ...result, massEvent: "power_outage" as const },
        usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        latencyMs: 1,
    });

    it("reports the event with the city of today's point before handing over", async () => {
        const { deps } = setup({ draft: massDraft });
        (deps.buildContext as Any).mockResolvedValueOnce({ person: { firstName: "Олена", homeLocation: "Київ · Dragon Park" }, schedule: { today: { location: "Львів · Leoland", time: null } } });
        deps.noteMassEvent = vi.fn(async () => undefined);
        await processSupportAiJob(job(), deps);
        expect(deps.noteMassEvent).toHaveBeenCalledWith("power_outage", "t1", "Львів", NOW);
        expect(deps.onCopilot).toHaveBeenCalledTimes(1);
    });

    it("a failing mass-event note never breaks the draft", async () => {
        const { deps } = setup({ draft: massDraft });
        deps.noteMassEvent = vi.fn(async () => { throw new Error("redis down"); });
        await processSupportAiJob(job(), deps);
        expect(deps.onCopilot).toHaveBeenCalledTimes(1);
    });

    it("no massEvent — nothing noted", async () => {
        const { deps } = setup();
        deps.noteMassEvent = vi.fn(async () => undefined);
        await processSupportAiJob(job(), deps);
        expect(deps.noteMassEvent).not.toHaveBeenCalled();
    });
});

describe("drops the draft when a support reply landed after the trigger", () => {
    it("reply during drafting — OUTDATED, nothing shown", async () => {
        const { deps, rows } = setup({ threadAfter: { lastSupportAt: new Date("2026-12-16T12:00:20Z") } });
        await processSupportAiJob(job(), deps);
        expect(deps.draft).toHaveBeenCalledTimes(1);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ outcome: "OUTDATED", resolvedAt: NOW, reply: result.reply });
        expect(deps.onCopilot).not.toHaveBeenCalled();
        expect(deps.reschedule).not.toHaveBeenCalled();
    });

    it("reply landed before the job ran — no model call, no row", async () => {
        const { deps, thread, rows } = setup();
        thread.lastSupportAt = new Date("2026-12-16T12:00:10Z");
        await processSupportAiJob(job(), deps);
        expect(deps.draft).not.toHaveBeenCalled();
        expect(rows).toHaveLength(0);
    });

    it("newer message from her while drafting — OUTDATED and a new job for the newer message", async () => {
        const latest = { topicMessageId: 103, createdAt: new Date("2026-12-16T12:00:25Z"), text: "і ще одне", mediaKind: null };
        const { deps, rows } = setup({ incoming: [[], [latest]] });
        await processSupportAiJob(job(), deps);
        expect(deps.incomingAfter).toHaveBeenCalledWith("t1", 102);
        expect(rows[0].outcome).toBe("OUTDATED");
        expect(deps.onCopilot).not.toHaveBeenCalled();
        expect(deps.reschedule).toHaveBeenCalledWith("t1", [103], latest.createdAt);
    });

    it("«дякую» or a sticker after the trigger does not outdate the draft", async () => {
        const acks = [
            { topicMessageId: 103, createdAt: new Date("2026-12-16T12:00:25Z"), text: "Добре, дякую", mediaKind: null },
            { topicMessageId: 104, createdAt: new Date("2026-12-16T12:00:26Z"), text: null, mediaKind: "sticker" },
        ];
        const { deps, rows } = setup({ incoming: [acks, acks] });
        await processSupportAiJob(job(), deps);
        expect(rows[0].outcome).toBe("PENDING");
        expect(deps.onCopilot).toHaveBeenCalledTimes(1);
        expect(deps.reschedule).not.toHaveBeenCalled();
    });
});

describe("job ran with old data (a message came while it waited for the worker)", () => {
    const newer = [{ topicMessageId: 103, createdAt: new Date("2026-12-16T12:00:20Z"), text: "Каса не відкривається", mediaKind: null }];

    it("reschedules with the newer messages, no model, no row", async () => {
        const { deps, rows } = setup({ incoming: [newer] });
        await processSupportAiJob(job(), deps);
        expect(deps.reschedule).toHaveBeenCalledWith("t1", [103], newer[0]!.createdAt);
        expect(deps.draft).not.toHaveBeenCalled();
        expect(rows).toHaveLength(0);
    });

    it("checked before stale and before «a human already replied»: the newer question is not lost", async () => {
        const stale = { triggeredAt: new Date(NOW.getTime() - STALE_MS - 1_000).toISOString() };
        const { deps, thread, rows } = setup({ incoming: [newer] });
        thread.lastSupportAt = new Date("2026-12-16T12:00:10Z");
        await processSupportAiJob(job(stale), deps);
        expect(deps.reschedule).toHaveBeenCalledTimes(1);
        expect(rows).toHaveLength(0);
    });
});

describe("stale job >2 min goes to hold in autopilot and is dropped in copilot", () => {
    const stale = { triggeredAt: new Date(NOW.getTime() - STALE_MS - 1_000).toISOString() };

    it("autopilot: hold without the model", async () => {
        const { deps, rows } = setup({ settings: autopilotToday });
        await processSupportAiJob(job(stale), deps);
        expect(deps.draft).not.toHaveBeenCalled();
        expect(deps.buildContext).not.toHaveBeenCalled();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ mode: "AUTOPILOT", outcome: "PENDING", model: "none" });
        expect(deps.onAutopilot).toHaveBeenCalledWith(rows[0], null, expect.objectContaining({ id: "t1" }), "stale");
    });

    it("copilot: dropped, nothing stored or shown", async () => {
        const { deps, rows } = setup();
        await processSupportAiJob(job(stale), deps);
        expect(deps.draft).not.toHaveBeenCalled();
        expect(rows).toHaveLength(0);
        expect(deps.onCopilot).not.toHaveBeenCalled();
        expect(deps.onAutopilot).not.toHaveBeenCalled();
    });

    it("exactly 2 min is not stale yet", async () => {
        const { deps } = setup();
        await processSupportAiJob(job({ triggeredAt: new Date(NOW.getTime() - STALE_MS).toISOString() }), deps);
        expect(deps.draft).toHaveBeenCalledTimes(1);
    });
});

describe("mode fixed when the job was queued", () => {
    it("queued on an autopilot day, runs on a copilot day — still Autopilot (hold or auto-reply, never silence)", async () => {
        const { deps, rows } = setup();
        await processSupportAiJob(job({ mode: "AUTOPILOT" }), deps);
        expect(rows[0].mode).toBe("AUTOPILOT");
        expect(deps.buildContext).toHaveBeenCalledWith("t1", "AUTOPILOT", deps.api, NOW);
        expect(deps.onAutopilot).toHaveBeenCalledWith(rows[0], { ...result, flagged: [] }, expect.objectContaining({ id: "t1" }), "drafted");
        expect(deps.loadSettings).not.toHaveBeenCalled();
    });

    it("queued as Copilot — Copilot even if autopilot was switched on since", async () => {
        const { deps, rows } = setup({ settings: autopilotToday });
        await processSupportAiJob(job({ mode: "COPILOT" }), deps);
        expect(rows[0].mode).toBe("COPILOT");
        expect(deps.onCopilot).toHaveBeenCalledTimes(1);
    });

    it("stale autopilot job after midnight still holds", async () => {
        const { deps, rows } = setup();
        await processSupportAiJob(job({ mode: "AUTOPILOT", triggeredAt: new Date(NOW.getTime() - STALE_MS - 1_000).toISOString() }), deps);
        expect(deps.onAutopilot).toHaveBeenCalledWith(rows[0], null, expect.objectContaining({ id: "t1" }), "stale");
    });
});

describe("follow-up job (G1: «не допомогло» after an auto-reply, queued on a Copilot day)", () => {
    it("drafted: Autopilot handler with the follow-up flag (urgent hold + page there), never Copilot", async () => {
        const { deps, rows } = setup();
        await processSupportAiJob(job({ mode: "AUTOPILOT", followUp: true }), deps);
        expect(rows[0].mode).toBe("AUTOPILOT");
        expect(deps.onAutopilot).toHaveBeenCalledWith(rows[0], { ...result, flagged: [] }, expect.objectContaining({ id: "t1" }), "drafted", { followUp: true });
        expect(deps.onCopilot).not.toHaveBeenCalled();
    });

    it("stale, voice and failed follow-up jobs keep the flag (no silent path)", async () => {
        const stale = setup();
        await processSupportAiJob(job({ mode: "AUTOPILOT", followUp: true, triggeredAt: new Date(NOW.getTime() - STALE_MS - 1_000).toISOString() }), stale.deps);
        expect(stale.deps.onAutopilot).toHaveBeenCalledWith(stale.rows[0], null, expect.anything(), "stale", { followUp: true });

        const voice = setup({ triggers: [{ text: null, mediaKind: "voice" }] });
        await processSupportAiJob(job({ mode: "AUTOPILOT", followUp: true }), voice.deps);
        expect(voice.deps.onAutopilot).toHaveBeenCalledWith(voice.rows[0], null, expect.anything(), "voice", { followUp: true });

        const failed = setup({ draft: async () => { throw new Error("bedrock down"); } });
        await processSupportAiJob(job({ mode: "AUTOPILOT", followUp: true }), failed.deps);
        expect(failed.deps.onAutopilot).toHaveBeenCalledWith(failed.rows[0], null, expect.anything(), "failed", { followUp: true });
    });
});

describe("message older than 60 min (worker was down, queue backlog)", () => {
    const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    const HOUR = 60 * 60_000;

    it("autopilot 2 h old — her ack was suppressed: normal hold path (no model), not silence", async () => {
        expect(MAX_AGE_MS).toBe(HOUR);
        const { deps, rows, thread } = setup();
        thread.lastSupportAt = null;
        await processSupportAiJob(job({ mode: "AUTOPILOT", triggeredAt: ago(2 * HOUR) }), deps);
        expect(deps.draft).not.toHaveBeenCalled();
        expect(rows).toEqual([expect.objectContaining({ mode: "AUTOPILOT", outcome: "PENDING", model: "none" })]);
        expect(deps.onAutopilot).toHaveBeenCalledWith(rows[0], null, expect.objectContaining({ id: "t1" }), "stale");
    });

    it("autopilot 25 h old — OUTDATED, nothing sent", async () => {
        expect(MAX_HOLD_AGE_MS).toBe(24 * HOUR);
        const { deps, rows, thread } = setup();
        thread.lastSupportAt = null;
        await processSupportAiJob(job({ mode: "AUTOPILOT", triggeredAt: ago(25 * HOUR) }), deps);
        expect(deps.draft).not.toHaveBeenCalled();
        expect(rows).toEqual([expect.objectContaining({ mode: "AUTOPILOT", outcome: "OUTDATED", model: "none", resolvedAt: NOW })]);
        expect(deps.onAutopilot).not.toHaveBeenCalled();
        expect(deps.onCopilot).not.toHaveBeenCalled();
    });

    it("copilot 2 h old — OUTDATED, nothing shown", async () => {
        const { deps, rows, thread } = setup();
        thread.lastSupportAt = null;
        await processSupportAiJob(job({ mode: "COPILOT", triggeredAt: ago(2 * HOUR) }), deps);
        expect(deps.draft).not.toHaveBeenCalled();
        expect(rows).toEqual([expect.objectContaining({ mode: "COPILOT", outcome: "OUTDATED", model: "none", resolvedAt: NOW })]);
        expect(deps.onAutopilot).not.toHaveBeenCalled();
        expect(deps.onCopilot).not.toHaveBeenCalled();
    });

    it("a newer question or a human reply still wins over the old job", async () => {
        const newer = [{ topicMessageId: 103, createdAt: new Date("2026-12-16T12:00:20Z"), text: "Каса не відкривається", mediaKind: null }];
        const a = setup({ incoming: [newer] });
        await processSupportAiJob(job({ mode: "AUTOPILOT", triggeredAt: ago(2 * HOUR) }), a.deps);
        expect(a.deps.reschedule).toHaveBeenCalledTimes(1);
        expect(a.rows).toHaveLength(0);

        const b = setup();
        b.thread.lastSupportAt = new Date(NOW.getTime() - HOUR);
        await processSupportAiJob(job({ mode: "AUTOPILOT", triggeredAt: ago(2 * HOUR) }), b.deps);
        expect(b.deps.onAutopilot).not.toHaveBeenCalled();
        expect(b.rows).toHaveLength(0);
    });
});

describe("voice or video note only", () => {
    const voice = [{ text: null, mediaKind: "voice" }, { text: null, mediaKind: "video_note" }];

    it("copilot: the info line without the model", async () => {
        const { deps, rows } = setup({ triggers: voice });
        await processSupportAiJob(job(), deps);
        expect(deps.draft).not.toHaveBeenCalled();
        expect(rows[0]).toMatchObject({ outcome: "PENDING", model: "none", reply: null, hint: VOICE_HINT, needsHuman: true });
        expect(VOICE_HINT).toBe("Voice message — listen in the topic");
        expect(deps.onCopilot).toHaveBeenCalledWith(rows[0], expect.objectContaining({ reply: null, hint: VOICE_HINT, flagged: [] }), expect.objectContaining({ id: "t1" }));
    });

    it("autopilot: hold without the model", async () => {
        const { deps, rows } = setup({ triggers: voice, settings: autopilotToday });
        await processSupportAiJob(job(), deps);
        expect(deps.draft).not.toHaveBeenCalled();
        expect(deps.onAutopilot).toHaveBeenCalledWith(rows[0], null, expect.objectContaining({ id: "t1" }), "voice");
    });

    it("voice with a caption or next to text goes to the model", async () => {
        const { deps } = setup({ triggers: [{ text: null, mediaKind: "voice" }, { text: "і ще принтер", mediaKind: null }] });
        await processSupportAiJob(job(), deps);
        expect(deps.draft).toHaveBeenCalledTimes(1);
    });
});

describe("model failure", () => {
    it("copilot: FAILED row, nothing shown", async () => {
        const { deps, rows } = setup({ draft: async () => { throw new Error("ThrottlingException"); } });
        await processSupportAiJob(job(), deps);
        expect(rows[0]).toMatchObject({ outcome: "FAILED", model: "eu.anthropic.claude-sonnet-4-6" });
        expect(deps.onCopilot).not.toHaveBeenCalled();
    });

    it("autopilot: FAILED row and the hold handler", async () => {
        const { deps, rows } = setup({ settings: autopilotToday, draft: async () => { throw new Error("403"); } });
        await processSupportAiJob(job(), deps);
        expect(rows[0].outcome).toBe("FAILED");
        expect(deps.onAutopilot).toHaveBeenCalledWith(rows[0], null, expect.objectContaining({ id: "t1" }), "failed");
    });

    it("over the 30 s budget counts as a failure and cancels the Bedrock request", async () => {
        let seen: AbortSignal | undefined;
        const { deps, rows } = setup({ budgetMs: 20, draft: (_ctx?: Any, signal?: AbortSignal) => { seen = signal; return new Promise(() => undefined); } });
        await processSupportAiJob(job(), deps);
        expect(rows[0].outcome).toBe("FAILED");
        expect(deps.onCopilot).not.toHaveBeenCalled();
        expect(seen?.aborted).toBe(true);
    });

    it("thread lost its person — nothing stored", async () => {
        const { deps, rows } = setup();
        (deps.buildContext as Any).mockRejectedValueOnce(new ThreadNotFound("t1"));
        await processSupportAiJob(job(), deps);
        expect(rows).toHaveLength(0);
    });

    it("handler crash marks the row FAILED instead of retrying the model", async () => {
        const { deps, rows } = setup();
        (deps.onCopilot as Any).mockRejectedValueOnce(new Error("message thread not found"));
        await expect(processSupportAiJob(job(), deps)).resolves.toBeUndefined();
        expect(deps.claimPending).toHaveBeenCalledWith(rows[0].id, "FAILED");
    });
});

describe("thread state", () => {
    it("archived meanwhile — nothing happens", async () => {
        const { deps, thread, rows } = setup();
        thread.status = "ARCHIVED";
        await processSupportAiJob(job(), deps);
        expect(deps.draft).not.toHaveBeenCalled();
        expect(rows).toHaveLength(0);
    });
});

describe("isStoredAcknowledgement — the afterStaffDelivery rule on stored rows", () => {
    it("short thanks and stickers are acks; questions and media are not", async () => {
        const { isStoredAcknowledgement } = await import("../worker.js");
        expect(isStoredAcknowledgement({ text: "Дякую!", mediaKind: null })).toBe(true);
        expect(isStoredAcknowledgement({ text: null, mediaKind: "sticker" })).toBe(true);
        expect(isStoredAcknowledgement({ text: "Дякую, а каса?", mediaKind: null })).toBe(false);
        expect(isStoredAcknowledgement({ text: "дякую", mediaKind: "photo" })).toBe(false);
        expect(isStoredAcknowledgement({ text: null, mediaKind: "voice" })).toBe(false);
    });
});
