import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Queue } from "bullmq";
import { Redis } from "ioredis";

vi.mock("../../../core/logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../db/core.js", () => ({ default: {} }));
vi.mock("../../../core/queue.js", () => ({ supportAiQueue: {} }));

const { claimPending, onStaffQuestion, onHumanReply, onStaffEdited, DEBOUNCE_MS, SUPPORT_AI_JOB } = await import("../scheduler.js");
type SchedulerDeps = import("../scheduler.js").SchedulerDeps;

const NOW = new Date("2026-12-16T12:00:00Z");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const HOUR_MS = 3_600_000;

type OpenDraft = import("../scheduler.js").OpenDraft;
const shownDraft = (over: Partial<OpenDraft> = {}): OpenDraft => ({ id: "d1", threadId: "t1", topicMessageId: 900, triggerTopicMessageIds: [101], outcome: "SHOWN", ...over });

function doubles(opts: { held?: Any[]; status?: string; active?: boolean; recent?: number; open?: OpenDraft[]; pendingJobId?: string | null; enabled?: boolean; lastSupportAt?: Date | null; mode?: "COPILOT" | "AUTOPILOT"; autoSentAt?: Date | null; draftsAfterAuto?: number } = {}) {
    const queue = {
        add: vi.fn(async () => undefined),
        getDeduplicationJobId: vi.fn(async () => opts.pendingJobId ?? null),
        getJob: vi.fn(async (): Promise<{ data: Any; getState(): Promise<string> } | undefined> => undefined),
        remove: vi.fn(async () => 1),
    };
    const threads = {
        findById: vi.fn(async (id: string) => ({ id, userId: "u1", status: opts.status ?? "WAITING", lastSupportAt: opts.lastSupportAt ?? null })),
        isPersonActive: vi.fn(async () => opts.active ?? true),
    };
    const drafts = {
        countSince: vi.fn(async () => opts.recent ?? 0),
        listOpen: vi.fn(async () => opts.open ?? []),
        resolve: vi.fn(async (_id: string, _from: string, _data: Any) => true),
        listHeldUnanswered: vi.fn(async (): Promise<Any[]> => opts.held ?? []),
        recordHeldReply: vi.fn(async () => true),
        // Як справжній запит: AUTO_SENT, створена не раніше `since`.
        lastAutoReplySince: vi.fn(async (_threadId: string, since: Date) => (opts.autoSentAt && opts.autoSentAt >= since ? opts.autoSentAt : null)),
        countAfter: vi.fn(async (_threadId: string, _after: Date) => opts.draftsAfterAuto ?? 0),
    };
    const collapse = vi.fn(async () => undefined);
    const mode = vi.fn(async (_at: Date): Promise<"COPILOT" | "AUTOPILOT"> => opts.mode ?? "COPILOT");
    const deps: Partial<SchedulerDeps> = { enabled: () => opts.enabled ?? true, now: () => NOW, queue, threads, drafts, collapse, mode };
    return { deps, queue, threads, drafts, collapse, mode };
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
        expect(job.data).toEqual({ threadId: "t1", triggeredAt: "2026-12-16T12:00:09.000Z", topicMessageIds: [101, 102, 103, 104, 105], mode: "COPILOT" });
        expect(job.opts.delay).toBe(DEBOUNCE_MS);
        // Таймер від останнього повідомлення, а не від першого.
        expect(job.timestamp).toBeGreaterThanOrEqual(beforeLast);
        expect(job.opts.attempts).toBe(2);
    });

    it("a message while the job already waits for the worker (delay over) is not lost", async () => {
        const { deps } = doubles();
        const real = { ...deps, queue: queue as unknown as SchedulerDeps["queue"] };
        await onStaffQuestion("t3", [301], new Date("2026-12-16T12:00:00Z"), real);
        const first = (await queue.getDelayed()).find(job => job.data.threadId === "t3")!;
        await first.promote();
        expect(await first.getState()).toBe("waiting");

        await onStaffQuestion("t3", [302], new Date("2026-12-16T12:00:30Z"), real);

        const forThread = async (state: "waiting" | "delayed") => (await queue.getJobs([state])).filter(job => job.data.threadId === "t3");
        expect(await forThread("waiting")).toHaveLength(0);
        const delayed = await forThread("delayed");
        expect(delayed).toHaveLength(1);
        expect(delayed[0]!.data).toEqual({ threadId: "t3", triggeredAt: "2026-12-16T12:00:30.000Z", topicMessageIds: [301, 302], mode: "COPILOT" });
        await onHumanReply("t3", null, real);
    });

    it("another thread gets its own job", async () => {
        const { deps } = doubles();
        await onStaffQuestion("t2", [201], NOW, { ...deps, queue: queue as unknown as SchedulerDeps["queue"] });
        const threads = (await queue.getDelayed()).map(job => job.data.threadId).sort();
        expect(threads).toEqual(["t1", "t2"]);
    });

    it("mode is fixed at enqueue: a burst that started on an autopilot day stays AUTOPILOT after midnight", async () => {
        const { deps, mode } = doubles();
        const real = { ...deps, queue: queue as unknown as SchedulerDeps["queue"] };
        mode.mockResolvedValueOnce("AUTOPILOT").mockResolvedValueOnce("COPILOT");
        expect(await onStaffQuestion("t4", [401], new Date("2026-12-19T21:59:50Z"), real)).toBe("AUTOPILOT");
        expect(await onStaffQuestion("t4", [402], new Date("2026-12-19T22:00:05Z"), real)).toBe("AUTOPILOT");
        const job = (await queue.getDelayed()).find(j => j.data.threadId === "t4")!;
        expect(job.data).toMatchObject({ topicMessageIds: [401, 402], mode: "AUTOPILOT" });
        await onHumanReply("t4", null, real);
    });

    it("a human reply removes the pending job", async () => {
        const { deps } = doubles();
        await onHumanReply("t2", "Зараз гляну", { ...deps, queue: queue as unknown as SchedulerDeps["queue"] });
        const threads = (await queue.getDelayed()).map(job => job.data.threadId);
        expect(threads).toEqual(["t1"]);
    });
});

describe("what was queued (the 6 h ack depends on it)", () => {
    it("returns the mode the job was queued in", async () => {
        const auto = doubles({ mode: "AUTOPILOT" });
        expect(await onStaffQuestion("t1", [101], NOW, auto.deps)).toBe("AUTOPILOT");
        expect(auto.mode).toHaveBeenCalledWith(NOW);
        expect(auto.queue.add).toHaveBeenCalledWith(SUPPORT_AI_JOB, expect.objectContaining({ mode: "AUTOPILOT" }), expect.anything());
        expect(await onStaffQuestion("t1", [101], NOW, doubles().deps)).toBe("COPILOT");
    });

    it("nothing queued — null: flag off, archived, inactive person, hourly cap", async () => {
        for (const opts of [{ enabled: false }, { status: "ARCHIVED" }, { active: false }, { recent: 6 }]) {
            const { deps, queue } = doubles({ ...opts, mode: "AUTOPILOT" });
            expect(await onStaffQuestion("t1", [101], NOW, deps)).toBeNull();
            expect(queue.add).not.toHaveBeenCalled();
        }
    });

    it("settings unreadable — queued as COPILOT (the ack stays)", async () => {
        const { deps, mode } = doubles();
        mode.mockRejectedValueOnce(new Error("db down"));
        expect(await onStaffQuestion("t1", [101], NOW, deps)).toBe("COPILOT");
    });

    it("queue error propagates (the relay falls back to the ack)", async () => {
        const { deps, queue } = doubles({ mode: "AUTOPILOT" });
        queue.add.mockRejectedValueOnce(new Error("redis down"));
        await expect(onStaffQuestion("t1", [101], NOW, deps)).rejects.toThrow("redis down");
    });
});

describe("follow-up after an auto-reply (G1/G3): Autopilot job whatever the weekday", () => {
    // Субота 23:00 Київ — автовідповідь; неділя 00:10 Київ — «не допомогло». Неділя — Copilot.
    const AUTO_SENT_SAT = new Date("2026-12-19T21:00:00Z");
    const SUN_0010 = new Date("2026-12-19T22:10:00Z");

    it("Sat AUTO_SENT → Sun 00:10 message: queued as AUTOPILOT follow-up (no 6 h ack; ends in the urgent hold)", async () => {
        const { deps, queue, drafts } = doubles({ mode: "COPILOT", autoSentAt: AUTO_SENT_SAT, lastSupportAt: new Date("2026-12-19T08:00:00Z") });
        expect(await onStaffQuestion("t1", [101], SUN_0010, deps)).toBe("AUTOPILOT");
        expect(queue.add).toHaveBeenCalledWith(SUPPORT_AI_JOB, expect.objectContaining({ mode: "AUTOPILOT", followUp: true }), expect.anything());
        // Вікно 12 год від повідомлення; людина відповідала раніше за вікно.
        expect(drafts.lastAutoReplySince).toHaveBeenCalledWith("t1", new Date(SUN_0010.getTime() - 12 * HOUR_MS));
    });

    it("a human answered after the auto-reply (G3) — a normal Copilot job, no follow-up", async () => {
        const { deps, queue, drafts } = doubles({ mode: "COPILOT", autoSentAt: AUTO_SENT_SAT, lastSupportAt: new Date("2026-12-19T21:30:00Z") });
        expect(await onStaffQuestion("t1", [101], SUN_0010, deps)).toBe("COPILOT");
        expect(drafts.lastAutoReplySince).toHaveBeenCalledWith("t1", new Date("2026-12-19T21:30:00Z"));
        const data = (queue.add.mock.calls[0] as Any)[1];
        expect(data.mode).toBe("COPILOT");
        expect(data.followUp).toBeUndefined();
    });

    it("auto-reply older than 12 h — normal Copilot job", async () => {
        const { deps } = doubles({ mode: "COPILOT", autoSentAt: new Date("2026-12-19T10:00:00Z") });
        expect(await onStaffQuestion("t1", [101], SUN_0010, deps)).toBe("COPILOT");
    });

    it("on an autopilot day the follow-up is flagged too (the worker forces the urgent hold)", async () => {
        const { deps, queue } = doubles({ mode: "AUTOPILOT", autoSentAt: AUTO_SENT_SAT });
        expect(await onStaffQuestion("t1", [101], new Date("2026-12-19T21:30:00Z"), deps)).toBe("AUTOPILOT");
        expect(queue.add).toHaveBeenCalledWith(SUPPORT_AI_JOB, expect.objectContaining({ mode: "AUTOPILOT", followUp: true }), expect.anything());
    });

    it("bypasses the 6/hour cap once per auto-reply: no draft yet after the AUTO_SENT", async () => {
        const { deps, queue, drafts } = doubles({ mode: "COPILOT", recent: 6, autoSentAt: AUTO_SENT_SAT, draftsAfterAuto: 0 });
        expect(await onStaffQuestion("t1", [101], SUN_0010, deps)).toBe("AUTOPILOT");
        expect(queue.add).toHaveBeenCalledWith(SUPPORT_AI_JOB, expect.objectContaining({ mode: "AUTOPILOT", followUp: true }), expect.anything());
        expect(drafts.countAfter).toHaveBeenCalledWith("t1", AUTO_SENT_SAT);
        // Без автовідповіді ліміт діє як раніше.
        const capped = doubles({ mode: "COPILOT", recent: 6 });
        expect(await onStaffQuestion("t1", [101], SUN_0010, capped.deps)).toBeNull();
        expect(capped.queue.add).not.toHaveBeenCalled();
    });

    it("a draft already made after the AUTO_SENT — the cap applies again (no rate-limit bypass by spamming)", async () => {
        const { deps, queue } = doubles({ mode: "COPILOT", recent: 6, autoSentAt: AUTO_SENT_SAT, draftsAfterAuto: 1 });
        expect(await onStaffQuestion("t1", [101], SUN_0010, deps)).toBeNull();
        expect(queue.add).not.toHaveBeenCalled();
    });

    it("later messages under the cap in the 12 h window still get follow-up handling", async () => {
        const { deps, queue } = doubles({ mode: "COPILOT", recent: 3, autoSentAt: AUTO_SENT_SAT, draftsAfterAuto: 3 });
        expect(await onStaffQuestion("t1", [101], SUN_0010, deps)).toBe("AUTOPILOT");
        expect(queue.add).toHaveBeenCalledWith(SUPPORT_AI_JOB, expect.objectContaining({ mode: "AUTOPILOT", followUp: true }), expect.anything());
    });

    it("check failed — the mode by weekday (Copilot keeps the 6 h ack, nobody is paged by mistake)", async () => {
        const { deps, drafts } = doubles({ mode: "COPILOT" });
        drafts.lastAutoReplySince.mockRejectedValueOnce(new Error("db down"));
        expect(await onStaffQuestion("t1", [101], SUN_0010, deps)).toBe("COPILOT");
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

    it("silence lasts until a human reply: drafts before the reply do not count", async () => {
        const replied = new Date(NOW.getTime() - 20 * 60_000);
        const { deps, drafts } = doubles({ lastSupportAt: replied });
        await onStaffQuestion("t1", [101], NOW, deps);
        expect(drafts.countSince).toHaveBeenCalledWith("t1", replied);

        const old = doubles({ lastSupportAt: new Date(NOW.getTime() - 2 * HOUR_MS) });
        await onStaffQuestion("t1", [101], NOW, old.deps);
        expect(old.drafts.countSince).toHaveBeenCalledWith("t1", new Date(NOW.getTime() - HOUR_MS));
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
    it("HELD draft without a reply: text recorded (stays HELD), card collapses to ✔ Answered; looked up within 7 days", async () => {
        const held = { id: "h1", threadId: "t1", topicMessageId: 910 };
        const { deps, drafts, collapse } = doubles({ held: [held] });
        await onHumanReply("t1", "Відповідаю в неділю", deps);
        expect(drafts.listHeldUnanswered).toHaveBeenCalledWith("t1", new Date(NOW.getTime() - 7 * 24 * HOUR_MS));
        expect(drafts.recordHeldReply).toHaveBeenCalledWith("h1", "Відповідаю в неділю");
        expect(collapse).toHaveBeenCalledWith(held, "ANSWERED");
    });

    it("HELD already answered by a parallel reply — not collapsed again; media reply is recorded as [media]", async () => {
        const held = { id: "h1", threadId: "t1", topicMessageId: 910 };
        const { deps, drafts, collapse } = doubles({ held: [held] });
        drafts.recordHeldReply.mockResolvedValueOnce(false);
        await onHumanReply("t1", null, deps);
        expect(drafts.recordHeldReply).toHaveBeenCalledWith("h1", "[media]");
        expect(collapse).not.toHaveBeenCalled();
    });

    it("pending job removed, SHOWN draft → SUPERSEDED with the reply text, topic view collapsed", async () => {
        const shown = shownDraft();
        const { deps, queue, drafts, collapse } = doubles({ open: [shown], pendingJobId: "42" });
        await onHumanReply("t1", "Перезапусти принтер", deps);
        expect(queue.remove).toHaveBeenCalledWith("42");
        expect(drafts.resolve).toHaveBeenCalledWith("d1", "SHOWN", { outcome: "SUPERSEDED", resolvedAt: NOW, humanReplyText: "Перезапусти принтер" });
        expect(collapse).toHaveBeenCalledWith(shown, "SUPERSEDED");
    });

    it("PENDING draft (reply landed between the re-check and showing) → SUPERSEDED, nothing to collapse", async () => {
        const pending = shownDraft({ id: "d2", outcome: "PENDING", topicMessageId: null });
        const { deps, drafts, collapse } = doubles({ open: [pending] });
        await onHumanReply("t1", "Вже відповіла", deps);
        expect(drafts.resolve).toHaveBeenCalledWith("d2", "PENDING", { outcome: "SUPERSEDED", resolvedAt: NOW, humanReplyText: "Вже відповіла" });
        expect(collapse).not.toHaveBeenCalled();
    });

    it("PENDING claimed as SHOWN at the same moment — closed as SHOWN and collapsed", async () => {
        const pending = shownDraft({ id: "d2", outcome: "PENDING", topicMessageId: null });
        const { deps, drafts, collapse } = doubles({ open: [pending] });
        drafts.resolve.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        await onHumanReply("t1", "x", deps);
        expect(drafts.resolve.mock.calls.map(call => call[1])).toEqual(["PENDING", "SHOWN"]);
        expect(collapse).toHaveBeenCalledWith(pending, "SUPERSEDED");
    });

    it("draft already closed by someone else — not collapsed again", async () => {
        const { deps, drafts, collapse } = doubles({ open: [shownDraft()] });
        drafts.resolve.mockResolvedValue(false);
        await onHumanReply("t1", "x", deps);
        expect(collapse).not.toHaveBeenCalled();
    });

    it("job vanished between lookup and removal — the draft still collapses", async () => {
        const { deps, queue, drafts } = doubles({ open: [shownDraft()], pendingJobId: "42" });
        queue.remove.mockRejectedValueOnce(new Error("Missing key for job 42. removeJob"));
        await onHumanReply("t1", "Ок", deps);
        expect(drafts.resolve).toHaveBeenCalledWith("d1", "SHOWN", expect.objectContaining({ outcome: "SUPERSEDED" }));
    });

    it("no pending job and no open draft — nothing to do", async () => {
        const { deps, queue, drafts } = doubles();
        await onHumanReply("t1", null, deps);
        expect(queue.remove).not.toHaveBeenCalled();
        expect(drafts.resolve).not.toHaveBeenCalled();
    });

    it("flag off — the reply path is untouched", async () => {
        const { deps, queue, drafts } = doubles({ enabled: false, pendingJobId: "42" });
        await onHumanReply("t1", "x", deps);
        expect(queue.getDeduplicationJobId).not.toHaveBeenCalled();
        expect(drafts.listOpen).not.toHaveBeenCalled();
    });
});

describe("claimPending — the only way out of PENDING for Copilot/Autopilot", () => {
    it("moves a PENDING row and reports success; SHOWN keeps resolvedAt empty", async () => {
        const table = { updateMany: vi.fn(async () => ({ count: 1 })) };
        await expect(claimPending("d1", "SHOWN", table)).resolves.toBe(true);
        expect(table.updateMany).toHaveBeenCalledWith({ where: { id: "d1", outcome: "PENDING" }, data: { outcome: "SHOWN" } });
        await claimPending("d1", "HELD", table);
        expect(table.updateMany).toHaveBeenLastCalledWith({ where: { id: "d1", outcome: "PENDING" }, data: { outcome: "HELD", resolvedAt: expect.any(Date) } });
    });

    it("row already SUPERSEDED/OUTDATED — false: do not post, do not send", async () => {
        const table = { updateMany: vi.fn(async () => ({ count: 0 })) };
        await expect(claimPending("d1", "AUTO_SENT", table)).resolves.toBe(false);
    });
});

describe("photographer wrote again after a draft was shown", () => {
    it("open drafts → OUTDATED (shown one collapsed), then the new job", async () => {
        const shown = shownDraft();
        const pending = shownDraft({ id: "d2", outcome: "PENDING", topicMessageId: null });
        const { deps, queue, drafts, collapse } = doubles({ open: [shown, pending] });
        await onStaffQuestion("t1", [105], NOW, deps);
        expect(drafts.resolve).toHaveBeenCalledWith("d1", "SHOWN", { outcome: "OUTDATED", resolvedAt: NOW });
        expect(drafts.resolve).toHaveBeenCalledWith("d2", "PENDING", { outcome: "OUTDATED", resolvedAt: NOW });
        expect(collapse).toHaveBeenCalledTimes(1);
        expect(collapse).toHaveBeenCalledWith(shown, "OUTDATED");
        expect(queue.add).toHaveBeenCalledTimes(1);
        const resolveOrder = drafts.resolve.mock.invocationCallOrder[0]!;
        expect(resolveOrder).toBeLessThan(queue.add.mock.invocationCallOrder[0]!);
    });

    it("a waiting job (delay over, worker busy) is replaced, not dropped", async () => {
        const { deps, queue } = doubles({ pendingJobId: "7" });
        queue.getJob.mockResolvedValue({ data: { threadId: "t1", triggeredAt: NOW.toISOString(), topicMessageIds: [101] }, getState: async () => "waiting" });
        await onStaffQuestion("t1", [102], NOW, deps);
        expect(queue.remove).toHaveBeenCalledWith("7");
        expect(queue.add).toHaveBeenCalledWith(SUPPORT_AI_JOB, expect.objectContaining({ topicMessageIds: [101, 102] }), expect.anything());
    });

    it("a delayed or active job is left to bullmq (replace / keepLastIfActive)", async () => {
        const { deps, queue } = doubles({ pendingJobId: "7" });
        queue.getJob.mockResolvedValue({ data: { threadId: "t1", triggeredAt: NOW.toISOString(), topicMessageIds: [101] }, getState: async () => "active" });
        await onStaffQuestion("t1", [102], NOW, deps);
        expect(queue.remove).not.toHaveBeenCalled();
        expect(queue.add).toHaveBeenCalledTimes(1);
    });
});

describe("photographer edited her message", () => {
    it("shown draft → OUTDATED and a new job for the same messages", async () => {
        const shown = shownDraft({ triggerTopicMessageIds: [101, 102] });
        const { deps, queue, drafts, collapse } = doubles({ open: [shown] });
        await onStaffEdited("t1", deps);
        expect(drafts.resolve).toHaveBeenCalledWith("d1", "SHOWN", { outcome: "OUTDATED", resolvedAt: NOW });
        expect(collapse).toHaveBeenCalledWith(shown, "OUTDATED");
        expect(queue.add).toHaveBeenCalledWith(SUPPORT_AI_JOB, { threadId: "t1", triggeredAt: NOW.toISOString(), topicMessageIds: [101, 102], mode: "COPILOT" }, expect.objectContaining({ delay: DEBOUNCE_MS }));
    });

    it("no open draft — an edit of an old message does not start a draft", async () => {
        const { deps, queue } = doubles();
        await onStaffEdited("t1", deps);
        expect(queue.add).not.toHaveBeenCalled();
    });
});
