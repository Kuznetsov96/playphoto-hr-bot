import { NP_RECIPIENT_PHONE } from "../config.js";
import logger from "../core/logger.js";
import { novaPoshtaService } from "./nova-poshta-service.js";
import { readNpPickupFact, type NpPickupFact } from "./parcel-pickup-gate.js";

/**
 * Скільки чекаємо НП, коли людина вже натиснула кнопку. Клієнт НП власного
 * тайм-ауту не має, а Telegram показує «годинник» на кнопці, поки обробник думає.
 * Не дочекались — UNKNOWN: людина отримує вибір, а не зависання.
 */
const NP_CHECK_TIMEOUT_MS = 6000;

/** Живий запит до НП по одній накладній: чи видано коробку. Помилка або мовчання — UNKNOWN. */
export async function fetchNpPickupFact(ttn: string): Promise<NpPickupFact> {
    let timer: NodeJS.Timeout | undefined;
    try {
        const timeout = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), NP_CHECK_TIMEOUT_MS);
        });
        const docs = await Promise.race([
            novaPoshtaService.trackParcels([{ DocumentNumber: ttn, Phone: NP_RECIPIENT_PHONE }]),
            timeout,
        ]);
        const doc = Array.isArray(docs) ? docs.find((item) => item?.Number === ttn) : undefined;
        return readNpPickupFact(doc);
    } catch (err) {
        logger.warn({ err, ttn }, "Logistics live Nova Poshta pick-up check failed");
        return { kind: "UNKNOWN" };
    } finally {
        if (timer) clearTimeout(timer);
    }
}
