import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Queue } from "bullmq";
import { Redis } from "ioredis";

vi.mock("../../../core/logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../db/core.js", () => ({ default: {} }));
vi.mock("../../../core/queue.js", () => ({ supportAiQueue: {} }));

const { onStaffQuestion, onHumanReply, onStaffEdited, DEBOUNCE_MS, SUPPORT_AI_JOB } = await import("../scheduler.js");
type SchedulerDeps = import("../scheduler.js").SchedulerDeps;

const NOW = new Date("2026-12-16T12:00:00Z");
const HOUR_MS = 3_600_000;

type ShownDraft = { id: string; threadId: string; topicMessageId: number | null; triggerTopicMessageIds: number[] };

function doubles(opts: { status?: string; active?: boolean; recent?: number; shown?: ShownDraft[]; pendingJobId?: string | null; enabled?: boolean } = {}) {
    const queue = {
        add: vi.fn(async () => undefined),
        getDeduplicationJobId: vi.fn(async () => opts.pendingJobId ?? null),
        getJob: vi.fn(async () => undefined),
        remove: vi.fn(async () => 1),
    };
    const threads = {
        findById: vi.fn(async (id: string) => ({ id, userId: "u1", status: opts.status ?? "WAITING" })),
        isPersonActive: vi.fn(async () => opts.active ?? true),
    };
    const drafts = {
        countSince: vi.fn(async () => opts.recent ?? 0),
        listShown: vi.fn(async () => opts.shown ?? []),
        resolve: vi.fn(async () => undefined),
    };
    const collapse = vi.fn(async () => undefined);
    const deps: Partial<SchedulerDeps> = { enabled: () => opts.enabled ?? true, now: () => NOW, queue, threads, drafts, collapse };
    return { deps, queue, threads, drafts, collapse };
}

beforeEach(() => vi.clearAllMocks());

describe("one job per burst incl. album", () => {
    // Справжня bullmq на Redis з test-env/CI: дубль черги не доведе, що повторний add переставляє таймер.
    const connection = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: null });
    const queue = new Queue(`support-ai-test-${process.pid}-${Date.now()}`, { connection });

    beforeAll(async () => {
        await queue.waitUntilReady();
    });
    afterAll(async () => {
        await queue.obliterate({ force: true });
        await queue.close();
        await connection.quit();
    });

    it("three triggers (text, album of three, text) leave one delayed job with all messages and a fresh 20 s timer", async () => {
        const { deps } = doubles();
        const real = { ...deps, queue: queue as unknown as SchedulerDeps["queue"] };
        const sleep = () => new Promise(resolve => setTimeout(resolve, 5));

        await onStaffQuestion("t1", [101], new Date("2026-12-16T12:00:00Z"), real);
        await sleep();
        await onStaffQuestion("t1", [102, 103, 104], new Date("2026-12-16T12:00:05Z"), real);
        await sleep();
        const beforeLast = Date.now();
        await onStaffQuestion("t1", [105], new Date("2026-12-16T12:00:09Z"), real);

        const delayed = await queue.getDelayed();
        const counts = await queue.getJobCounts("waiting", "delayed", "active");
        expect(counts).toMatchObject({ waiting: 0, delayed: 1, active: 0 });
        expect(delayed).toHaveLength(1);
        const job = delayed[0]!;
        expect(job.name).toBe(SUPPORT_AI_JOB);
        expect(job.data).toEqual({ threadId: "t1", triggeredAt: "2026-12-16T12:00:09.000Z", topicMessageIds: [101, 102, 103, 104, 105] });
        expect(job.opts.delay).toBe(DEBOUNCE_MS);
        // Таймер від останнього повідомлення, а не від першого.
        expect(job.timestamp).toBeGreaterThanOrEqual(beforeLast);
        expect(job.opts.attempts).toBe(2);
    });

    it("another thread gets its own job", async () => {
        const { deps } = doubles();
        await onStaffQuestion("t2", [201], NOW, { ...deps, queue: queue as unknown as SchedulerDeps["queue"] });
        const threads = (await queue.getDelayed()).map(job => job.data.threadId).sort();
        expect(threads).toEqual(["t1", "t2"]);
    });

    it("a human reply removes the pending job", async () => {
        const { deps } = doubles();
        await onHumanReply("t2", "Зараз гляну", { ...deps, queue: queue as unknown as SchedulerDeps["queue"] });
        const threads = (await queue.getDelayed()).map(job => job.data.threadId);
        expect(threads).toEqual(["t1"]);
    });
});

describe("6 drafts per hour cap", () => {
    it("six drafts in the last hour — silence; five — the job is queued", async () => {
        const capped = doubles({ recent: 6 });
        await onStaffQuestion("t1", [101], NOW, capped.deps);
        expect(capped.drafts.countSince).toHaveBeenCalledWith("t1", new Date(NOW.getTime() - HOUR_MS));
        expect(capped.queue.add).not.toHaveBeenCalled();

        const open = doubles({ recent: 5 });
        await onStaffQuestion("t1", [101], NOW, open.deps);
        expect(open.queue.add).toHaveBeenCalledTimes(1);
    });
});

describe("archived thread never enqueues", () => {
    it("ARCHIVED thread", async () => {
        const { deps, queue } = doubles({ status: "ARCHIVED" });
        await onStaffQuestion("t1", [101], NOW, deps);
        expect(queue.add).not.toHaveBeenCalled();
    });

    it("inactive person", async () => {
        const { deps, queue } = doubles({ active: false });
        await onStaffQuestion("t1", [101], NOW, deps);
        expect(queue.add).not.toHaveBeenCalled();
    });

    it("flag off — nothing is read or queued", async () => {
        const { deps, queue, threads } = doubles({ enabled: false });
        await onStaffQuestion("t1", [101], NOW, deps);
        expect(threads.findById).not.toHaveBeenCalled();
        expect(queue.add).not.toHaveBeenCalled();
    });
});

describe("human reply collapses shown draft and stores humanReplyText", () => {
    it("pending job removed, SHOWN draft → SUPERSEDED with the reply text, topic view collapsed", async () => {
        const shown = [{ id: "d1", threadId: "t1", topicMessageId: 900, triggerTopicMessageIds: [101] }];
        const { deps, queue, drafts, collapse } = doubles({ shown, pendingJobId: "42" });
        await onHumanReply("t1", "Перезапусти принтер", deps);
        expect(queue.remove).toHaveBeenCalledWith("42");
        expect(drafts.resolve).toHaveBeenCalledWith("d1", { outcome: "SUPERSEDED", resolvedAt: NOW, humanReplyText: "Перезапусти принтер" });
        expect(collapse).toHaveBeenCalledWith(shown[0], "SUPERSEDED");
    });

    it("job vanished between lookup and removal — the draft still collapses", async () => {
        const shown = [{ id: "d1", threadId: "t1", topicMessageId: 900, triggerTopicMessageIds: [101] }];
        const { deps, queue, drafts } = doubles({ shown, pendingJobId: "42" });
        queue.remove.mockRejectedValueOnce(new Error("Missing key for job 42. removeJob"));
        await onHumanReply("t1", "Ок", deps);
        expect(drafts.resolve).toHaveBeenCalledWith("d1", expect.objectContaining({ outcome: "SUPERSEDED" }));
    });

    it("no pending job and no shown draft — nothing to do", async () => {
        const { deps, queue, drafts } = doubles();
        await onHumanReply("t1", null, deps);
        expect(queue.remove).not.toHaveBeenCalled();
        expect(drafts.resolve).not.toHaveBeenCalled();
    });

    it("flag off — the reply path is untouched", async () => {
        const { deps, queue, drafts } = doubles({ enabled: false, pendingJobId: "42" });
        await onHumanReply("t1", "x", deps);
        expect(queue.getDeduplicationJobId).not.toHaveBeenCalled();
        expect(drafts.listShown).not.toHaveBeenCalled();
    });
});

describe("photographer edited her message", () => {
    it("shown draft → OUTDATED and a new job for the same messages", async () => {
        const shown = [{ id: "d1", threadId: "t1", topicMessageId: 900, triggerTopicMessageIds: [101, 102] }];
        const { deps, queue, drafts, collapse } = doubles({ shown });
        await onStaffEdited("t1", deps);
        expect(drafts.resolve).toHaveBeenCalledWith("d1", { outcome: "OUTDATED", resolvedAt: NOW });
        expect(collapse).toHaveBeenCalledWith(shown[0], "OUTDATED");
        expect(queue.add).toHaveBeenCalledWith(SUPPORT_AI_JOB, { threadId: "t1", triggeredAt: NOW.toISOString(), topicMessageIds: [101, 102] }, expect.objectContaining({ delay: DEBOUNCE_MS }));
    });

    it("no shown draft — an edit of an old message does not start a draft", async () => {
        const { deps, queue } = doubles();
        await onStaffEdited("t1", deps);
        expect(queue.add).not.toHaveBeenCalled();
    });
});
