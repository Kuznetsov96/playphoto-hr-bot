import { describe, expect, it } from "vitest";
import type { InlineKeyboard } from "grammy";
import type { SeekerHitView } from "../repository.js";
import {
    SEEKER_UNDO_MS,
    renderChatScreen,
    renderCityPicker,
    renderCityScreen,
    renderCandidateLink,
    renderHitCard,
    renderHitCollapsed,
    renderSettingsHome,
    REMOVED_DETAIL,
    captchaCallback,
    captchaKeyboard,
    captchaScreenCallback,
    isQueueMarker,
    queuedUntil,
    radarNotices,
    type ChatRow,
    type CityRow,
} from "../views.js";

const cuid = "cmabcdefghij0123456789xyz";

function hit(over: Partial<SeekerHitView> = {}): SeekerHitView {
    return {
        id: cuid,
        chatId: "cmchat000000000000000000a",
        tgMessageId: 77,
        authorTgId: 5n,
        authorName: "Олена",
        authorUsername: "olena_k",
        text: "Шукаю роботу на вихідні, студентка, 19 років",
        city: "Khmelnytskyi",
        verdict: "SEEKER",
        authorStatus: "NEW",
        formerStaffNote: null,
        status: "NEW",
        handledBy: null,
        handledByName: null,
        handledAt: null,
        groupMessageId: null,
        repeatChatTitles: [],
        createdAt: new Date("2026-12-02T10:00:00Z"),
        purgedAt: null,
        chatTitle: "Робота Хмельницький",
        chatUsername: "rabota_khm",
        chatTgId: -1001234567890n,
        cityUk: "Khmelnytskyi",
        ...over,
    } as SeekerHitView;
}

const rows = (kb: InlineKeyboard) => kb.inline_keyboard;
const buttons = (kb: InlineKeyboard) => rows(kb).flat();
const cbs = (kb: InlineKeyboard) =>
    buttons(kb).flatMap((b) => ("callback_data" in b ? [b.callback_data] : []));
const texts = (kb: InlineKeyboard) => buttons(kb).map((b) => b.text);

describe("renderHitCard", () => {
    it("з ніком: шапка, ім'я, текст, кнопки", () => {
        const c = renderHitCard(hit());
        expect(c.text).toContain("🔎 Khmelnytskyi · «Робота Хмельницький»");
        expect(c.text).toContain("Олена (@olena_k)");
        expect(c.text).toContain("Шукаю роботу на вихідні");
        expect(texts(c.reply_markup)).toEqual(expect.arrayContaining(["Profile", "Message", "Contacted", "Not a fit"]));
        expect(cbs(c.reply_markup)).toEqual(expect.arrayContaining([`sk:c:${cuid}`, `sk:r:${cuid}`]));
        expect(cbs(c.reply_markup).some((d) => d.startsWith("sk:t:"))).toBe(false);
        const profile = buttons(c.reply_markup).find((b) => b.text === "Profile");
        expect(profile).toMatchObject({ url: "https://t.me/olena_k" });
    });

    it("без ніка: підказка і кнопка «Чат» замість «Профіль»", () => {
        const c = renderHitCard(hit({ authorUsername: null }));
        expect(c.text).toContain("no username · message them via the chat");
        expect(texts(c.reply_markup)).not.toContain("Profile");
        expect(texts(c.reply_markup)).toContain("Chat");
    });

    it("позначки автора", () => {
        expect(renderHitCard(hit({ verdict: "UNCHECKED" })).text).toContain("unchecked");
        expect(renderHitCard(hit({ authorStatus: "CANDIDATE" })).text).toContain("already a candidate");
        const f = renderHitCard(hit({ authorStatus: "FORMER_STAFF", formerStaffNote: "Worked with us · Khmelnytskyi · until March 2026" }));
        expect(f.text).toContain("Worked with us · Khmelnytskyi · until March 2026");
        expect(f.text).not.toMatch(/⚠|🚨|❗|🔴/);
    });

    it("a message older than 30 min at card time shows when it was posted (Kyiv); a fresh one does not", () => {
        const createdAt = new Date("2026-12-03T08:00:00Z"); // 10:00 Київ
        const old = renderHitCard(hit({ createdAt, postedAt: new Date("2026-12-03T06:15:00Z") }));
        expect(old.text).toContain("posted 03.12 08:15");
        const fresh = renderHitCard(hit({ createdAt, postedAt: new Date("2026-12-03T07:45:00Z") }));
        expect(fresh.text).not.toContain("posted");
        expect(renderHitCard(hit({ createdAt, postedAt: null })).text).not.toContain("posted");
        // Північ за Києвом — 00, не 24.
        expect(renderHitCard(hit({ createdAt, postedAt: new Date("2026-12-02T22:05:00Z") })).text).toContain("posted 03.12 00:05");
    });

    it("екранує HTML", () => {
        const c = renderHitCard(hit({ text: "<script>alert(1)</script>", authorName: "<b>X</b>" }));
        expect(c.text).not.toContain("<script>");
        expect(c.text).toContain("&lt;script&gt;");
        expect(c.text).not.toContain("<b>X</b>");
    });

    it("довгий текст обрізається до 4096 з «…»", () => {
        const c = renderHitCard(hit({ text: "а".repeat(5000) }));
        expect(c.text.length).toBeLessThanOrEqual(4096);
        expect(c.text.endsWith("…")).toBe(true);
    });

    it("довгий текст з амперсандами теж вміщується", () => {
        const c = renderHitCard(hit({ text: "&".repeat(5000) }));
        expect(c.text.length).toBeLessThanOrEqual(4096);
        expect(c.text).not.toMatch(/&(?!amp;)/);
    });

    it("емодзі на межі обрізки не ламається", () => {
        const base = renderHitCard(hit({ text: "" })).text.length;
        for (let pad = 0; pad < 4; pad++) {
            const text = "а".repeat(4096 - base - 3 - pad) + "😀".repeat(10);
            const c = renderHitCard(hit({ text }));
            expect(c.text.length).toBeLessThanOrEqual(4096);
            expect(c.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
        }
    });

    it("30 довгих повторів і довга назва не роздувають шапку", () => {
        const titles = Array.from({ length: 30 }, (_, i) => `${i}`.padEnd(300, "ч"));
        const c = renderHitCard(hit({ repeatChatTitles: titles, chatTitle: "Т".repeat(3000), authorName: "І".repeat(3000), text: "а".repeat(5000) }));
        expect(c.text.length).toBeLessThanOrEqual(4096);
        expect(c.text).toContain("and 27 more");
    });

    it("повтори в інших чатах", () => {
        const c = renderHitCard(hit({ repeatChatTitles: ["Підробіток Хм"] }));
        expect(c.text).toContain("Підробіток Хм");
    });
});

describe("renderHitCollapsed", () => {
    const handled = { handledByName: "Марія", handledAt: new Date("2026-12-02T12:20:00Z") };
    it("написала, час Києва", () => {
        const c = renderHitCollapsed(hit({ ...handled, status: "CONTACTED" }), true);
        expect(c.text).toBe("✓ Олена · contacted by Марія, 14:20");
        expect(cbs(c.reply_markup)).toEqual([`sk:u:${cuid}`]);
    });
    it("не підходить, без скасування", () => {
        const c = renderHitCollapsed(hit({ ...handled, status: "REJECTED" }), false);
        expect(c.text).toBe("✕ Олена · not a fit · Марія, 14:20");
        expect(buttons(c.reply_markup)).toHaveLength(0);
    });
    it("SEEKER_UNDO_MS", () => expect(SEEKER_UNDO_MS).toBe(8000));
});

const city = (over: Partial<CityRow> = {}): CityRow => ({ key: "Khmelnytskyi", active: true, chatCount: 3, ...over });
const chat = (over: Partial<ChatRow> = {}): ChatRow => ({
    id: cuid, title: "Робота Хмельницький", username: "rabota_khm", city: "Khmelnytskyi", cityUk: "Khmelnytskyi",
    active: true, state: "JOINED", stateDetail: null, ...over,
});

describe("налаштування", () => {
    it("домашній екран", () => {
        const c = renderSettingsHome([city(), city({ key: "Kyiv", active: false, chatCount: 0 })]);
        expect(c.text).toContain("Talent Radar");
        expect(texts(c.reply_markup)).toEqual(expect.arrayContaining(["Khmelnytskyi · Searching", "+ Add chat"]));
        expect(texts(c.reply_markup).some((t) => t.startsWith("Kyiv · Paused"))).toBe(true);
        expect(cbs(c.reply_markup)).toEqual(expect.arrayContaining(["sk:city:Khmelnytskyi", "sk:add"]));
    });

    it("місто без чатів: підказка", () => {
        const c = renderSettingsHome([city({ chatCount: 0 })]);
        expect(texts(c.reply_markup).join()).toContain("Add a chat");
    });

    it("екран міста: Призупинити / Відновити", () => {
        const on = renderCityScreen(city(), [chat(), chat({ id: "x", title: "Підробіток Хм", active: false })]);
        expect(on.text).toContain("Searching · 3 chats");
        expect(texts(on.reply_markup)).toContain("Pause");
        expect(texts(on.reply_markup).some((t) => t.includes("Підробіток Хм") && t.includes("paused"))).toBe(true);
        expect(cbs(on.reply_markup)).toEqual(expect.arrayContaining(["sk:ct:Khmelnytskyi", "sk:home", `sk:chat:${cuid}`]));
        const off = renderCityScreen(city({ active: false }), []);
        expect(off.text).toContain("Paused");
        expect(texts(off.reply_markup)).toContain("Resume");
    });

    it("екран чату", () => {
        const c = renderChatScreen(chat(), { hits7d: 12, contacted7d: 3 });
        expect(c.text).toContain("Робота Хмельницький");
        expect(c.text).toContain("12");
        expect(cbs(c.reply_markup)).toEqual(
            expect.arrayContaining([`sk:cht:${cuid}`, `sk:mv:${cuid}`, `sk:del:${cuid}`, "sk:city:Khmelnytskyi"]),
        );
        expect(texts(renderChatScreen(chat({ active: false }), { hits7d: 0, contacted7d: 0 }).reply_markup)).toContain("Resume");
    });

    it("стани чату словами, причина екранується", () => {
        const c = renderChatScreen(chat({ state: "FAILED", stateDetail: "<x>" }), { hits7d: 0, contacted7d: 0 });
        expect(c.text).toContain("Status: Failed: &lt;x&gt;");
        expect(c.text).not.toContain("could not");
        expect(renderChatScreen(chat({ state: "FAILED", stateDetail: null }), { hits7d: 0, contacted7d: 0 }).text).toContain("Status: Failed");
    });

    it("вибір міста", () => {
        const cities = [{ key: "Khmelnytskyi", uk: "Хмельницький" }];
        expect(cbs(renderCityPicker(cities, "add").reply_markup)).toContain("sk:addc:Khmelnytskyi");
        expect(cbs(renderCityPicker(cities, { moveChatId: cuid }).reply_markup)).toContain(`sk:mvto:${cuid}:Khmelnytskyi`);
    });

    it("усі callback data ≤ 64 байт", () => {
        const long = "К".repeat(10).replace(/К/g, "k") + "abcdefghij"; // 20 символів
        const kbs = [
            renderHitCard(hit()).reply_markup,
            renderHitCollapsed(hit({ handledAt: new Date(), handledByName: "М" }), true).reply_markup,
            renderSettingsHome([city({ key: long })]).reply_markup,
            renderCityScreen(city({ key: long }), [chat({ city: long })]).reply_markup,
            renderChatScreen(chat({ city: long }), { hits7d: 1, contacted7d: 1 }).reply_markup,
            renderCityPicker([{ key: long, uk: "К" }], "add").reply_markup,
            renderCityPicker([{ key: long, uk: "К" }], { moveChatId: cuid }).reply_markup,
        ];
        for (const kb of kbs) for (const d of cbs(kb)) expect(Buffer.byteLength(d)).toBeLessThanOrEqual(64);
    });
});

describe("renderCandidateLink", () => {
    it("веде в анкету з джерелом Radar", () => {
        expect(renderCandidateLink("playphoto_hr_bot")).toBe("https://t.me/playphoto_hr_bot?start=source_radar");
    });
});

describe("queued marker in the past", () => {
    it("shows joining instead of a stale queued time", () => {
        const stale = chat({ state: "PENDING_JOIN", stateDetail: `queued:${Date.now() - 60_000}` });
        expect(renderChatScreen(stale, { hits7d: 0, contacted7d: 0 }).text).toContain("Status: joining…");
        const later = chat({ state: "PENDING_JOIN", stateDetail: `queued:${Date.now() + 3_600_000}` });
        expect(renderChatScreen(later, { hits7d: 0, contacted7d: 0 }).text).toContain("queued until ~");
        expect(JSON.stringify(renderCityScreen(city(), [stale]).reply_markup)).toContain("· joining…");
    });
});

describe("paused queue, removed chat, captcha button", () => {
    it("a pending row of a paused chat or paused city shows «· paused», not a queue time", () => {
        const pending = chat({ state: "PENDING_JOIN", stateDetail: "queued:paused" });
        expect(JSON.stringify(renderCityScreen(city({ active: false }), [pending]).reply_markup)).toContain("· paused");
        expect(JSON.stringify(renderCityScreen(city(), [chat({ state: "PENDING_JOIN", active: false })]).reply_markup)).toContain("· paused");
        expect(JSON.stringify(renderCityScreen(city(), [pending]).reply_markup)).toContain("· joining…");
        expect(renderChatScreen({ ...pending, cityActive: false }, { hits7d: 0, contacted7d: 0 }).text).toContain("Status: paused, will join after Resume");
        expect(queuedUntil("queued:paused")).toBeNull();
        expect(isQueueMarker("queued:paused")).toBe(true);
    });

    it("a removed chat shows the reason and «I passed the captcha» (callback ≤ 64 bytes)", () => {
        const removed = chat({ state: "FAILED", stateDetail: REMOVED_DETAIL });
        const c = renderChatScreen(removed, { hits7d: 0, contacted7d: 0 });
        expect(c.text).toContain("Failed: Removed from the chat (captcha or admin?)");
        expect(texts(c.reply_markup)[0]).toBe("I passed the captcha");
        expect(cbs(c.reply_markup)).toContain(`sk:capc:${cuid}`);
        expect(Buffer.byteLength(captchaCallback(cuid))).toBeLessThanOrEqual(64);
        expect(Buffer.byteLength(captchaScreenCallback(cuid))).toBeLessThanOrEqual(64);
        expect(texts(renderChatScreen(chat({ state: "FAILED", stateDetail: "the link has expired" }), { hits7d: 0, contacted7d: 0 }).reply_markup)).not.toContain("I passed the captcha");
        expect(JSON.stringify(captchaKeyboard(cuid))).toContain(`sk:cap:${cuid}`);
        expect(renderChatScreen(chat({ state: "PENDING_JOIN", stateDetail: "recheck" }), { hits7d: 0, contacted7d: 0 }).text).toContain("checking that the reader is back in the chat");
    });

    it("notice texts", () => {
        expect(radarNotices.removed("Робота · Sambir")).toBe("Removed from Робота · Sambir. Open the chat on the reader's phone, pass the captcha, then tap the button below.");
        expect(radarNotices.back("Робота · Sambir")).toBe("Back in Робота · Sambir — reading again.");
        expect(radarNotices.groupUnreachable("Forbidden")).toBe("Talent Radar can't post to the group: Forbidden. Check that the bot is still an admin.");
    });
});
