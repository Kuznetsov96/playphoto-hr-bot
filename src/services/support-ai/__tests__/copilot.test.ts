import { beforeEach, describe, expect, it, vi } from "vitest";

const findDraft = vi.fn();
const findThread = vi.fn();
const updateDrafts = vi.fn(async () => ({ count: 1 }));
vi.mock("../../../core/logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../db/core.js", () => ({
    default: { supportAiDraft: { findUnique: findDraft, updateMany: updateDrafts }, supportThread: { findUnique: findThread } },
}));

const { renderDraft, showCopilotDraft, collapseStoredDraft, dismissDraft, collapsedCard, COPY_TEXT_LIMIT, MESSAGE_TEXT_LIMIT } = await import("../copilot.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const DRAFT_ID = "cmj8x2k4h0000abcdefghijkl";
const SUPPORT_CHAT = -1001234567890;

function result(overrides: Any = {}): Any {
    return {
        reply: "Привіт! Зайди у вікно → Принтер → «Чистка дюз» 💛",
        hint: "If still striped after 2 cleanings → remote session (on-call).",
        category: "printer",
        needsHuman: false,
        urgency: "normal",
        sensitive: false,
        confidence: "high",
        massEvent: null,
        flagged: [],
        ...overrides,
    };
}

function buttons(rendered: { reply_markup?: Any }): Any[] {
    return rendered.reply_markup?.inline_keyboard.flat() ?? [];
}

beforeEach(() => vi.clearAllMocks());

const REPLY = "Привіт! Зайди у вікно → Принтер → «Чистка дюз» 💛";
const withDraft = (status: string, reply = REPLY) => `${status}\n<blockquote expandable>${reply}</blockquote>`;

describe("collapsedCard: status line + the draft as an expandable quote, no buttons", () => {
    it("escapes the draft", () => {
        expect(collapsedCard("✖ Draft superseded", "1 < 2 & <b>x</b>")).toBe("✖ Draft superseded\n<blockquote expandable>1 &lt; 2 &amp; &lt;b&gt;x&lt;/b&gt;</blockquote>");
    });

    it("no draft text (hint-only, voice, stale hold) — only the status line", () => {
        expect(collapsedCard("✔ Answered", null)).toBe("✔ Answered");
        expect(collapsedCard("✔ Answered", "")).toBe("✔ Answered");
    });

    it("stays within the 4096-character message limit: the quote is cut with «…»", () => {
        expect(MESSAGE_TEXT_LIMIT).toBe(4096);
        const long = "я".repeat(5000);
        const html = collapsedCard("✖ Draft superseded", long);
        const visible = html.replace(/<[^>]+>/g, "");
        expect(visible.length).toBeLessThanOrEqual(4096);
        expect(html.endsWith("…</blockquote>")).toBe(true);
        // Обрізаємо видимий текст, а не HTML: «&amp;» — один знак для Telegram.
        const amps = collapsedCard("✖ Draft superseded", "&".repeat(5000));
        expect(amps.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").length).toBeLessThanOrEqual(4096);
        expect(amps).not.toMatch(/&am…|&a…|&…/);
    });

    it("does not cut an emoji in half", () => {
        const html = collapsedCard("✖ Draft superseded", "💛".repeat(3000));
        expect(html).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    });
});

describe("renderDraft", () => {
    it("header, reply in a blockquote, hint; Send / Copy / ✖", () => {
        const rendered = renderDraft(result(), DRAFT_ID);
        expect(rendered.html).toBe([
            "🤖 Draft · printer · normal",
            "<blockquote>Привіт! Зайди у вікно → Принтер → «Чистка дюз» 💛</blockquote>",
            "ℹ️ If still striped after 2 cleanings → remote session (on-call).",
        ].join("\n"));
        expect(buttons(rendered)).toEqual([
            { text: "✅ Send", callback_data: `sai:s:${DRAFT_ID}` },
            { text: "📋 Copy", copy_text: { text: result().reply } },
            { text: "✖", callback_data: `sai:x:${DRAFT_ID}` },
        ]);
    });

    it("callback data fits Telegram's 64 bytes", () => {
        for (const button of buttons(renderDraft(result(), DRAFT_ID))) {
            if (button.callback_data) expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(64);
        }
    });

    it("escapes HTML in the reply and the hint", () => {
        const rendered = renderDraft(result({ reply: "1 < 2 & <b>x</b>", hint: "a <i> b" }), DRAFT_ID);
        expect(rendered.html).toContain("<blockquote>1 &lt; 2 &amp; &lt;b&gt;x&lt;/b&gt;</blockquote>");
        expect(rendered.html).toContain("ℹ️ a &lt;i&gt; b");
    });

    it("sensitive draft has no Send", () => {
        const rendered = renderDraft(result({ sensitive: true }), DRAFT_ID);
        expect(rendered.html.split("\n")[0]).toBe("🤖 Draft · printer · normal · 💛 sensitive");
        expect(buttons(rendered).map((b: Any) => b.text)).toEqual(["📋 Copy", "✖"]);
    });

    it("flagged draft is marked ⚠ check with the reasons and has no Send", () => {
        const rendered = renderDraft(result({ flagged: ["money", "person_name"] }), DRAFT_ID);
        expect(rendered.html.split("\n")[0]).toBe("🤖 Draft · printer · normal · ⚠ check: money, person name");
        expect(buttons(rendered).map((b: Any) => b.text)).toEqual(["📋 Copy", "✖"]);
    });

    it("long reply has no copy_text button", () => {
        const long = "а".repeat(COPY_TEXT_LIMIT + 1);
        const rendered = renderDraft(result({ reply: long }), DRAFT_ID);
        expect(buttons(rendered).some((b: Any) => b.copy_text)).toBe(false);
        expect(buttons(rendered).map((b: Any) => b.text)).toEqual(["✅ Send", "✖"]);
        expect(rendered.html).toContain(`<blockquote><code>${long}</code></blockquote>`);
    });

    it("exactly 256 characters still gets copy_text", () => {
        const rendered = renderDraft(result({ reply: "б".repeat(COPY_TEXT_LIMIT) }), DRAFT_ID);
        expect(buttons(rendered).some((b: Any) => b.copy_text)).toBe(true);
    });

    it("no reply → header and hint only, no buttons", () => {
        const rendered = renderDraft(result({ reply: null, hint: "Voice message — listen in the topic" }), DRAFT_ID);
        expect(rendered.html).toBe("🤖 Draft · printer · normal\nℹ️ Voice message — listen in the topic");
        expect(rendered.reply_markup).toBeUndefined();
    });
});

describe("showCopilotDraft", () => {
    const thread: Any = { chatId: BigInt(SUPPORT_CHAT), topicId: 77 };
    const row: Any = { id: DRAFT_ID, threadId: "t1", triggerTopicMessageIds: [501, 503, 502] };

    function deps(overrides: Any = {}) {
        return {
            api: {
                sendMessage: vi.fn(async () => ({ message_id: 900 })),
                editMessageText: vi.fn(async () => true),
            } as Any,
            now: () => new Date("2026-12-16T10:00:00Z"),
            claimPending: vi.fn(async () => true),
            attachMessage: vi.fn(async () => true),
            markFailed: vi.fn(async () => undefined),
            outcomeOf: vi.fn(async () => "SHOWN"),
            ...overrides,
        };
    }

    it("claims SHOWN, posts as a reply to the last trigger, records the message id", async () => {
        const d = deps();
        await showCopilotDraft(row, result(), thread, d);
        expect(d.claimPending).toHaveBeenCalledWith(DRAFT_ID, "SHOWN");
        expect(d.api.sendMessage).toHaveBeenCalledWith(SUPPORT_CHAT, expect.stringContaining("🤖 Draft · printer · normal"), expect.objectContaining({
            message_thread_id: 77,
            parse_mode: "HTML",
            reply_parameters: { message_id: 503, allow_sending_without_reply: true },
        }));
        expect(d.attachMessage).toHaveBeenCalledWith(DRAFT_ID, 900);
        expect(d.api.editMessageText).not.toHaveBeenCalled();
    });

    it("claim lost (closed while drafting) → nothing posted", async () => {
        const d = deps({ claimPending: vi.fn(async () => false) });
        await showCopilotDraft(row, result(), thread, d);
        expect(d.api.sendMessage).not.toHaveBeenCalled();
        expect(d.attachMessage).not.toHaveBeenCalled();
    });

    it("superseded between posting and recording → collapses its own message", async () => {
        const d = deps({ attachMessage: vi.fn(async () => false), outcomeOf: vi.fn(async () => "SUPERSEDED") });
        await showCopilotDraft(row, result(), thread, d);
        expect(d.api.editMessageText).toHaveBeenCalledWith(SUPPORT_CHAT, 900, withDraft("✖ Draft superseded"), { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } });
    });

    it("outdated between posting and recording → outdated line", async () => {
        const d = deps({ attachMessage: vi.fn(async () => false), outcomeOf: vi.fn(async () => "OUTDATED") });
        await showCopilotDraft(row, result(), thread, d);
        expect(d.api.editMessageText).toHaveBeenCalledWith(SUPPORT_CHAT, 900, withDraft("✖ Draft outdated"), expect.anything());
    });

    it("posting fails after the claim → row FAILED, not left SHOWN", async () => {
        const d = deps();
        d.api.sendMessage.mockRejectedValueOnce(new Error("Bad Request: message thread not found"));
        await expect(showCopilotDraft(row, result(), thread, d)).resolves.toBeUndefined();
        expect(d.markFailed).toHaveBeenCalledWith(DRAFT_ID, new Date("2026-12-16T10:00:00Z"));
        expect(d.attachMessage).not.toHaveBeenCalled();
    });

    it("recording the message id throws after the post → row FAILED, posted message collapsed without buttons", async () => {
        const d = deps({ attachMessage: vi.fn(async () => { throw new Error("db down"); }) });
        await expect(showCopilotDraft(row, result(), thread, d)).resolves.toBeUndefined();
        expect(d.markFailed).toHaveBeenCalledWith(DRAFT_ID, new Date("2026-12-16T10:00:00Z"));
        expect(d.api.editMessageText).toHaveBeenCalledWith(SUPPORT_CHAT, 900, withDraft("✖ Draft failed"), { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } });
    });

    it("…and marking FAILED or collapsing failing too is swallowed", async () => {
        const d = deps({
            attachMessage: vi.fn(async () => { throw new Error("db down"); }),
            markFailed: vi.fn(async () => { throw new Error("db still down"); }),
        });
        d.api.editMessageText.mockRejectedValueOnce(new Error("Too Many Requests"));
        await expect(showCopilotDraft(row, result(), thread, d)).resolves.toBeUndefined();
        expect(d.api.editMessageText).toHaveBeenCalledTimes(1);
    });

    it("hint-only draft is still posted (no buttons)", async () => {
        const d = deps();
        await showCopilotDraft(row, result({ reply: null }), thread, d);
        const options = (d.api.sendMessage.mock.calls[0] as Any)[2];
        expect(options.reply_markup).toBeUndefined();
        expect(d.attachMessage).toHaveBeenCalledWith(DRAFT_ID, 900);
    });
});

describe("collapseStoredDraft (scheduler's close path)", () => {
    it("reads topicMessageId after the close, not the stale value from listOpen", async () => {
        findDraft.mockResolvedValueOnce({ threadId: "t1", topicMessageId: 900, reply: REPLY });
        findThread.mockResolvedValueOnce({ chatId: BigInt(SUPPORT_CHAT) });
        const api: Any = { editMessageText: vi.fn(async () => true) };
        await collapseStoredDraft(DRAFT_ID, "SUPERSEDED", api);
        expect(findDraft).toHaveBeenCalledWith({ where: { id: DRAFT_ID }, select: { threadId: true, topicMessageId: true, reply: true } });
        // Чернетка лишається в картці: після відповіді людини її видно поруч з відповіддю.
        expect(api.editMessageText).toHaveBeenCalledWith(SUPPORT_CHAT, 900, withDraft("✖ Draft superseded"), { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } });
    });

    it("answered held draft collapses to ✔ Answered with its draft; a held card without a draft (voice) — the line only", async () => {
        findDraft.mockResolvedValueOnce({ threadId: "t1", topicMessageId: 910, reply: REPLY });
        findThread.mockResolvedValueOnce({ chatId: BigInt(SUPPORT_CHAT) });
        const api: Any = { editMessageText: vi.fn(async () => true) };
        await collapseStoredDraft(DRAFT_ID, "ANSWERED", api);
        expect(api.editMessageText).toHaveBeenCalledWith(SUPPORT_CHAT, 910, withDraft("✔ Answered"), { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } });

        findDraft.mockResolvedValueOnce({ threadId: "t1", topicMessageId: 911, reply: null });
        findThread.mockResolvedValueOnce({ chatId: BigInt(SUPPORT_CHAT) });
        await collapseStoredDraft(DRAFT_ID, "ANSWERED", api);
        expect(api.editMessageText).toHaveBeenLastCalledWith(SUPPORT_CHAT, 911, "✔ Answered", { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } });
    });

    it("no message yet → nothing to edit (Copilot collapses its own)", async () => {
        findDraft.mockResolvedValueOnce({ threadId: "t1", topicMessageId: null });
        const api: Any = { editMessageText: vi.fn(async () => true) };
        await collapseStoredDraft(DRAFT_ID, "OUTDATED", api);
        expect(api.editMessageText).not.toHaveBeenCalled();
    });

    it("message already gone → no error", async () => {
        findDraft.mockResolvedValueOnce({ threadId: "t1", topicMessageId: 900 });
        findThread.mockResolvedValueOnce({ chatId: BigInt(SUPPORT_CHAT) });
        const api: Any = { editMessageText: vi.fn(async () => { throw Object.assign(new Error("x"), { description: "Bad Request: message to edit not found" }); }) };
        await expect(collapseStoredDraft(DRAFT_ID, "OUTDATED", api)).resolves.toBeUndefined();
    });
});

describe("dismissDraft", () => {
    it("closes a shown or autopilot-held draft; anything else stays", async () => {
        const at = new Date("2026-12-18T10:00:00Z");
        findDraft.mockResolvedValueOnce({ reply: REPLY });
        await expect(dismissDraft(DRAFT_ID, at)).resolves.toEqual({ reply: REPLY });
        expect(updateDrafts).toHaveBeenCalledWith({ where: { id: DRAFT_ID, outcome: { in: ["SHOWN", "HELD"] } }, data: { outcome: "DISMISSED", resolvedAt: at } });
        updateDrafts.mockResolvedValueOnce({ count: 0 });
        await expect(dismissDraft(DRAFT_ID, at)).resolves.toBeNull();
    });
});
