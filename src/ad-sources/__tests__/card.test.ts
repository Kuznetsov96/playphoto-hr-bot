import { describe, expect, it } from "vitest";
import { ADMIN_TEXTS } from "../../constants/admin-texts.js";
import { isKnownCallback } from "../../utils/stale-callback.js";
import { maskAdCard } from "../../core/log-sanitizer.js";
import { decisionData, parsePress, platformData, renderAdCard, renderReminder } from "../card.js";
import { labels } from "./helpers/fake-telegram.js";
import { CHOICES, ENQUIRY, makeCard } from "./helpers/fake-webapp.js";

const unknown = { platformName: null, variantLetter: null, platformChoices: CHOICES };
const DECISIONS = [["Suitable", "Not suitable"], ["Not a candidate"]];

describe("карточка HR", () => {
    it("текст и кнопки точно по спеке", () => {
        const { text, keyboard } = renderAdCard(makeCard(), "111");
        expect(text).toBe("New enquiry: Оля, @olya\nБорщагівка · variant A · 23.12");
        expect(labels(keyboard.inline_keyboard)).toEqual(DECISIONS);
    });

    it("вариант неизвестен — его просто нет", () => {
        expect(renderAdCard(makeCard({ variantLetter: null })).text).toBe("New enquiry: Оля, @olya\nБорщагівка · 23.12");
    });

    it("источник неизвестен: сверху площадки по две и Other со ссылкой на Enquiries", () => {
        const { text, keyboard } = renderAdCard(makeCard(unknown));
        expect(text).toBe("New enquiry: Оля, @olya\nUnknown source · 23.12");
        expect(labels(keyboard.inline_keyboard)).toEqual([["Борщагівка", "Позняки"], ["OLX"], ["Other"], ...DECISIONS]);
        expect(keyboard.inline_keyboard[2]![0]).toEqual({
            text: "Other", url: "https://webapp.playphoto.com.ua/owner/recruiting/ad-sources/enquiries?filter=UNKNOWN",
        });
    });

    it.each([
        ["SUITABLE", [["✓ Suitable", "Not suitable"], ["Not a candidate"]]],
        ["NOT_SUITABLE", [["Suitable", "✓ Not suitable"], ["Not a candidate"]]],
    ] as const)("решение %s отмечено, остальные кнопки на месте", (decision, expected) => {
        expect(labels(renderAdCard(makeCard({ decision })).keyboard.inline_keyboard)).toEqual(expected);
    });

    it("не кандидат: имени уже нет, площадку не спрашиваем", () => {
        const { text, keyboard } = renderAdCard(makeCard({ ...unknown, platformChoices: [], name: null, username: null, decision: "NOT_CANDIDATE" }), "111");
        expect(text).toBe("New enquiry: Name erased\nUnknown source · 23.12");
        expect(labels(keyboard.inline_keyboard)).toEqual([["Suitable", "Not suitable"], ["✓ Not a candidate"]]);
    });

    it("имя, ник и площадка экранируются; в кнопке экранирования нет", () => {
        const card = makeCard({ name: "<b>Оля</b> & Ко", username: "a<i>", platformName: "A&B <x>" });
        expect(renderAdCard(card).text).toBe("New enquiry: &lt;b&gt;Оля&lt;/\u2060b&gt; &amp; Ко, @a&lt;i&gt;\nA&amp;B &lt;x&gt; · variant A · 23.12");
        const choices = [{ code: "p1", name: "A&B <x>" }];
        expect(renderAdCard(makeCard({ ...unknown, platformChoices: choices })).keyboard.inline_keyboard[0]![0]!.text).toBe("A&B <x>");
    });

    /** Невидимый знак U+2060 рвёт ссылку; на экране имя то же. */
    const visible = (text: string) => text.replace(/\u2060/gu, "");
    it.each([
        ["ссылка", "Оля t.me/evil", "Оля t.\u2060me/\u2060evil"],
        ["ссылка с протоколом", "https://evil.com", "https://\u2060evil.\u2060com"],
        ["tg://", "tg://resolve", "tg://\u2060resolve"],
        ["чужой ник", "@evil_bot", "@\u2060evil_bot"],
        ["почта", "a@evil.com", "a@\u2060evil.\u2060com"],
        ["хештег и команда", "#job /start", "#\u2060job /\u2060start"],
        ["знак, который Telegram считает частью адреса", "evil.\u200Ccom", "evil.\u2060\u200Ccom"],
    ])("имя: %s сама собой не появляется ни в карточке, ни в напоминании", (_name, name, shown) => {
        const card = makeCard({ name });
        expect(renderAdCard(card).text.split("\n")[0]).toBe(`New enquiry: ${shown}, @olya`);
        expect(renderReminder([card], false, new Map()).text).toContain(`1. ${shown}, @olya`);
        expect(renderAdCard(makeCard({ name, username: null }), "111").text).toContain(`<a href="tg://user?id=111">${shown}</a>`);
        expect(visible(shown)).toBe(name);
    });

    it.each(["Оля Маячок", "Анна-Марія", "Дар'я", "Дарʼя", "Dr. Olia", "Оля...", "👩‍🎤 Оля ❤️", "Оля 💛💙", "O'Neil & Co"])("обычное имя %s не меняется", (name) => {
        expect(renderAdCard(makeCard({ name })).text.split("\n")[0]).toBe(`New enquiry: ${name.replace("&", "&amp;")}, @olya`);
    });

    it("имя с точками выглядит так же", () => {
        expect(visible(renderAdCard(makeCard({ name: "О.К. Коваль" })).text)).toContain("New enquiry: О.К. Коваль, @olya");
    });

    it("имени и ника нет, но Telegram ID известен: «No name» ведёт в чат; у «не кандидата» ссылки нет", () => {
        const nameless = { name: null, username: null };
        expect(renderAdCard(makeCard({ ...nameless, decision: "SUITABLE" }), "111").text).toBe(
            "New enquiry: <a href=\"tg://user?id=111\">No name</a>\nБорщагівка · variant A · 23.12");
        expect(renderReminder([makeCard({ ...nameless, publicId: "b" })], false, new Map([["b", "222"]])).text).toContain("1. <a href=\"tg://user?id=222\">No name</a> · ");
        expect(renderAdCard(makeCard({ ...nameless, decision: "NOT_CANDIDATE" }), "111").text).not.toContain("tg:");
        const withName = renderAdCard(makeCard({ decision: "NOT_CANDIDATE" }), "111").text;
        expect(withName).toBe("New enquiry: Name erased\nБорщагівка · variant A · 23.12");
    });

    it("дата экранируется, даже если пришла странной", () => {
        expect(renderAdCard(makeCard({ date: "2026-<b>-&" })).text).not.toContain("<b>");
    });

    it("очень длинное имя обрезано целиком по знакам, перенос строки и смена направления убраны", () => {
        const text = renderAdCard(makeCard({ name: "&".repeat(200) })).text.split("\n")[0]!;
        expect(text).toBe(`New enquiry: ${"&amp;".repeat(63)}…, @olya`);
        expect(renderAdCard(makeCard({ name: "👩".repeat(100) })).text).toContain(`${"👩".repeat(63)}…`);
        expect(renderAdCard(makeCard({ name: "Оля\n\u202EНеправда" })).text.split("\n")[0]).toBe("New enquiry: Оля Неправда, @olya");
    });

    it("без ника: имя ведёт в чат, а рядом — как найти, если ссылка не открылась", () => {
        const card = makeCard({ username: null, name: "<Оля>" });
        expect(renderAdCard(card, "111").text).toBe(
            "New enquiry: <a href=\"tg://user?id=111\">&lt;Оля&gt;</a>\nБорщагівка · variant A · 23.12\nNo username. Find the chat by name.");
        expect(renderAdCard(card).text).not.toContain("tg://");
        expect(renderAdCard(makeCard({ name: null, username: null })).text).toContain("New enquiry: No name\n");
        expect(renderAdCard(makeCard({ name: null })).text).toContain("New enquiry: @olya\n");
    });
});

describe("кнопки", () => {
    it("самые длинные id и код помещаются в 64 байта и читаются обратно", () => {
        const longest = platformData("ABCDEFGH12345678", ENQUIRY);
        expect(Buffer.byteLength(longest)).toBeLessThanOrEqual(64);
        expect(parsePress(longest)).toEqual({ publicId: ENQUIRY, platformCode: "ABCDEFGH12345678" });
        expect(Buffer.byteLength(decisionData("x", ENQUIRY))).toBeLessThanOrEqual(64);
        expect(["s", "n", "x"].map((code) => parsePress(decisionData(code, ENQUIRY)))).toEqual(
            ["SUITABLE", "NOT_SUITABLE", "NOT_CANDIDATE"].map((decision) => ({ publicId: ENQUIRY, decision })));
    });

    it("чужое и испорченное не читается; известным префиксам бота ad: не принадлежит", () => {
        for (const data of ["ad:d:z:" + ENQUIRY, "ad:d:s:1", "ad:q:s:" + ENQUIRY, "admin:1", `ad:p::${ENQUIRY}`]) expect(parsePress(data)).toBeNull();
        expect(isKnownCallback(decisionData("s", ENQUIRY))).toBe(false);
    });
});

describe("напоминание", () => {
    it("список пронумерован, имена экранированы, без ника — ссылка", () => {
        const people = [makeCard({ name: "<Оля>" }), makeCard({ publicId: "b", username: null, ...unknown, name: "Іра", date: "2026-12-20" })];
        expect(renderReminder(people, false, new Map([["b", "222"]])).text).toBe(
            "No decision for 3 days: 2 people\n\n1. &lt;Оля&gt;, @olya · Борщагівка · 23.12\n2. <a href=\"tg://user?id=222\">Іра</a> · Unknown source · 20.12");
        const more = renderReminder([makeCard()], true, new Map());
        expect(more.heading).toBe("No decision for 3 days: 1 person");
        expect(more.text.endsWith("\n\nThe rest will come tomorrow.")).toBe(true);
    });

    it("двадцать самых длинных строк помещаются в одно сообщение", () => {
        const long = makeCard({ name: "a.".repeat(100), username: "u".repeat(32), platformName: "п".repeat(300) });
        expect(renderReminder(Array(20).fill(long), true, new Map()).text.length).toBeLessThan(4096);
    });
});

it("в журнал чатов уходит только заголовок карточки и напоминания", () => {
    expect(maskAdCard(renderAdCard(makeCard()).text)).toBe("New enquiry: •••");
    expect(maskAdCard(renderReminder([makeCard()], false, new Map()).text)).toBe("No decision for 3 days: •••");
    expect(maskAdCard("Оля, привіт")).toBe("Оля, привіт");
    expect(maskAdCard(null)).toBeNull();
});

it("ответы на нажатие помещаются в 200 знаков", () => {
    for (const [key, text] of Object.entries(ADMIN_TEXTS)) if (key.startsWith("ad-card-ans-")) expect((text as string).length).toBeLessThanOrEqual(200);
});
