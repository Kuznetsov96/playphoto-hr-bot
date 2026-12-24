import { beforeEach, describe, expect, it, vi } from "vitest";
import { GrammyError } from "grammy";

vi.mock("../../config/callback-secret.js", () => ({ CALLBACK_SECRET: "test-secret" }));
const { logOutgoing, findUnique } = vi.hoisted(() => ({
    logOutgoing: vi.fn(),
    findUnique: vi.fn(),
}));
vi.mock("../../repositories/chat-log-repository.js", () => ({ chatLogRepository: { logOutgoing } }));
vi.mock("../../db/core.js", () => ({ default: { user: { findUnique } } }));

const { chatLogTransformer } = await import("../chat-logger.js");
const { STAFF_TEXTS } = await import("../../constants/staff-texts.js");

const NB = " ";
const IBAN = "UA21 3223 1300 0002 6007 2335 6600 1";
const IBAN_PLAIN = IBAN.replace(/ /g, "");

const mainText = [
    STAFF_TEXTS["money-title"],
    "",
    STAFF_TEXTS["money-hand-in"]({ amount: `1${NB}250${NB}грн` }),
    STAFF_TEXTS["money-salary-owed"]({ amount: `340${NB}грн` }),
    STAFF_TEXTS["money-hand-in-hint"],
].join("\n");
const requisitesText = STAFF_TEXTS["money-requisites"]({
    amount: `1${NB}250,50${NB}грн`,
    recipientName: "ФОП Іваненко І. І.",
    iban: IBAN,
    recipientCode: "3012345678",
    purpose: "Готівка 04.12",
});
const otherText = `<b>Інший розділ</b>\n\nПлата 2${NB}400${NB}грн за зміну`;

async function stored(): Promise<string> {
    await vi.waitFor(() => expect(logOutgoing).toHaveBeenCalled());
    return logOutgoing.mock.calls.map((call) => call.slice(1).map(String).join("|")).join("\n");
}
const send = (method: string, text: string) => ({ chat_id: 1164289764, text, parse_mode: "HTML", ...(method === "editMessageText" ? { message_id: 5 } : {}) });

beforeEach(() => {
    logOutgoing.mockReset();
    findUnique.mockReset().mockResolvedValue({ id: "u1" });
});

describe("chatLogTransformer: розділ грошей", () => {
    for (const method of ["sendMessage", "editMessageText"]) {
        it(`${method}: головний екран — суми приховані`, async () => {
            const prev = vi.fn().mockResolvedValue({ message_id: 1 });
            await chatLogTransformer(prev as never, method as never, send(method, mainText) as never);
            const text = await stored();
            expect(text).not.toMatch(/1\s250|340/u);
            expect(text).toContain("••• грн");
            expect(text).toContain("Готівка і зарплата");
        });

        it(`${method}: реквізити — IBAN, код і сума приховані, лишається хвіст IBAN`, async () => {
            const prev = vi.fn().mockResolvedValue({ message_id: 1 });
            await chatLogTransformer(prev as never, method as never, send(method, requisitesText) as never);
            const text = await stored();
            expect(text).not.toContain(IBAN_PLAIN);
            expect(text).not.toContain("3223");
            expect(text).not.toContain("3012345678");
            expect(text).not.toMatch(/250/u);
            expect(text).toContain("••• грн");
            expect(text).toMatch(/UA•• … 6001/u);
        });
    }

    it("відмова Telegram — так само маскується", async () => {
        const payload = send("sendMessage", requisitesText);
        const error = new GrammyError("Forbidden", { ok: false, error_code: 403, description: "Forbidden" }, "sendMessage", payload);
        const prev = vi.fn().mockRejectedValue(error);
        await expect(chatLogTransformer(prev as never, "sendMessage", payload as never)).rejects.toBe(error);
        const text = await stored();
        expect(text).not.toContain("3223");
        expect(text).not.toContain("3012345678");
        expect(text).toMatch(/UA•• … 6001/u);
    });

    it("текст іншого розділу з сумою не змінюється", async () => {
        const prev = vi.fn().mockResolvedValue({ message_id: 1 });
        await chatLogTransformer(prev as never, "sendMessage", send("sendMessage", otherText) as never);
        const text = await stored();
        expect(text).toContain("2 400 грн");
    });

    it("клавіатура з посиланням оплати не входить у журнал і не чіпається", async () => {
        const prev = vi.fn().mockResolvedValue({ message_id: 1 });
        const payload = { ...send("sendMessage", mainText), reply_markup: { inline_keyboard: [[{ text: "Переказати", url: "https://pay.playphoto.com.ua/l/abc123" }]] } };
        await chatLogTransformer(prev as never, "sendMessage", payload as never);
        await stored();
        expect(payload.reply_markup.inline_keyboard[0]![0]!.url).toBe("https://pay.playphoto.com.ua/l/abc123");
        expect(logOutgoing.mock.calls.join("|")).not.toContain("pay.playphoto");
    });
});

describe("chatLogTransformer: картка HR", () => {
    for (const method of ["sendMessage", "editMessageText"]) {
        it(`${method}: імені й ніка в журналі немає ні після успіху, ні після відмови`, async () => {
            const payload = send(method, "New enquiry: Оля, @olya\nБорщагівка · variant A · 23.12");
            await chatLogTransformer(vi.fn().mockResolvedValue({ message_id: 1 }) as never, method as never, payload as never);
            await expect(chatLogTransformer(vi.fn().mockRejectedValue(new Error("x")) as never, method as never, payload as never)).rejects.toThrow();
            await vi.waitFor(() => expect(logOutgoing).toHaveBeenCalledTimes(2));
            const text = await stored();
            expect(text).toContain("New enquiry: •••");
            expect(text).not.toMatch(/Оля|olya/u);
        });
    }
});
