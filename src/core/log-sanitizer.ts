import { ADMIN_TEXTS } from "../constants/admin-texts.js";
import { STAFF_TEXTS } from "../constants/staff-texts.js";
const MAX_LOG_TEXT_LENGTH = 160;

function truncate(value: string): string {
    if (value.length <= MAX_LOG_TEXT_LENGTH) return value;
    return `${value.slice(0, MAX_LOG_TEXT_LENGTH)}...`;
}

/**
 * Кандидат у телефони: 10–13 цифр з одиночними пробілами, дефісами чи дужками між ними,
 * необов’язковий «+» спереду. Двокрапка, крапка й тире не входять — час «15:00–16:00» і дата
 * «19.03.2030» не склеюються в один номер.
 */
const PHONE_CANDIDATE = /(?<![\d+])\+?\(?\d(?:[ ()-]{0,2}\d){9,12}(?!\d)/gu;

/**
 * Телефон → «…1301», як maskPhone вебаппа. Номером вважаємо запис із «+» або такий, що
 * починається з 0 чи 380. Голі 10–13 цифр (Telegram id, мітка часу в мс) лишаються — вони
 * потрібні для діагностики; список сум через пробіл («1600 1200 3000») — теж.
 */
function maskPhones(value: string): string {
    return value.replace(PHONE_CANDIDATE, (match) => {
        const digits = match.replace(/\D/gu, "");
        const phoneLike = match.startsWith("+") || /^\(?(0|380)/u.test(match);
        return phoneLike ? `…${digits.slice(-4)}` : match;
    });
}

/** Маскування до обрізання: інакше ножиці на 160-му символі лишили б початок номера. */
export function sanitizeTextForLogs(value?: string | null): string | null {
    if (!value) return null;
    return truncate(maskPhones(value.replace(/\s+/g, " ").trim()));
}

const MONEY_HEADINGS = [
    STAFF_TEXTS["money-title"],
    // Заголовок екрана реквізитів — перший рядок шаблону.
    STAFF_TEXTS["money-requisites"]({ amount: "", recipientName: "", iban: "", recipientCode: "", purpose: "" }).split("\n")[0] ?? "",
];
const MONEY_AMOUNT = /\d(?:[\d\u00A0 ]*\d)?(?:,\d{1,2})?[\u00A0 ]грн/gu;
const MONEY_IBAN = /UA\d{2}(?:[\u00A0 ]?\d){25}/gu;
const MONEY_CODE_LINE = /(Код отримувача:\s*(?:<code>)?)[^<\n]*/gu;

/**
 * Екрани «Готівка і зарплата» й «Реквізити для переказу»: у журнал не йдуть суми, IBAN
 * (лишається хвіст із 4 цифр) і код отримувача. Назву отримувача (власний ФОП компанії)
 * лишаємо. Викликати ДО sanitizeTextForLogs: той стискає пробіли й обрізає до 160 символів.
 */
export function maskMoneyScreen<T extends string | null | undefined>(text: T): T {
    if (!text || !MONEY_HEADINGS.some((heading) => text.startsWith(heading))) return text;
    return text
        .replace(MONEY_IBAN, (iban) => `UA•• … ${iban.replace(/\D/gu, "").slice(-4)}`)
        .replace(MONEY_CODE_LINE, "$1•••")
        .replace(MONEY_AMOUNT, "••• грн") as T;
}

const AD_HEADINGS = [ADMIN_TEXTS["ad-card-title"], ADMIN_TEXTS["ad-reminder-title"]];

/** Картка й нагадування HR: імена й ніки людей у журнал не йдуть, лишається заголовок. */
export function maskAdCard<T extends string | null | undefined>(text: T): T {
    const heading = text ? AD_HEADINGS.find((value) => text.startsWith(value)) : undefined;
    return heading === undefined ? text : `${heading}•••` as T;
}

export function sanitizeCallbackData(value?: string | null): string | null {
    if (!value) return null;
    const exactSafeActions = new Set([
        "no_slots_fit",
        "no_slots_available_ack",
        "training_no_slots_fit",
        "start_scheduling",
        "start_training_scheduling"
    ]);
    if (exactSafeActions.has(value)) return value;

    // Підписана кнопка cb:<код>:<payload>:<підпис> — код лишаємо, payload
    // (id слота) і підпис ні. Раніше в лог ішло голе «cb», і «Змінити час»,
    // «Скасувати запис», «Не планую продовжувати» були нерозрізнені — аудит
    // 01.10.2026 не зміг побачити, де саме кандидатки тиснуть двічі.
    const signed = value.match(/^cb:([a-z0-9]+):/i);
    if (signed) return `cb:${signed[1]}`;

    // Кнопка grammy-меню: <menuId>/<рядок>/<стовпчик>/<payload>/<відбиток>.
    // Відбиток — бінарне сміття в логах; меню й позиція кажуть, що натиснули.
    const menu = value.match(/^([a-z0-9-]+)\/(\d+)\/(\d+)\//i);
    if (menu) return `${menu[1]}/${menu[2]}/${menu[3]}`;

    const action = value.split(":")[0]?.split("_").slice(0, 3).join("_") || value;
    return truncate(action);
}

export function sanitizeChatLogEntry(contentType: string, value?: string | null): string | null {
    if (!value) return null;

    if (contentType === "contact") return "[CONTACT_REDACTED]";
    if (contentType === "location") return "[LOCATION_REDACTED]";
    if (contentType === "callback") return sanitizeCallbackData(value);

    return sanitizeTextForLogs(value);
}
