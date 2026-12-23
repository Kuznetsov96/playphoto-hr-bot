import { describe, expect, it } from "vitest";
import { matchMarkers, normalizeMarker } from "../markers.js";
import type { AdMarkers } from "../contract.js";

const markers: AdMarkers = {
    platforms: [
        { code: "borsch", marker: "Борщагівка" },
        // Прежня мітка тієї самої площадки: код повторюється.
        { code: "borsch", marker: "Борщага" },
        { code: "obolon", marker: "Оболонь" },
        { code: "maryin", marker: "Мар’їне" },
    ],
    variants: [
        { code: "varA", marker: "вакансії фотографа" },
        { code: "varB", marker: "роботи фотографом" },
    ],
};

// Набір прикладів вебаппа: apps/api/src/recruiting/ad-sources/ad-links.spec.ts. Правило одне на два репозиторії.
describe("normalizeMarker (приклади вебаппа)", () => {
    it("normalizes case, quotes, punctuation and spaces", () => {
        expect(normalizeMarker("  Група «БОРЩАГІВКА»  ")).toBe("група борщагівка");
        expect(normalizeMarker("Зелёный,   двор!")).toBe("зеленый двор");
    });

    it("keeps one apostrophe form inside a word and drops quoting ones", () => {
        expect(normalizeMarker("Мар’їне")).toBe(normalizeMarker("Марʼїне"));
        expect(normalizeMarker("Мар'їне")).toBe("мар'їне");
        expect(normalizeMarker("'Оболонь'")).toBe("оболонь");
    });

    it("composes letters", () => {
        expect(normalizeMarker("и\u0306")).toBe("й");
    });
});

describe("matchMarkers", () => {
    it.each([
        ["незмінений текст посилання", "Вітаю! Пишу щодо вакансії фотографа з групи «Борщагівка»", "borsch", ["varA"]],
        ["змінену фразу", "я з групи борщагівка, ще актуально?", "borsch", []],
        ["прежню мітку", "Я з «Борщага»", "borsch", []],
        ["прежню й нинішню мітку однієї площадки", "Борщагівка (Борщага)", "borsch", []],
        ["лапки й апостроф іншого виду", "пишу з \"МАР`ЇНЕ\"", "maryin", []],
        ["обидва варіанти", "вакансії фотографа, роботи фотографом, Оболонь", "obolon", ["varA", "varB"]],
        ["лише варіант", "Щодо вакансії фотографа", null, ["varA"]],
        ["привітання", "Добрий день", null, []],
        ["порожній текст", "", null, []],
    ])("розпізнає %s", (_name, text, platformCode, variantCodes) => {
        expect(matchMarkers(text, markers)).toEqual({ platformCode, variantCodes });
    });

    it.each(["з Борщагівка і Оболонь", "Оболонь, Борщагівка", "Борщага чи Оболонь"])(
        "дві різні площадки — джерело невідоме: %s",
        (text) => expect(matchMarkers(text, markers).platformCode).toBeNull(),
    );

    it("одна мітка у двох площадок — джерело невідоме", () => {
        const shared = { platforms: [{ code: "one", marker: "Двір" }, { code: "two", marker: "двір" }], variants: [] };
        expect(matchMarkers("я з групи Двір", shared).platformCode).toBeNull();
    });

    it.each(["Оболонька", "Приоболонь", "Оболонь2", "Мар'їнець"])("мітка всередині чужого слова не рахується: %s", (text) => {
        expect(matchMarkers(`я з ${text}`, markers).platformCode).toBeNull();
    });

    it("порожня після нормалізації мітка не збігається з усім підряд", () => {
        expect(matchMarkers("Добрий день", { platforms: [{ code: "x", marker: "«»" }], variants: [{ code: "y", marker: "" }] }))
            .toEqual({ platformCode: null, variantCodes: [] });
    });

    it("код варіанта не повторюється", () => {
        const twice = { platforms: [], variants: [{ code: "v", marker: "фото" }, { code: "v", marker: "робота" }] };
        expect(matchMarkers("фото робота", twice).variantCodes).toEqual(["v"]);
    });
});
