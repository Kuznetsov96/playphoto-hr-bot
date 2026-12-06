import { describe, expect, it } from "vitest";
import {
    npFactLineForSupport,
    photoFlowEntry,
    readNpPickupFact,
    STAFF_ACTIVE_PARCEL_FILTER,
    supportConfirmNeedsSecondStep,
    supportSecondStepAlert,
} from "../parcel-pickup-gate.js";

// Прод 02.12.2026, Fly Kids (Рівне): відповідь трекінгу, поки коробка лежала в поштоматі.
const RIVNE_LOCKER = 'Поштомат "Нова Пошта" №55207: вул. Київська, 77а (Зупинка автовокзал, з боку "Сільпо")';

describe("readNpPickupFact", () => {
    it("the Rivne parcel on 02.12 was still in the locker", () => {
        expect(readNpPickupFact({ StatusCode: "8", WarehouseRecipient: RIVNE_LOCKER })).toEqual({
            kind: "NOT_PICKED_UP",
            where: "AT_POINT",
            place: RIVNE_LOCKER,
        });
    });

    it("codes 9, 10 and 11 mean Nova Poshta handed the box out", () => {
        for (const code of ["9", "10", "11"]) {
            expect(readNpPickupFact({ StatusCode: code, RecipientDateTime: "05.12.2026 14:21:06" })).toEqual({
                kind: "PICKED_UP",
                at: "05.12.2026 14:21:06",
            });
        }
    });

    it("a parcel still travelling is not picked up", () => {
        for (const code of ["1", "4", "5", "6"]) {
            expect(readNpPickupFact({ StatusCode: code })).toMatchObject({ kind: "NOT_PICKED_UP", where: "ON_THE_WAY" });
        }
    });

    it("a redirected waybill is not picked up under this number", () => {
        expect(
            readNpPickupFact({
                StatusCode: "9",
                DateCreated: "27-09-2026 10:00:00",
                LastCreatedOnTheBasisDocumentType: "Redirecting",
                LastCreatedOnTheBasisDateTime: "28-09-2026 10:00:00",
            }),
        ).toEqual({ kind: "NOT_PICKED_UP", where: "REDIRECTED", place: null });
    });

    it("no answer or an unknown code is UNKNOWN, never PICKED_UP", () => {
        expect(readNpPickupFact(null)).toEqual({ kind: "UNKNOWN" });
        expect(readNpPickupFact(undefined)).toEqual({ kind: "UNKNOWN" });
        expect(readNpPickupFact({ StatusCode: "102" })).toEqual({ kind: "UNKNOWN" });
    });
});

describe("photoFlowEntry", () => {
    it("opens the photo step only once the box is on site", () => {
        expect(photoFlowEntry("DELIVERED")).toBe("OPEN");
        expect(photoFlowEntry("VERIFYING")).toBe("OPEN");
    });

    it("asks Nova Poshta first for a parcel that was only taken on", () => {
        expect(photoFlowEntry("PICKUP_IN_PROGRESS")).toBe("CHECK_NP");
    });

    it("an old button on a parcel nobody has taken does not open the photo step", () => {
        expect(photoFlowEntry("EXPECTED")).toBe("NOT_ACCEPTED");
        expect(photoFlowEntry("IN_TRANSIT")).toBe("NOT_ACCEPTED");
        expect(photoFlowEntry("ARRIVED")).toBe("NOT_ACCEPTED");
    });

    it("a closed parcel stays closed", () => {
        expect(photoFlowEntry("COMPLETED")).toBe("CLOSED");
        expect(photoFlowEntry("CANCELLED")).toBe("CLOSED");
    });
});

describe("support confirmation", () => {
    it("one tap closes only what Nova Poshta has handed out", () => {
        expect(supportConfirmNeedsSecondStep({ kind: "PICKED_UP", at: null })).toBe(false);
        expect(supportConfirmNeedsSecondStep({ kind: "NOT_PICKED_UP", where: "AT_POINT", place: null })).toBe(true);
        expect(supportConfirmNeedsSecondStep({ kind: "NOT_PICKED_UP", where: "ON_THE_WAY", place: null })).toBe(true);
        expect(supportConfirmNeedsSecondStep({ kind: "UNKNOWN" })).toBe(true);
    });

    it("the card line names the locker and keeps the HTML intact", () => {
        const line = npFactLineForSupport({ kind: "NOT_PICKED_UP", where: "AT_POINT", place: "Поштомат <№55207> & Co" });
        expect(line).toBe("⚠️ <b>Nova Poshta: NOT picked up yet</b> — still at Поштомат &lt;№55207&gt; &amp; Co");
        expect(npFactLineForSupport({ kind: "PICKED_UP", at: "05.12.2026 14:21:06" })).toBe(
            "📮 <b>Nova Poshta:</b> picked up 05.12.2026 14:21:06",
        );
    });

    it("every alert fits Telegram's 200-character pop-up", () => {
        const facts = [
            { kind: "NOT_PICKED_UP", where: "AT_POINT", place: RIVNE_LOCKER },
            { kind: "NOT_PICKED_UP", where: "ON_THE_WAY", place: null },
            { kind: "UNKNOWN" },
        ] as const;
        for (const fact of facts) expect(supportSecondStepAlert(fact).length).toBeLessThanOrEqual(200);
    });
});

describe("STAFF_ACTIVE_PARCEL_FILTER", () => {
    it("keeps a parcel in the staff list after «Так, заберу»", () => {
        expect(STAFF_ACTIVE_PARCEL_FILTER[0]).toEqual({ status: { in: ["EXPECTED", "ARRIVED", "PICKUP_IN_PROGRESS"] } });
    });
});
