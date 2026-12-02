import { InlineKeyboard } from "grammy";
import type { SeekerChatState } from "@prisma/client";
import { TELEGRAM_MESSAGE_LIMIT } from "../constants/telegram-limits.js";
import { ukPlural } from "../utils/uk-plural.js";
import type { OurCity } from "./classifier.js";
import { messageUrl, profileUrl } from "./links.js";
import type { SeekerHitView } from "./repository.js";

export interface CardView {
    text: string;
    reply_markup: InlineKeyboard;
}

export interface CityRow {
    key: string;
    uk: string;
    active: boolean;
    chatCount: number;
}

export interface ChatRow {
    id: string;
    title: string | null;
    username: string | null;
    city: string;
    cityUk: string;
    active: boolean;
    state: SeekerChatState;
    stateDetail: string | null;
}

/**
 * Тексти повідомлення «Вступаємо…» в особистому чаті. Підсумок (вступили / чекаємо / не вийшло / вийшли)
 * пише лише читач (seeker-main); обробник налаштувань — тільки «Ще вступаємо…» по тайм-ауту.
 */
const SEEKER_FAILED = "Не вийшло";

/** Єдині тексти стану вступу: і в повідомленні того, хто додав чат, і на екрані чату. */
export const SEEKER_CHAT_TEXTS = {
    joining: "Вступаємо…",
    stillJoining: "Ще вступаємо, результат прийде сюди",
    joined: "Вступили, читаємо з цієї хвилини",
    awaiting: "Чат закритий, чекаємо схвалення адміна",
    failedShort: SEEKER_FAILED,
    failed: (reason: string) => `${SEEKER_FAILED}: ${reason}`,
    left: "Вийшли з чату",
    approvalExpired: "Адмін не схвалив за 14 днів",
} as const;

/** Скільки секунд-вікно «Скасувати» живе після відмітки (мс). */
export const SEEKER_UNDO_MS = 8000;

const ELLIPSIS = "…";

function esc(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const SHORT_MAX = 64;

/** Обрізає довгий рядок за символами Unicode (без розрізання сурогатних пар). */
function short(text: string, max = SHORT_MAX): string {
    const chars = Array.from(text);
    return chars.length <= max ? text : chars.slice(0, max - 1).join("").trimEnd() + ELLIPSIS;
}

function chatLabel(chat: { title: string | null; username: string | null }): string {
    return short(chat.title ?? (chat.username ? `@${chat.username}` : "Чат без назви"));
}

function authorName(hit: SeekerHitView): string {
    return short(hit.authorName?.trim() || "Без імені");
}

function kyivTime(date: Date | null): string {
    if (!date) return "";
    return new Intl.DateTimeFormat("uk-UA", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Europe/Kyiv" }).format(date);
}

/** Текст цілком; якщо не влазить у ліміт Telegram — обрізається разом із шапкою. */
function fitMessage(head: string, quoted: string | null): string {
    const build = (body: string | null, cut = false) => head + (body === null ? "" : `\n«${esc(body)}${cut ? "" : "»"}`);
    if (quoted === null) return build(null);
    let full = build(quoted);
    if (full.length <= TELEGRAM_MESSAGE_LIMIT) return full;
    const chars = Array.from(quoted);
    let lo = 0;
    let hi = chars.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (build(chars.slice(0, mid).join("").trimEnd() + ELLIPSIS, true).length <= TELEGRAM_MESSAGE_LIMIT) lo = mid;
        else hi = mid - 1;
    }
    return build(chars.slice(0, lo).join("").trimEnd() + ELLIPSIS, true);
}

export function renderHitCard(hit: SeekerHitView): CardView {
    const nick = hit.authorUsername;
    const lines = [`🔎 ${esc(short(hit.cityUk))} · «${esc(chatLabel({ title: hit.chatTitle, username: hit.chatUsername }))}»`];
    lines.push(nick ? `${esc(authorName(hit))} (@${esc(short(nick))})` : `${esc(authorName(hit))} · без ніка — написати можна через чат`);

    const marks: string[] = [];
    if (hit.verdict === "UNCHECKED") marks.push("не перевірено");
    if (hit.authorStatus === "CANDIDATE") marks.push("вже є в анкетах");
    if (hit.authorStatus === "FORMER_STAFF" && hit.formerStaffNote) marks.push(esc(short(hit.formerStaffNote, 200)));
    if (marks.length) lines.push(marks.join(" · "));

    if (hit.repeatChatTitles.length) {
        const shown = hit.repeatChatTitles.slice(0, 3).map((t) => esc(short(t)));
        const more = hit.repeatChatTitles.length - shown.length;
        lines.push(`Також писала в: ${shown.join(", ")}${more > 0 ? ` та ще ${more}` : ""}`);
    }
    const text = fitMessage(lines.join("\n"), hit.text);

    const kb = new InlineKeyboard();
    const link = hit.chatTgId !== null ? messageUrl(hit.chatUsername, hit.chatTgId, hit.tgMessageId) : null;
    const profile = profileUrl(nick);
    if (profile) kb.url("Профіль", profile);
    else if (link) kb.url("Чат", link);
    if (profile && link) kb.url("Повідомлення", link);
    if (profile || link) kb.row();
    kb.text("Написала", `sk:c:${hit.id}`).text("Не підходить", `sk:r:${hit.id}`);
    return { text, reply_markup: kb };
}

export function renderHitCollapsed(hit: SeekerHitView, withUndo: boolean): CardView {
    const who = esc(hit.handledByName ?? "");
    const time = kyivTime(hit.handledAt);
    const name = esc(authorName(hit));
    const text =
        hit.status === "REJECTED"
            ? `✕ ${name} · не підходить · ${who}, ${time}`
            : `✓ ${name} · написала ${who}, ${time}`;
    const kb = new InlineKeyboard();
    if (withUndo) kb.text("Скасувати", `sk:u:${hit.id}`);
    return { text, reply_markup: kb };
}

const chatsWord = (n: number) => `${n} ${ukPlural(n, { one: "чат", few: "чати", many: "чатів" })}`;

export function renderSettingsHome(cities: CityRow[]): CardView {
    const kb = new InlineKeyboard();
    for (const c of cities) {
        const state = c.active ? "шукаємо" : "на паузі";
        const hint = c.chatCount === 0 ? " · додайте чат" : "";
        kb.text(`${c.uk} · ${state}${hint}`, `sk:city:${c.key}`).row();
    }
    kb.text("+ Додати чат", "sk:add");
    const text = cities.length ? "<b>Пошук людей</b>" : "<b>Пошук людей</b>\n\nМіст поки немає.";
    return { text, reply_markup: kb };
}

export function renderCityScreen(city: CityRow, chats: ChatRow[]): CardView {
    const state = city.active ? "Шукаємо" : "На паузі";
    const lines = [`<b>${esc(city.uk)}</b>`, `${state} · ${chatsWord(city.chatCount)}`];
    if (city.chatCount === 0) lines.push("", "Додайте чат, щоб почати шукати.");
    const kb = new InlineKeyboard();
    kb.text(city.active ? "Призупинити" : "Відновити", `sk:ct:${city.key}`).row();
    for (const ch of chats) {
        kb.text(`${chatLabel(ch)}${ch.active ? "" : " · пауза"}`, `sk:chat:${ch.id}`).row();
    }
    kb.text("← Назад", "sk:home");
    return { text: lines.join("\n"), reply_markup: kb };
}

function stateWords(chat: ChatRow): string {
    const detail = chat.stateDetail ? ` (${esc(chat.stateDetail)})` : "";
    switch (chat.state) {
        case "JOINED":
            return chat.active ? "читаємо" : "на паузі";
        case "PENDING_JOIN":
            return "вступаємо…";
        case "AWAITING_APPROVAL":
            return `чекаємо схвалення адміна${detail}`;
        case "FAILED":
            return chat.stateDetail ? SEEKER_CHAT_TEXTS.failed(esc(chat.stateDetail)) : SEEKER_CHAT_TEXTS.failedShort;
        case "PENDING_LEAVE":
            return "виходимо з чату…";
        case "LEFT":
            return "вийшли з чату";
    }
}

export function renderChatScreen(chat: ChatRow, stats: { hits7d: number; contacted7d: number }): CardView {
    const lines = [
        `<b>${esc(chatLabel(chat))}</b>`,
        `Місто: ${esc(chat.cityUk)}`,
        `Стан: ${stateWords(chat)}`,
        "",
        `За 7 днів: ${stats.hits7d} ${ukPlural(stats.hits7d, { one: "сповіщення", few: "сповіщення", many: "сповіщень" })}, відмічено «Написала» — ${stats.contacted7d}`,
    ];
    const kb = new InlineKeyboard()
        .text(chat.active ? "Призупинити" : "Відновити", `sk:cht:${chat.id}`)
        .row()
        .text("Перенести в інше місто", `sk:mv:${chat.id}`)
        .row()
        .text("Видалити", `sk:del:${chat.id}`)
        .row()
        .text("← Назад", `sk:city:${chat.city}`);
    return { text: lines.join("\n"), reply_markup: kb };
}

export function renderDeleteConfirm(chat: ChatRow): CardView {
    const kb = new InlineKeyboard().text("Видалити", `sk:delok:${chat.id}`).row().text("← Назад", `sk:chat:${chat.id}`);
    return { text: `Видалити чат <b>${esc(chatLabel(chat))}</b>? Читач вийде з нього.`, reply_markup: kb };
}

export function renderCityPicker(cities: OurCity[], purpose: "add" | { moveChatId: string }): CardView {
    const kb = new InlineKeyboard();
    for (const c of cities) {
        kb.text(c.uk, purpose === "add" ? `sk:addc:${c.key}` : `sk:mvto:${purpose.moveChatId}:${c.key}`).row();
    }
    kb.text("← Назад", purpose === "add" ? "sk:home" : `sk:chat:${purpose.moveChatId}`);
    const text = purpose === "add" ? "<b>У якому місті цей чат?</b>" : "<b>У яке місто перенести чат?</b>";
    return { text, reply_markup: kb };
}

/** Посилання на анкету для людини: рекрутер пише своїми словами, переходи рахуються як джерело Radar. */
export function renderCandidateLink(botUsername: string): string {
    return `https://t.me/${botUsername}?start=source_radar`;
}

/** Закріплене повідомлення групи: вхід у налаштування і одне посилання на анкету, яке копіюється дотиком. */
export function renderGroupPin(botUsername: string): string {
    return [
        "<b>Пошук людей</b>",
        "",
        "Посилання на анкету — торкніться, щоб скопіювати, і вставте у своє повідомлення:",
        `<code>${esc(renderCandidateLink(botUsername))}</code>`,
    ].join("\n");
}
