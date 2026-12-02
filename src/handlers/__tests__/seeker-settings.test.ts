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

function setup(opts: { member?: boolean; chats?: any[]; cityRows?: any[]; addState?: string; failOn?: string } = {}) {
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
    };
    const deps: SeekerHandlerDeps = {
        repo: repo as any, cities: async () => CITIES, sleep: vi.fn(async () => {}),
        enabled: () => true, chatId: () => GROUP, isMember: vi.fn(async () => opts.member ?? true),
        now: () => clock.t, later: () => {},
    };
    const mw = createSeekerHandlers(deps).middleware();
    const session: any = { step: "idle" };
    const api = {
        editMessageText: vi.fn().mockResolvedValue(true), deleteMessage: vi.fn().mockResolvedValue(true),
        pinChatMessage: vi.fn().mockResolvedValue(true), getChatMember: vi.fn(),
    };
    const press = async (data: string) => {
        const ctx: any = {
            callbackQuery: { data, from: { id: 10, first_name: "Анна" }, message: { message_id: 99, chat: { id: 10, type: "private" } } },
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
    return { press, send, repo, deps, session, api, chats, cityRows };
}

describe("seeker settings", () => {
    it("home lists our cities with state", async () => {
        const s = setup({ cityRows: [{ city: "Sambir", active: false }] });
        const { last, ctx } = await s.press("sk:home");
        const [, , text, extra] = last();
        const kb = JSON.stringify(extra.reply_markup);
        expect(text).toContain("Пошук людей");
        expect(kb).toContain("Хмельницький · шукаємо");
        expect(kb).toContain("Самбір · на паузі · додайте чат");
        expect(kb).toContain("sk:add");
        expect(ctx.answerCallbackQuery).toHaveBeenCalledTimes(1);
    });

    it("toggle city pauses and resumes", async () => {
        const s = setup();
        await s.press("sk:ct:Khmelnytskyi");
        expect(s.repo.setCityActive).toHaveBeenLastCalledWith("Khmelnytskyi", false, BigInt(10));
        const r = await s.press("sk:ct:Khmelnytskyi");
        expect(s.repo.setCityActive).toHaveBeenLastCalledWith("Khmelnytskyi", true, BigInt(10));
        expect(r.last()[2]).toContain("Шукаємо");
    });

    it("chat screen shows stats and chat toggles", async () => {
        const s = setup();
        const r = await s.press("sk:chat:c1");
        expect(r.last()[2]).toContain("За 7 днів: 4");
        expect(r.last()[2]).toContain("— 2");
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
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("не схоже на посилання на чат");
        await s.send("t.me/some_bot");
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("це бот");
        expect(s.repo.addChat).not.toHaveBeenCalled();
    });

    it("add chat creates PENDING_JOIN with picked city and leaves the result to the reader", async () => {
        const s = setup();
        await s.press("sk:add");
        await s.send("https://t.me/rabota_khm");
        expect(s.session.seekerAwaitingLink).toBeUndefined();
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("У якому місті");
        await s.press("sk:addc:Sambir");
        expect(s.repo.addChat).toHaveBeenCalledWith(expect.objectContaining({
            city: "Sambir", username: "rabota_khm", addedBy: BigInt(10), requestChatId: BigInt(10), requestMessageId: 99,
        }));
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toBe("Вступаємо…");
        const edits = s.api.editMessageText.mock.calls.length;
        Object.assign(s.chats.find((c) => c.id === "new"), { state: "FAILED", stateDetail: "посилання застаріло" });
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
        expect(texts.some((t: string) => /Вступили|Чат закритий|Не вдалося|Не вийшло/.test(t))).toBe(false);
    });

    it("gives up polling after a minute with a hint", async () => {
        const s = setup();
        await s.press("sk:add");
        await s.send("t.me/+abcdef");
        await s.press("sk:addc:Sambir");
        await vi.waitFor(() => expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("Ще вступаємо"));
        expect(s.deps.sleep).toHaveBeenCalledTimes(20);
    });

    it("delete asks once then requests leave", async () => {
        const s = setup();
        const ask = await s.press("sk:del:c1");
        expect(ask.last()[2]).toContain("Видалити чат");
        expect(ask.last()[2]).toContain("Читач вийде з нього");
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
        expect(r.last()[2]).toContain("Самбір");
    });

    it("non-member is refused", async () => {
        const s = setup({ member: false });
        const r = await s.press("sk:ct:Khmelnytskyi");
        expect(s.repo.setCityActive).not.toHaveBeenCalled();
        expect(r.ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Налаштування доступні учасникам групи Talent Radar", show_alert: true });
        const m = await s.send("/radar");
        expect(m.ctx.reply).toHaveBeenCalledWith("Налаштування доступні учасникам групи Talent Radar");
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
        expect(p.ctx.reply.mock.calls[0]![0]).toContain("Пошук людей");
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
        expect(a.ctx.reply.mock.calls[0]![0]).toContain("Пошук людей");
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
        expect(s.api.editMessageText.mock.calls.at(-1)![2]).toContain("не схоже на посилання на чат");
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
