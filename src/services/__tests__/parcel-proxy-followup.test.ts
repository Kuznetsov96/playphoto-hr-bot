import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Цикл ручного доручення: нагадування підтримці у відповідь на запит, закриття
 * запиту, коли посилку вже видали, і тиша вночі.
 */

const parcelFindMany = vi.fn();
const parcelFindUnique = vi.fn();
const parcelUpdate = vi.fn();
const parcelUpdateMany = vi.fn();
const sendMessage = vi.fn();
const editMessageText = vi.fn();
const fetchNpPickupFact = vi.fn();

vi.mock("../../db/core.js", () => ({
    default: {
        parcel: {
            findMany: (...a: unknown[]) => parcelFindMany(...a),
            findUnique: (...a: unknown[]) => parcelFindUnique(...a),
            update: (...a: unknown[]) => parcelUpdate(...a),
            updateMany: (...a: unknown[]) => parcelUpdateMany(...a),
        },
    },
}));
// Сервіс створює власний Bot: без підміни тест справді йде в Telegram.
vi.mock("grammy", async (importOriginal) => {
    const actual = await importOriginal<typeof import("grammy")>();
    class Bot {
        api = {
            config: { use: () => undefined },
            sendMessage: (...a: unknown[]) => sendMessage(...a),
            editMessageText: (...a: unknown[]) => editMessageText(...a),
        };
    }
    return { ...actual, Bot };
});
vi.mock("../nova-poshta-service.js", () => ({ novaPoshtaService: {} }));
vi.mock("../parcel-canonical-read.js", () => ({ parcelCanonicalReadService: {} }));
vi.mock("../parcel-np-check.js", () => ({ fetchNpPickupFact: (...a: unknown[]) => fetchNpPickupFact(...a) }));

const { logisticsService } = await import("../logistics-service.js");
const { TEAM_CHATS } = await import("../../config.js");
const service = logisticsService as any;

const REQUESTED = new Date("2026-12-02T10:18:00Z"); // 12:18 Київ
const SHIFT_END = new Date("2026-12-02T19:00:00Z"); // 21:00 Київ

function request(overrides: Record<string, unknown> = {}) {
    return {
        id: "parcel-rivne",
        ttn: "20400565842203",
        status: "PICKUP_IN_PROGRESS",
        responsibleStaffId: "staff-1",
        locationId: "loc-rivne",
        deliveryType: "Warehouse",
        npAddress: 'м. Рівне, Поштомат "Нова Пошта" №55207: вул. Київська, 77а',
        npTrusteeError: "MANUAL_PROXY_REQUESTED",
        npTrusteeLastAttemptAt: REQUESTED,
        proxySupportMessageId: 9001,
        proxyReminderSentAt: null,
        proxyUrgentSentAt: null,
        proxyStaffNudgedAt: null,
        proxyConfirmedAt: null,
        location: { name: "Fly Kids", city: "Rivne" },
        responsibleStaff: { fullName: "Лобач Юлія Олегівна" },
        ...overrides,
    };
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(service, "getShiftEndTime").mockResolvedValue(SHIFT_END);
    sendMessage.mockResolvedValue({ message_id: 9100 });
    editMessageText.mockResolvedValue(true);
    parcelUpdate.mockResolvedValue({});
    parcelUpdateMany.mockResolvedValue({ count: 1 });
    fetchNpPickupFact.mockResolvedValue({ kind: "NOT_PICKED_UP", where: "AT_POINT", place: "Поштомат №55207" });
});

describe("followUpManualProxies", () => {
    it("an hour after the request support gets a reply to the original message with the button", async () => {
        parcelFindMany.mockResolvedValue([request()]);
        const now = new Date("2026-12-02T11:20:00Z");

        await service.followUpManualProxies(now);

        expect(sendMessage).toHaveBeenCalledTimes(1);
        const [chatId, text, options] = sendMessage.mock.calls[0]!;
        expect(chatId).toBe(TEAM_CHATS.SUPPORT);
        expect(text).toContain("Proxy still not confirmed");
        expect(text).toContain("parcel locker №55207");
        expect(text).toContain("tap it anyway");
        expect(options.reply_parameters).toEqual({ message_id: 9001, allow_sending_without_reply: true });
        expect(options.reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toContain("✅ Proxy Created");
        expect(parcelUpdateMany).toHaveBeenCalledWith({
            where: { id: "parcel-rivne", npTrusteeError: "MANUAL_PROXY_REQUESTED", proxyReminderSentAt: null },
            data: { proxyReminderSentAt: now },
        });
    });

    it("two overlapping runs send the reminder once: the second finds it already claimed", async () => {
        parcelFindMany.mockResolvedValue([request()]);
        parcelUpdateMany.mockResolvedValue({ count: 0 });

        await service.followUpManualProxies(new Date("2026-12-02T11:20:00Z"));

        expect(sendMessage).not.toHaveBeenCalled();
    });

    it("a reminder Telegram refused is released for the next run", async () => {
        parcelFindMany.mockResolvedValue([request()]);
        sendMessage.mockRejectedValue(new Error("Too Many Requests"));
        const now = new Date("2026-12-02T11:20:00Z");

        await service.followUpManualProxies(now);

        expect(parcelUpdateMany).toHaveBeenLastCalledWith({
            where: { id: "parcel-rivne", proxyReminderSentAt: now },
            data: { proxyReminderSentAt: null },
        });
    });

    it("Nova Poshta already handed it out — no reminder, the request closes and its button goes away", async () => {
        parcelFindMany.mockResolvedValue([request()]);
        fetchNpPickupFact.mockResolvedValue({ kind: "PICKED_UP", at: "02.12.2026 13:05:00" });

        await service.followUpManualProxies(new Date("2026-12-02T11:20:00Z"));

        expect(sendMessage).not.toHaveBeenCalled();
        expect(parcelUpdateMany).toHaveBeenCalledWith({
            where: { id: "parcel-rivne", npTrusteeError: "MANUAL_PROXY_REQUESTED" },
            data: { npTrusteeError: "MANUAL_PROXY_NOT_NEEDED" },
        });
        expect(editMessageText.mock.calls[0]![1]).toBe(9001);
        expect(editMessageText.mock.calls[0]![2]).toContain("No proxy needed anymore");
    });

    it("a request handed to the next shift is closed without asking Nova Poshta", async () => {
        parcelFindMany.mockResolvedValue([request({ status: "ARRIVED", responsibleStaffId: null })]);

        await service.followUpManualProxies(new Date("2026-12-02T20:00:00Z"));

        expect(fetchNpPickupFact).not.toHaveBeenCalled();
        expect(editMessageText.mock.calls[0]![2]).toContain("went to the next shift");
    });

    it("stays quiet at night", async () => {
        parcelFindMany.mockResolvedValue([request()]);

        await service.followUpManualProxies(new Date("2026-12-02T22:30:00Z")); // 00:30 Київ

        expect(sendMessage).not.toHaveBeenCalled();
    });

    it("two hours before the shift ends the reminder is the urgent one", async () => {
        parcelFindMany.mockResolvedValue([request({ proxyReminderSentAt: new Date("2026-12-02T11:20:00Z") })]);
        const now = new Date("2026-12-02T17:05:00Z");

        await service.followUpManualProxies(now);

        expect(sendMessage.mock.calls[0]![1]).toContain("Proxy needed before the shift ends at 21:00");
        expect(parcelUpdateMany).toHaveBeenCalledWith({
            where: { id: "parcel-rivne", npTrusteeError: "MANUAL_PROXY_REQUESTED", proxyUrgentSentAt: null },
            data: { proxyUrgentSentAt: now },
        });
    });
});

describe("nudgeManualProxyFromStaff", () => {
    it("the photographer's tap reaches support and is remembered", async () => {
        parcelFindUnique.mockResolvedValue(request());
        const now = new Date("2026-12-02T13:09:00Z");

        const result = await service.nudgeManualProxyFromStaff("parcel-rivne", now);

        expect(result).toEqual({ decision: "NUDGE", nudgedAt: now });
        expect(sendMessage.mock.calls[0]![1]).toContain("The photographer is still waiting for the proxy");
        expect(parcelUpdateMany).toHaveBeenNthCalledWith(1, {
            where: { id: "parcel-rivne", npTrusteeError: "MANUAL_PROXY_REQUESTED", proxyStaffNudgedAt: null },
            data: { proxyStaffNudgedAt: now },
        });
    });

    it("a double tap: the second tap loses the claim and support gets one message", async () => {
        parcelFindUnique.mockResolvedValue(request());
        parcelUpdateMany.mockResolvedValueOnce({ count: 0 });

        const result = await service.nudgeManualProxyFromStaff("parcel-rivne", new Date("2026-12-02T13:09:00Z"));

        expect(result.decision).toBe("ALREADY_NUDGED");
        expect(sendMessage).not.toHaveBeenCalled();
    });

    it("too soon after the request nothing is sent", async () => {
        parcelFindUnique.mockResolvedValue(request());

        const result = await service.nudgeManualProxyFromStaff("parcel-rivne", new Date("2026-12-02T10:25:00Z"));

        expect(result.decision).toBe("TOO_SOON");
        expect(sendMessage).not.toHaveBeenCalled();
    });
});
