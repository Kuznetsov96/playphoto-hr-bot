import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../core/logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../db/core.js", () => ({ default: {} }));
vi.mock("../../../core/queue.js", () => ({ supportAiQueue: {} }));
const createEvent = vi.fn(async () => undefined);
vi.mock("../../../repositories/timeline-repository.js", () => ({ timelineRepository: { createEvent } }));
const redisDel = vi.fn(async (..._keys: string[]) => 1);
vi.mock("../../../core/redis.js", () => ({ redis: { del: redisDel, set: vi.fn() } }));

const { applyAutopilot, defaultAutopilotDeps, revertAutoReply, HOLD_COOLDOWN_MS, FOLLOW_UP_WINDOW_MS } = await import("../autopilot.js");
const { DEFAULT_SETTINGS } = await import("../settings.js");
type AutopilotDeps = import("../autopilot.js").AutopilotDeps;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const NOW = new Date("2026-12-18T10:00:00Z"); // п'ятниця
const SUPPORT_CHAT = -1001234;
const STAFF_CHAT = 555;
const ON_CALL = 4242;
const DRAFT_ID = "cmj8x2k4h0000abcdefghijkl";

const FOOTER = "🤖 Автовідповідь. Якщо не допомогло — напиши, передамо черговому.";
const HOLD_URGENT = "Передали черговому, відповімо якнайшвидше 💛";
const HOLD_NORMAL = "Передали в підтримку. Відповімо в неділю зранку 💛";
const HOLD_SOON = "Передали в підтримку. Відповімо найближчим часом 💛";
/** Як у проді після ввімкнення: автопілот у пт і сб. */
const FRI_SAT = { ...DEFAULT_SETTINGS, autopilotWeekdays: [5, 6], onCallTelegramId: ON_CALL };

function result(over: Any = {}): Any {
    return {
        reply: "Зайди у вікно → Принтер → «Чистка дюз» 💛",
        hint: "If still striped after 2 cleanings → remote session.",
        category: "printer",
        needsHuman: false,
        urgency: "normal",
        sensitive: false,
        confidence: "high",
        massEvent: null,
        flagged: [],
        ...over,
    };
}

const draft = { id: DRAFT_ID, threadId: "t1", triggerTopicMessageIds: [501, 503] };

function setup(opts: { thread?: Any; claim?: boolean; recentAutoReply?: boolean; autoSentAt?: Date; settings?: Any } = {}) {
    const thread: Any = { id: "t1", userId: "u1", chatId: BigInt(SUPPORT_CHAT), topicId: 77, status: "WAITING", escalatedToTelegramId: null, lastSupportAt: new Date("2026-12-17T15:00:00Z"), ...opts.thread };
    let messageId = 7000;
    const api: Any = { sendMessage: vi.fn(async () => ({ message_id: ++messageId })) };
    const holds = new Set<string>();
    const claims: string[] = [];
    const links: Any[] = [];
    const deps: AutopilotDeps = {
        loadSettings: vi.fn(async () => opts.settings ?? FRI_SAT),
        claimPending: vi.fn(async (_id: string, next: string) => {
            claims.push(next);
            return opts.claim ?? true;
        }),
        findThread: vi.fn(async () => thread),
        getStaffChatId: vi.fn(async () => STAFF_CHAT),
        findLinkByTopicMessage: vi.fn(async (_c: bigint, id: number) => (id === 503 ? { direction: "IN", privateChatId: BigInt(STAFF_CHAT), privateMessageId: 31 } : null)),
        addLink: vi.fn(async (link: Any) => { links.push(link); }),
        timeline: vi.fn(async () => undefined),
        // Як справжні ключі Redis: звичайний і окремий терміновий.
        acquireHold: vi.fn(async (id: string, urgent: boolean) => {
            const key = urgent ? `u:${id}` : id;
            if (holds.has(key)) return false;
            holds.add(key);
            if (urgent) holds.add(id);
            return true;
        }),
        // Як справжній: термінове звільняє й звичайний ключ, який саме воно поставило.
        releaseHold: vi.fn(async (id: string, urgent: boolean) => {
            holds.delete(id);
            if (urgent) holds.delete(`u:${id}`);
        }),
        // Як справжній запит: AUTO_SENT не раніше `since`.
        hasRecentAutoReply: vi.fn(async (_id: string, since: Date) => opts.recentAutoReply ?? Boolean(opts.autoSentAt && opts.autoSentAt >= since)),
        attachMessage: vi.fn(async () => true),
        markSendFailed: vi.fn(async () => undefined),
        page: vi.fn(async () => undefined),
        copilot: {
            api,
            now: () => NOW,
            claimPending: vi.fn(async () => true),
            attachMessage: vi.fn(async () => true),
            markFailed: vi.fn(async () => undefined),
            outcomeOf: vi.fn(async () => "SHOWN"),
        },
    };
    return { api, thread, deps, claims, links };
}

const toPhotographer = (api: Any) => api.sendMessage.mock.calls.filter((call: Any[]) => call[0] === STAFF_CHAT);
const toTopic = (api: Any) => api.sendMessage.mock.calls.filter((call: Any[]) => call[0] === SUPPORT_CHAT);

beforeEach(() => vi.clearAllMocks());

describe("applyAutopilot", () => {
    it("auto-sends allowed high-confidence answer without changing status", async () => {
        const { api, thread, deps, claims, links } = setup();
        const outcome = await applyAutopilot(api, thread, result(), draft, NOW, "drafted", deps);

        expect(outcome).toBe("AUTO_SENT");
        expect(claims).toEqual(["AUTO_SENT"]);
        const sent = `${result().reply}\n\n${FOOTER}`;
        expect(toPhotographer(api)).toEqual([[STAFF_CHAT, sent, { reply_parameters: { message_id: 31, allow_sending_without_reply: true } }]]);
        // Дзеркало в темі: позначка і кнопка ↩.
        const [mirror] = toTopic(api);
        expect(mirror[1]).toBe(`🤖 Auto-reply sent\n<blockquote>${result().reply}</blockquote>`);
        expect(mirror[2].reply_markup.inline_keyboard.flat()).toEqual([{ text: "↩ Not right — I'll answer", callback_data: `sai:r:${DRAFT_ID}` }]);
        expect(deps.attachMessage).toHaveBeenCalledWith(DRAFT_ID, "AUTO_SENT", 7002);
        // OUT-пара з текстом — історія розмови повна; статус і lastSupportAt не чіпаються (deps їх не мають).
        expect(links).toEqual([expect.objectContaining({ direction: "OUT", topicMessageId: 7002, privateChatId: BigInt(STAFF_CHAT), privateMessageId: 7001, text: sent })]);
        expect(deps.timeline).toHaveBeenCalledWith("u1", sent, expect.objectContaining({ threadId: "t1", bot: "support-ai" }));
        expect(deps.page).not.toHaveBeenCalled();
    });

    it("nothing is sent when the claim fails (a human replied meanwhile)", async () => {
        const { api, thread, deps } = setup({ claim: false });
        expect(await applyAutopilot(api, thread, result(), draft, NOW, "drafted", deps)).toBe("CLOSED");
        expect(api.sendMessage).not.toHaveBeenCalled();
        expect(await applyAutopilot(api, thread, result({ category: "permission" }), draft, NOW, "drafted", deps)).toBe("CLOSED");
        expect(api.sendMessage).not.toHaveBeenCalled();
    });

    it("holds permission question with Sunday text and no page", async () => {
        const { api, thread, deps, claims } = setup();
        const outcome = await applyAutopilot(api, thread, result({ category: "permission", reply: "Так, можна", confidence: "high" }), draft, NOW, "drafted", deps);

        expect(outcome).toBe("HELD");
        expect(claims).toEqual(["HELD"]);
        expect(toPhotographer(api)).toEqual([[STAFF_CHAT, HOLD_NORMAL, { reply_parameters: { message_id: 31, allow_sending_without_reply: true } }]]);
        // Чернетка для чергового лишається в темі — без Send/✖, лише Copy.
        const [posted] = toTopic(api);
        expect(posted[1]).toContain("🤖 Draft · permission · normal");
        expect(posted[1].endsWith("\n⏸ Hold sent: normal")).toBe(true);
        // Без Send (рядок HELD); ✖ — щоб закрити картку руками.
        expect(posted[2].reply_markup.inline_keyboard.flat().map((b: Any) => b.text)).toEqual(["📋 Copy", "✖"]);
        expect(deps.attachMessage).toHaveBeenCalledWith(DRAFT_ID, "HELD", 7002);
        expect(deps.page).not.toHaveBeenCalled();
    });

    it("any failed guard — hold: flagged, medium confidence, needsHuman, sensitive", async () => {
        for (const over of [{ flagged: ["money_amount"] }, { confidence: "medium" }, { needsHuman: true }, { sensitive: true }]) {
            const { api, thread, deps, claims } = setup();
            expect(await applyAutopilot(api, thread, result(over), draft, NOW, "drafted", deps)).toBe("HELD");
            expect(claims).toEqual(["HELD"]);
        }
    });

    it("urgent printer outside allow-list pages on-call once", async () => {
        const { api, thread, deps } = setup();
        const settings = { ...DEFAULT_SETTINGS, allowedCategories: ["camera"], onCallTelegramId: ON_CALL };
        (deps.loadSettings as Any).mockResolvedValue(settings);
        const outcome = await applyAutopilot(api, thread, result({ urgency: "urgent" }), draft, NOW, "drafted", deps);

        expect(outcome).toBe("HELD");
        expect(toPhotographer(api).map((c: Any[]) => c[1])).toEqual([HOLD_URGENT]);
        expect(deps.page).toHaveBeenCalledTimes(1);
        expect(deps.page).toHaveBeenCalledWith(api, "t1", { telegramId: ON_CALL, label: "On-call" }, { id: 0, firstName: "Support AI" });
    });

    it("sensitive and voice page the on-call; already escalated — not again", async () => {
        const a = setup();
        await applyAutopilot(a.api, a.thread, result({ sensitive: true }), draft, NOW, "drafted", a.deps);
        expect(a.deps.page).toHaveBeenCalledTimes(1);

        const b = setup();
        expect(await applyAutopilot(b.api, b.thread, null, draft, NOW, "voice", b.deps)).toBe("HELD");
        expect(toPhotographer(b.api).map((c: Any[]) => c[1])).toEqual([HOLD_NORMAL]);
        expect(toTopic(b.api)[0][1]).toContain("Voice message — listen in the topic");
        expect(b.deps.page).toHaveBeenCalledTimes(1);

        // Уже покликано саме чергового — вдруге не кличемо.
        const c = setup({ thread: { status: "ESCALATED", escalatedToTelegramId: BigInt(ON_CALL) } });
        await applyAutopilot(c.api, c.thread, result({ urgency: "urgent", category: "permission" }), draft, NOW, "drafted", c.deps);
        expect(c.deps.page).not.toHaveBeenCalled();

        // Ескаловано на когось іншого — черговий однаково отримує сповіщення.
        const d = setup({ thread: { status: "ESCALATED", escalatedToTelegramId: BigInt(11) } });
        await applyAutopilot(d.api, d.thread, result({ urgency: "urgent", category: "permission" }), draft, NOW, "drafted", d.deps);
        expect(d.deps.page).toHaveBeenCalledTimes(1);
    });

    it("second hold within 2 h is not sent", async () => {
        const { api, thread, deps } = setup();
        const held = result({ category: "money_salary" });
        await applyAutopilot(api, thread, held, draft, NOW, "drafted", deps);
        await applyAutopilot(api, thread, held, { ...draft, id: "d2" }, NOW, "drafted", deps);

        expect(toPhotographer(api).map((c: Any[]) => c[1])).toEqual([HOLD_NORMAL]);
        // Чернетка для чергового — щоразу; позначка утримання — лише на першій.
        expect(toTopic(api)).toHaveLength(2);
        expect(toTopic(api)[0][1]).toContain("⏸ Hold sent: normal");
        expect(toTopic(api)[1][1]).not.toContain("⏸ Hold sent");
        expect(HOLD_COOLDOWN_MS).toBe(7_200_000);
    });

    it("urgent after a normal hold is sent once; normal after urgent stays quiet", async () => {
        const { api, thread, deps } = setup();
        await applyAutopilot(api, thread, result({ category: "money_salary" }), draft, NOW, "drafted", deps);
        await applyAutopilot(api, thread, result({ category: "money_salary", urgency: "urgent" }), { ...draft, id: "d2" }, NOW, "drafted", deps);
        await applyAutopilot(api, thread, result({ category: "money_salary", urgency: "urgent" }), { ...draft, id: "d3" }, NOW, "drafted", deps);
        expect(toPhotographer(api).map((c: Any[]) => c[1])).toEqual([HOLD_NORMAL, HOLD_URGENT]);

        const other = setup();
        await applyAutopilot(other.api, other.thread, result({ category: "money_salary", urgency: "urgent" }), draft, NOW, "drafted", other.deps);
        await applyAutopilot(other.api, other.thread, result({ category: "money_salary" }), { ...draft, id: "d2" }, NOW, "drafted", other.deps);
        expect(toPhotographer(other.api).map((c: Any[]) => c[1])).toEqual([HOLD_URGENT]);
    });

    it("hold that did not reach her frees the 2 h slot", async () => {
        const { api, thread, deps } = setup();
        api.sendMessage.mockImplementationOnce(async () => { throw Object.assign(new Error("Forbidden: bot was blocked by the user"), { error_code: 403 }); });
        await applyAutopilot(api, thread, result({ category: "money_salary" }), draft, NOW, "drafted", deps);
        expect(deps.releaseHold).toHaveBeenCalledWith("t1", false);
        // Не дійшло — і позначки «Hold sent» у темі немає.
        expect(toTopic(api)[0][1]).not.toContain("⏸ Hold sent");
    });

    it("hold with no Telegram chat for her frees the 2 h slot", async () => {
        const { api, thread, deps } = setup();
        (deps.getStaffChatId as Any).mockResolvedValueOnce(null);
        await applyAutopilot(api, thread, result({ category: "money_salary" }), draft, NOW, "drafted", deps);
        expect(deps.releaseHold).toHaveBeenCalledWith("t1", false);
        expect(toPhotographer(api)).toHaveLength(0);
        // Наступне питання — утримання вже дійде.
        await applyAutopilot(api, thread, result({ category: "money_salary" }), { ...draft, id: "d2" }, NOW, "drafted", deps);
        expect(toPhotographer(api).map((c: Any[]) => c[1])).toEqual([HOLD_NORMAL]);
    });

    it("failed urgent hold frees the normal slot too: the next normal hold is sent", async () => {
        const { api, thread, deps } = setup();
        api.sendMessage.mockImplementationOnce(async () => { throw new Error("Forbidden: bot was blocked by the user"); });
        await applyAutopilot(api, thread, result({ category: "money_salary", urgency: "urgent" }), draft, NOW, "drafted", deps);
        expect(deps.releaseHold).toHaveBeenCalledWith("t1", true);
        await applyAutopilot(api, thread, result({ category: "money_salary" }), { ...draft, id: "d2" }, NOW, "drafted", deps);
        // Перша спроба (термінове) кинула помилку; звичайне після неї — надіслано.
        expect(toPhotographer(api).map((c: Any[]) => c[1])).toEqual([HOLD_URGENT, HOLD_NORMAL]);
    });

    it("falls back to hold on model failure", async () => {
        const { api, thread, deps, claims } = setup();
        const outcome = await applyAutopilot(api, thread, null, draft, NOW, "failed", deps);

        expect(outcome).toBe("FAILED");
        // Рядок уже FAILED у worker — не переходить.
        expect(claims).toEqual([]);
        expect(toPhotographer(api).map((c: Any[]) => c[1])).toEqual([HOLD_NORMAL]);
        // Чернетки немає — у темі один рядок про утримання.
        expect(toTopic(api)).toEqual([[SUPPORT_CHAT, "⏸ Hold sent: normal", expect.objectContaining({ message_thread_id: 77 })]]);
        expect(deps.page).not.toHaveBeenCalled();

        // Утримання вже було — нічого в тему.
        await applyAutopilot(api, thread, null, { ...draft, id: "d2" }, NOW, "failed", deps);
        expect(toTopic(api)).toHaveLength(1);
    });

    it("silent when a human replied 10 min ago", async () => {
        const { api, thread, deps, claims } = setup({ thread: { lastSupportAt: new Date(NOW.getTime() - 10 * 60_000) } });
        const outcome = await applyAutopilot(api, thread, result(), draft, NOW, "drafted", deps);

        expect(outcome).toBe("COPILOT");
        expect(toPhotographer(api)).toHaveLength(0);
        expect(claims).toEqual([]);
        // Copilot-шлях: звичайна чернетка з Send.
        expect(deps.copilot.claimPending).toHaveBeenCalledWith(DRAFT_ID, "SHOWN");
        expect(toTopic(api)[0][2].reply_markup.inline_keyboard.flat().map((b: Any) => b.text)).toContain("✅ Send");

        const failed = setup({ thread: { lastSupportAt: new Date(NOW.getTime() - 10 * 60_000) } });
        expect(await applyAutopilot(failed.api, failed.thread, null, draft, NOW, "failed", failed.deps)).toBe("COPILOT");
        expect(failed.api.sendMessage).not.toHaveBeenCalled();
    });

    it("auto-reply that did not reach her — FAILED, draft left for the on-call", async () => {
        const { api, thread, deps, links } = setup();
        api.sendMessage.mockImplementationOnce(async () => { throw new Error("Forbidden: bot was blocked by the user"); });
        expect(await applyAutopilot(api, thread, result(), draft, NOW, "drafted", deps)).toBe("FAILED");
        expect(deps.markSendFailed).toHaveBeenCalledWith(DRAFT_ID, NOW);
        expect(links).toEqual([]);
        expect(toTopic(api)[0][1]).toContain("🤖 Draft · printer");
    });
});

describe("follow-up after an auto-reply («Якщо не допомогло — напиши, передамо черговому»)", () => {
    it("an AUTO_SENT in this thread within 12 h: no second auto-reply — urgent hold and the on-call is paged", async () => {
        const { api, thread, deps, claims } = setup({ recentAutoReply: true });
        const outcome = await applyAutopilot(api, thread, result(), draft, NOW, "drafted", deps);

        expect(FOLLOW_UP_WINDOW_MS).toBe(12 * 3_600_000);
        expect(deps.hasRecentAutoReply).toHaveBeenCalledWith("t1", new Date(NOW.getTime() - FOLLOW_UP_WINDOW_MS));
        expect(outcome).toBe("HELD");
        expect(claims).toEqual(["HELD"]);
        expect(toPhotographer(api).map((c: Any[]) => c[1])).toEqual([HOLD_URGENT]);
        expect(toTopic(api)[0][1]).toContain("⏸ Hold sent: urgent");
        expect(deps.page).toHaveBeenCalledTimes(1);
        expect(deps.page).toHaveBeenCalledWith(api, "t1", { telegramId: ON_CALL, label: "On-call" }, { id: 0, firstName: "Support AI" });
    });

    it("also for a held topic, a stale job, a voice note and a model failure", async () => {
        for (const [r, reason] of [[result({ category: "money_salary" }), "drafted"], [null, "stale"], [null, "voice"], [null, "failed"]] as const) {
            const { api, thread, deps } = setup({ recentAutoReply: true });
            await applyAutopilot(api, thread, r, draft, NOW, reason, deps);
            expect(toPhotographer(api).map((c: Any[]) => c[1])).toEqual([HOLD_URGENT]);
            expect(deps.page).toHaveBeenCalledTimes(1);
        }
    });

    it("no auto-reply in the last 12 h — auto-reply as usual", async () => {
        const { api, thread, deps } = setup({ recentAutoReply: false });
        expect(await applyAutopilot(api, thread, result(), draft, NOW, "drafted", deps)).toBe("AUTO_SENT");
    });

    it("a human in the conversation — Copilot as before, nobody paged", async () => {
        const { api, thread, deps } = setup({ recentAutoReply: true, thread: { lastSupportAt: new Date(NOW.getTime() - 10 * 60_000) } });
        expect(await applyAutopilot(api, thread, result(), draft, NOW, "drafted", deps)).toBe("COPILOT");
        expect(deps.page).not.toHaveBeenCalled();
    });

    it("the check failing counts as a follow-up: better a page than a second auto-reply", async () => {
        const { api, thread, deps } = setup();
        (deps.hasRecentAutoReply as Any).mockRejectedValueOnce(new Error("db down"));
        expect(await applyAutopilot(api, thread, result(), draft, NOW, "drafted", deps)).toBe("HELD");
        expect(deps.page).toHaveBeenCalledTimes(1);
    });
});

describe("follow-up flagged at enqueue (G1): a Copilot day after an autopilot day", () => {
    // Субота 23:00 Київ — автовідповідь; неділя 00:10 Київ — «не допомогло».
    const AUTO_SENT_SAT = new Date("2026-12-19T21:00:00Z");
    const SUN_0010 = new Date("2026-12-19T22:10:00Z");

    it("Sat AUTO_SENT → Sun 00:10 follow-up: urgent hold sent and the on-call paged, never an auto-reply", async () => {
        const { api, thread, deps, claims } = setup({ autoSentAt: AUTO_SENT_SAT });
        const outcome = await applyAutopilot(api, thread, result(), draft, SUN_0010, "drafted", deps, { followUp: true });
        expect(outcome).toBe("HELD");
        expect(claims).toEqual(["HELD"]);
        expect(toPhotographer(api).map((c: Any[]) => c[1])).toEqual([HOLD_URGENT]);
        // Чернетку команда бачить: картка утримання з Copy, без Send.
        expect(toTopic(api)[0][1]).toContain("🤖 Draft · printer");
        expect(toTopic(api)[0][1]).toContain("⏸ Hold sent: urgent");
        expect(deps.page).toHaveBeenCalledTimes(1);
    });

    it("flag wins even if the auto-reply is no longer found (window ran out while the job waited)", async () => {
        const { api, thread, deps, claims } = setup({ recentAutoReply: false });
        expect(await applyAutopilot(api, thread, result(), draft, SUN_0010, "drafted", deps, { followUp: true })).toBe("HELD");
        expect(claims).toEqual(["HELD"]);
        expect(toPhotographer(api).map((c: Any[]) => c[1])).toEqual([HOLD_URGENT]);
        expect(deps.page).toHaveBeenCalledTimes(1);
    });

    it("stale, voice and failed follow-up jobs also end in the urgent hold and page", async () => {
        for (const reason of ["stale", "voice", "failed"] as const) {
            const { api, thread, deps } = setup({ recentAutoReply: false });
            await applyAutopilot(api, thread, null, draft, SUN_0010, reason, deps, { followUp: true });
            expect(toPhotographer(api).map((c: Any[]) => c[1])).toEqual([HOLD_URGENT]);
            expect(deps.page).toHaveBeenCalledTimes(1);
        }
    });
});

describe("follow-up only while no human answered after the auto-reply (G3)", () => {
    const AUTO_SENT = new Date(NOW.getTime() - 3 * 3_600_000);

    it("no human reply after the AUTO_SENT — follow-up: urgent hold + page", async () => {
        const { api, thread, deps } = setup({ autoSentAt: AUTO_SENT, thread: { lastSupportAt: new Date(NOW.getTime() - 5 * 3_600_000) } });
        expect(await applyAutopilot(api, thread, result(), draft, NOW, "drafted", deps)).toBe("HELD");
        expect(toPhotographer(api).map((c: Any[]) => c[1])).toEqual([HOLD_URGENT]);
        expect(deps.page).toHaveBeenCalledTimes(1);
    });

    it("a human answered after the AUTO_SENT — the new message is treated normally (auto-reply allowed)", async () => {
        const answered = new Date(NOW.getTime() - 2 * 3_600_000);
        const { api, thread, deps } = setup({ autoSentAt: AUTO_SENT, thread: { lastSupportAt: answered } });
        expect(await applyAutopilot(api, thread, result(), draft, NOW, "drafted", deps)).toBe("AUTO_SENT");
        expect(deps.hasRecentAutoReply).toHaveBeenCalledWith("t1", answered);
        expect(deps.page).not.toHaveBeenCalled();
    });
});

describe("normal hold names the next human day (G4)", () => {
    const holdText = async (now: Date, settings: Any) => {
        const { api, thread, deps } = setup({ settings: { ...settings, onCallTelegramId: ON_CALL } });
        await applyAutopilot(api, thread, result({ category: "money_salary" }), draft, now, "drafted", deps);
        return toPhotographer(api).map((c: Any[]) => c[1]);
    };

    it("Fri+Sat config: Friday and Saturday — «в неділю зранку»", async () => {
        expect(await holdText(new Date("2026-12-18T10:00:00Z"), FRI_SAT)).toEqual([HOLD_NORMAL]);
        expect(await holdText(new Date("2026-12-19T21:30:00Z"), FRI_SAT)).toEqual([HOLD_NORMAL]);
    });

    it("Fri+Sat config: late job held on Sunday evening — «найближчим часом», not «в неділю зранку»", async () => {
        expect(await holdText(new Date("2026-12-20T17:00:00Z"), FRI_SAT)).toEqual([HOLD_SOON]);
    });

    it("Fri-only config on Friday — «в суботу зранку»", async () => {
        expect(await holdText(new Date("2026-12-18T10:00:00Z"), { ...DEFAULT_SETTINGS, autopilotWeekdays: [5] })).toEqual(["Передали в підтримку. Відповімо в суботу зранку 💛"]);
    });

    it("autopilot switched on for a Wednesday — «в четвер зранку»; every day autopilot — «найближчим часом»", async () => {
        expect(await holdText(new Date("2026-12-23T10:00:00Z"), { ...FRI_SAT, autopilotToday: { day: "2026-12-23", on: true } }))
            .toEqual(["Передали в підтримку. Відповімо в четвер зранку 💛"]);
        expect(await holdText(new Date("2026-12-18T10:00:00Z"), { ...DEFAULT_SETTINGS, autopilotWeekdays: [0, 1, 2, 3, 4, 5, 6] })).toEqual([HOLD_SOON]);
    });

    it("all 7 days: accusative and the preposition by euphony", async () => {
        // «у» перед в/ф (милозвучність: «у вівторок»), інакше «в».
        const days = ["в понеділок", "у вівторок", "в середу", "в четвер", "в п’ятницю", "в суботу", "в неділю"];
        // Автопілот — усі дні, крім одного: утримання в будь-який інший день називає саме його.
        for (const [index, weekday] of [1, 2, 3, 4, 5, 6, 0].entries()) {
            const others = [0, 1, 2, 3, 4, 5, 6].filter(d => d !== weekday);
            // Четвер 24.12 — автопілотний для всіх, крім weekday=4; тоді беремо п'ятницю 25.12.
            const now = weekday === 4 ? new Date("2026-12-25T10:00:00Z") : new Date("2026-12-24T10:00:00Z");
            expect(await holdText(now, { ...DEFAULT_SETTINGS, autopilotWeekdays: others })).toEqual([`Передали в підтримку. Відповімо ${days[index]} зранку 💛`]);
        }
    });
});

describe("hold keys in Redis", () => {
    it("releasing an urgent hold deletes the urgent and the normal key; a normal hold only its own", async () => {
        const deps = defaultAutopilotDeps({} as Any);
        await deps.releaseHold("t1", true);
        expect(redisDel).toHaveBeenCalledWith("support-ai:hold-urgent:t1", "support-ai:hold:t1");
        await deps.releaseHold("t2", false);
        expect(redisDel).toHaveBeenLastCalledWith("support-ai:hold:t2");
    });
});

describe("revertAutoReply", () => {
    it("revert button pages on-call", async () => {
        const page = vi.fn(async () => undefined);
        const deps = {
            revert: vi.fn(async () => ({ threadId: "t1", reply: "Зайди у <вікно>" })),
            findThread: vi.fn(async () => ({ id: "t1" }) as Any),
            loadSettings: vi.fn(async () => ({ ...DEFAULT_SETTINGS, onCallTelegramId: ON_CALL })),
            page,
            now: () => NOW,
        };
        const api: Any = {};
        const out = await revertAutoReply(api, DRAFT_ID, { id: 77, firstName: "Rina" }, deps);

        expect(deps.revert).toHaveBeenCalledWith(DRAFT_ID, NOW);
        expect(page).toHaveBeenCalledWith(api, "t1", { telegramId: ON_CALL, label: "On-call" }, { id: 77, firstName: "Rina" });
        expect(out).toEqual({ kind: "reverted", html: "↩ Auto-reply taken back by Rina\n<blockquote expandable>Зайди у &lt;вікно&gt;</blockquote>" });

        deps.revert.mockResolvedValueOnce(null as Any);
        expect(await revertAutoReply(api, DRAFT_ID, { id: 77, firstName: "Rina" }, deps)).toEqual({ kind: "closed" });
        expect(page).toHaveBeenCalledTimes(1);

        // Натиснув сам черговий — себе не кличе.
        expect((await revertAutoReply(api, DRAFT_ID, { id: ON_CALL, firstName: "On-call" }, deps)).kind).toBe("reverted");
        expect(page).toHaveBeenCalledTimes(1);
    });
});


describe("timeline", () => {
    it("bot sends are SYSTEM events with meta.bot", async () => {
        await defaultAutopilotDeps({} as Any).timeline("u1", "text", { threadId: "t1", bot: "support-ai" });
        expect(createEvent).toHaveBeenCalledWith("u1", "MESSAGE", "SYSTEM", "text", { threadId: "t1", bot: "support-ai" });
    });
});
