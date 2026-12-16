import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../core/logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../db/core.js", () => ({ default: {} }));
vi.mock("../../../core/queue.js", () => ({ supportAiQueue: {} }));

const { applyAutopilot, revertAutoReply, HOLD_COOLDOWN_MS } = await import("../autopilot.js");
const { DEFAULT_SETTINGS } = await import("../settings.js");
const { SupportRelayService } = await import("../../support-relay-service.js");
const { SupportEscalationService } = await import("../../support-escalation-service.js");
const { AlbumBuffer } = await import("../../../utils/album-buffer.js");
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

function setup(opts: { thread?: Any; claim?: boolean } = {}) {
    const thread: Any = { id: "t1", userId: "u1", chatId: BigInt(SUPPORT_CHAT), topicId: 77, status: "WAITING", lastSupportAt: new Date("2026-12-17T15:00:00Z"), ...opts.thread };
    let messageId = 7000;
    const api: Any = { sendMessage: vi.fn(async () => ({ message_id: ++messageId })) };
    const holds = new Set<string>();
    const claims: string[] = [];
    const links: Any[] = [];
    const deps: AutopilotDeps = {
        loadSettings: vi.fn(async () => ({ ...DEFAULT_SETTINGS, onCallTelegramId: ON_CALL })),
        claimPending: vi.fn(async (_id: string, next: string) => {
            claims.push(next);
            return opts.claim ?? true;
        }),
        findThread: vi.fn(async () => thread),
        getStaffChatId: vi.fn(async () => STAFF_CHAT),
        findLinkByTopicMessage: vi.fn(async (_c: bigint, id: number) => (id === 503 ? { direction: "IN", privateChatId: BigInt(STAFF_CHAT), privateMessageId: 31 } : null)),
        addLink: vi.fn(async (link: Any) => { links.push(link); }),
        timeline: vi.fn(async () => undefined),
        acquireHold: vi.fn(async (id: string) => {
            if (holds.has(id)) return false;
            holds.add(id);
            return true;
        }),
        releaseHold: vi.fn(async (id: string) => { holds.delete(id); }),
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
        expect(posted[2].reply_markup.inline_keyboard.flat().map((b: Any) => b.text)).toEqual(["📋 Copy"]);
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

        const c = setup({ thread: { status: "ESCALATED" } });
        await applyAutopilot(c.api, c.thread, result({ urgency: "urgent", category: "permission" }), draft, NOW, "drafted", c.deps);
        expect(c.deps.page).not.toHaveBeenCalled();
    });

    it("second hold within 2 h is not sent", async () => {
        const { api, thread, deps } = setup();
        const held = result({ category: "money_salary" });
        await applyAutopilot(api, thread, held, draft, NOW, "drafted", deps);
        await applyAutopilot(api, thread, held, { ...draft, id: "d2" }, NOW, "drafted", deps);

        expect(toPhotographer(api).map((c: Any[]) => c[1])).toEqual([HOLD_NORMAL]);
        // Чернетка для чергового — щоразу.
        expect(toTopic(api)).toHaveLength(2);
        expect(HOLD_COOLDOWN_MS).toBe(7_200_000);
    });

    it("hold that did not reach her frees the 2 h slot", async () => {
        const { api, thread, deps } = setup();
        api.sendMessage.mockImplementationOnce(async () => { throw Object.assign(new Error("Forbidden: bot was blocked by the user"), { error_code: 403 }); });
        await applyAutopilot(api, thread, result({ category: "money_salary" }), draft, NOW, "drafted", deps);
        expect(deps.releaseHold).toHaveBeenCalledWith("t1");
    });

    it("falls back to hold on model failure", async () => {
        const { api, thread, deps, claims } = setup();
        const outcome = await applyAutopilot(api, thread, null, draft, NOW, "failed", deps);

        expect(outcome).toBe("FAILED");
        // Рядок уже FAILED у worker — не переходить.
        expect(claims).toEqual([]);
        expect(toPhotographer(api).map((c: Any[]) => c[1])).toEqual([HOLD_NORMAL]);
        expect(toTopic(api)).toHaveLength(0);
        expect(deps.page).not.toHaveBeenCalled();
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
        expect(out).toEqual({ kind: "reverted", html: "↩ Auto-reply taken back by Rina\n<blockquote>Зайди у &lt;вікно&gt;</blockquote>" });

        deps.revert.mockResolvedValueOnce(null as Any);
        expect(await revertAutoReply(api, DRAFT_ID, { id: 77, firstName: "Rina" }, deps)).toEqual({ kind: "closed" });
        expect(page).toHaveBeenCalledTimes(1);
    });
});

describe("escalation to a person by telegramId", () => {
    it("mentions the role label, not a name; existing named targets still work", async () => {
        const thread: Any = { id: "t1", userId: "u1", chatId: BigInt(SUPPORT_CHAT), topicId: 77, title: "Бланк · Lviv", status: "WAITING", lastSupportAt: null };
        const api: Any = { sendMessage: vi.fn(async () => ({ message_id: 1 })), copyMessage: vi.fn(async () => ({ message_id: 2 })) };
        const threads: Any = { applyStatus: vi.fn(async (_a: Any, t: Any, event: Any) => Object.assign(t, { status: "ESCALATED", lastEvent: event })) };
        const repo: Any = { findById: vi.fn(async () => thread), listIncomingSince: vi.fn(async () => []) };
        const service = new SupportEscalationService({ threads, repo, targets: () => ({ kuznetsov: 11, hupalova: 22, support: 33 }), topicLink: () => "link" });

        await service.call(api, "t1", { telegramId: ON_CALL, label: "On-call" }, { id: 0, firstName: "Support AI" });
        expect(threads.applyStatus).toHaveBeenCalledWith(api, thread, { kind: "escalated", targetTelegramId: BigInt(ON_CALL) });
        expect(api.sendMessage.mock.calls[0][1]).toBe(`🔔 <a href="tg://user?id=${ON_CALL}">On-call</a>, you're needed here · called by Support AI`);
        expect(api.sendMessage.mock.calls[1][0]).toBe(ON_CALL);

        // Подвійне покликання за 15 с — одне.
        await service.call(api, "t1", { telegramId: ON_CALL, label: "On-call" }, { id: 0, firstName: "Support AI" });
        expect(threads.applyStatus).toHaveBeenCalledTimes(1);
    });
});

describe("6 h acknowledgement", () => {
    function relay(isAutopilotNow: () => Promise<boolean>) {
        const thread: Any = { id: "t1", userId: "u1", chatId: BigInt(SUPPORT_CHAT), topicId: 77, status: "ANSWERED", lastStaffAt: null };
        const api: Any = {
            copyMessage: vi.fn(async () => ({ message_id: 1001 })),
            sendMessage: vi.fn(async () => ({ message_id: 1002 })),
            setMessageReaction: vi.fn(async () => true),
        };
        const service = new SupportRelayService({
            threads: {
                ensureThread: vi.fn(async () => thread),
                applyStatus: vi.fn(async (_a: Any, t: Any) => t),
                refreshCardIfStale: vi.fn(async () => undefined),
                noticeIfAway: vi.fn(async (_a: Any, t: Any) => t),
                recreateTopic: vi.fn(),
            },
            repo: { addLink: vi.fn(async () => undefined), findLinkByPrivateMessage: vi.fn(async () => null), findLinkByTopicMessage: vi.fn(async () => null), update: vi.fn(async () => thread) },
            timeline: vi.fn(async () => undefined),
            albums: new AlbumBuffer(),
            now: () => NOW,
            supportAi: { onStaffQuestion: vi.fn(async () => undefined), onHumanReply: vi.fn(), onStaffEdited: vi.fn(), isAutopilotNow: vi.fn(isAutopilotNow) },
        } as Any);
        const message: Any = { message_id: 11, chat: { id: STAFF_CHAT }, text: "Принтер не друкує" };
        return { api, run: () => service.relayStaffMessage(api, { userId: "u1", chatId: STAFF_CHAT, message, contexts: [] }) };
    }

    it("6 h ack suppressed on autopilot days", async () => {
        const autopilot = relay(async () => true);
        await autopilot.run();
        expect(autopilot.api.sendMessage).not.toHaveBeenCalledWith(STAFF_CHAT, "Передали в підтримку — відповідь прийде сюди.");

        const copilot = relay(async () => false);
        await copilot.run();
        expect(copilot.api.sendMessage).toHaveBeenCalledWith(STAFF_CHAT, "Передали в підтримку — відповідь прийде сюди.");

        // Налаштування не прочитались — підтвердження краще за тишу.
        const broken = relay(async () => { throw new Error("db down"); });
        await broken.run();
        expect(broken.api.sendMessage).toHaveBeenCalledWith(STAFF_CHAT, "Передали в підтримку — відповідь прийде сюди.");
    });
});
