import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * «Готівка і зарплата»: екран сум і екран реквізитів (Посилання на оплату, етап 3, Task 3).
 * Тексти справжні — тест перевіряє те, що побачить фотограф.
 */

const findWithStaffProfileByTelegramId = vi.fn();
const employeeMoney = vi.fn();
const renderScreen = vi.fn();

vi.mock("../../../../core/logger.js", () => ({
    REDACT_CONFIG: { paths: [], censor: "[PROTECTED]" },
    default: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), warn: vi.fn() },
}));

vi.mock("../../../../repositories/user-repository.js", () => ({
    userRepository: { findWithStaffProfileByTelegramId },
}));

vi.mock("../../../../services/aws-business-client.js", () => ({
    awsBusinessClient: { employeeMoney },
}));

vi.mock("../../../../utils/screen-manager.js", () => ({
    ScreenManager: { renderScreen },
}));

const NBSP = "\u00a0";
/** Пробіли всередині суми й перед «грн» — нерозривні. */
const money = (s: string) => s.replace(/(\d) (?=\d|грн)/g, `$1${NBSP}`);

const REQUISITES = {
    recipientName: "ФОП Коваль Олена Петрівна",
    iban: "UA213223130000026007233566001",
    recipientCode: "3012345678",
    purpose: "За друк фото",
};

function activeUser(isActive = true) {
    return {
        id: "u1",
        staffProfile: { id: "sp1", isActive, awsEmployeePublicId: "6f1c2a8e-0000-4000-8000-000000000001" },
    };
}

function makeCtx() {
    return {
        from: { id: 777 },
        chat: { id: 777 },
        session: { step: "menu" },
        callbackQuery: { data: "staff_money_open", message: { message_id: 55 } },
        answerCallbackQuery: vi.fn().mockResolvedValue(true),
        api: { editMessageText: vi.fn().mockResolvedValue(true) },
    } as any;
}

function lastRender() {
    const call = renderScreen.mock.calls.at(-1)!;
    const text = call[1] as string;
    const rows = (call[2]?.inline_keyboard ?? []) as Array<Array<{ text: string; url?: string; callback_data?: string }>>;
    return { text, buttons: rows.flat() };
}

beforeEach(() => {
    vi.clearAllMocks();
    findWithStaffProfileByTelegramId.mockResolvedValue(activeUser());
    // Екран редагується на місці — у натиснутому повідомленні.
    renderScreen.mockResolvedValue(55);
});

afterEach(() => {
    vi.useRealTimers();
});

describe("showStaffMoney", () => {
    it("одна сдача и долг: суммы, кнопка перевода, реквизиты и меню", async () => {
        employeeMoney.mockResolvedValue({
            handIn: [{ amount: "1250.00", payUrl: "https://pay.example/l/abc", requisites: REQUISITES }],
            unassigned: "0.00",
            salaryOwed: "340.00",
        });
        const { showStaffMoney } = await import("../money.js");
        const ctx = makeCtx();

        await showStaffMoney(ctx);

        expect(employeeMoney).toHaveBeenCalledWith("6f1c2a8e-0000-4000-8000-000000000001", 777n, expect.anything());
        const { text, buttons } = lastRender();
        expect(text).toContain(money("До здачі: 1 250 грн"));
        expect(text).toContain(money("Ми винні тобі: 340 грн"));
        expect(buttons).toContainEqual(expect.objectContaining({ text: money("Переказати 1 250 грн"), url: "https://pay.example/l/abc" }));
        expect(buttons).toContainEqual(expect.objectContaining({ text: "Реквізити", callback_data: "staff_money_req_0" }));
        expect(buttons).toContainEqual(expect.objectContaining({ text: "🏠 Меню", callback_data: "staff_hub_nav" }));
        expect(ctx.session.step).toBe("idle");
        expect(text).toBe(money([
            "<b>Готівка і зарплата</b>",
            "",
            "До здачі: 1 250 грн",
            "",
            "Переказуй за кнопкою — сума й призначення вже вказані. Або скопіюй реквізити.",
            "Після переказу сума зникне, щойно гроші надійдуть.",
            "",
            "Ми винні тобі: 340 грн",
        ].join("\n")));
    });

    it("две сдачи на разные счета: две url-кнопки", async () => {
        employeeMoney.mockResolvedValue({
            handIn: [
                { amount: "1250.00", payUrl: "https://pay.example/l/a", requisites: REQUISITES },
                { amount: "800.00", payUrl: "https://pay.example/l/b", requisites: { ...REQUISITES, recipientName: "ФОП Інший" } },
            ],
            unassigned: "0.00",
            salaryOwed: "0.00",
        });
        const { showStaffMoney } = await import("../money.js");

        await showStaffMoney(makeCtx());

        const { text, buttons } = lastRender();
        expect(buttons.filter((b) => b.url)).toHaveLength(2);
        expect(buttons.map((b) => b.callback_data)).toEqual(expect.arrayContaining(["staff_money_req_0", "staff_money_req_1"]));
        expect(text).not.toContain("Ми винні тобі");
    });

    it("только unassigned: без «ще», без подсказки про кнопку, с «сума зникне»", async () => {
        employeeMoney.mockResolvedValue({ handIn: [], unassigned: "600.00", salaryOwed: "0.00" });
        const { showStaffMoney } = await import("../money.js");

        await showStaffMoney(makeCtx());

        const { text, buttons } = lastRender();
        expect(text).toBe(money([
            "<b>Готівка і зарплата</b>",
            "",
            "До здачі 600 грн — реквізити уточни в керівника.",
            "",
            "Після переказу сума зникне, щойно гроші надійдуть.",
        ].join("\n")));
        expect(buttons.filter((b) => b.url)).toHaveLength(0);
        expect(buttons.map((b) => b.callback_data)).toEqual(["staff_hub_nav"]);
    });

    it("unassigned под строками сдачи: «До здачі ще …»", async () => {
        employeeMoney.mockResolvedValue({
            handIn: [{ amount: "1250.00", payUrl: "https://pay.example/l/abc", requisites: REQUISITES }],
            unassigned: "600.00",
            salaryOwed: "0.00",
        });
        const { showStaffMoney } = await import("../money.js");

        await showStaffMoney(makeCtx());

        expect(lastRender().text).toContain(money("До здачі: 1 250 грн\nДо здачі ще 600 грн — реквізити уточни в керівника."));
    });

    it("ни одной ссылки на оплату: подсказка только про реквизиты", async () => {
        employeeMoney.mockResolvedValue({
            handIn: [{ amount: "1250.00", payUrl: null, requisites: REQUISITES }],
            unassigned: "0.00",
            salaryOwed: "0.00",
        });
        const { showStaffMoney } = await import("../money.js");

        await showStaffMoney(makeCtx());

        const { text, buttons } = lastRender();
        expect(text).toContain("Скопіюй реквізити й переказуй зі своєї картки.");
        expect(text).not.toContain("за кнопкою");
        expect(text).toContain("Після переказу сума зникне, щойно гроші надійдуть.");
        expect(buttons.filter((b) => b.url)).toHaveLength(0);
    });

    it("одна из двух строк со ссылкой: подсказка про кнопку", async () => {
        employeeMoney.mockResolvedValue({
            handIn: [
                { amount: "1250.00", payUrl: null, requisites: REQUISITES },
                { amount: "800.00", payUrl: "https://pay.example/l/b", requisites: REQUISITES },
            ],
            unassigned: "0.00",
            salaryOwed: "0.00",
        });
        const { showStaffMoney } = await import("../money.js");

        await showStaffMoney(makeCtx());

        expect(lastRender().text).toContain("Переказуй за кнопкою — сума й призначення вже вказані. Або скопіюй реквізити.");
    });

    it("только долг нам: ни подсказки, ни «сума зникне»", async () => {
        employeeMoney.mockResolvedValue({ handIn: [], unassigned: "0.00", salaryOwed: "340.00" });
        const { showStaffMoney } = await import("../money.js");

        await showStaffMoney(makeCtx());

        expect(lastRender().text).toBe(money("<b>Готівка і зарплата</b>\n\nМи винні тобі: 340 грн"));
    });

    it("онлайн-доплата — отдельной строкой под долгом, с числом заказов", async () => {
        employeeMoney.mockResolvedValue({
            handIn: [],
            unassigned: "0.00",
            salaryOwed: "340.00",
            onlineTopUp: { amount: "1183.00", orders: 5 },
        });
        const { showStaffMoney } = await import("../money.js");

        await showStaffMoney(makeCtx());

        expect(lastRender().text).toBe(money(
            "<b>Готівка і зарплата</b>\n\nМи винні тобі: 340 грн\n\n" +
            "Доплата за онлайн-замовлення гостей: 1 183 грн за 5 замовлень. Додамо до найближчої виплати.",
        ));
    });

    it("только онлайн-доплата — не «ми нічого не винні»", async () => {
        employeeMoney.mockResolvedValue({
            handIn: [],
            unassigned: "0.00",
            salaryOwed: "0.00",
            onlineTopUp: { amount: "61.00", orders: 1 },
        });
        const { showStaffMoney } = await import("../money.js");

        await showStaffMoney(makeCtx());

        expect(lastRender().text).toBe(money(
            "<b>Готівка і зарплата</b>\n\n" +
            "Доплата за онлайн-замовлення гостей: 61 грн за 1 замовлення. Додамо до найближчої виплати.",
        ));
    });

    it("онлайн-доплаты нет (null или старый вебапп без поля) — экран прежний", async () => {
        employeeMoney.mockResolvedValue({ handIn: [], unassigned: "0.00", salaryOwed: "0.00", onlineTopUp: null });
        const { showStaffMoney } = await import("../money.js");
        const { STAFF_TEXTS } = await import("../../../../constants/staff-texts.js");

        await showStaffMoney(makeCtx());

        expect(lastRender().text).toContain(STAFF_TEXTS["money-all-clear"]);
    });

    it("всё нули → money-all-clear", async () => {
        employeeMoney.mockResolvedValue({ handIn: [], unassigned: "0.00", salaryOwed: "0.00" });
        const { showStaffMoney } = await import("../money.js");
        const { STAFF_TEXTS } = await import("../../../../constants/staff-texts.js");

        await showStaffMoney(makeCtx());

        expect(lastRender().text).toContain(STAFF_TEXTS["money-all-clear"]);
    });

    it("копейки показываются через запятую", async () => {
        employeeMoney.mockResolvedValue({ handIn: [], unassigned: "0.00", salaryOwed: "12345.50" });
        const { showStaffMoney } = await import("../money.js");

        await showStaffMoney(makeCtx());

        expect(lastRender().text).toContain(money("Ми винні тобі: 12 345,50 грн"));
    });

    // Кнопка меню відповідає на натискання сама (autoAnswer), тож плашка
    // show_alert після цього не з'явилась би: відмова — окремим екраном.
    it("неактивный сотрудник: экран отказа без сумм, API не вызывается", async () => {
        findWithStaffProfileByTelegramId.mockResolvedValue(activeUser(false));
        const { showStaffMoney } = await import("../money.js");
        const ctx = makeCtx();

        await showStaffMoney(ctx);

        expect(employeeMoney).not.toHaveBeenCalled();
        const { text, buttons } = lastRender();
        expect(text).toBe("Кабінет закрито. Напиши сюди — передамо в підтримку.");
        expect(buttons.map((b) => [b.text, b.callback_data])).toEqual([["🏠 Меню", "staff_hub_nav"]]);
        expect(ctx.answerCallbackQuery).not.toHaveBeenCalledWith(expect.objectContaining({ show_alert: true }));
    });

    it("403 от API: тот же экран отказа, без сумм", async () => {
        employeeMoney.mockRejectedValue(Object.assign(new Error("forbidden"), { status: 403, code: "BOT_MONEY_FORBIDDEN" }));
        const { showStaffMoney } = await import("../money.js");

        await showStaffMoney(makeCtx());

        const { text, buttons } = lastRender();
        expect(text).toBe("Кабінет закрито. Напиши сюди — передамо в підтримку.");
        expect(text).not.toMatch(/грн|\d/u);
        expect(buttons.map((b) => b.callback_data)).toEqual(["staff_hub_nav"]);
    });

    it("ошибка API → money-error с «Спробувати ще раз»", async () => {
        employeeMoney.mockRejectedValue(new Error("timeout"));
        const { showStaffMoney } = await import("../money.js");

        await showStaffMoney(makeCtx());

        const { text, buttons } = lastRender();
        expect(text).toBe("<b>Готівка і зарплата</b>\n\nНе вдалося завантажити суми. Спробуй ще раз за хвилину.");
        expect(buttons.map((b) => [b.text, b.callback_data])).toEqual([
            ["Спробувати ще раз", "staff_money_back"],
            ["🏠 Меню", "staff_hub_nav"],
        ]);
    });

    it("«Спробувати ще раз» (staff_money_back) перечитывает и рисует экран сумм", async () => {
        employeeMoney.mockResolvedValue({ handIn: [], unassigned: "0.00", salaryOwed: "340.00" });
        const { staffMoneyHandlers } = await import("../money.js");
        const ctx = { ...makeCtx(), callbackQuery: { data: "staff_money_back", message: { message_id: 55 } }, update: {} } as any;
        ctx.update = { update_id: 1, callback_query: ctx.callbackQuery };
        ctx.has = () => true;

        await (staffMoneyHandlers.middleware() as any)(ctx, async () => { });

        expect(employeeMoney).toHaveBeenCalledTimes(1);
        expect(lastRender().text).toContain(money("Ми винні тобі: 340 грн"));
    });

    it("неверная сумма от API (ошибка разбора) → экран ошибки", async () => {
        employeeMoney.mockRejectedValue(Object.assign(new Error("Invalid string: must match pattern"), { name: "ZodError" }));
        const { showStaffMoney } = await import("../money.js");

        await showStaffMoney(makeCtx());

        expect(lastRender().text).toContain("Не вдалося завантажити суми.");
    });

    it("профиль без awsEmployeePublicId: «Розділ поки недоступний», без повтора", async () => {
        findWithStaffProfileByTelegramId.mockResolvedValue({
            id: "u1",
            staffProfile: { id: "sp1", isActive: true, awsEmployeePublicId: null },
        });
        const { showStaffMoney } = await import("../money.js");

        await showStaffMoney(makeCtx());

        expect(employeeMoney).not.toHaveBeenCalled();
        const { text, buttons } = lastRender();
        expect(text).toBe("<b>Готівка і зарплата</b>\n\nРозділ поки недоступний — звернись до керівника.");
        expect(buttons.map((b) => b.callback_data)).toEqual(["staff_hub_nav"]);
    });
});

describe("showStaffMoneyRequisites", () => {
    beforeEach(() => {
        employeeMoney.mockResolvedValue({
            handIn: [{ amount: "1250.00", payUrl: "https://pay.example/l/abc", requisites: REQUISITES }],
            unassigned: "0.00",
            salaryOwed: "340.00",
        });
    });

    it("IBAN группами по 4, каждое поле в своём <code>, назначение как есть", async () => {
        const { showStaffMoneyRequisites, clearStaffMoneyRevert } = await import("../money.js");

        await showStaffMoneyRequisites(makeCtx(), 0);
        clearStaffMoneyRevert(777);

        const { text, buttons } = lastRender();
        expect(text).toContain("<code>UA21 3223 1300 0002 6007 2335 6600 1</code>");
        expect(text).toContain("<code>ФОП Коваль Олена Петрівна</code>");
        expect(text).toContain("<code>3012345678</code>");
        expect(text).toContain("<code>За друк фото</code>");
        expect(text).toContain(money("1 250 грн"));
        expect(buttons.map((b) => b.callback_data)).toEqual(["staff_money_back", "staff_hub_nav"]);
    });

    it("неизвестный индекс → экран сумм", async () => {
        const { showStaffMoneyRequisites } = await import("../money.js");

        await showStaffMoneyRequisites(makeCtx(), 5);

        expect(lastRender().text).toContain(money("До здачі: 1 250 грн"));
        expect(lastRender().text).not.toContain("<code>");
    });

    it("через 3 минуты сообщение возвращается к экрану сумм без реквизитов", async () => {
        vi.useFakeTimers();
        const { showStaffMoneyRequisites } = await import("../money.js");
        const ctx = makeCtx();

        await showStaffMoneyRequisites(ctx, 0);
        await vi.advanceTimersByTimeAsync(179_000);
        expect(ctx.api.editMessageText).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_000);

        expect(ctx.api.editMessageText).toHaveBeenCalledTimes(1);
        const [chatId, messageId, text, options] = ctx.api.editMessageText.mock.calls[0];
        expect([chatId, messageId]).toEqual([777, 55]);
        expect(text).toContain(money("До здачі: 1 250 грн"));
        expect(text).not.toContain("UA21");
        expect(text).not.toContain("<code>");
        expect(options.parse_mode).toBe("HTML");
        expect(employeeMoney).toHaveBeenCalledTimes(1);
    });

    it("экран ушёл новым сообщением — возврат правит именно его", async () => {
        vi.useFakeTimers();
        renderScreen.mockResolvedValue(91);
        const { showStaffMoneyRequisites } = await import("../money.js");
        const ctx = makeCtx();

        await showStaffMoneyRequisites(ctx, 0);
        await vi.advanceTimersByTimeAsync(180_000);

        expect(ctx.api.editMessageText).toHaveBeenCalledTimes(1);
        expect(ctx.api.editMessageText.mock.calls[0].slice(0, 2)).toEqual([777, 91]);
    });

    it("неизвестно, где экран — таймер не взводится", async () => {
        vi.useFakeTimers();
        renderScreen.mockResolvedValue(undefined);
        const { showStaffMoneyRequisites } = await import("../money.js");
        const ctx = makeCtx();

        await showStaffMoneyRequisites(ctx, 0);
        await vi.advanceTimersByTimeAsync(200_000);

        expect(ctx.api.editMessageText).not.toHaveBeenCalled();
    });

    it("другое нажатие раздела сбрасывает возврат", async () => {
        vi.useFakeTimers();
        const { showStaffMoneyRequisites, showStaffMoney } = await import("../money.js");
        const ctx = makeCtx();

        await showStaffMoneyRequisites(ctx, 0);
        await showStaffMoney(makeCtx());
        await vi.advanceTimersByTimeAsync(200_000);

        expect(ctx.api.editMessageText).not.toHaveBeenCalled();
    });

    it("неактивный сотрудник не видит реквизиты", async () => {
        findWithStaffProfileByTelegramId.mockResolvedValue(activeUser(false));
        const { showStaffMoneyRequisites } = await import("../money.js");
        const ctx = makeCtx();

        await showStaffMoneyRequisites(ctx, 0);

        expect(employeeMoney).not.toHaveBeenCalled();
        expect(lastRender().text).not.toContain("<code>");
        expect(lastRender().text).toBe("Кабінет закрито. Напиши сюди — передамо в підтримку.");
    });

    it("обработчика staff_money_open больше нет", async () => {
        const { readFileSync } = await import("node:fs");
        const source = readFileSync(new URL("../money.ts", import.meta.url), "utf8");
        expect(source).not.toContain("staff_money_open");
    });
});
