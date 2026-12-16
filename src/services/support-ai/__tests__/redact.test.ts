import { describe, expect, it } from "vitest";
import { redactForAi } from "../redact.js";

describe("redactForAi", () => {
    it("redacts a card number with spaces", () => {
        expect(redactForAi("5457 0825 4023 3231 дякую")).toBe("[картка] дякую");
    });

    it("redacts a card number with dashes and without separators", () => {
        expect(redactForAi("карта 5457-0825-4023-3231")).toBe("карта [картка]");
        expect(redactForAi("5457082540233231")).toBe("[картка]");
    });

    it("redacts a PIN after a keyword and keeps the words", () => {
        expect(redactForAi("ПІН для неї 634322")).toBe("ПІН для неї [пін]");
        expect(redactForAi("pin: 1234")).toBe("pin: [пін]");
        expect(redactForAi("код 12345678")).toBe("код [пін]");
    });

    it("redacts an IBAN", () => {
        expect(redactForAi("UA213223130000026007233566001 це мій")).toBe("[iban] це мій");
    });

    it("redacts phones", () => {
        expect(redactForAi("дзвони +380 50 123 45 67")).toBe("дзвони [телефон]");
        expect(redactForAi("0501234567")).toBe("[телефон]");
    });

    it("keeps camera settings and plain numbers", () => {
        expect(redactForAi("ISO 800, 1/160")).toBe("ISO 800, 1/160");
        expect(redactForAi("155 великих")).toBe("155 великих");
        expect(redactForAi("зміна 15:00–16:00, 19.03.2030")).toBe("зміна 15:00–16:00, 19.03.2030");
    });
});
