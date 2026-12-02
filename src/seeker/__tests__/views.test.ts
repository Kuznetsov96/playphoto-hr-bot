import { describe, expect, it } from "vitest";
import type { InlineKeyboard } from "grammy";
import type { SeekerHitView } from "../repository.js";
import {
    SEEKER_UNDO_MS,
    renderChatScreen,
    renderCityPicker,
    renderCityScreen,
    renderFirstMessageText,
    renderHitCard,
    renderHitCollapsed,
    renderSettingsHome,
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
        cityUk: "Хмельницький",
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
        expect(c.text).toContain("🔎 Хмельницький · «Робота Хмельницький»");
        expect(c.text).toContain("Олена (@olena_k)");
        expect(c.text).toContain("Шукаю роботу на вихідні");
        expect(texts(c.reply_markup)).toEqual(expect.arrayContaining(["Профіль", "Повідомлення", "Написала", "Не підходить"]));
        expect(cbs(c.reply_markup)).toEqual(expect.arrayContaining([`sk:c:${cuid}`, `sk:r:${cuid}`, `sk:t:${cuid}`]));
        const profile = buttons(c.reply_markup).find((b) => b.text === "Профіль");
        expect(profile).toMatchObject({ url: "https://t.me/olena_k" });
    });

    it("без ніка: підказка і кнопка «Чат» замість «Профіль»", () => {
        const c = renderHitCard(hit({ authorUsername: null }));
        expect(c.text).toContain("без ніка — написати можна через чат");
        expect(texts(c.reply_markup)).not.toContain("Профіль");
        expect(texts(c.reply_markup)).toContain("Чат");
    });

    it("позначки автора", () => {
        expect(renderHitCard(hit({ verdict: "UNCHECKED" })).text).toContain("не перевірено");
        expect(renderHitCard(hit({ authorStatus: "CANDIDATE" })).text).toContain("вже є в анкетах");
        const f = renderHitCard(hit({ authorStatus: "FORMER_STAFF", formerStaffNote: "Працювала у нас · Хмельницький · до березня 2026" }));
        expect(f.text).toContain("Працювала у нас · Хмельницький · до березня 2026");
        expect(f.text).not.toMatch(/⚠|🚨|❗|🔴/);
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
        expect(c.text).toContain("та ще 27");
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
        expect(c.text).toBe("✓ Олена · написала Марія, 14:20");
        expect(cbs(c.reply_markup)).toEqual([`sk:u:${cuid}`]);
    });
    it("не підходить, без скасування", () => {
        const c = renderHitCollapsed(hit({ ...handled, status: "REJECTED" }), false);
        expect(c.text).toBe("✕ Олена · не підходить · Марія, 14:20");
        expect(buttons(c.reply_markup)).toHaveLength(0);
    });
    it("SEEKER_UNDO_MS", () => expect(SEEKER_UNDO_MS).toBe(8000));
});

const city = (over: Partial<CityRow> = {}): CityRow => ({ key: "Khmelnytskyi", uk: "Хмельницький", active: true, chatCount: 3, ...over });
const chat = (over: Partial<ChatRow> = {}): ChatRow => ({
    id: cuid, title: "Робота Хмельницький", username: "rabota_khm", city: "Khmelnytskyi", cityUk: "Хмельницький",
    active: true, state: "JOINED", stateDetail: null, ...over,
});

describe("налаштування", () => {
    it("домашній екран", () => {
        const c = renderSettingsHome([city(), city({ key: "Kyiv", uk: "Київ", active: false, chatCount: 0 })]);
        expect(c.text).toContain("Пошук людей");
        expect(texts(c.reply_markup)).toEqual(expect.arrayContaining(["Хмельницький · шукаємо", "+ Додати чат"]));
        expect(texts(c.reply_markup).some((t) => t.startsWith("Київ · на паузі"))).toBe(true);
        expect(cbs(c.reply_markup)).toEqual(expect.arrayContaining(["sk:city:Khmelnytskyi", "sk:add"]));
    });

    it("місто без чатів: підказка", () => {
        const c = renderSettingsHome([city({ chatCount: 0 })]);
        expect(texts(c.reply_markup).join()).toContain("додайте чат");
    });

    it("екран міста: Призупинити / Відновити", () => {
        const on = renderCityScreen(city(), [chat(), chat({ id: "x", title: "Підробіток Хм", active: false })]);
        expect(on.text).toContain("Шукаємо · 3 чати");
        expect(texts(on.reply_markup)).toContain("Призупинити");
        expect(texts(on.reply_markup).some((t) => t.includes("Підробіток Хм") && t.includes("пауза"))).toBe(true);
        expect(cbs(on.reply_markup)).toEqual(expect.arrayContaining(["sk:ct:Khmelnytskyi", "sk:home", `sk:chat:${cuid}`]));
        const off = renderCityScreen(city({ active: false }), []);
        expect(off.text).toContain("На паузі");
        expect(texts(off.reply_markup)).toContain("Відновити");
    });

    it("екран чату", () => {
        const c = renderChatScreen(chat(), { hits7d: 12, contacted7d: 3 });
        expect(c.text).toContain("Робота Хмельницький");
        expect(c.text).toContain("12");
        expect(cbs(c.reply_markup)).toEqual(
            expect.arrayContaining([`sk:cht:${cuid}`, `sk:mv:${cuid}`, `sk:del:${cuid}`, "sk:city:Khmelnytskyi"]),
        );
        expect(texts(renderChatScreen(chat({ active: false }), { hits7d: 0, contacted7d: 0 }).reply_markup)).toContain("Відновити");
    });

    it("стани чату словами, причина екранується", () => {
        const c = renderChatScreen(chat({ state: "FAILED", stateDetail: "<x>" }), { hits7d: 0, contacted7d: 0 });
        expect(c.text).toContain("Стан: Не вийшло: &lt;x&gt;");
        expect(c.text).not.toContain("не вдалося");
        expect(renderChatScreen(chat({ state: "FAILED", stateDetail: null }), { hits7d: 0, contacted7d: 0 }).text).toContain("Стан: Не вийшло");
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

describe("renderFirstMessageText", () => {
    it("містить посилання на анкету і PlayPhoto", () => {
        const t = renderFirstMessageText("playphoto_hr_bot");
        expect(t).toContain("https://t.me/playphoto_hr_bot?start=source_radar");
        expect(t).toContain("PlayPhoto");
    });
});
