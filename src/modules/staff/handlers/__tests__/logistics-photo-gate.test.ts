import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Кнопка «Сфотографувати вміст» питає Нову Пошту, перш ніж відкрити фото.
 *
 * Прод 02.12.2026, Fly Kids (Рівне), ТТН 20400565842203: посилку взяли о 12:18,
 * доручення не оформили, о 14:50 бот нагадав про фото, о 16:32 фото пішло
 * підтримці, а з поштомату коробку забрали лише 05.12.
 */

process.env.APP_ENCRYPTION_KEY ??= "test-key-test-key-test-key-test-key-0001";

const userFindUnique = vi.fn();
const parcelFindUnique = vi.fn();
const parcelUpdateMany = vi.fn();
const parcelUpdate = vi.fn();
const fetchNpPickupFact = vi.fn();

vi.mock("../../../../db/core.js", () => ({
    default: {
        user: { findUnique: (...a: unknown[]) => userFindUnique(...a) },
        parcel: {
            findUnique: (...a: unknown[]) => parcelFindUnique(...a),
            updateMany: (...a: unknown[]) => parcelUpdateMany(...a),
            update: (...a: unknown[]) => parcelUpdate(...a),
        },
    },
}));
vi.mock("../../../../services/parcel-np-check.js", () => ({ fetchNpPickupFact: (...a: unknown[]) => fetchNpPickupFact(...a) }));
vi.mock("../../../../config.js", () => ({ TEAM_CHATS: { SUPPORT: 999, LOGISTICS: 7 } }));
vi.mock("../../../../core/logger.js", () => ({ default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../../core/audit-logger.js", () => ({ audit: vi.fn() }));
vi.mock("../../../../core/log-events.js", () => ({ logBusinessEvent: vi.fn() }));
const nudgeManualProxyFromStaff = vi.fn();
vi.mock("../../../../services/logistics-service.js", () => ({
    logisticsService: { nudgeManualProxyFromStaff: (...a: unknown[]) => nudgeManualProxyFromStaff(...a) },
}));

const { buildSignedCallback } = await import("../../../../utils/signed-callback.js");
const { staffLogisticsHandlers } = await import("../logistics.js");

const PARCEL_ID = "cmx3kcmsjatins80k5wwejfff";
const TTN = "20400565842203";
const STAFF_ID = "cmlqcnp2g0031la5f490wxx3z";
const LOCKER = 'Поштомат "Нова Пошта" №55207: вул. Київська, 77а';

function parcel(overrides: Record<string, unknown> = {}) {
    return {
        id: PARCEL_ID,
        ttn: TTN,
        status: "PICKUP_IN_PROGRESS",
        responsibleStaffId: STAFF_ID,
        npTrusteeError: "MANUAL_PROXY_REQUESTED",
        deliveryType: "Warehouse",
        npAddress: `м. Рівне, ${LOCKER}`,
        contentPhotoIds: [],
        location: { name: "Fly Kids", city: "Rivne" },
        responsibleStaff: { id: STAFF_ID, fullName: "Лобач Юлія Олегівна" },
        ...overrides,
    };
}

function callbackCtx(data: string, session: Record<string, unknown> = {}) {
    const replies: Array<{ text: string; markup: any }> = [];
    const callbackQuery = { id: "cq-1", data, from: { id: 501 }, chat_instance: "1", message: { message_id: 40, text: "old", chat: { id: 501, type: "private" } } };
    const ctx = {
        chat: { id: 501, type: "private" },
        from: { id: 501 },
        // Фільтр grammy читає оновлення, обробники — ctx.callbackQuery: обидва одне й те саме.
        update: { update_id: 1, callback_query: callbackQuery },
        session: { step: "idle", ...session },
        callbackQuery,
        answerCallbackQuery: vi.fn().mockResolvedValue(true),
        editMessageText: vi.fn().mockImplementation((text: string, options: any) => {
            replies.push({ text, markup: options?.reply_markup });
            return Promise.resolve(true);
        }),
        editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
        reply: vi.fn().mockImplementation((text: string, options: any) => {
            replies.push({ text, markup: options?.reply_markup });
            return Promise.resolve({ message_id: 41 });
        }),
        api: { editMessageReplyMarkup: vi.fn().mockResolvedValue(true) },
    } as any;
    return { ctx, replies };
}

async function tap(data: string, session: Record<string, unknown> = {}) {
    const { ctx, replies } = callbackCtx(data, session);
    await staffLogisticsHandlers.middleware()(ctx, async () => { });
    return { ctx, replies };
}

const buttons = (markup: any): string[] => (markup?.inline_keyboard ?? []).flat().map((b: any) => b.text);

beforeEach(() => {
    vi.clearAllMocks();
    userFindUnique.mockResolvedValue({ id: "user-1", telegramId: 501n, staffProfile: { id: STAFF_ID } });
    parcelFindUnique.mockResolvedValue(parcel());
    parcelUpdateMany.mockResolvedValue({ count: 1 });
});

describe("photo button on a parcel that was only taken on", () => {
    it("the Rivne case: Nova Poshta says locker — no photo step, the reason and a choice instead", async () => {
        fetchNpPickupFact.mockResolvedValue({ kind: "NOT_PICKED_UP", where: "AT_POINT", place: LOCKER });

        const { ctx, replies } = await tap(buildSignedCallback("pph", PARCEL_ID));

        expect(fetchNpPickupFact).toHaveBeenCalledWith(TTN);
        expect(ctx.session.parcelPhotoDraft).toBeUndefined();
        expect(ctx.session.step).toBe("idle");
        expect(replies).toHaveLength(1);
        expect(replies[0]!.text).toContain("Нова Пошта ще не видала посилку");
        expect(replies[0]!.text).toContain("№55207");
        expect(replies[0]!.text).toContain("Доручення ще оформлює підтримка");
        expect(buttons(replies[0]!.markup)).toEqual(["✅ Посилка вже в мене", "Ще не забрала", "Доручення досі немає"]);
        expect(parcelUpdateMany).not.toHaveBeenCalled();
    });

    it("Nova Poshta already shows the pick-up — the parcel becomes DELIVERED and the photo step opens", async () => {
        fetchNpPickupFact.mockResolvedValue({ kind: "PICKED_UP", at: "05.12.2026 14:21:06" });

        const { ctx, replies } = await tap(buildSignedCallback("pph", PARCEL_ID));

        expect(parcelUpdateMany).toHaveBeenCalledWith({
            where: { id: PARCEL_ID, status: "PICKUP_IN_PROGRESS" },
            data: expect.objectContaining({ status: "DELIVERED", deliveredAt: expect.any(Date) }),
        });
        expect(ctx.session.parcelPhotoDraft).toMatchObject({ parcelId: PARCEL_ID, fileIds: [] });
        expect(ctx.session.parcelPhotoDraft.pickupSelfConfirmed).toBeUndefined();
        expect(ctx.session.step).toBe(`awaiting_parcel_photo_${PARCEL_ID}`);
        // Яка саме посилка: у Рівному фото кур’єрської пішло до поштоматної.
        expect(replies.at(-1)!.text).toContain(`Посилка <code>${TTN}</code> · поштомат №55207`);
        expect(replies.at(-1)!.text).toContain("саме цієї посилки");
    });

    it("Nova Poshta unreachable — the photographer is asked, not stuck", async () => {
        fetchNpPickupFact.mockResolvedValue({ kind: "UNKNOWN" });

        const { ctx, replies } = await tap(buildSignedCallback("pph", PARCEL_ID));

        expect(ctx.session.parcelPhotoDraft).toBeUndefined();
        expect(replies[0]!.text).toContain("Не вдалося перевірити посилку");
        expect(buttons(replies[0]!.markup)).toContain("✅ Посилка вже в мене");
    });
});

describe("the photographer's answer", () => {
    it("«Посилка вже в мене» opens the photo step and marks it for support", async () => {
        const { ctx } = await tap(buildSignedCallback("ppy", PARCEL_ID));

        expect(ctx.editMessageReplyMarkup).toHaveBeenCalled();
        expect(ctx.session.parcelPhotoDraft).toMatchObject({ parcelId: PARCEL_ID, pickupSelfConfirmed: true });
    });

    it("«Ще не забрала» leaves one button for later and opens nothing", async () => {
        const { ctx, replies } = await tap(buildSignedCallback("ppn", PARCEL_ID));

        expect(ctx.session.parcelPhotoDraft).toBeUndefined();
        expect(replies[0]!.text).toContain("Коли забереш посилку");
        expect(buttons(replies[0]!.markup)).toEqual(["📸 Сфотографувати вміст"]);
    });

    it("someone else's parcel stays closed to her", async () => {
        parcelFindUnique.mockResolvedValue(parcel({ responsibleStaffId: "other-staff" }));

        const { ctx } = await tap(buildSignedCallback("ppy", PARCEL_ID));

        expect(ctx.session.parcelPhotoDraft).toBeUndefined();
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith("Ця посилка закріплена за іншою фотографинею.");
    });
});

describe("photo button in other states", () => {
    it("on site already — opens straight away without asking Nova Poshta", async () => {
        parcelFindUnique.mockResolvedValue(parcel({ status: "DELIVERED" }));

        const { ctx } = await tap(buildSignedCallback("pph", PARCEL_ID));

        expect(fetchNpPickupFact).not.toHaveBeenCalled();
        expect(ctx.session.parcelPhotoDraft).toMatchObject({ parcelId: PARCEL_ID });
    });

    it("an old reminder after the hand-off to the next shift does not open the photo step", async () => {
        parcelFindUnique.mockResolvedValue(parcel({ status: "ARRIVED", responsibleStaffId: null }));

        const { ctx, replies } = await tap(buildSignedCallback("pph", PARCEL_ID));

        expect(ctx.session.parcelPhotoDraft).toBeUndefined();
        expect(replies[0]!.text).toContain("Посилку ще не закріплено за тобою");
    });

    it("a confirmed parcel says so and opens nothing", async () => {
        parcelFindUnique.mockResolvedValue(parcel({ status: "COMPLETED" }));

        const { ctx, replies } = await tap(buildSignedCallback("pph", PARCEL_ID));

        expect(ctx.session.parcelPhotoDraft).toBeUndefined();
        expect(replies[0]!.text).toContain("Посилка вже неактуальна");
    });
});

describe("«Доручення досі немає»", () => {
    it("reaches support and tells her so", async () => {
        nudgeManualProxyFromStaff.mockResolvedValue({ decision: "NUDGE", nudgedAt: new Date() });

        const { replies } = await tap(buildSignedCallback("ppw", PARCEL_ID));

        expect(nudgeManualProxyFromStaff).toHaveBeenCalledWith(PARCEL_ID);
        expect(replies[0]!.text).toBe("✅ Нагадала підтримці. Щойно доручення буде готове, я напишу.");
    });

    it("a proxy that is already confirmed says she can go, with the photo button", async () => {
        nudgeManualProxyFromStaff.mockResolvedValue({ decision: "PROXY_READY", nudgedAt: null });

        const { replies } = await tap(buildSignedCallback("ppw", PARCEL_ID));

        expect(replies[0]!.text).toContain("Доручення вже оформлено");
        expect(buttons(replies[0]!.markup)).toEqual(["📸 Сфотографувати вміст"]);
    });

    it("a repeat tap names when support was reminded instead of pinging again", async () => {
        nudgeManualProxyFromStaff.mockResolvedValue({ decision: "ALREADY_NUDGED", nudgedAt: new Date("2026-12-02T13:09:00Z") });

        const { replies } = await tap(buildSignedCallback("ppw", PARCEL_ID));

        expect(replies[0]!.text).toBe("Підтримці вже нагадано о 15:09. Щойно доручення буде готове, я напишу.");
    });
});
