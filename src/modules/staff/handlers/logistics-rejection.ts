export const LOGISTICS_CALLBACK_DEBOUNCE_MS = 15_000;

function isRecentLogisticsAction(
    actionAt: Date | string | null | undefined,
    now: Date = new Date(),
) {
    if (!actionAt) return false;

    const actionTs = new Date(actionAt).getTime();
    if (Number.isNaN(actionTs)) return false;

    return now.getTime() - actionTs < LOGISTICS_CALLBACK_DEBOUNCE_MS;
}

export function isDuplicateParcelReject(
    lastRejectionAt: Date | string | null | undefined,
    now: Date = new Date(),
) {
    return isRecentLogisticsAction(lastRejectionAt, now);
}

export function isDuplicateParcelAccept(
    acceptedAt: Date | string | null | undefined,
    now: Date = new Date(),
) {
    return isRecentLogisticsAction(acceptedAt, now);
}

export function shouldEscalateRejectedParcel(previousRejectionCount: number, nextRejectionCount: number) {
    return previousRejectionCount < 2 && nextRejectionCount >= 2;
}

export function getParcelRejectConfirmationText(alreadyProcessed: boolean) {
    if (alreadyProcessed) {
        return `✅ <b>Відмову вже зафіксовано.</b>\n\nПовторно натискати не потрібно. Посилка залишається у списку локації, її зможе забрати інша фотографиня.`;
    }

    return `✅ <b>Відмову зафіксовано.</b>\n\nПосилка залишається у списку локації, її зможе забрати інша фотографиня. Повторно натискати не потрібно.`;
}

/**
 * Посылка уже сдана: фото ушли саппорту, черновик очищен.
 *
 * Читается из самой посылки, а не из сессии: после успешного «Готово» черновик
 * удаляется, поэтому пустой черновик сам по себе ничего не говорит — он выглядит
 * одинаково и когда фото не присылали, и когда их только что приняли. Состояние
 * посылки переживает и очистку черновика, и потерю сессии в Redis.
 */
export function isParcelPhotoAlreadySubmitted(
    status: string | null | undefined,
    contentPhotoIds: string[] | null | undefined,
) {
    return status === "VERIFYING" && (contentPhotoIds?.length ?? 0) > 0;
}

export function getParcelPhotoAlreadySubmittedText(photoCount: number) {
    return `✅ Фото вже передано сапорту: <b>${photoCount}</b>.\n\nПовторно надсилати не потрібно — чекай підтвердження. ✨`;
}

export function isDuplicateManualProxyRequest(
    lastAttemptAt: Date | string | null | undefined,
    trusteeError: string | null | undefined,
    requestedPhone: string,
    storedPhone: string | null | undefined,
    now: Date = new Date(),
) {
    if (trusteeError !== "MANUAL_PROXY_REQUESTED") return false;
    if (storedPhone !== requestedPhone) return false;

    return isRecentLogisticsAction(lastAttemptAt, now);
}

export function getManualProxyConfirmationText(alreadyProcessed: boolean) {
    if (alreadyProcessed) {
        return `✅ Запит на ручне доручення вже передано сапорту.\n\nПовторно натискати не потрібно. Щойно доручення підтвердять, я напишу, що можна забирати посилку.\n\nЯкщо чекаєш довго, натисни «Доручення досі немає» — я нагадаю підтримці.`;
    }

    return `✅ Номер збережено, передаю сапорту задачу на ручне оформлення доручення в Новій Пошті.\n\nЩойно доручення підтвердять, я напишу, що можна забирати посилку.\n\nЯкщо чекаєш довго, натисни «Доручення досі немає» — я нагадаю підтримці.`;
}
