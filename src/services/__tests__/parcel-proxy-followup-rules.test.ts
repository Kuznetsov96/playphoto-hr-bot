import { describe, expect, it } from "vitest";
import {
    parcelSourceLabelEn,
    parcelSourceLabelUk,
    proxyFollowupAction,
    proxyRequestOutcome,
    staffProxyNudge,
} from "../parcel-proxy-followup-rules.js";

// Рівне, 02.12.2026: запит о 12:18 за Києвом (10:18 UTC), зміна до 21:00 (19:00 UTC).
const REQUESTED = new Date("2026-12-02T10:18:00Z");
const SHIFT_END = new Date("2026-12-02T19:00:00Z");
const at = (iso: string) => new Date(iso);
const fresh = { requestedAt: REQUESTED, reminderSentAt: null, urgentSentAt: null };

describe("proxyFollowupAction", () => {
    it("is quiet for the first hour", () => {
        expect(proxyFollowupAction(fresh, SHIFT_END, at("2026-12-02T11:10:00Z"))).toBe("NONE");
    });

    it("reminds support after an hour — in Rivne that would have been 13:18, not never", () => {
        expect(proxyFollowupAction(fresh, SHIFT_END, at("2026-12-02T11:20:00Z"))).toBe("REMINDER");
    });

    it("reminds once", () => {
        const reminded = { ...fresh, reminderSentAt: at("2026-12-02T11:20:00Z") };
        expect(proxyFollowupAction(reminded, SHIFT_END, at("2026-12-02T15:00:00Z"))).toBe("NONE");
    });

    it("raises it two hours before the shift ends, even after the first reminder", () => {
        const reminded = { ...fresh, reminderSentAt: at("2026-12-02T11:20:00Z") };
        expect(proxyFollowupAction(reminded, SHIFT_END, at("2026-12-02T17:05:00Z"))).toBe("URGENT");
        expect(proxyFollowupAction({ ...reminded, urgentSentAt: at("2026-12-02T17:05:00Z") }, SHIFT_END, at("2026-12-02T18:00:00Z"))).toBe("NONE");
    });

    it("a request made close to the shift end gets half an hour before the urgent one", () => {
        const late = { requestedAt: at("2026-12-02T17:30:00Z"), reminderSentAt: null, urgentSentAt: null };
        expect(proxyFollowupAction(late, SHIFT_END, at("2026-12-02T17:45:00Z"))).toBe("NONE");
        expect(proxyFollowupAction(late, SHIFT_END, at("2026-12-02T18:05:00Z"))).toBe("URGENT");
    });

    it("after the shift end nothing goes out — the hand-off closes the request", () => {
        expect(proxyFollowupAction({ ...fresh, reminderSentAt: REQUESTED }, SHIFT_END, at("2026-12-02T19:10:00Z"))).toBe("NONE");
    });
});

describe("proxyRequestOutcome", () => {
    it("is pending only while the same photographer is picking it up", () => {
        expect(proxyRequestOutcome("PICKUP_IN_PROGRESS", "staff-1")).toBe("PENDING");
        expect(proxyRequestOutcome("DELIVERED", "staff-1")).toBe("PICKED_UP");
        expect(proxyRequestOutcome("VERIFYING", "staff-1")).toBe("PICKED_UP");
        expect(proxyRequestOutcome("COMPLETED", "staff-1")).toBe("PICKED_UP");
        expect(proxyRequestOutcome("ARRIVED", null)).toBe("HANDED_OFF");
        expect(proxyRequestOutcome("CANCELLED", null)).toBe("CLOSED");
    });
});

describe("staffProxyNudge", () => {
    const pending = { status: "PICKUP_IN_PROGRESS" as const, npTrusteeError: "MANUAL_PROXY_REQUESTED" as string | null, requestedAt: REQUESTED, nudgedAt: null, confirmedAt: null as Date | null };

    it("Rivne at 15:09: «доручення немає» — now a button that reaches support", () => {
        expect(staffProxyNudge(pending, at("2026-12-02T13:09:00Z"))).toBe("NUDGE");
    });

    it("right after the request support already has it", () => {
        expect(staffProxyNudge(pending, at("2026-12-02T10:25:00Z"))).toBe("TOO_SOON");
    });

    it("a second tap within half an hour does not ping support again", () => {
        expect(staffProxyNudge({ ...pending, nudgedAt: at("2026-12-02T13:09:00Z") }, at("2026-12-02T13:30:00Z"))).toBe("ALREADY_NUDGED");
        expect(staffProxyNudge({ ...pending, nudgedAt: at("2026-12-02T13:09:00Z") }, at("2026-12-02T13:40:00Z"))).toBe("NUDGE");
    });

    it("a confirmed proxy says so instead of pinging", () => {
        expect(staffProxyNudge({ ...pending, npTrusteeError: null, confirmedAt: at("2026-12-02T12:00:00Z") }, at("2026-12-02T13:09:00Z"))).toBe("PROXY_READY");
    });

    it("no request and no confirmation is not «ready» — an old button must not say the proxy exists", () => {
        expect(staffProxyNudge({ ...pending, npTrusteeError: null, confirmedAt: null }, at("2026-12-02T13:09:00Z"))).toBe("NOT_PENDING");
    });

    it("a closed request or a parcel no longer hers is not pending", () => {
        expect(staffProxyNudge({ ...pending, npTrusteeError: "MANUAL_PROXY_NOT_NEEDED" }, at("2026-12-02T13:09:00Z"))).toBe("NOT_PENDING");
        expect(staffProxyNudge({ ...pending, status: "ARRIVED" }, at("2026-12-02T13:09:00Z"))).toBe("NOT_PENDING");
    });
});

describe("parcel source", () => {
    // Рівне, 02.12.2026: дві посилки одного відправлення, різнились лише номером ТТН.
    const locker = { deliveryType: "Warehouse", npAddress: 'м. Рівне, Поштомат "Нова Пошта" №55207: вул. Київська, 77а' };
    const courier = { deliveryType: "Address", npAddress: "Рівне, вул. Київська, 67а,  ТЦ Арена" };

    it("tells the two Rivne parcels apart", () => {
        expect(parcelSourceLabelUk(locker)).toBe("поштомат №55207");
        expect(parcelSourceLabelUk(courier)).toBe("кур’єр на точку");
        expect(parcelSourceLabelEn(locker)).toBe("parcel locker №55207");
        expect(parcelSourceLabelEn(courier)).toBe("courier to the location");
    });

    it("takes the number next to the facility, not the first «№» in the address", () => {
        expect(parcelSourceLabelUk({ deliveryType: "Warehouse", npAddress: "буд. №5, Поштомат \"Нова Пошта\" №55207: вул. Київська" })).toBe("поштомат №55207");
        expect(parcelSourceLabelUk({ deliveryType: "Warehouse", npAddress: "Поштомат на вул. Київська, буд. 7" })).toBe("поштомат");
    });

    it("names a branch and falls back without inventing a number", () => {
        expect(parcelSourceLabelUk({ deliveryType: "Warehouse", npAddress: "Відділення №19 (до 30 кг): вул. Соборна, 1" })).toBe("відділення №19");
        expect(parcelSourceLabelUk({ deliveryType: "Warehouse", npAddress: null })).toBe("Нова Пошта");
    });
});
