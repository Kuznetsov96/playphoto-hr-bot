import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../core/logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../db/core.js", () => ({ default: {} }));
vi.mock("../../services/support-thread-runtime.js", () => ({ supportRelayService: {} }));

const { supportAiCallback } = await import("../support-ai-callbacks.js");
const { SupportRelayService } = await import("../../services/support-relay-service.js");
const { AlbumBuffer } = await import("../../utils/album-buffer.js");
const { nextStatus } = await import("../../utils/support-thread-format.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const SUPPORT_CHAT = -1001234;
const STAFF_CHAT = 555;
const RINA = 3;
const OUTSIDER = 99;
const DRAFT_ID = "cmj8x2k4h0000abcdefghijkl";
const DRAFTED_AT = new Date("2026-12-16T09:00:00Z");
const NOW = new Date("2026-12-16T09:05:00Z");
const REPLY = "Привіт! Зайди у вікно → Принтер → «Чистка дюз» 💛";

function setup(opts: { draft?: Any; thread?: Any; laterIn?: Any[] } = {}) {
    const thread: Any = { id: "t1", userId: "u1", chatId: BigInt(SUPPORT_CHAT), topicId: 77, title: "Бланк · Lviv · Dragon Park 2", status: "WAITING", escalatedToTelegramId: null, lastSupportAt: null, ...opts.thread };
    const draft: Any = { id: DRAFT_ID, threadId: "t1", outcome: "SHOWN", reply: REPLY, sensitive: false, flags: [], topicMessageId: 900, triggerTopicMessageIds: [501, 503], createdAt: DRAFTED_AT, ...opts.draft };
    const links: Any[] = [];
    const humanReplies: Any[] = [];
    const api: Any = { sendMessage: vi.fn(async () => ({ message_id: 7001 })) };
    const threads: Any = {
        applyStatus: vi.fn(async (_a: Any, t: Any, event: Any) => Object.assign(t, nextStatus(t, event))),
    };
    const repo: Any = {
        addLink: vi.fn(async (link: Any) => { links.push(link); }),
        findById: vi.fn(async () => thread),
        findLinkByTopicMessage: vi.fn(async (_c: bigint, id: number) => (id === 503
            ? { direction: "IN", privateChatId: BigInt(STAFF_CHAT), privateMessageId: 4242 }
            : null)),
        update: vi.fn(async (_id: string, data: Any) => Object.assign(thread, data)),
    };
    const store: Any = {
        find: vi.fn(async () => ({ ...draft })),
        hasNewerQuestion: vi.fn(async (_t: string, after: number) => (opts.laterIn ?? []).some(m => m.topicMessageId > after)),
        markSent: vi.fn(async () => {
            if (draft.outcome !== "SHOWN") return false;
            draft.outcome = "SENT_AS_IS";
            return true;
        }),
        markOutdated: vi.fn(async () => {
            if (draft.outcome !== "SHOWN") return false;
            draft.outcome = "OUTDATED";
            return true;
        }),
        unmarkSent: vi.fn(async () => { if (draft.outcome === "SENT_AS_IS") draft.outcome = "SHOWN"; }),
    };
    const service = new SupportRelayService({
        threads, repo,
        timeline: vi.fn(async () => undefined),
        albums: new AlbumBuffer(),
        now: () => NOW,
        supportChatId: () => SUPPORT_CHAT,
        getStaffChatId: async () => STAFF_CHAT,
        isSupportMember: (id: number) => id === RINA,
        topicLink: () => "link",
        supportAi: {
            onStaffQuestion: vi.fn(async () => undefined),
            // Як справжній onHumanReply: закриває лише ще відкриту чернетку.
            onHumanReply: vi.fn(async (_t: string, text: string | null) => {
                humanReplies.push({ text, outcomeSeen: draft.outcome });
                if (draft.outcome === "SHOWN") draft.outcome = "SUPERSEDED";
            }),
            onStaffEdited: vi.fn(async () => undefined),
        },
        supportAiDrafts: store,
    } as Any);

    const locks = new Set<string>();
    const deps = {
        isSupportTeam: (id: number) => id === RINA,
        acquireSendLock: vi.fn(async (id: string) => {
            if (locks.has(id)) return false;
            locks.add(id);
            return true;
        }),
        releaseSendLock: vi.fn(async (id: string) => { locks.delete(id); }),
        sendDraft: (a: Any, id: string, actor: Any) => service.sendDraftToStaff(a, id, actor),
        dismiss: vi.fn(async () => {
            if (draft.outcome !== "SHOWN") return null;
            draft.outcome = "DISMISSED";
            return { reply: draft.reply };
        }),
        acquireRevertLock: vi.fn(async (id: string) => {
            if (locks.has(`r:${id}`)) return false;
            locks.add(`r:${id}`);
            return true;
        }),
        revert: vi.fn(async (): Promise<Any> => {
            if (draft.outcome !== "AUTO_SENT") return { kind: "closed" };
            draft.outcome = "AUTO_REVERTED";
            return { kind: "reverted", html: "↩ Auto-reply taken back by Rina\n<blockquote>x</blockquote>" };
        }),
        now: () => NOW,
    };
    return { api, thread, draft, links, humanReplies, store, deps, threads };
}

function press(api: Any, data: string, fromId = RINA, firstName = "Rina") {
    return {
        callbackQuery: { data },
        from: { id: fromId, first_name: firstName },
        api,
        answerCallbackQuery: vi.fn(async () => true),
        editMessageText: vi.fn(async () => true),
    } as Any;
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => vi.clearAllMocks());

describe("✅ Send", () => {
    it("Send records OUT link and ANSWERED status with the presser", async () => {
        const { api, thread, draft, links, humanReplies, deps } = setup({ thread: { status: "WAITING" } });
        const ctx = press(api, `sai:s:${DRAFT_ID}`);
        await supportAiCallback(ctx, deps);
        await flush();

        expect(api.sendMessage).toHaveBeenCalledWith(STAFF_CHAT, REPLY, { reply_parameters: { message_id: 4242, allow_sending_without_reply: true } });
        expect(links).toEqual([expect.objectContaining({
            threadId: "t1", direction: "OUT", topicChatId: BigInt(SUPPORT_CHAT), topicId: 77, topicMessageId: 900,
            privateChatId: BigInt(STAFF_CHAT), privateMessageId: 7001, text: REPLY, mediaKind: null,
        })]);
        expect(thread.status).toBe("ANSWERED");
        expect(thread.lastSupportAt).toEqual(NOW);
        expect(draft.outcome).toBe("SENT_AS_IS");
        // onHumanReply бачить уже SENT_AS_IS — не перетирає на SUPERSEDED.
        expect(humanReplies).toEqual([{ text: REPLY, outcomeSeen: "SENT_AS_IS" }]);
        expect(ctx.editMessageText).toHaveBeenCalledWith(`✅ Sent by Rina\n<blockquote expandable>${REPLY}</blockquote>`, { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } });
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith("Sent.");
    });

    it("status event carries the presser's Telegram id", async () => {
        const { api, threads, deps } = setup();
        await supportAiCallback(press(api, `sai:s:${DRAFT_ID}`), deps);
        expect(threads.applyStatus).toHaveBeenCalledWith(api, expect.anything(), { kind: "support_reply", actorTelegramId: BigInt(RINA) });
    });

    it("refuses outdated draft: she wrote again after it", async () => {
        const { api, draft, links, deps } = setup({ laterIn: [{ topicMessageId: 905 }] });
        const ctx = press(api, `sai:s:${DRAFT_ID}`);
        await supportAiCallback(ctx, deps);
        expect(api.sendMessage).not.toHaveBeenCalled();
        expect(links).toEqual([]);
        expect(draft.outcome).toBe("OUTDATED");
        // Згорнута картка лишає чернетку: тижневий звіт веде сюди, текст читається в Telegram.
        expect(ctx.editMessageText).toHaveBeenCalledWith(`✖ Draft outdated\n<blockquote expandable>${REPLY}</blockquote>`, expect.anything());
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "⚠ Outdated, not sent", show_alert: true });
        expect(deps.releaseSendLock).toHaveBeenCalledWith(DRAFT_ID);
    });

    it("refuses outdated draft: a human already replied after it", async () => {
        const { api, deps } = setup({ thread: { lastSupportAt: new Date("2026-12-16T09:02:00Z") } });
        const ctx = press(api, `sai:s:${DRAFT_ID}`);
        await supportAiCallback(ctx, deps);
        expect(api.sendMessage).not.toHaveBeenCalled();
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "⚠ Outdated, not sent", show_alert: true });
    });

    it("refuses server-side a sensitive or flagged draft (even if a stale card still shows Send)", async () => {
        for (const over of [{ sensitive: true }, { flags: ["person_name"] }]) {
            const { api, draft, links, deps } = setup({ draft: over });
            const ctx = press(api, `sai:s:${DRAFT_ID}`);
            await supportAiCallback(ctx, deps);
            expect(api.sendMessage).not.toHaveBeenCalled();
            expect(links).toEqual([]);
            expect(draft.outcome).toBe("SHOWN");
            expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "⚠ Needs a manual reply", show_alert: true });
            expect(deps.releaseSendLock).toHaveBeenCalledWith(DRAFT_ID);
        }
    });

    it("refuses a draft that is no longer SHOWN", async () => {
        const { api, deps } = setup({ draft: { outcome: "SUPERSEDED" } });
        const ctx = press(api, `sai:s:${DRAFT_ID}`);
        await supportAiCallback(ctx, deps);
        expect(api.sendMessage).not.toHaveBeenCalled();
        expect(ctx.editMessageText).not.toHaveBeenCalled();
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "⚠ Outdated, not sent", show_alert: true });
    });

    it("second Send gets Already sent", async () => {
        const { api, deps } = setup();
        await supportAiCallback(press(api, `sai:s:${DRAFT_ID}`), deps);
        const second = press(api, `sai:s:${DRAFT_ID}`, RINA);
        await supportAiCallback(second, deps);
        expect(api.sendMessage).toHaveBeenCalledTimes(1);
        expect(second.answerCallbackQuery).toHaveBeenCalledWith("Already sent");
    });

    it("blocked bot → existing «blocked the bot» alert, draft back to SHOWN, lock released", async () => {
        const { api, draft, links, deps } = setup();
        api.sendMessage.mockRejectedValueOnce(Object.assign(new Error("Forbidden: bot was blocked by the user"), { error_code: 403, description: "Forbidden: bot was blocked by the user" }));
        const ctx = press(api, `sai:s:${DRAFT_ID}`);
        await supportAiCallback(ctx, deps);
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "❌ Not delivered: Бланк blocked the bot.", show_alert: true });
        expect(draft.outcome).toBe("SHOWN");
        expect(links).toEqual([]);
        expect(deps.releaseSendLock).toHaveBeenCalledWith(DRAFT_ID);
    });

    it("non-support member gets team-only alert", async () => {
        const { api, draft, deps } = setup();
        const ctx = press(api, `sai:s:${DRAFT_ID}`, OUTSIDER, "Guest");
        await supportAiCallback(ctx, deps);
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Support team only.", show_alert: true });
        expect(deps.acquireSendLock).not.toHaveBeenCalled();
        expect(api.sendMessage).not.toHaveBeenCalled();
        expect(draft.outcome).toBe("SHOWN");
    });
});

describe("✖", () => {
    it("dismisses: DISMISSED and the message collapses to one line", async () => {
        const { api, draft, deps } = setup();
        const ctx = press(api, `sai:x:${DRAFT_ID}`);
        await supportAiCallback(ctx, deps);
        expect(draft.outcome).toBe("DISMISSED");
        expect(deps.dismiss).toHaveBeenCalledWith(DRAFT_ID, NOW);
        expect(ctx.editMessageText).toHaveBeenCalledWith(`✖ Draft dismissed by Rina\n<blockquote expandable>${REPLY}</blockquote>`, { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } });
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith("Dismissed.");
    });

    it("already sent or closed — nothing changes", async () => {
        const { api, deps } = setup({ draft: { outcome: "SENT_AS_IS" } });
        const ctx = press(api, `sai:x:${DRAFT_ID}`);
        await supportAiCallback(ctx, deps);
        expect(ctx.editMessageText).not.toHaveBeenCalled();
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith("Already closed.");
    });

    it("non-support member gets team-only alert", async () => {
        const { api, draft, deps } = setup();
        const ctx = press(api, `sai:x:${DRAFT_ID}`, OUTSIDER);
        await supportAiCallback(ctx, deps);
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Support team only.", show_alert: true });
        expect(draft.outcome).toBe("SHOWN");
    });
});

describe("↩ Not right", () => {
    it("reverts once: mirror loses its button, second press — already closed", async () => {
        const { api, draft, deps } = setup({ draft: { outcome: "AUTO_SENT" } });
        const first = press(api, `sai:r:${DRAFT_ID}`);
        await supportAiCallback(first, deps);
        expect(draft.outcome).toBe("AUTO_REVERTED");
        expect(deps.revert).toHaveBeenCalledWith(api, DRAFT_ID, { id: RINA, firstName: "Rina" });
        expect(first.editMessageText).toHaveBeenCalledWith("↩ Auto-reply taken back by Rina\n<blockquote>x</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } });
        expect(first.answerCallbackQuery).toHaveBeenCalledWith("On-call notified. Answer in the topic.");

        const second = press(api, `sai:r:${DRAFT_ID}`);
        await supportAiCallback(second, deps);
        expect(deps.revert).toHaveBeenCalledTimes(1);
        expect(second.answerCallbackQuery).toHaveBeenCalledWith("Already closed.");
    });

    it("non-support member cannot revert", async () => {
        const { api, draft, deps } = setup({ draft: { outcome: "AUTO_SENT" } });
        const ctx = press(api, `sai:r:${DRAFT_ID}`, OUTSIDER);
        await supportAiCallback(ctx, deps);
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Support team only.", show_alert: true });
        expect(draft.outcome).toBe("AUTO_SENT");
    });
});
