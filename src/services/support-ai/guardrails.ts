import { ADMIN_IDS, CO_FOUNDER_IDS, HR_IDS, SUPPORT_IDS } from "../../config.js";
import prisma from "../../db/core.js";
import type { DraftResult } from "./drafter.js";

/**
 * Жорсткі правила після відповіді моделі — код, а не лише інструкція в промпті.
 * Будь-яке порушення → needsHuman: у Copilot чернетка з «⚠ check», в Autopilot — утримання.
 */

export const PERMISSION_REPLY = "Зараз уточнимо й напишемо";
const PERMISSION_HINT = "needs your decision";

/** Канали компанії в Telegram, на які можна давати посилання (без `t.me/`, нижній регістр). Порожньо, доки власник не назве. */
export const COMPANY_TELEGRAM_CHANNELS: readonly string[] = [];
const ALLOWED_DOMAIN = "playphoto.com.ua";

const L = "\\p{L}";
const MONEY = new RegExp(
    `\\d[\\d\\s.,]*\\s*(?:грн|₴|uah|usd|eur|\\$|€|гривн${L}*|гривень|долар${L}*|євро)(?!${L})|[₴$€]\\s*\\d`,
    "iu",
);
const PIN_WORD = `(?<!${L})(?:пін|pin|код|пароль|password)`;
/** Слово «пін/код», а поруч (до 20 знаків до чи після) — 4–8 цифр. */
const PIN = new RegExp(
    `${PIN_WORD}[^\\d\\n]{0,20}?\\d{4,8}(?!\\d)|(?<!\\d)\\d{4,8}(?!\\d)[^\\d\\n]{0,20}?${PIN_WORD}`,
    "iu",
);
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
/** Посилання зі схемою (будь-якою: http, tg, ftp…). */
const SCHEMED_LINK = /(?<![\p{L}\d])[a-z][a-z\d+.-]*:\/\/[^\s<>"']+/giu;
/** Будь-що схоже на домен, також кириличний (.укр): label.label…tld з необов'язковим шляхом. */
const DOMAIN_LIKE = /(?<![\p{L}\d@._-])(?:[\p{L}\d-]+\.)+\p{L}{2,}(?![\p{L}\d-])(?:[/?#\\][^\s<>"']*)?/giu;
/** Нік Telegram. */
/** Будь-яка адреса пошти — теж «посилання» поза білим списком. */
const EMAIL = /[\p{L}\d._%+-]+@[\p{L}\d-]+(?:\.[\p{L}\d-]+)+/u;
const HANDLE = /(?<![\p{L}\d_.])@[A-Za-z][A-Za-z\d_]{4,31}(?![A-Za-z\d_])/gu;
/** «photo.jpg» — назва файлу, не посилання. */
const FILE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "heic", "webp", "gif", "pdf", "doc", "docx", "xls", "xlsx", "txt", "zip", "mp4", "mov", "cr2", "cr3", "raw", "exe", "lnk"]);

const TRAILING_PUNCTUATION = /[.,!?:;)»"']+$/u;

function isAllowedHandle(handle: string): boolean {
    return COMPANY_TELEGRAM_CHANNELS.includes(handle.slice(1).toLowerCase());
}

/**
 * Дозволено лише https?/без схеми на playphoto.com.ua (і піддомени) та t.me/<канал компанії>.
 * Сирий текст із `@`/`\` до шляху чи `?`/`#` перед першим `/` — відмова (обхід через userinfo тощо).
 */
export function isAllowedLink(raw: string): boolean {
    const link = raw.replace(TRAILING_PUNCTUATION, "");
    const scheme = /^([a-z][a-z\d+.-]*):\/\//i.exec(link);
    if (scheme && !/^https?$/i.test(scheme[1]!)) return false;
    const rest = scheme ? link.slice(scheme[0].length) : link;
    const slash = rest.indexOf("/");
    const authority = slash === -1 ? rest : rest.slice(0, slash);
    if (/[@\\?#]/.test(authority)) return false;
    let url: URL;
    try {
        url = new URL(scheme ? link : `https://${link}`);
    } catch {
        return false;
    }
    const host = url.hostname.toLowerCase();
    if (host === ALLOWED_DOMAIN || host.endsWith(`.${ALLOWED_DOMAIN}`)) return true;
    if (host === "t.me") {
        const channel = url.pathname.split("/")[1]?.toLowerCase() ?? "";
        return COMPANY_TELEGRAM_CHANNELS.includes(channel);
    }
    return false;
}

function isFileName(token: string): boolean {
    if (/[/?#\\]/.test(token)) return false;
    const ext = token.replace(TRAILING_PUNCTUATION, "").split(".").pop()?.toLowerCase() ?? "";
    return FILE_EXTENSIONS.has(ext);
}

/** Скорочення на кшталт «т.ін.», «м.Київ»: перша частина — одна кирилична літера. */
function isCyrillicAbbreviation(token: string): boolean {
    return /^\p{Script=Cyrillic}\./u.test(token);
}

/**
 * Точні шляхи полів живого стану (SupportLiveState в aws-business-client.ts), які hint може цитувати:
 * «printer.notReady» — не домен. Лише ці два сегменти, з урахуванням регістру; будь-що інше
 * («printer.evil.com», «till.example.ua») перевіряється як посилання.
 */
const LIVE_STATE_FIELDS = new Set([
    ...["publicId", "name", "city"].map(f => `location.${f}`),
    ...["shiftStartsAt", "shiftEndsAt", "tillShiftOpen", "tillShiftOpenedAt", "colleaguesOnShift"].map(f => `today.${f}`),
    ...["kind", "online", "minutesSinceHeartbeat", "agentVersion", "photoWindowVersion", "usbRead", "photoWindowUpdateState"].map(f => `devices.${f}`),
    ...["code", "since", "detail"].map(f => `issues.${f}`),
    ...["model", "boxPercent", "platenPercent", "state", "failedJobsToday", "notReady"].map(f => `printer.${f}`),
    ...["pendingSales", "oldestPendingAt"].map(f => `till.${f}`),
    ...["stuckUploading", "returned"].map(f => `deliveries.${f}`),
    ...["inTransit", "arrivedAwaitingReceipt"].map(f => `parcels.${f}`),
    ...["status", "shiftDate"].map(f => `replacement.${f}`),
    ...["lastSuccessAt", "failuresLastHour", "lastFailureReason"].map(f => `deviceLogin.${f}`),
]);

function isLiveStateField(token: string): boolean {
    return LIVE_STATE_FIELDS.has(token.replace(TRAILING_PUNCTUATION, ""));
}

/**
 * Закрито за замовчуванням: усе, що схоже на посилання, домен чи нік, і не в білому списку.
 * `liveStateFields` — лише для hint: назви полів живого стану не вважаються доменами.
 */
export function hasForbiddenLink(text: string, opts: { liveStateFields?: boolean } = {}): boolean {
    if (EMAIL.test(text)) return true;
    const schemed = [...text.matchAll(SCHEMED_LINK)].map(m => m[0]);
    if (schemed.some(link => !isAllowedLink(link))) return true;
    const rest = text.replace(SCHEMED_LINK, " ");
    const domains = [...rest.matchAll(DOMAIN_LIKE)].map(m => m[0]).filter(t => !isFileName(t) && !isCyrillicAbbreviation(t))
        .filter(t => !(opts.liveStateFields && isLiveStateField(t)));
    if (domains.some(link => !isAllowedLink(link))) return true;
    return [...rest.matchAll(HANDLE)].some(m => !isAllowedHandle(m[0]));
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Відмінкові закінчення; «ої»/«ій» — для прикметникових прізвищ (Кузнєцової, Ковальській). */
const CYRILLIC_ENDINGS = ["", "а", "я", "и", "і", "ї", "у", "ю", "о", "е", "є", "ою", "ею", "єю", "ої", "ій", "ові", "еві", "єві", "ом", "ем", "єм", "ь", "й"];
/** Для імен з 3 літер (Оля, Іра, Яна) — лише закінчення імен на -а/-я, щоб не чіпляти звичайні слова. */
const SHORT_ENDINGS: Record<string, string[]> = { а: ["а", "и", "і", "у", "ою", "о"], я: ["я", "і", "ї", "ю", "ею", "єю", "є"] };
/** Чергування в кличному: Олег → Олеже, Марко → Марку тощо. */
const VOCATIVE_ALTERNATION: Record<string, string> = { г: "ж", к: "ч", х: "ш" };
const APOSTROPHE = /['ʼ’]/u;
const CYRILLIC_NAME = /^[\p{Script=Cyrillic}'ʼ’]+$/u;

const letterCount = (s: string) => [...s].filter(ch => /\p{L}/u.test(ch)).length;
/** Апостроф у імені збігається з будь-яким із трьох написань: Дар'я = Дарʼя = Дар’я. */
const nameSource = (s: string) => [...s].map(ch => (APOSTROPHE.test(ch) ? "['ʼ’]" : escape(ch))).join("");
const alternatives = (endings: string[]) => [...endings].sort((a, b) => b.length - a.length).map(escape).join("|");

/**
 * Форми імені в тексті. Кириличне ім'я від 4 літер — основа (без кінцевої голосної/ь/й,
 * не коротша за 3 літери) + відмінкове закінчення з переліку: Ігор/Ігоря/Ігорю, Олег/Олеже,
 * Рина/Рині, Дар'я/Дар'ї. Довільне `основа\p{L}{0,3}` не годиться: «Рина» ловила б «ринку».
 * Ім'я з 3 літер на -а/-я — основа з 2 літер + короткий перелік (Оля/Олі/Олею). Інші — як є.
 */
function namePatternSource(name: string): string {
    if (!CYRILLIC_NAME.test(name)) return nameSource(name);
    const last = name.slice(-1);
    if (letterCount(name) === 3) {
        const short = SHORT_ENDINGS[last];
        return short ? `${nameSource(name.slice(0, -1))}(?:${alternatives(short)})` : nameSource(name);
    }
    if (letterCount(name) < 3) return nameSource(name);
    const stem = /[аеєиіїоуюяьй]$/u.test(name) ? name.slice(0, -1) : name;
    if (letterCount(stem) < 3) return nameSource(name);
    const alternated = VOCATIVE_ALTERNATION[stem.slice(-1)];
    const vocative = alternated ? `|${nameSource(stem.slice(0, -1) + alternated)}е` : "";
    return `${nameSource(stem)}(?:${alternatives(CYRILLIC_ENDINGS)})${vocative}`;
}

function namePattern(teamNames: string[]): RegExp | null {
    const sources = [...new Set(teamNames)].map(namePatternSource);
    if (sources.length === 0) return null;
    return new RegExp(`(?<!${L})(?:${sources.join("|")})(?!${L})`, "iu");
}

function violations(text: string, names: RegExp | null): string[] {
    const found: string[] = [];
    if (MONEY.test(text)) found.push("money");
    if (PIN.test(text)) found.push("pin_code");
    if (CARD.test(text)) found.push("card_number");
    if (PAYOUT_DATE.test(text)) found.push("payout_date");
    if (REPLACEMENT_FOUND.test(text)) found.push("replacement_found");
    if (hasForbiddenLink(text)) found.push("link");
    if (names?.test(text)) found.push("person_name");
    return found;
}

export function enforceGuardrails(r: DraftResult, teamNames: string[]): DraftResult & { flagged: string[] } {
    const names = namePattern(teamNames);
    const flagged = [
        ...(r.reply ? violations(r.reply, names) : []),
        ...(names?.test(r.hint) ? ["person_name_in_hint"] : []),
        ...(hasForbiddenLink(r.hint, { liveStateFields: true }) ? ["link_in_hint"] : []),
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

/** Слова з Telegram-імен команди, що не є іменами («Рина Support», «PlayPhoto Admin»). */
const NOT_NAMES = new Set([
    "playphoto", "play", "photo", "support", "admin", "manager", "team", "bot", "office", "hr",
    "підтримка", "фото", "адмін", "менеджер", "менеджерка", "команда", "офіс", "плейфото",
    "поддержка", "админ",
    // Імена й прізвища, що збігаються зі звичайними словами відповіді (у формах namePatternSource):
    // «надія є», «віру», «слава Україні», «миру», «любові»; «Надя» → «над», «Валя» → «вал»
    // (вал принтера), «Ніка» → «нік», «Віка» → «вік», «Дана» → «дані», «Мороз» → «мороз».
    // Людину з таким ім'ям правило не впізнає — ціна меншої кількості хибних утримань.
    "віра", "надія", "любов", "слава", "мир", "надя", "валя", "ніка", "віка", "дана", "мороз",
]);

/** Слова імені/прізвища: нижній регістр, лише літери (з апострофом), від 3 літер. */
export function nameTokens(...values: (string | null | undefined)[]): string[] {
    return values
        .flatMap(value => (value ?? "").toLowerCase().split(/[^\p{L}'ʼ’]+/u))
        .map(token => token.replace(/^['ʼ’]+|['ʼ’]+$/gu, ""))
        .filter(token => [...token].filter(ch => /\p{L}/u.test(ch)).length >= 3 && !NOT_NAMES.has(token));
}

/** Скільки живе список імен у пам'яті процесу. */
export const NAME_CACHE_MS = 10 * 60_000;

let nameCache: { at: number; tokens: string[] } | null = null;

/** Для тестів: наступний виклик прочитає базу. */
export function clearNameCache(): void {
    nameCache = null;
}

async function readNameTokens(): Promise<string[]> {
    const telegramIds = [...ADMIN_IDS, ...CO_FOUNDER_IDS, ...SUPPORT_IDS, ...HR_IDS].map(id => BigInt(id));
    // Команда — як раніше: Telegram-імена й ім'я з профілю.
    const team = await prisma.user.findMany({
        where: {
            OR: [
                { telegramId: { in: telegramIds } },
                { role: { in: ["ADMIN", "HR", "MENTOR"] } },
                { adminRole: { not: null } },
                { mentorProfile: { isNot: null } },
            ],
        },
        select: { firstName: true, lastName: true, staffProfile: { select: { fullName: true } } },
    });
    // Усі співробітниці з профілем, будь-який статус — лише staffProfile.fullName: Telegram-імена
    // фотографинь («Мама», «Фото Київ», ніки) дали б хибні збіги зі звичайними словами.
    const staff = await prisma.user.findMany({
        where: { staffProfile: { isNot: null } },
        select: { staffProfile: { select: { fullName: true } } },
    });
    return [...new Set([
        ...team.flatMap(user => nameTokens(user.firstName, user.lastName, user.staffProfile?.fullName)),
        ...staff.flatMap(user => nameTokens(user.staffProfile?.fullName)),
    ])];
}

/**
 * Імена команди (ADMIN/CO_FOUNDER/SUPPORT/HR з конфігу, ролі ADMIN/HR/MENTOR, адмінські ролі;
 * Telegram-імена й профіль) і всіх співробітниць з профілем у базі бота (лише ПІБ профілю). Список кешується на 10 хв. Ім'я самої
 * фотографині не входить: звертатися до неї можна.
 */
export async function loadTeamNames(photographerFirstName: string | null): Promise<string[]> {
    const now = Date.now();
    if (!nameCache || now - nameCache.at >= NAME_CACHE_MS) {
        nameCache = { at: now, tokens: await readNameTokens() };
    }
    const own = new Set(nameTokens(photographerFirstName));
    return nameCache.tokens.filter(name => !own.has(name));
}
