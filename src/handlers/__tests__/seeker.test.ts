import { describe, expect, it, vi } from "vitest";
import { createSeekerHandlers, type SeekerHandlerDeps } from "../seeker.js";
import { SEEKER_UNDO_MS } from "../../seeker/views.js";

const GROUP = "-1001";
const T0 = new Date("2026-12-02T10:00:00Z").getTime();

function hit(over: Record<string, unknown> = {}) {
    return {
        id: "h1", status: "NEW", handledBy: null, handledByName: null, handledAt: null,
        authorName: "Оля", authorUsername: "olya", text: "шукаю роботу", verdict: "SEEKING", authorStatus: "NONE",
        formerStaffNote: null, repeatChatTitles: [], tgMessageId: 5, chatTitle: "Чат", chatUsername: "chat", chatTgId: BigInt(7),
        cityUk: "Львів", groupMessageId: 99, ...over,
    } as any;
}

function setup(opts: { enabled?: boolean; stored?: any; markWins?: boolean; undoOk?: boolean; now?: number; dmFails?: boolean } = {}) {
    let stored = opts.stored ?? hit();
    const later: Array<() => void> = [];
    const repo = {
        getHitView: vi.fn(async () => stored),
        markHit: vi.fn(async (_id: string, status: string, by: bigint, name: string) => {
            if (opts.markWins === false) return false;
            stored = hit({ status, handledBy: by, handledByName: name, handledAt: new Date(T0) });
            return true;
        }),
        undoHit: vi.fn(async () => {
            if (opts.undoOk === false) return false;
            stored = hit();
            return true;
        }),
    };
    const deps: SeekerHandlerDeps = {
        repo: repo as any, cities: async () => [], sleep: async () => {}, enabled: () => opts.enabled ?? true, chatId: () => GROUP,
        isMember: vi.fn(async () => true), now: () => opts.now ?? T0 + 1000,
        later: (fn) => { later.push(fn); },
    };
    const mw = createSeekerHandlers(deps).middleware();
    const press = async (data: string, over: { chatId?: string; from?: any } = {}) => {
        const api = {
            editMessageText: vi.fn().mockResolvedValue(true),
            sendMessage: opts.dmFails ? vi.fn().mockRejectedValue(new Error("403")) : vi.fn().mockResolvedValue(true),
            getChatMember: vi.fn(),
        };
        const ctx: any = {
            callbackQuery: { data, from: over.from ?? { id: 10, first_name: "Анна", last_name: "К" }, message: { message_id: 99, chat: { id: Number(over.chatId ?? GROUP) } } },
            answerCallbackQuery: vi.fn().mockResolvedValue(true), api, me: { username: "pp_bot" },
        };
        ctx.update = { update_id: 1, callback_query: ctx.callbackQuery };
        const next = vi.fn().mockResolvedValue(undefined);
        await mw(ctx, next);
        return { ctx, api, next };
    };
    return { press, repo, deps, later };
}

describe("seeker group buttons", () => {
    it("marks contacted and collapses", async () => {
        const s = setup();
        const { api, ctx } = await s.press("sk:c:h1");
        expect(s.repo.markHit).toHaveBeenCalledWith("h1", "CONTACTED", BigInt(10), "Анна К");
        const [chat, mid, text, extra] = api.editMessageText.mock.calls[0]!;
        expect([chat, mid]).toEqual([Number(GROUP), 99]);
        expect(text).toContain("написала Анна К");
        expect(JSON.stringify(extra.reply_markup)).toContain("sk:u:h1");
        expect(ctx.answerCallbackQuery).toHaveBeenCalled();
        // таймер знімає «Скасувати»
        expect(s.later).toHaveLength(1);
        s.later[0]!();
        await vi.waitFor(() => expect(api.editMessageText).toHaveBeenCalledTimes(2));
        expect(JSON.stringify(api.editMessageText.mock.calls[1]![3].reply_markup)).not.toContain("sk:u:");
    });

    it("second mark loses to first", async () => {
        const s = setup({ markWins: false, stored: hit({ status: "CONTACTED", handledBy: BigInt(5), handledByName: "Іра", handledAt: new Date(T0) }) });
        const { api, ctx } = await s.press("sk:r:h1");
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Вже відмітила Іра", show_alert: false });
        expect(api.editMessageText.mock.calls[0]![2]).toContain("написала Іра");
        expect(s.later).toHaveLength(0);
    });

    it("undo within window restores card", async () => {
        const s = setup({ stored: hit({ status: "CONTACTED", handledBy: BigInt(10), handledByName: "Анна К", handledAt: new Date(T0) }) });
        const { api } = await s.press("sk:u:h1");
        expect(s.repo.undoHit).toHaveBeenCalledWith("h1", BigInt(10));
        expect(JSON.stringify(api.editMessageText.mock.calls[0]![3].reply_markup)).toContain("sk:c:h1");
    });

    it("undo after the window is refused server-side", async () => {
        const s = setup({ now: T0 + SEEKER_UNDO_MS + 1, stored: hit({ status: "CONTACTED", handledBy: BigInt(10), handledByName: "А", handledAt: new Date(T0) }) });
        await s.press("sk:u:h1");
        expect(s.repo.undoHit).not.toHaveBeenCalled();
    });

    it("undo by another person refused", async () => {
        const s = setup({ stored: hit({ status: "CONTACTED", handledBy: BigInt(5), handledByName: "Іра", handledAt: new Date(T0) }) });
        const { api, ctx } = await s.press("sk:u:h1");
        expect(s.repo.undoHit).not.toHaveBeenCalled();
        expect(api.editMessageText).not.toHaveBeenCalled();
        expect(ctx.answerCallbackQuery.mock.calls[0]![0].show_alert).toBe(true);
    });

    it("refuses a button whose hit belongs to another card", async () => {
        const s = setup({ stored: hit({ groupMessageId: 55, status: "CONTACTED", handledBy: BigInt(10), handledByName: "Анна К", handledAt: new Date(T0) }) });
        for (const data of ["sk:c:h1", "sk:r:h1", "sk:u:h1"]) {
            const { api, ctx } = await s.press(data);
            expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Сповіщення не знайдено.", show_alert: true });
            expect(api.editMessageText).not.toHaveBeenCalled();
        }
        expect(s.repo.markHit).not.toHaveBeenCalled();
        expect(s.repo.undoHit).not.toHaveBeenCalled();
    });

    it("accepts a button on a hit whose card id is not recorded yet", async () => {
        const s = setup({ stored: hit({ groupMessageId: null }) });
        await s.press("sk:c:h1");
        expect(s.repo.markHit).toHaveBeenCalled();
    });

    it("ignores callbacks from other chats", async () => {
        const s = setup();
        const { next, ctx } = await s.press("sk:c:h1", { chatId: "-555" });
        expect(s.repo.markHit).not.toHaveBeenCalled();
        expect(ctx.answerCallbackQuery).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalled();
    });

    it("disabled flag ignores everything", async () => {
        const s = setup({ enabled: false });
        const { next, ctx, api } = await s.press("sk:c:h1");
        expect(s.repo.markHit).not.toHaveBeenCalled();
        expect(ctx.answerCallbackQuery).not.toHaveBeenCalled();
        expect(api.editMessageText).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalled();
    });

    it("sends the tracked questionnaire link to the presser in a private chat", async () => {
        const s = setup();
        const { api } = await s.press("sk:t:h1");
        expect(api.sendMessage.mock.calls[0]![0]).toBe(10);
        expect(api.sendMessage.mock.calls[0]![1]).toContain("<code>");
        expect(api.sendMessage.mock.calls[0]![1]).toContain("t.me/pp_bot?start=source_radar");
    });

    it("alerts when the bot cannot write privately", async () => {
        const s = setup({ dmFails: true });
        const { ctx } = await s.press("sk:t:h1");
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Відкрийте бота в особистих, щоб отримати посилання", show_alert: true });
    });

    it("leaves other sk: callbacks to the next handler", async () => {
        const s = setup();
        const { next, ctx } = await s.press("sk:city:lviv");
        expect(next).toHaveBeenCalled();
        expect(ctx.answerCallbackQuery).not.toHaveBeenCalled();
    });

    it("markHit throwing answers once with an alert", async () => {
        const s = setup();
        s.repo.markHit.mockRejectedValue(new Error("db down"));
        const { ctx } = await s.press("sk:c:h1");
        expect(ctx.answerCallbackQuery).toHaveBeenCalledTimes(1);
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Не вийшло, спробуйте ще раз", show_alert: true });
    });

    it("getHitView throwing answers once", async () => {
        const s = setup();
        s.repo.getHitView.mockRejectedValue(new Error("db down"));
        const { ctx } = await s.press("sk:u:h1");
        expect(ctx.answerCallbackQuery).toHaveBeenCalledTimes(1);
    });
});
