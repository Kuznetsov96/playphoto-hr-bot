import type { ParcelStatus } from "@prisma/client";

/**
 * Ручне доручення Нової Пошти: коли нагадати підтримці і коли запит уже не потрібен.
 *
 * Заміри 06.12.2026 (30 запитів з 09.10): кнопку «Proxy Created» натиснули 22 рази.
 * З 8 без натиску 6 посилок забрали того ж дня за 1–4 години — доручення робили, але
 * не підтверджували, і фотографиня дізнавалась про нього, лише перепитавши в чаті.
 * Двічі (Dragon Park 2 05.11, Fly Kids Рівне 02.12) посилка лежала в поштоматі три дні.
 */

/** Перше нагадування: забирають зазвичай за 1–4 години, тож за 2–3 години було б пізно. */
export const PROXY_REMINDER_AFTER_MS = 60 * 60 * 1000;
/** Друге, помітне: за дві години до кінця зміни — інакше посилку передадуть наступній. */
export const PROXY_URGENT_BEFORE_SHIFT_END_MS = 2 * 60 * 60 * 1000;
/** Термінове не раніше, ніж через пів години після запиту: підтримці треба дати час. */
export const PROXY_URGENT_MIN_AGE_MS = 30 * 60 * 1000;
/** Кнопка фотографині «Доручення досі немає» працює не раніше цього. */
export const PROXY_STAFF_NUDGE_MIN_AGE_MS = 15 * 60 * 1000;
/** І не частіше: повторний натиск у ці пів години нагадування не дублює. */
export const PROXY_STAFF_NUDGE_COOLDOWN_MS = 30 * 60 * 1000;

export const MANUAL_PROXY_REQUESTED = "MANUAL_PROXY_REQUESTED";
/** Запит закрито без доручення: посилку вже видали, передали іншій зміні або закрили. */
export const MANUAL_PROXY_NOT_NEEDED = "MANUAL_PROXY_NOT_NEEDED";

/**
 * Чи запит ще живий. Живий — лише поки посилку забирає та сама людина
 * (PICKUP_IN_PROGRESS). Видана, передана наступній зміні чи закрита посилка доручення
 * не чекає, і нагадувати про неї — шум, через який нагадування перестають читати.
 */
export type ProxyRequestOutcome = "PENDING" | "PICKED_UP" | "HANDED_OFF" | "CLOSED";

export function proxyRequestOutcome(status: ParcelStatus, responsibleStaffId: string | null): ProxyRequestOutcome {
    if (status === "PICKUP_IN_PROGRESS" && responsibleStaffId) return "PENDING";
    if (status === "DELIVERED" || status === "VERIFYING" || status === "COMPLETED") return "PICKED_UP";
    if (status === "ARRIVED") return "HANDED_OFF";
    return "CLOSED";
}

export type ProxyFollowupAction = "NONE" | "REMINDER" | "URGENT";

/** Що надіслати підтримці по живому запиту зараз. Кожне — один раз на запит. */
export function proxyFollowupAction(
    request: { requestedAt: Date; reminderSentAt: Date | null; urgentSentAt: Date | null },
    shiftEnd: Date | null,
    now: Date,
): ProxyFollowupAction {
    const age = now.getTime() - request.requestedAt.getTime();
    if (
        shiftEnd &&
        request.urgentSentAt === null &&
        age >= PROXY_URGENT_MIN_AGE_MS &&
        shiftEnd.getTime() > now.getTime() &&
        shiftEnd.getTime() - now.getTime() <= PROXY_URGENT_BEFORE_SHIFT_END_MS
    ) {
        return "URGENT";
    }
    if (request.reminderSentAt === null && request.urgentSentAt === null && age >= PROXY_REMINDER_AFTER_MS) {
        return "REMINDER";
    }
    return "NONE";
}

/**
 * Відповідь на «Доручення досі немає».
 *
 * - NUDGE: нагадати підтримці зараз;
 * - TOO_SOON: запит щойно пішов, підтримка його бачить;
 * - ALREADY_NUDGED: нагадували менше пів години тому;
 * - PROXY_READY: доручення вже підтвердили — можна забирати;
 * - NOT_PENDING: посилку вже не забирає ця людина (видана, передана, закрита).
 */
export type StaffProxyNudge = "NUDGE" | "TOO_SOON" | "ALREADY_NUDGED" | "PROXY_READY" | "NOT_PENDING";

export function staffProxyNudge(
    parcel: { status: ParcelStatus; npTrusteeError: string | null; requestedAt: Date | null; nudgedAt: Date | null; confirmedAt: Date | null },
    now: Date,
): StaffProxyNudge {
    if (parcel.status !== "PICKUP_IN_PROGRESS") return "NOT_PENDING";
    // «Готово» — лише за явною позначкою підтримки. Порожня помилка буває й тоді,
    // коли доручення для цієї посилки ще ніхто не просив (стара кнопка з минулого запиту).
    if (parcel.confirmedAt !== null && parcel.npTrusteeError === null) return "PROXY_READY";
    if (parcel.npTrusteeError !== MANUAL_PROXY_REQUESTED) return "NOT_PENDING";
    if (parcel.requestedAt && now.getTime() - parcel.requestedAt.getTime() < PROXY_STAFF_NUDGE_MIN_AGE_MS) return "TOO_SOON";
    if (parcel.nudgedAt && now.getTime() - parcel.nudgedAt.getTime() < PROXY_STAFF_NUDGE_COOLDOWN_MS) return "ALREADY_NUDGED";
    return "NUDGE";
}

/**
 * Звідки посилка: «поштомат №55207», «відділення №19» або кур’єр на точку.
 *
 * Рівне, 02.12.2026: на точку йшли дві посилки одного відправлення — кур’єрська і в
 * поштомат. Бот показував лише номер ТТН, і фото кур’єрської пішло до поштоматної:
 * «Я сфоткала вище, але не до тої посилкі… тут просто номер посилкі писав».
 */
export interface ParcelSourceParts {
    kind: "COURIER" | "LOCKER" | "BRANCH" | "UNKNOWN";
    number: string | null;
}

export function parcelSource(parcel: { deliveryType: string | null; npAddress: string | null }): ParcelSourceParts {
    if (parcel.deliveryType === "Address") return { kind: "COURIER", number: null };
    const address = parcel.npAddress ?? "";
    // Номер беремо лише поруч зі словом пункту («Поштомат "Нова Пошта" №55207»), а не
    // перший «№» в адресі: інакше номер будинку став би номером поштомату.
    const locker = /поштомат[^№]{0,40}№\s*(\d+)/i.exec(address);
    if (locker) return { kind: "LOCKER", number: locker[1] ?? null };
    const branch = /(?:відділення|пункт)[^№]{0,40}№\s*(\d+)/i.exec(address);
    if (branch) return { kind: "BRANCH", number: branch[1] ?? null };
    if (/поштомат/i.test(address)) return { kind: "LOCKER", number: null };
    if (/відділення|пункт/i.test(address)) return { kind: "BRANCH", number: null };
    return { kind: "UNKNOWN", number: null };
}

export function parcelSourceLabelUk(parcel: { deliveryType: string | null; npAddress: string | null }): string {
    const source = parcelSource(parcel);
    const suffix = source.number ? ` №${source.number}` : "";
    switch (source.kind) {
        case "COURIER": return "кур’єр на точку";
        case "LOCKER": return `поштомат${suffix}`;
        case "BRANCH": return `відділення${suffix}`;
        default: return "Нова Пошта";
    }
}

export function parcelSourceLabelEn(parcel: { deliveryType: string | null; npAddress: string | null }): string {
    const source = parcelSource(parcel);
    const suffix = source.number ? ` №${source.number}` : "";
    switch (source.kind) {
        case "COURIER": return "courier to the location";
        case "LOCKER": return `parcel locker${suffix}`;
        case "BRANCH": return `branch${suffix}`;
        default: return "Nova Poshta";
    }
}

/** «14:35» за Києвом. */
export function kyivClock(at: Date): string {
    return at.toLocaleTimeString("uk-UA", { timeZone: "Europe/Kyiv", hour: "2-digit", minute: "2-digit" });
}
