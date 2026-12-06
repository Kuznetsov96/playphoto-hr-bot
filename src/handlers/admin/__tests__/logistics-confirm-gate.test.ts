import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * «Everything is fine» закриває посилку одним натиском, лише коли Нова Пошта
 * підтверджує видачу. 02.12.2026 цей натиск закрив посилку Fly Kids (Рівне), яка
 * ще три дні лежала в поштоматі.
 */

process.env.APP_ENCRYPTION_KEY ??= "test-key-test-key-test-key-test-key-0001";

const parcelFindUnique = vi.fn();
const parcelUpdateMany = vi.fn();
const fetchNpPickupFact = vi.fn();
const audit = vi.fn();
const renderScreen = vi.fn();
const notifyManualProxyReady = vi.fn();
vi.mock("../../../services/logistics-service.js", () => ({
    logisticsService: { notifyManualProxyReady: (...a: unknown[]) => notifyManualProxyReady(...a) },
}));

vi.mock("../../../db/core.js", () => ({
    default: {
        parcel: {
            findUnique: (...a: unknown[]) => parcelFindUnique(...a),
            updateMany: (...a: unknown[]) => parcelUpdateMany(...a),
            findMany: vi.fn().mockResolvedValue([]),
        },
    },
}));
vi.mock("../../../services/parcel-np-check.js", () => ({ fetchNpPickupFact: (...a: unknown[]) => fetchNpPickupFact(...a) }));
vi.mock("../../../config.js", () => ({ TEAM_CHATS: { SUPPORT: -100999, LOGISTICS: 7 }, AWS_PARCELS_CANONICAL_READ_ENABLED: true }));
vi.mock("../../../core/audit-logger.js", () => ({ audit: (...a: unknown[]) => audit(...a) }));
vi.mock("../../../core/logger.js", () => ({ default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../utils/screen-manager.js", () => ({ ScreenManager: { renderScreen: (...a: unknown[]) => renderScreen(...a), goBack: vi.fn() } }));

const { adminLogisticsHandlers } = await import("../logistics.js");

const PARCEL_ID = "cmx3kcmsjatins80k5wwejfff";
const TTN = "20400565842203";

function supportPhotoCtx(data: string) {
    const callbackQuery = {
        id: "cq-1",
        data,
        from: { id: 77 },
        chat_instance: "1",
        message: { message_id: 90, photo: [{ file_id: "p" }], chat: { id: -100999, type: "supergroup" } },
    };
    return {
        chat: { id: -100999, type: "supergroup" },
        from: { id: 77 },
        update: { update_id: 5, callback_query: callbackQuery },
        callbackQuery,
        session: {},
        answerCallbackQuery: vi.fn().mockResolvedValue(true),
        editMessageCaption: vi.fn().mockResolvedValue(true),
        editMessageText: vi.fn().mockResolvedValue(true),
        editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
        api: { editMessageText: vi.fn().mockResolvedValue(true) },
    } as any;
}

async function tap(data: string) {
    const ctx = supportPhotoCtx(data);
    await adminLogisticsHandlers.middleware()(ctx, async () => { });
    return ctx;
}

const buttons = (call: any[] | undefined): string[] =>
    (call?.[0]?.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.text);

beforeEach(() => {
    vi.clearAllMocks();
    parcelFindUnique.mockResolvedValue({ id: PARCEL_ID, ttn: TTN, status: "VERIFYING" });
    parcelUpdateMany.mockResolvedValue({ count: 1 });
});

describe("support confirmation of a content photo", () => {
    it("the Rivne case: Nova Poshta says locker — nothing closes, the reason pops up and two explicit choices appear", async () => {
        fetchNpPickupFact.mockResolvedValue({ kind: "NOT_PICKED_UP", where: "AT_POINT", place: "Поштомат №55207" });

        const ctx = await tap(`apc_${PARCEL_ID}`);

        expect(parcelUpdateMany).not.toHaveBeenCalled();
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith(
            expect.objectContaining({ show_alert: true, text: expect.stringContaining("pick-up point") }),
        );
        expect(buttons(ctx.editMessageReplyMarkup.mock.calls[0])).toEqual(["↩️ Keep open", "Close anyway"]);
    });

    it("Nova Poshta shows the pick-up — one tap closes, and the result names it", async () => {
        fetchNpPickupFact.mockResolvedValue({ kind: "PICKED_UP", at: "05.12.2026 14:21:06" });

        const ctx = await tap(`apc_${PARCEL_ID}`);

        expect(parcelUpdateMany).toHaveBeenCalledWith({
            where: { id: PARCEL_ID, status: { notIn: ["COMPLETED", "CANCELLED"] } },
            data: { status: "COMPLETED" },
        });
        expect(ctx.editMessageCaption.mock.calls[0][0].caption).toContain("picked up 05.12.2026 14:21:06");
    });

    it("«Close anyway» closes without asking again and says it was against Nova Poshta", async () => {
        const ctx = await tap(`apcf_${PARCEL_ID}`);

        expect(fetchNpPickupFact).not.toHaveBeenCalled();
        expect(parcelUpdateMany).toHaveBeenCalled();
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({ event: "parcel_confirm", context: { forcedAgainstNp: true } }));
        expect(ctx.editMessageCaption.mock.calls[0][0].caption).toContain("Closed without a Nova Poshta pick-up");
    });

    it("«Keep open» changes nothing and brings the usual buttons back", async () => {
        const ctx = await tap(`apck_${PARCEL_ID}`);

        expect(parcelUpdateMany).not.toHaveBeenCalled();
        expect(buttons(ctx.editMessageReplyMarkup.mock.calls[0])).toEqual(["✅ Everything is fine", "🗑 Delete"]);
    });

    it("a second tap on a confirmed parcel does not write again", async () => {
        parcelFindUnique.mockResolvedValue({ id: PARCEL_ID, ttn: TTN, status: "COMPLETED" });

        const ctx = await tap(`apc_${PARCEL_ID}`);

        expect(fetchNpPickupFact).not.toHaveBeenCalled();
        expect(parcelUpdateMany).not.toHaveBeenCalled();
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith("Already confirmed.");
    });
});

describe("«Proxy Created»", () => {
    it("pressed in a reminder: the photographer is told once, and the original request loses its button too", async () => {
        parcelFindUnique.mockResolvedValue({ id: PARCEL_ID, ttn: TTN, npTrusteeError: "MANUAL_PROXY_REQUESTED", proxySupportMessageId: 9001 });
        notifyManualProxyReady.mockResolvedValue({ id: PARCEL_ID });

        const ctx = await tap(`admin_parcel_manual_proxy_done_${PARCEL_ID}`);

        expect(parcelUpdateMany).toHaveBeenCalledWith({
            where: { id: PARCEL_ID, npTrusteeError: "MANUAL_PROXY_REQUESTED" },
            data: { npTrusteeError: null, npTrusteeLastAttemptAt: expect.any(Date), proxyConfirmedAt: expect.any(Date) },
        });
        expect(notifyManualProxyReady).toHaveBeenCalledTimes(1);
        expect(ctx.api.editMessageText).toHaveBeenCalledWith(-100999, 9001, expect.stringContaining("Manual proxy confirmed"), { parse_mode: "HTML" });
    });

    it("a second press does not message the photographer again", async () => {
        parcelFindUnique.mockResolvedValue({ id: PARCEL_ID, ttn: TTN, npTrusteeError: null, proxySupportMessageId: 9001 });
        parcelUpdateMany.mockResolvedValue({ count: 0 });

        const ctx = await tap(`admin_parcel_manual_proxy_done_${PARCEL_ID}`);

        expect(notifyManualProxyReady).not.toHaveBeenCalled();
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "Already confirmed.", show_alert: false });
    });
});
