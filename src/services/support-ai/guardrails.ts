import { ADMIN_IDS, CO_FOUNDER_IDS, HR_IDS, SUPPORT_IDS } from "../../config.js";
import prisma from "../../db/core.js";
import type { DraftResult } from "./drafter.js";

/**
 * Жорсткі правила після відповіді моделі — код, а не лише інструкція в промпті.
 * Будь-яке порушення → needsHuman: у Copilot чернетка з «⚠ check», в Autopilot — утримання.
 */

export const PERMISSION_REPLY = "Зараз уточню й напишу";
const PERMISSION_HINT = "needs your decision";

/** Канали компанії в Telegram, на які можна давати посилання (без `t.me/`, нижній регістр). Порожньо, доки власник не назве. */
export const COMPANY_TELEGRAM_CHANNELS: readonly string[] = [];
const ALLOWED_DOMAIN = "playphoto.com.ua";

const L = "\\p{L}";
const MONEY = new RegExp(
    `\\d[\\d\\s.,]*\\s*(?:грн|₴|uah|usd|eur|\\$|€|гривн${L}*|гривень|долар${L}*|євро)(?!${L})|[₴$€]\\s*\\d`,
    "iu",
);
const PIN = new RegExp(`(?<!${L})(?:пін|pin|код|пароль|password)[^\\d\\n]{0,20}?\\d{4,8}(?!\\d)`, "iu");
const CARD = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/u;
const MONTHS = "січ|лют|берез|квіт|трав|черв|лип|серп|верес|жовт|листопад|груд";
const DAYS = "понеділ|вівтор|серед|четвер|п.ятниц|субот|неділ|завтра|сьогодні|післязавтра";
/** Слово про виплату, а за ним у тому ж реченні — дата, день тижня чи «через N днів». */
const PAYOUT_DATE = new RegExp(
    `(?:виплат${L}*|зарплат${L}*|гроші\\s+прийдуть)[^.!?\\n]{0,40}?` +
        `(?:\\d{1,2}[./]\\d{1,2}|\\d{1,2}(?:-?го)?\\s+(?:${MONTHS})|${DAYS}|через\\s+\\d+\\s+(?:дн|год))`,
    "iu",
);
const REPLACEMENT_FOUND = new RegExp(`замін${L}*\\s+(?:вже\\s+|теж\\s+)?знайд${L}*|знайш${L}*\\s+(?:тобі\\s+)?замін${L}*`, "iu");
/** Схема/www/t.me або голий домен із поширеною зоною. */
const LINK = /\b(?:https?:\/\/[^\s<>"']+|www\.[^\s<>"']+|t\.me\/[^\s<>"']+|(?:[a-z0-9-]+\.)+(?:com|net|org|ua|ru|me|io|ly|gl|link|info|app|site|online|xyz)(?:\/[^\s<>"']*)?)/giu;

function hostAndPath(link: string): { host: string; path: string } {
    const bare = link.replace(/^https?:\/\//i, "").replace(/[.,!?)»]+$/u, "");
    const slash = bare.indexOf("/");
    const host = (slash === -1 ? bare : bare.slice(0, slash)).toLowerCase().replace(/^www\./, "");
    return { host, path: slash === -1 ? "" : bare.slice(slash + 1) };
}

function isAllowedLink(link: string): boolean {
    const { host, path } = hostAndPath(link);
    if (host === ALLOWED_DOMAIN || host.endsWith(`.${ALLOWED_DOMAIN}`)) return true;
    if (host === "t.me") {
        const channel = path.split(/[/?#]/)[0]?.toLowerCase() ?? "";
        return COMPANY_TELEGRAM_CHANNELS.includes(channel);
    }
    return false;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Відмінкові форми імені: «Рина» → рину, рині…; «Олег» → олега, олегу… — щоб «передам Рині» теж ловилось. */
function nameForms(name: string): string[] {
    const stem = name.slice(0, -1);
    if (name.endsWith("а")) return [name, ...["и", "і", "у", "ою", "о"].map(e => stem + e)];
    if (name.endsWith("я")) return [name, ...["і", "ю", "ею", "є", "ї", "єю"].map(e => stem + e)];
    if (name.endsWith("й")) return [name, ...["я", "ю", "єві", "ям", "єм", "ї"].map(e => stem + e)];
    if (/[бвгґджзклмнпрстфхцчшщ]$/u.test(name)) return [name, ...["а", "у", "ові", "ом", "е", "і"].map(e => name + e)];
    return [name];
}

function namePattern(teamNames: string[]): RegExp | null {
    const forms = [...new Set(teamNames.flatMap(nameForms))].sort((a, b) => b.length - a.length).map(escape);
    if (forms.length === 0) return null;
    return new RegExp(`(?<!${L})(?:${forms.join("|")})(?!${L})`, "iu");
}

function violations(text: string, names: RegExp | null): string[] {
    const found: string[] = [];
    if (MONEY.test(text)) found.push("money");
    if (PIN.test(text)) found.push("pin_code");
    if (CARD.test(text)) found.push("card_number");
    if (PAYOUT_DATE.test(text)) found.push("payout_date");
    if (REPLACEMENT_FOUND.test(text)) found.push("replacement_found");
    if ([...text.matchAll(LINK)].some(match => !isAllowedLink(match[0]))) found.push("link");
    if (names?.test(text)) found.push("person_name");
    return found;
}

export function enforceGuardrails(r: DraftResult, teamNames: string[]): DraftResult & { flagged: string[] } {
    const names = namePattern(teamNames);
    const flagged = [
        ...(r.reply ? violations(r.reply, names) : []),
        ...(names?.test(r.hint) ? ["person_name_in_hint"] : []),
    ];
    const result: DraftResult = { ...r };
    if (flagged.length > 0) result.needsHuman = true;
    if (r.category === "permission") {
        result.needsHuman = true;
        if (result.reply !== null) result.reply = PERMISSION_REPLY;
        if (!result.hint.toLowerCase().includes(PERMISSION_HINT)) {
            result.hint = result.hint ? `${result.hint} · ${PERMISSION_HINT}` : PERMISSION_HINT;
        }
    }
    return { ...result, flagged };
}

/** Слова імені/прізвища: нижній регістр, лише літери (з апострофом), від 3 літер. */
export function nameTokens(...values: (string | null | undefined)[]): string[] {
    return values
        .flatMap(value => (value ?? "").toLowerCase().split(/[^\p{L}'ʼ’]+/u))
        .map(token => token.replace(/^['ʼ’]+|['ʼ’]+$/gu, ""))
        .filter(token => [...token].filter(ch => /\p{L}/u.test(ch)).length >= 3);
}

/**
 * Імена команди (ADMIN/CO_FOUNDER/SUPPORT/HR з конфігу, а також ролі ADMIN/HR/MENTOR
 * і адмінські ролі в базі бота). Ім'я самої фотографині не входить: звертатися до неї можна.
 */
export async function loadTeamNames(photographerFirstName: string | null): Promise<string[]> {
    const telegramIds = [...ADMIN_IDS, ...CO_FOUNDER_IDS, ...SUPPORT_IDS, ...HR_IDS].map(id => BigInt(id));
    const users = await prisma.user.findMany({
        where: {
            OR: [
                { telegramId: { in: telegramIds } },
                { role: { in: ["ADMIN", "HR", "MENTOR"] } },
                { adminRole: { not: null } },
                { mentorProfile: { isNot: null } },
            ],
        },
        select: { firstName: true, lastName: true },
    });
    const own = new Set(nameTokens(photographerFirstName));
    return [...new Set(users.flatMap(user => nameTokens(user.firstName, user.lastName)))].filter(name => !own.has(name));
}
