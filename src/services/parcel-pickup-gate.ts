import type { ParcelStatus } from "@prisma/client";
import { observeNpTracking } from "./parcel-status-transition.js";

/**
 * Чи забрали посилку — за словами Нової Пошти, у ту мить, коли людина тисне кнопку.
 *
 * Навіщо окремий факт, а не статус бота. Статус бота оновлює годинний цикл, і
 * PICKUP_IN_PROGRESS означає лише «фотографиня погодилась забрати». 02.12.2026
 * Fly Kids (Рівне), ТТН 20400565842203: посилку взяли о 12:18, доручення так і не
 * оформили, о 14:50 бот сам нагадав «завантаж фото вмісту», о 16:32 прийшло фото,
 * о 16:45 підтримка натиснула «Everything is fine» — а з поштомату коробку
 * забрали лише 05.12 о 14:21. Посилка зникла з активних на три дні раніше, ніж
 * опинилась на точці. Ні кнопка фото, ні кнопка підтримки Нову Пошту не питали.
 */
export type NpPickupFact =
    | { kind: "PICKED_UP"; at: string | null }
    | { kind: "NOT_PICKED_UP"; where: "AT_POINT" | "ON_THE_WAY" | "REDIRECTED"; place: string | null }
    | { kind: "UNKNOWN" };

export interface NpTrackingDocLike {
    StatusCode: string;
    WarehouseRecipient?: string;
    RecipientDateTime?: string;
    LastCreatedOnTheBasisDocumentType?: string;
    LastCreatedOnTheBasisDateTime?: string;
    DateCreated?: string;
}

/** Відповідь трекінгу НП → чи вже видано коробку. Немає відповіді або незнайомий код — UNKNOWN. */
export function readNpPickupFact(doc: NpTrackingDocLike | null | undefined): NpPickupFact {
    if (!doc) return { kind: "UNKNOWN" };
    const observation = observeNpTracking(doc);
    const place = doc.WarehouseRecipient?.trim() || null;
    switch (observation) {
        // 9 «Отримано», 10/11 — отримано й гроші переказано: коробку видано.
        case "DELIVERED":
        case "COMPLETED":
            return { kind: "PICKED_UP", at: doc.RecipientDateTime?.trim() || null };
        case "ARRIVED":
            return { kind: "NOT_PICKED_UP", where: "AT_POINT", place };
        case "EXPECTED":
        case "IN_TRANSIT":
            return { kind: "NOT_PICKED_UP", where: "ON_THE_WAY", place };
        case "REDIRECTED":
            return { kind: "NOT_PICKED_UP", where: "REDIRECTED", place: null };
        default:
            return { kind: "UNKNOWN" };
    }
}

/**
 * Що робить кнопка «Сфотографувати вміст» для посилки в цьому статусі.
 *
 * - OPEN: коробка вже на точці (DELIVERED ставить трекінг НП або підтримка
 *   кнопкою «Picked Up Manually»), або фото вже здані й людина додає ще (VERIFYING);
 * - CHECK_NP: посилку тільки взяли (PICKUP_IN_PROGRESS) — питаємо НП зараз, не
 *   чекаючи годинного циклу;
 * - NOT_ACCEPTED: посилку ще ніхто не брав, або її вже передано іншій зміні —
 *   стара кнопка з нагадування не має відкривати фото;
 * - CLOSED: посилку підтверджено або видалено.
 */
export type PhotoFlowEntry = "OPEN" | "CHECK_NP" | "NOT_ACCEPTED" | "CLOSED";

export function photoFlowEntry(status: ParcelStatus): PhotoFlowEntry {
    switch (status) {
        case "DELIVERED":
        case "VERIFYING":
            return "OPEN";
        case "PICKUP_IN_PROGRESS":
            return "CHECK_NP";
        case "COMPLETED":
        case "CANCELLED":
            return "CLOSED";
        default:
            return "NOT_ACCEPTED";
    }
}

/**
 * Чи можна закрити посилку одним натиском «Everything is fine».
 *
 * Лише коли НП підтверджує видачу. Інакше підтримка бачить пояснення й обирає
 * явно: «Close anyway» або «Keep open». Жорстко не забороняємо: НП буває, що
 * пізно ставить «Отримано», а коробку могли передати повз доручення, — але
 * закриття всупереч НП має бути свідомим рішенням, а не звичним натиском.
 */
export function supportConfirmNeedsSecondStep(fact: NpPickupFact): boolean {
    return fact.kind !== "PICKED_UP";
}

/** Рядок про НП у картці підтримки (англійською — вимога власника для чату підтримки). */
export function npFactLineForSupport(fact: NpPickupFact): string {
    switch (fact.kind) {
        case "PICKED_UP":
            return fact.at ? `📮 <b>Nova Poshta:</b> picked up ${escapeHtml(fact.at)}` : `📮 <b>Nova Poshta:</b> picked up`;
        case "NOT_PICKED_UP":
            if (fact.where === "AT_POINT") {
                return `⚠️ <b>Nova Poshta: NOT picked up yet</b>${fact.place ? ` — still at ${escapeHtml(fact.place)}` : ""}`;
            }
            if (fact.where === "REDIRECTED") return `⚠️ <b>Nova Poshta: redirected</b> to a new waybill`;
            return `⚠️ <b>Nova Poshta: NOT delivered yet</b> — still on the way`;
        case "UNKNOWN":
            return `⚠️ <b>Nova Poshta:</b> status unavailable`;
    }
}

/** Спливашка підтримці на першому натиску, коли НП видачі не підтверджує (≤ 200 символів). */
export function supportSecondStepAlert(fact: NpPickupFact): string {
    if (fact.kind === "NOT_PICKED_UP" && fact.where === "AT_POINT") {
        return "Nova Poshta still shows this parcel at the pick-up point. The photo may show another parcel. Check with the photographer, then choose below.";
    }
    if (fact.kind === "NOT_PICKED_UP") {
        return "Nova Poshta has not delivered this parcel yet. The photo may show another parcel. Check with the photographer, then choose below.";
    }
    return "Could not reach Nova Poshta to check the pick-up. Check with the photographer, then choose below.";
}

/** Статуси, які фотографиня бачить у «Посилки локації» і в лічильниках. */
export const STAFF_ACTIVE_PARCEL_FILTER = [
    // PICKUP_IN_PROGRESS — посилку взяли, але ще не забрали. До 06.12.2026 вона
    // зникала зі списку відразу після «Так, заберу»: ні статусу, ні кнопки.
    { status: { in: ["EXPECTED", "ARRIVED", "PICKUP_IN_PROGRESS"] as ParcelStatus[] } },
    { status: "DELIVERED" as ParcelStatus, contentPhotoIds: { isEmpty: true } },
];

/** Назва пункту від НП іде в HTML-повідомлення: «Поштомат "Нова Пошта" №55207: …». */
export function escapeHtml(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
