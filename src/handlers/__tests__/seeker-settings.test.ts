import { describe, expect, it, vi } from "vitest";
import { createSeekerHandlers, type SeekerHandlerDeps } from "../seeker.js";
import { isKnownCallback, shouldShieldStaleCallback } from "../../utils/stale-callback.js";

const GROUP = "-1001";
const CITIES = [
    { key: "Khmelnytskyi", uk: "Хмельницький" },
    { key: "Sambir", uk: "Самбір" },
];

function chatRow(over: Record<string, unknown> = {}) {
    return {
        id: "c1", tgChatId: null, username: "rabota", title: "Робота Хмельницький", inviteLink: "https://t.me/rabota",
        city: "Khmelnytskyi", active: true, state: "JOINED", stateDetail: null, ...over,
    } as any;
}

const clock = { t: Date.now() };

function setup(opts: { existing?: (key: any) => any; member?: boolean; chats?: any[]; cityRows?: any[]; addState?: string; failOn?: string } = {}) {
    const chats = opts.chats ?? [chatRow()];
    const cityRows = opts.cityRows ?? [];
    const repo = {
        getHitView: vi.fn(), markHit: vi.fn(), undoHit: vi.fn(),
        listCities: vi.fn(async () => cityRows),
        setCityActive: vi.fn(async (city: string, active: boolean) => {
            if (opts.failOn === "setCityActive") throw new Error("db");
            const row = cityRows.find((r) => r.city === city);
            if (row) row.active = active; else cityRows.push({ city, active });
        }),
        listChats: vi.fn(async (city: string) => chats.filter((c) => c.city === city && c.state !== "LEFT")),
        setChatActive: vi.fn(async (id: string, active: boolean) => { chats.find((c) => c.id === id).active = active; }),
        moveChat: vi.fn(async (id: string, city: string) => { chats.find((c) => c.id === id).city = city; }),
        requestLeave: vi.fn(async (id: string) => { const c = chats.find((x) => x.id === id); c.state = "PENDING_LEAVE"; c.active = false; }),
        addChat: vi.fn(async (data: any) => { const c = chatRow({ id: "new", state: "PENDING_JOIN", city: data.city, title: null }); chats.push(c); return c; }),
        chatStats: vi.fn(async () => ({ hits: 4, lastHitAt: null })),
        getChat: vi.fn(async (id: string) => chats.find((c) => c.id === id) ?? null),
        contactedCount: vi.fn(async () => 2),
        retryChat: vi.fn(async (id: string, data: any) => { const c = chats.find((x) => x.id === id); Object.assign(c, { city: data.city, state: "PENDING_JOIN", stateDetail: null }); return c; }),
        recheckRemoved: vi.fn(async (id: string, removed: string, recheck: string) => {
            const c = chats.find((x) => x.id === id);
            if (!c || c.state !== "FAILED" || c.stateDetail !== removed) return false;
            Object.assign(c, { state: "PENDING_JOIN", stateDetail: recheck });
            return true;
        }),
        findExistingChats: vi.fn(async (key: any) => { const r = opts.existing ? opts.existing(key) : null; return r ? (Array.isArray(r) ? r : [r]) : []; }),
    };
    const deps: SeekerHandlerDeps = {
        repo: repo as any, cities: async () => CITIES, sleep: vi.fn(async () => {}),
        enabled: () => true, chatId: () => GROUP, isMember: vi.fn(async () => opts.member ?? true),
        now: () => clock.t, later: () => {},
    };
    const composer = createSeekerHandlers(deps);
    const mw = composer.middleware();
    const session: any = { step: "idle" };
    const api = {
        editMessageText: vi.fn().mockResolvedValue(true), deleteMessage: vi.fn().mockResolvedValue(true), editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
        pinChatMessage: vi.fn().mockResolvedValue(true), getChatMember: vi.fn(),
    };
    const press = async (data: string, chat: { id: number; type: string } = { id: 10, type: "private" }) => {
        const ctx: any = {
            callbackQuery: { data, from: { id: 10, first_name: "Анна" }, message: { message_id: 99, chat } },
            answerCallbackQuery: vi.fn().mockResolvedValue(true), api, session, me: { username: "pp_bot" },
        };
        ctx.update = { update_id: 1, callback_query: ctx.callbackQuery };
        const next = vi.fn().mockResolvedValue(undefined);
        await mw(ctx, next);
        return { ctx, next, last: () => api.editMessageText.mock.calls.at(-1) as any[] };
    };
    const send = async (text: string, chat: { id: number; type: string } = { id: 10, type: "private" }) => {
        const isCmd = text.startsWith("/");
        const [cmd, ...rest] = text.split(" ");
        const ctx: any = {
            update: { update_id: 2, message: { message_id: 50, text, chat, from: { id: 10 }, ...(isCmd ? { entities: [{ type: "bot_command", offset: 0, length: cmd!.length }] } : {}) } },
            api, session, me: { username: "pp_bot" }, reply: vi.fn().mockResolvedValue({ message_id: 77 }),
        };
        ctx.message = ctx.update.message; ctx.chat = chat; ctx.from = { id: 10 };
        ctx.match = rest.join(" ");
        const next = vi.fn().mockResolvedValue(undefined);
        await mw(ctx, next);
        return { ctx, next };
    };
    return { press, send, repo, deps, session, api, chats, cityRows, composer };
}

describe("seeker settings", () => {
    it("home lists our cities with state", async () => {
        const s = setup({ cityRows: [{ city: "Sambir", active: false }] });
        const { last, ctx } = await s.press("sk:home");
        const [, , text, extra] = last();
        const kb = JSON.stringify(extra.reply_markup);
        expect(text).toContain("Talent Radar");
        expect(kb).toContain("Khmelnytskyi · Searching");
        expect(kb).toContain("Sambir · Paused · Add a chat");
        expect(kb).toContain("sk:add");
        expect(ctx.answerCallbackQuery).toHaveBeenCalledTimes(1);
    });

    it("toggle city pauses and resumes", async () => {
        const s = setup();
        await s.press("sk:ct:Khmelnytskyi");
        expect(s.repo.setCityActive).toHaveBeenLastCalledWith("Khmelnytskyi", false, BigInt(10));
        const r = await s.press("sk:ct:Khmelnytskyi");
        expect(s.repo.setCityActive).toHaveBeenLastCalledWith("Khmelnytskyi", true, BigInt(10));
        expect(r.last()[2]).toContain("Searching");
    });

    it("chat screen shows stats and chat toggles", async () => {
        const s = setup();
        const r = await s.press("sk:chat:c1");
        expect(r.last()[2]).toContain("Last 7 days: 4");
        expect(r.last()[2]).toContain('"Contacted": 2');
        await s.press("sk:cht:c1");
        expect(s.repo.setChatActive).toHaveBeenCalledWith("c1", false);
    });

    it("rejects non-chat links with a reason", async () => {
        const s = setup();
        await s.press("sk:add");
        expect(s.session.seekerAwaitingLink).toBe(true);
        const { next } = await s.send("привіт");
        expect(next).not.toHaveBeenCalled();
        expect(s.session.seekerAwaitingLink).toBe(true);
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("not a chat link");
        await s.send("t.me/some_bot");
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("this is a bot");
        expect(s.repo.addChat).not.toHaveBeenCalled();
    });

    it("add chat creates PENDING_JOIN with picked city and leaves the result to the reader", async () => {
        const s = setup();
        await s.press("sk:add");
        await s.send("https://t.me/rabota_khm");
        expect(s.session.seekerAwaitingLink).toBeUndefined();
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("Which city is this chat in?");
        await s.press("sk:addc:Sambir");
        expect(s.repo.addChat).toHaveBeenCalledWith(expect.objectContaining({
            city: "Sambir", username: "rabota_khm", addedBy: BigInt(10), requestChatId: BigInt(10), requestMessageId: 99,
        }));
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toBe("Joining…");
        const edits = s.api.editMessageText.mock.calls.length;
        Object.assign(s.chats.find((c) => c.id === "new"), { state: "FAILED", stateDetail: "the link has expired" });
        await vi.waitFor(() => expect(s.repo.getChat).toHaveBeenCalled());
        await new Promise((r) => setTimeout(r, 20));
        // Підсумок пише лише читач: обробник перестає опитувати і нічого не дописує.
        expect(s.api.editMessageText.mock.calls.length).toBe(edits);
        expect(vi.mocked(s.deps.sleep).mock.calls.length).toBeLessThan(20);
    });

    it("never writes a terminal text itself, even when the state flips during polling", async () => {
        const s = setup();
        await s.press("sk:add");
        await s.send("https://t.me/rabota_khm");
        await s.press("sk:addc:Sambir");
        s.chats.find((c) => c.id === "new").state = "JOINED";
        await new Promise((r) => setTimeout(r, 20));
        const texts = s.api.editMessageText.mock.calls.map((c: unknown[]) => String(c[2]));
        expect(texts.some((t: string) => /Joined|The chat is closed|Failed/.test(t))).toBe(false);
    });

    it("gives up polling after a minute with a hint", async () => {
        const s = setup();
        await s.press("sk:add");
        await s.send("t.me/+abcdef");
        await s.press("sk:addc:Sambir");
        await vi.waitFor(() => expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("Still joining"));
        expect(s.deps.sleep).toHaveBeenCalledTimes(20);
    });

    it("delete asks once then requests leave", async () => {
        const s = setup();
        const ask = await s.press("sk:del:c1");
        expect(ask.last()[2]).toContain("Delete chat");
        expect(ask.last()[2]).toContain("The reader will leave it");
        expect(s.repo.requestLeave).not.toHaveBeenCalled();
        await s.press("sk:delok:c1");
        expect(s.repo.requestLeave).toHaveBeenCalledWith("c1");
    });

    it("move chat changes city", async () => {
        const s = setup();
        const pick = await s.press("sk:mv:c1");
        expect(JSON.stringify(pick.last()[3].reply_markup)).toContain("sk:mvto:c1:Sambir");
        const r = await s.press("sk:mvto:c1:Sambir");
        expect(s.repo.moveChat).toHaveBeenCalledWith("c1", "Sambir");
        expect(r.last()[2]).toContain("Sambir");
    });

    it("non-member is refused", async () => {
        const s = setup({ member: false });
        const r = await s.press("sk:ct:Khmelnytskyi");
        expect(s.repo.setCityActive).not.toHaveBeenCalled();
        expect(r.ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Settings are available to Talent Radar group members", show_alert: true });
        const m = await s.send("/radar");
        expect(m.ctx.reply).toHaveBeenCalledWith("Settings are available to Talent Radar group members");
    });

    it("answers exactly once on failure", async () => {
        const s = setup({ failOn: "setCityActive" });
        const r = await s.press("sk:ct:Khmelnytskyi");
        expect(r.ctx.answerCallbackQuery).toHaveBeenCalledTimes(1);
    });

    it("text is left alone unless awaiting a link from a member; commands cancel", async () => {
        const s = setup();
        expect((await s.send("привіт")).next).toHaveBeenCalled();
        await s.press("sk:add");
        const cmd = await s.send("/start");
        expect(cmd.next).toHaveBeenCalled();
        expect(s.session.seekerAwaitingLink).toBeUndefined();
        const o = setup({ member: false });
        await o.press("sk:add");
        o.session.seekerAwaitingLink = true;
        expect((await o.send("t.me/rabota_khm")).next).toHaveBeenCalled();
    });

    it("/radar in private opens settings; in the group posts and pins a settings button", async () => {
        const s = setup();
        const p = await s.send("/radar");
        expect(p.ctx.reply.mock.calls[0]![0]).toContain("Talent Radar");
        const g = await s.send("/radar", { id: Number(GROUP), type: "supergroup" });
        const [text, extra] = g.ctx.reply.mock.calls[0]!;
        expect(text).toContain("<code>https://t.me/pp_bot?start=source_radar</code>");
        expect(extra.parse_mode).toBe("HTML");
        expect(JSON.stringify(extra.reply_markup)).toContain("https://t.me/pp_bot?start=radar_settings");
        expect(s.api.pinChatMessage).toHaveBeenCalledWith(Number(GROUP), 77, { disable_notification: true });
        s.api.pinChatMessage.mockRejectedValueOnce(new Error("no rights"));
        await expect(s.send("/radar", { id: Number(GROUP), type: "supergroup" })).resolves.toBeTruthy();
    });

    it("/start radar_settings opens settings; /start source_radar passes through to the candidate funnel", async () => {
        const s = setup();
        const a = await s.send("/start radar_settings");
        expect(a.ctx.reply.mock.calls[0]![0]).toContain("Talent Radar");
        expect(a.next).not.toHaveBeenCalled();
        const b = await s.send("/start source_radar");
        expect(b.next).toHaveBeenCalled();
        expect(b.ctx.reply).not.toHaveBeenCalled();
        const c = await s.send("/start");
        expect(c.next).toHaveBeenCalled();
    });
});

describe("awaiting link guards", () => {
    it("flag set, then a non-sk: callback, then text -> next()", async () => {
        const s = setup();
        await s.press("sk:add");
        await s.press("contact_hr");
        expect(s.session.seekerAwaitingLink).toBeUndefined();
        const r = await s.send("привіт");
        expect(r.next).toHaveBeenCalled();
        expect(s.api.deleteMessage).not.toHaveBeenCalled();
    });

    it("flag older than 10 min -> next() and flag cleared", async () => {
        const s = setup();
        await s.press("sk:add");
        clock.t += 10 * 60 * 1000 + 1;
        const r = await s.send("t.me/rabota_khm");
        clock.t = Date.now();
        expect(r.next).toHaveBeenCalled();
        expect(s.session.seekerAwaitingLink).toBeUndefined();
    });

    it("another flow active -> next() and flag cleared", async () => {
        const s = setup();
        await s.press("sk:add");
        s.session.step = "create_ticket";
        const r = await s.send("t.me/rabota_khm");
        expect(r.next).toHaveBeenCalled();
        expect(s.session.seekerAwaitingLink).toBeUndefined();
    });

    it("invalid link -> message not deleted, reason shown, still waiting", async () => {
        const s = setup();
        await s.press("sk:add");
        await s.send("привіт");
        expect(s.api.deleteMessage).not.toHaveBeenCalled();
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("not a chat link");
        expect(s.session.seekerAwaitingLink).toBe(true);
    });

    it("non-member -> flag cleared", async () => {
        const s = setup({ member: false });
        s.session.seekerAwaitingLink = true;
        s.session.seekerAwaitingSince = clock.t;
        const r = await s.send("t.me/rabota_khm");
        expect(r.next).toHaveBeenCalled();
        expect(s.session.seekerAwaitingLink).toBeUndefined();
    });
});

describe("stale callback shield and sk:", () => {
    it("sk: callbacks are known, so private presses are not deleted", () => {
        expect(isKnownCallback("sk:city:Sambir")).toBe(true);
        expect(shouldShieldStaleCallback("sk:home", "private")).toBe(false);
        expect(shouldShieldStaleCallback("zzz_unknown", "private")).toBe(true);
    });
});

describe("city screen add and forgiving input", () => {
    it("city screen has add as the first row and callback fits 64 bytes", async () => {
        const s = setup();
        const r = await s.press("sk:city:Khmelnytskyi");
        const rows = r.last()[3].reply_markup.inline_keyboard;
        expect(rows[0][0]).toEqual({ text: "+ Add chat", callback_data: "sk:addin:Khmelnytskyi" });
        expect(rows[1][0].callback_data).toBe("sk:ct:Khmelnytskyi");
        expect(Buffer.byteLength("sk:addin:Khmelnytskyi")).toBeLessThanOrEqual(64);
    });

    it("empty city: short text and the add button", async () => {
        const s = setup({ chats: [] });
        const r = await s.press("sk:city:Sambir");
        expect(r.last()[2]).toContain("No chats yet.");
        expect(r.last()[2]).not.toContain("Add a chat");
        expect(JSON.stringify(r.last()[3].reply_markup)).toContain("sk:addin:Sambir");
    });

    it("add from city screen: prompt names the city, link creates the chat with no picker", async () => {
        const s = setup();
        const p = await s.press("sk:addin:Sambir");
        expect(p.last()[2]).toBe("Send the chat link for Sambir");
        expect(s.session.seekerPendingCity).toBe("Sambir");
        await s.send("https://t.me/rabota_khm");
        expect(s.api.deleteMessage).toHaveBeenCalled();
        expect(s.repo.addChat).toHaveBeenCalledWith(expect.objectContaining({
            city: "Sambir", username: "rabota_khm", addedBy: BigInt(10), requestChatId: BigInt(10), requestMessageId: 99,
        }));
        expect(s.api.editMessageText.mock.calls.some((c: unknown[]) => String(c[2]).includes("Which city is this chat in?"))).toBe(false);
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toBe("Joining…");
        expect(s.session.seekerAwaitingLink).toBeUndefined();
        expect(s.session.seekerPendingCity).toBeUndefined();
    });

    it("invalid link on city add keeps waiting and goes back to the city", async () => {
        const s = setup();
        await s.press("sk:addin:Sambir");
        await s.send("привіт");
        expect(s.repo.addChat).not.toHaveBeenCalled();
        expect(JSON.stringify(s.api.editMessageText.mock.calls.at(-1)![3].reply_markup)).toContain("sk:city:Sambir");
        expect(s.session.seekerPendingCity).toBe("Sambir");
    });

    it("pending link expires after 10 minutes", async () => {
        const s = setup();
        await s.press("sk:add");
        await s.send("t.me/+abcdef");
        clock.t += 10 * 60 * 1000 + 1;
        const r = await s.press("sk:addc:Sambir");
        clock.t = Date.now();
        expect(s.repo.addChat).not.toHaveBeenCalled();
        expect(r.ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Send the link again", show_alert: true });
    });

    it("home from admin shows the back button; /radar drops it", async () => {
        const s = setup();
        s.session.seekerFromAdmin = true;
        const h = await s.press("sk:home");
        expect(JSON.stringify(h.last()[3].reply_markup)).toContain("admin_radar_back");
        await s.send("/radar");
        expect(s.session.seekerFromAdmin).toBeUndefined();
    });
});

describe("duplicates and city list", () => {
    const existing = chatRow({ id: "old", username: "Bukovel_Robota", title: "Bukovel Robota", city: "Sambir", state: "AWAITING_APPROVAL", active: true });

    it("link to an already added chat: no new row, existing chat shown with an open button", async () => {
        const s = setup({ existing: (k) => (k.username?.toLowerCase() === "bukovel_robota" ? existing : null) });
        await s.press("sk:add");
        await s.send("https://t.me/bukovel_robota");
        expect(s.repo.addChat).not.toHaveBeenCalled();
        const [, , text, extra] = s.api.editMessageText.mock.calls.at(-1)!;
        expect(text).toContain("Already added: <b>Bukovel Robota</b> · Sambir · waiting for admin approval");
        expect(JSON.stringify(extra.reply_markup)).toContain("sk:chat:old");
        expect(s.session.seekerPendingLink).toBeUndefined();
        expect(s.repo.findExistingChats).toHaveBeenCalledWith({ username: "bukovel_robota" });
    });

    it("invite hash match from the home add flow: no new row", async () => {
        const s = setup({ existing: (k) => (k.inviteHash === "abcdef" ? existing : null) });
        await s.press("sk:add");
        await s.send("t.me/+abcdef");
        expect(s.repo.addChat).not.toHaveBeenCalled();
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("Already added");
        expect(s.session.seekerAwaitingLink).toBeUndefined();
    });

    it("city add flow: duplicate is caught before any row is created", async () => {
        const s = setup({ existing: () => existing });
        await s.press("sk:addin:Sambir");
        await s.send("https://t.me/Bukovel_Robota");
        expect(s.repo.addChat).not.toHaveBeenCalled();
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("Already added");
    });

    it("a link whose only match is gone (lookup returns null) is added normally", async () => {
        const s = setup();
        await s.press("sk:addin:Sambir");
        await s.send("https://t.me/Bukovel_Robota");
        expect(s.repo.addChat).toHaveBeenCalled();
    });

    it("city list marks chats that are not being read and hides duplicate failures", async () => {
        const s = setup({
            chats: [
                chatRow({ id: "a", title: "Ok" }),
                chatRow({ id: "b", title: "Wait", state: "AWAITING_APPROVAL" }),
                chatRow({ id: "c", title: "Broken", state: "FAILED", stateDetail: "the link has expired" }),
                chatRow({ id: "d", title: "Dup", state: "FAILED", stateDetail: "Already added" }),
                chatRow({ id: "e", title: "Old dup", state: "FAILED", stateDetail: "Цей чат уже читаємо" }),
                chatRow({ id: "f", title: "New", state: "PENDING_JOIN" }),
                chatRow({ id: "g", title: "Stopped", active: false }),
            ],
        });
        const r = await s.press("sk:city:Khmelnytskyi");
        const kb = JSON.stringify(r.last()[3].reply_markup);
        expect(kb).toContain('"Ok"');
        expect(kb).toContain("Wait · awaiting approval");
        expect(kb).toContain("Broken · failed");
        expect(kb).toContain("New · joining…");
        expect(kb).toContain("Stopped · paused");
        expect(kb).not.toContain("Dup");
        expect(r.last()[2]).toContain("5 chats");
    });
});

describe("admin entry", () => {
    const adminCtx = (s: ReturnType<typeof setup>) =>
        ({ from: { id: 10 }, api: s.api, session: s.session, editMessageText: vi.fn().mockResolvedValue(true) }) as any;

    it("opens the same home screen in place, with a way back to the admin menu", async () => {
        const s = setup();
        const ctx = adminCtx(s);
        await s.composer.openFromAdmin(ctx);
        const [text, extra] = ctx.editMessageText.mock.calls[0]!;
        expect(text).toContain("Talent Radar");
        const kb = JSON.stringify(extra.reply_markup);
        expect(kb).toContain("Khmelnytskyi · Searching");
        expect(kb).toContain("← Admin");
        expect(kb).toContain("admin_radar_back");
        expect(s.session.seekerFromAdmin).toBe(true);
    });

    it("does nothing for a non-member", async () => {
        const s = setup({ member: false });
        const ctx = adminCtx(s);
        await s.composer.openFromAdmin(ctx);
        expect(ctx.editMessageText).not.toHaveBeenCalled();
    });

    it("a FAILED row with the same link is retried in place: new city, state reset, no second row", async () => {
        const failed = chatRow({ id: "bad", username: "Bukovel_Robota", city: "Khmelnytskyi", state: "FAILED", stateDetail: "the link has expired" });
        const s = setup({ chats: [failed], existing: () => failed });
        await s.press("sk:addin:Sambir");
        await s.send("https://t.me/bukovel_robota");
        expect(s.repo.addChat).not.toHaveBeenCalled();
        expect(s.repo.retryChat).toHaveBeenCalledWith("bad", { city: "Sambir", addedBy: BigInt(10), requestChatId: BigInt(10), requestMessageId: 99 });
        expect(failed).toMatchObject({ state: "PENDING_JOIN", stateDetail: null, city: "Sambir" });
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toBe("Joining…");
    });

    it("a FAILED row found through the home add flow goes through the city picker, then retries", async () => {
        const failed = chatRow({ id: "bad", username: "rabota_khm", state: "FAILED", stateDetail: "x" });
        const s = setup({ chats: [failed], existing: () => failed });
        await s.press("sk:add");
        await s.send("https://t.me/rabota_khm");
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("Which city is this chat in?");
        await s.press("sk:addc:Sambir");
        expect(s.repo.retryChat).toHaveBeenCalledWith("bad", expect.objectContaining({ city: "Sambir" }));
        expect(s.repo.addChat).not.toHaveBeenCalled();
    });

    it("PENDING_JOIN and paused JOINED rows still count as already added", async () => {
        for (const row of [chatRow({ id: "p", state: "PENDING_JOIN" }), chatRow({ id: "q", active: false })]) {
            const s = setup({ chats: [row], existing: () => row });
            await s.press("sk:add");
            await s.send("https://t.me/rabota");
            expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("Already added");
            expect(s.repo.retryChat).not.toHaveBeenCalled();
        }
    });

    it("queued rows are marked in the city list, and the timeout does not overwrite the queued message", async () => {
        const until = Date.now() + 5 * 3600_000;
        const queued = chatRow({ id: "q1", title: "Waiting", state: "PENDING_JOIN", stateDetail: `queued:${until}` });
        const s = setup({ chats: [queued] });
        const r = await s.press("sk:city:Khmelnytskyi");
        expect(JSON.stringify(r.last()[3].reply_markup)).toContain("Waiting · queued until ~");
        await s.press("sk:add");
        await s.send("t.me/+abcdef");
        await s.press("sk:addc:Khmelnytskyi");
        s.chats.find((c) => c.id === "new").stateDetail = `queued:${clock.t + 3600_000}`;
        const edits = s.api.editMessageText.mock.calls.length;
        await vi.waitFor(() => expect(s.deps.sleep).toHaveBeenCalledTimes(20));
        await new Promise((r) => setTimeout(r, 20));
        // The reader's queued message is not overwritten by the generic timeout text.
        expect(s.api.editMessageText.mock.calls.length).toBe(edits);
    });

    it("awaiting link uses only the first token, so trailing words never reach the hash", async () => {
        const s = setup();
        await s.press("sk:add");
        await s.send("https://t.me/+AbCdEf join us");
        expect(s.session.seekerPendingLink).toBe("https://t.me/+AbCdEf");
        await s.press("sk:addc:Sambir");
        expect(s.repo.addChat).toHaveBeenCalledWith(expect.objectContaining({ inviteLink: "https://t.me/+AbCdEf", city: "Sambir" }));
    });

    it("a live row wins over an older FAILED row; a duplicate-failure row alone is not reused", async () => {
        const failed = chatRow({ id: "bad", state: "FAILED", stateDetail: "the link has expired" });
        const live = chatRow({ id: "live", state: "AWAITING_APPROVAL", city: "Sambir" });
        const s = setup({ chats: [failed, live], existing: () => [failed, live] });
        await s.press("sk:add");
        await s.send("https://t.me/rabota");
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("Already added");
        expect(s.repo.retryChat).not.toHaveBeenCalled();
        const dupOnly = chatRow({ id: "d", state: "FAILED", stateDetail: "Already added" });
        const t = setup({ chats: [dupOnly], existing: () => [dupOnly] });
        await t.press("sk:add");
        await t.send("https://t.me/rabota");
        await t.press("sk:addc:Sambir");
        expect(t.repo.addChat).toHaveBeenCalled();
        expect(t.repo.retryChat).not.toHaveBeenCalled();
    });
});

describe("I passed the captcha", () => {
    const removed = () => chatRow({ id: "rm1", state: "FAILED", stateDetail: "Removed from the chat (captcha or admin?)", tgChatId: -1001n });

    it("from the notice in the group: the row goes back for a membership check, the button disappears", async () => {
        const s = setup({ chats: [removed()] });
        const { ctx, next } = await s.press("sk:cap:rm1", { id: Number(GROUP), type: "supergroup" });
        expect(next).not.toHaveBeenCalled();
        expect(s.chats[0]).toMatchObject({ state: "PENDING_JOIN", stateDetail: "recheck" });
        expect(ctx.answerCallbackQuery.mock.calls[0][0].text).toContain("Checking that the reader is back in the chat");
        expect(s.api.editMessageReplyMarkup).toHaveBeenCalledWith(Number(GROUP), 99, {});
    });

    it("from the private notice: same, with «To settings» left", async () => {
        const s = setup({ chats: [removed()] });
        await s.press("sk:cap:rm1");
        expect(s.chats[0]!.state).toBe("PENDING_JOIN");
        expect(JSON.stringify(s.api.editMessageReplyMarkup.mock.calls[0]![2])).toContain("sk:home");
    });

    it("only for Talent Radar members; a stale tap changes nothing", async () => {
        const s = setup({ chats: [removed()], member: false });
        const { ctx } = await s.press("sk:cap:rm1");
        expect(s.chats[0]!.state).toBe("FAILED");
        expect(ctx.answerCallbackQuery.mock.calls[0][0]).toMatchObject({ show_alert: true });
        const t = setup({ chats: [chatRow({ id: "j1", state: "JOINED" })] });
        const r = await t.press("sk:cap:j1");
        expect(t.chats[0]!.state).toBe("JOINED");
        expect(r.ctx.answerCallbackQuery.mock.calls[0][0].text).toContain("Nothing to check");
    });

    it("a tap from some other group is not ours", async () => {
        const s = setup({ chats: [removed()] });
        const { next } = await s.press("sk:cap:rm1", { id: -100999, type: "supergroup" });
        expect(next).toHaveBeenCalled();
        expect(s.chats[0]!.state).toBe("FAILED");
    });

    it("the chat screen shows the button for a removed chat and re-renders after the tap", async () => {
        const s = setup({ chats: [removed()] });
        const r = await s.press("sk:chat:rm1");
        expect(JSON.stringify(r.last()[3].reply_markup)).toContain("sk:capc:rm1");
        const after = await s.press("sk:capc:rm1");
        expect(s.chats[0]!.state).toBe("PENDING_JOIN");
        expect(after.last()[2]).toContain("checking that the reader is back in the chat");
        expect(JSON.stringify(after.last()[3].reply_markup)).not.toContain("sk:capc:");
    });

    it("a paused city: a queued chat shows «· paused» in the list", async () => {
        const s = setup({ chats: [chatRow({ id: "q1", state: "PENDING_JOIN", stateDetail: "queued:paused" })], cityRows: [{ city: "Khmelnytskyi", active: false }] });
        const r = await s.press("sk:city:Khmelnytskyi");
        expect(JSON.stringify(r.last()[3].reply_markup)).toContain("· paused");
    });
});
