import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Api, Context } from "grammy";
import { Menu } from "@grammyjs/menu";
import type { Update, UserFromGetMe } from "grammy/types";

/**
 * Хаб співробітника має власний fingerprint, і з ним grammY НЕ звіряє розкладку:
 * натискання старого повідомлення виконує кнопку, що тепер стоїть на тому ж
 * рядку/стовпці. Коли під «Мій графік» з'явилась «💳 Готівка і зарплата»,
 * «🔁 Шукати підміну» з повідомлень до викату відкривала б гроші. Версія
 * розкладки у відбитку робить такі повідомлення застарілими.
 *
 * Тут справжній grammY: Context, Api з перехопленням викликів і middleware меню
 * разом з його autoAnswer.
 */

const findWithStaffProfileByTelegramId = vi.fn();
const employeeMoney = vi.fn();
const showReplacementShiftPicker = vi.fn();
const showStaffSchedule = vi.fn();

vi.mock("../../config.js", async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    BUSINESS_DATA_SOURCE: "aws",
}));
vi.mock("../../core/logger.js", () => ({
    REDACT_CONFIG: { paths: [], censor: "[PROTECTED]" },
    default: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), warn: vi.fn() },
}));
vi.mock("../../repositories/user-repository.js", () => ({
    userRepository: { findWithStaffProfileByTelegramId },
}));
vi.mock("../../services/aws-business-client.js", () => ({
    awsBusinessClient: { employeeMoney },
}));
vi.mock("../../modules/staff/services/staff-today-shift.js", () => ({
    getStaffShiftToday: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../modules/staff/handlers/menu.js", () => ({
    showReplacementShiftPicker,
    showStaffSchedule,
}));

const { staffHubMenu } = await import("../staff.js");
const { STAFF_TEXTS } = await import("../../constants/staff-texts.js");

const ME = { id: 1, is_bot: true, first_name: "bot", username: "bot" } as UserFromGetMe;
type Call = { method: string; payload: Record<string, unknown> };

function makeCtx(data: string): { ctx: Context & { session: Record<string, unknown> }; calls: Call[] } {
    const calls: Call[] = [];
    const api = new Api("123:abc");
    api.config.use(async (_prev, method, payload) => {
        calls.push({ method, payload: payload as Record<string, unknown> });
        return { ok: true, result: true } as never;
    });
    const update = {
        update_id: 1,
        callback_query: {
            id: "cb1",
            chat_instance: "ci",
            from: { id: 777, is_bot: false, first_name: "Оля" },
            data,
            message: { message_id: 55, date: 0, chat: { id: 777, type: "private", first_name: "Оля" }, text: "menu" },
        },
    } as Update;
    const ctx = new Context(update, api, ME) as Context & { session: Record<string, unknown> };
    ctx.session = { step: "menu", navStack: [], messagesToDelete: [] };
    return { ctx, calls };
}

async function press(data: string) {
    const made = makeCtx(data);
    await staffHubMenu.middleware()(made.ctx as never, async () => { });
    await new Promise((r) => setImmediate(r)); // autoAnswer іде паралельно (fork)
    return made;
}

/** Дані кнопки так, як їх рендерить меню з цим відбитком і цим рядком кнопок. */
async function callbackDataOf(menu: Menu<any>, label: string): Promise<string> {
    const { ctx } = makeCtx("x");
    const rows = (await (menu as any).render(ctx)) as Array<Array<{ text: string; callback_data?: string }>>;
    const button = rows.flat().find((b) => b.text === label);
    if (!button?.callback_data) throw new Error(`no button ${label}`);
    return button.callback_data;
}

/** Розкладка й відбиток хаба до викату «Готівки і зарплати». */
function v1HubMenu() {
    return new Menu<any>("staff-main", { fingerprint: () => "staff-main:nopref:no-shift" })
        .text("🗓 Мій графік", () => { }).row()
        .text("🔁 Шукати підміну", () => { }).row()
        .text(STAFF_TEXTS["channel-btn-get-link"], () => { }).row()
        .text("🤍 Служба турботи", () => { }).row()
        .text("📋 Мої завдання", () => { });
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-05T12:00:00+02:00")); // до 23-го: без «Побажань»
    findWithStaffProfileByTelegramId.mockResolvedValue({
        id: "u1",
        staffProfile: { id: "sp1", isActive: true, awsEmployeePublicId: "emp-1" },
    });
});
afterEach(() => vi.useRealTimers());

describe("staff hub: messages rendered before the layout change", () => {
    it("«🔁 Шукати підміну» зі старого повідомлення не виконує нічого — меню перемальовується", async () => {
        const data = await callbackDataOf(v1HubMenu(), "🔁 Шукати підміну");
        expect(data.startsWith("staff-main/1/0/")).toBe(true);

        const { calls } = await press(data);

        expect(employeeMoney).not.toHaveBeenCalled();
        expect(showReplacementShiftPicker).not.toHaveBeenCalled();
        expect(calls).toContainEqual(expect.objectContaining({
            method: "answerCallbackQuery",
            payload: expect.objectContaining({ text: "Меню оновилося — натисни кнопку ще раз." }),
        }));
        expect(calls.map((c) => c.method)).toContain("editMessageReplyMarkup");
        expect(calls.map((c) => c.method)).not.toContain("editMessageText");
    });

    it("кнопка свіжого меню виконується", async () => {
        const data = await callbackDataOf(staffHubMenu, "🔁 Шукати підміну");

        await press(data);

        expect(showReplacementShiftPicker).toHaveBeenCalledTimes(1);
    });
});

describe("staff hub → «💳 Готівка і зарплата» for an inactive profile", () => {
    it("autoAnswer уже відповів, тож відмова — екраном без сум, а не плашкою", async () => {
        const data = await callbackDataOf(staffHubMenu, "💳 Готівка і зарплата");
        findWithStaffProfileByTelegramId.mockResolvedValue({
            id: "u1",
            staffProfile: { id: "sp1", isActive: false, awsEmployeePublicId: "emp-1" },
        });

        const { calls } = await press(data);

        expect(employeeMoney).not.toHaveBeenCalled();
        const edit = calls.find((c) => c.method === "editMessageText");
        expect(edit?.payload.text).toBe(STAFF_TEXTS["support-thread-inactive-alert"]);
        expect(String(edit?.payload.text)).not.toMatch(/грн|\d/u);
        const markup = edit?.payload.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
        expect(markup.inline_keyboard.flat()).toEqual([
            expect.objectContaining({ text: "🏠 Меню", callback_data: "staff_hub_nav" }),
        ]);
        expect(calls.filter((c) => c.method === "answerCallbackQuery" && c.payload.show_alert)).toHaveLength(0);
    });
});
