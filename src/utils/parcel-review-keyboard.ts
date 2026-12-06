import { InlineKeyboard } from "grammy";

/**
 * Кнопки під фото вмісту в чаті підтримки. Одне місце для обох шляхів (фото щойно
 * прийшло / «View Photo» з картки посилки): до 06.12.2026 вони розходились —
 * «Delete» червоний лише в одному з них.
 */
export function buildParcelReviewKeyboard(parcelId: string): InlineKeyboard {
    return new InlineKeyboard()
        .text("✅ Everything is fine", `apc_${parcelId}`)
        .text("🗑 Delete", `apd_${parcelId}`).danger();
}

/**
 * Другий крок, коли Нова Пошта видачі не підтверджує. Безпечний вибір — перший і
 * без кольору: «Keep open» повертає звичайні кнопки, нічого не змінюючи.
 */
export function buildParcelReviewSecondStepKeyboard(parcelId: string): InlineKeyboard {
    return new InlineKeyboard()
        .text("↩️ Keep open", `apck_${parcelId}`)
        .text("Close anyway", `apcf_${parcelId}`).danger();
}
