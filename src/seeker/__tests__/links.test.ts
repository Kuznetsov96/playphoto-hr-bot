import { describe, expect, it } from "vitest";
import { messageUrl, parseChatLink, profileUrl } from "../links.js";

describe("parseChatLink", () => {
    it.each(["t.me/rabota_khm", "https://t.me/rabota_khm", "@rabota_khm", "t.me/rabota_khm/123", " https://t.me/rabota_khm/ "])("публічний: %s", (s) => {
        expect(parseChatLink(s)).toEqual({ kind: "public", username: "rabota_khm" });
    });

    it.each([
        ["t.me/+AbC123", "AbC123"],
        ["https://t.me/joinchat/AbC123", "AbC123"],
        ["t.me/joinchat/AbC123", "AbC123"],
    ])("запрошення: %s", (s, hash) => {
        expect(parseChatLink(s)).toEqual({ kind: "invite", hash });
    });

    it("бот — не чат", () => {
        expect(parseChatLink("t.me/some_bot")).toEqual({ kind: "invalid", reasonUk: "це бот, а не чат" });
    });

    it("чат із «bot» у назві — не бот", () => {
        expect(parseChatLink("t.me/kh_robot")).toEqual({ kind: "public", username: "kh_robot" });
    });

    it("сміття — не схоже на посилання", () => {
        expect(parseChatLink("hello")).toEqual({ kind: "invalid", reasonUk: "не схоже на посилання на чат" });
        expect(parseChatLink("")).toMatchObject({ kind: "invalid" });
    });
});

describe("messageUrl / profileUrl", () => {
    it("з ніком чату", () => {
        expect(messageUrl("rabota_khm", -1001234567890n, 5)).toBe("https://t.me/rabota_khm/5");
    });
    it("приватний чат — t.me/c", () => {
        expect(messageUrl(null, -1001234567890n, 5)).toBe("https://t.me/c/1234567890/5");
    });
    it("профіль", () => {
        expect(profileUrl("olena_k")).toBe("https://t.me/olena_k");
        expect(profileUrl(null)).toBeNull();
    });
});
