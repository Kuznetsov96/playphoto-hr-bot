import { InlineKeyboard } from "grammy";
import type { SeekerChatState } from "@prisma/client";
import { TELEGRAM_MESSAGE_LIMIT } from "../constants/telegram-limits.js";
import type { OurCity } from "./classifier.js";
import { messageUrl, profileUrl } from "./links.js";
import type { SeekerHitView } from "./repository.js";

export interface CardView {
    text: string;
    reply_markup: InlineKeyboard;
}

export interface CityRow {
    key: string;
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
    /** false — the chat's city is paused (unknown = searching). */
    cityActive?: boolean;
}

/** A row that is not joined yet and will not be while the chat or its city is paused. */
const pausedPending = (chat: ChatRow) => chat.state === "PENDING_JOIN" && (!chat.active || chat.cityActive === false);

/**
 * Тексти повідомлення «Вступаємо…» в особистому чаті. Підсумок (вступили / чекаємо / не вийшло / вийшли)
 * пише лише читач (seeker-main); обробник налаштувань — тільки «Ще вступаємо…» по тайм-ауту.
 */
const SEEKER_FAILED = "Failed";

/** Єдині тексти стану вступу: і в повідомленні того, хто додав чат, і на екрані чату. */
export const SEEKER_CHAT_TEXTS = {
    joining: "Joining…",
    stillJoining: "Still joining, the result will appear here",
    joined: "Joined, reading from now on",
    awaiting: "The chat is closed, waiting for admin approval",
    failedShort: SEEKER_FAILED,
    failed: (reason: string) => `${SEEKER_FAILED}: ${reason}`,
    left: "Left the chat",
    approvalExpired: "Admin did not approve within 14 days",
} as const;

/** Причина відмови, коли той самий чат уже доданий іншим рядком; такі рядки в списку міста не показуємо. */
export const DUPLICATE_CHAT_DETAIL = "Already added";
/** Той самий текст до перекладу: у базі ще можуть лежати такі рядки. */
const LEGACY_DUPLICATE_DETAIL = "Цей чат уже читаємо";

export const isDuplicateFailure = (chat: { state: SeekerChatState; stateDetail: string | null }) =>
    chat.state === "FAILED" && (chat.stateDetail === DUPLICATE_CHAT_DETAIL || chat.stateDetail === LEGACY_DUPLICATE_DETAIL);

/** The reader is no longer a member of a chat it read (captcha bot, kick, ban). */
export const REMOVED_DETAIL = "Removed from the chat (captcha or admin?)";
export const isRemovedFailure = (chat: { state: SeekerChatState; stateDetail: string | null }) =>
    chat.state === "FAILED" && chat.stateDetail === REMOVED_DETAIL;

/** A broadcast channel, not a group chat: never joined. */
export const CHANNEL_DETAIL = "This is a channel, not a chat";

/** PENDING_JOIN after "I passed the captcha": only a membership check, never a join. */
export const RECHECK_DETAIL = "recheck";

/** "I passed the captcha" — the same callback in the removed notice (DM and group) and on the chat screen. */
export const CAPTCHA_BUTTON = "I passed the captcha";
export const captchaCallback = (chatId: string) => `sk:cap:${chatId}`;
/** Те саме з екрана чату в налаштуваннях: після натискання екран перемальовується, а не втрачає кнопки. */
export const captchaScreenCallback = (chatId: string) => `sk:capc:${chatId}`;
export const captchaKeyboard = (chatId: string) => new InlineKeyboard().text(CAPTCHA_BUTTON, captchaCallback(chatId));

export const radarNotices = {
    removed: (label: string) =>
        `Removed from ${label}. Open the chat on the reader's phone, pass the captcha, then tap the button below.`,
    stillRemoved: (label: string) =>
        `The reader is still not in ${label}. Open the chat on the reader's phone, pass the captcha, then tap the button below.`,
    back: (label: string) => `Back in ${label} — reading again.`,
    restricted: (untilMs: number, nowMs: number) =>
        `Telegram limited the reader account for joining. Joins paused until ~${formatQueueTime(untilMs, nowMs)} (Kyiv time); reading continues.`,
    groupUnreachable: (error: string) => `Talent Radar can't post to the group: ${error}. Check that the bot is still an admin.`,
};

/** Marker kept in stateDetail of a PENDING_JOIN row that cannot be attempted yet: `queued:<epoch ms>`. */
const QUEUED_PREFIX = "queued:";
export const queuedDetail = (untilMs: number) => `${QUEUED_PREFIX}${untilMs}`;
/** A paused chat or city: the row waits for Resume, no time estimate. */
export const PAUSED_QUEUE_DETAIL = `${QUEUED_PREFIX}paused`;
/** Any queue marker (time or paused): the reader already told the person why the join waits. */
export const isQueueMarker = (detail: string | null) => !!detail?.startsWith(QUEUED_PREFIX);
export function queuedUntil(detail: string | null): number | null {
    if (!detail?.startsWith(QUEUED_PREFIX)) return null;
    const rest = detail.slice(QUEUED_PREFIX.length);
    if (!/^\d+$/.test(rest)) return null;
    const n = Number(rest);
    return Number.isFinite(n) ? n : null;
}

const kyivParts = (ms: number) => {
    const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date(ms));
    const get = (t: string) => p.find((x) => x.type === t)!.value;
    return { hm: `${get("hour") === "24" ? "00" : get("hour")}:${get("minute")}`, day: Date.UTC(Number(get("year")), Number(get("month")) - 1, Number(get("day"))), dm: `${get("day")}.${get("month")}` };
};

/** "17:21", "17:21 tomorrow" or "17:21 on 05.12" in Kyiv time, relative to now. */
export function formatQueueTime(ms: number, nowMs: number): string {
    const t = kyivParts(ms);
    const days = Math.round((t.day - kyivParts(nowMs).day) / 86_400_000);
    if (days <= 0) return t.hm;
    return days === 1 ? `${t.hm} tomorrow` : `${t.hm} on ${t.dm}`;
}

export const queuedText = {
    limit: (max: number, untilMs: number, nowMs: number) =>
        `Queued — daily join limit reached (${max} per day). Will join at about ${formatQueueTime(untilMs, nowMs)} (Kyiv time).`,
    flood: (untilMs: number, nowMs: number) =>
        `Queued — Telegram asked us to wait. Will try at about ${formatQueueTime(untilMs, nowMs)} (Kyiv time).`,
    restricted: (untilMs: number, nowMs: number) =>
        `Queued — Telegram limited joins for the reader account. Will try at about ${formatQueueTime(untilMs, nowMs)} (Kyiv time).`,
    window: (untilMs: number, nowMs: number) =>
        `Queued — the reader joins chats only 09:00–22:00 Kyiv time. Will join at about ${formatQueueTime(untilMs, nowMs)} (Kyiv time).`,
    generic: (untilMs: number, nowMs: number) => `Queued — will join at about ${formatQueueTime(untilMs, nowMs)} (Kyiv time).`,
    paused: "Queued — the chat or its city is paused. The reader will join after Resume.",
};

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
    return short(chat.title ?? (chat.username ? `@${chat.username}` : "Untitled chat"));
}

function authorName(hit: SeekerHitView): string {
    return short(hit.authorName?.trim() || "No name");
}

function kyivTime(date: Date | null): string {
    if (!date) return "";
    return new Intl.DateTimeFormat("uk-UA", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Europe/Kyiv" }).format(date);
}

/** Від цього віку повідомлення на момент картки під шапкою — коли його надіслано (догін, опитування). */
export const POSTED_NOTE_AFTER_MS = 30 * 60_000;

/** «posted 03.12 08:15» за Києвом, якщо повідомлення старше 30 хв на момент картки; інакше null. */
export function postedNote(postedAt: Date | null | undefined, cardAt: Date): string | null {
    if (!postedAt || cardAt.getTime() - postedAt.getTime() < POSTED_NOTE_AFTER_MS) return null;
    const parts = new Intl.DateTimeFormat("en-GB", {
        day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Kyiv",
    }).formatToParts(postedAt);
    const v = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    return `posted ${v("day")}.${v("month")} ${v("hour")}:${v("minute")}`;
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
    lines.push(nick ? `${esc(authorName(hit))} (@${esc(short(nick))})` : `${esc(authorName(hit))} · no username · message them via the chat`);

    const marks: string[] = [];
    if (hit.verdict === "UNCHECKED") marks.push("unchecked");
    if (hit.authorStatus === "CANDIDATE") marks.push("already a candidate");
    if (hit.authorStatus === "FORMER_STAFF" && hit.formerStaffNote) marks.push(esc(short(hit.formerStaffNote, 200)));
    const posted = postedNote(hit.postedAt, hit.createdAt ?? new Date());
    if (posted) marks.push(posted);
    if (marks.length) lines.push(marks.join(" · "));

    if (hit.repeatChatTitles.length) {
        const shown = hit.repeatChatTitles.slice(0, 3).map((t) => esc(short(t)));
        const more = hit.repeatChatTitles.length - shown.length;
        lines.push(`Also posted in: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`);
    }
    const text = fitMessage(lines.join("\n"), hit.text);

    const kb = new InlineKeyboard();
    const link = hit.chatTgId !== null ? messageUrl(hit.chatUsername, hit.chatTgId, hit.tgMessageId) : null;
    const profile = profileUrl(nick);
    if (profile) kb.url("Profile", profile);
    else if (link) kb.url("Chat", link);
    if (profile && link) kb.url("Message", link);
    if (profile || link) kb.row();
    kb.text("Contacted", `sk:c:${hit.id}`).text("Not a fit", `sk:r:${hit.id}`);
    return { text, reply_markup: kb };
}

export function renderHitCollapsed(hit: SeekerHitView, withUndo: boolean): CardView {
    const who = esc(hit.handledByName ?? "");
    const time = kyivTime(hit.handledAt);
    const name = esc(authorName(hit));
    const text =
        hit.status === "REJECTED"
            ? `✕ ${name} · not a fit · ${who}, ${time}`
            : `✓ ${name} · contacted by ${who}, ${time}`;
    const kb = new InlineKeyboard();
    if (withUndo) kb.text("Undo", `sk:u:${hit.id}`);
    return { text, reply_markup: kb };
}

const chatsWord = (n: number) => `${n} ${n === 1 ? "chat" : "chats"}`;

export function renderSettingsHome(cities: CityRow[], opts: { fromAdmin?: boolean } = {}): CardView {
    const kb = new InlineKeyboard();
    for (const c of cities) {
        const state = c.active ? "Searching" : "Paused";
        const hint = c.chatCount === 0 ? " · Add a chat" : "";
        kb.text(`${c.key} · ${state}${hint}`, `sk:city:${c.key}`).row();
    }
    kb.text("+ Add chat", "sk:add");
    if (opts.fromAdmin) kb.row().text("← Admin", "admin_radar_back");
    const text = cities.length ? "<b>Talent Radar</b>" : "<b>Talent Radar</b>\n\nNo cities yet.";
    return { text, reply_markup: kb };
}

/** Позначка в списку міста: усе, що не є «читаємо зараз», видно одразу. */
function listSuffix(chat: ChatRow): string {
    if (pausedPending(chat)) return " · paused";
    switch (chat.state) {
        case "JOINED":
            return chat.active ? "" : " · paused";
        case "AWAITING_APPROVAL":
            return " · awaiting approval";
        case "FAILED":
            return " · failed";
        case "PENDING_JOIN": {
            if (chat.stateDetail === RECHECK_DETAIL) return " · checking…";
            const q = queuedUntil(chat.stateDetail);
            return q === null || q <= Date.now() ? " · joining…" : ` · queued until ~${formatQueueTime(q, Date.now())}`;
        }
        case "PENDING_LEAVE":
            return " · leaving…";
        case "LEFT":
            return " · left";
    }
}

export function renderCityScreen(city: CityRow, chats: ChatRow[]): CardView {
    const state = city.active ? "Searching" : "Paused";
    const lines = [`<b>${esc(city.key)}</b>`, `${state} · ${chatsWord(city.chatCount)}`];
    if (city.chatCount === 0) lines.push("", "No chats yet.");
    const kb = new InlineKeyboard();
    kb.text("+ Add chat", `sk:addin:${city.key}`).row();
    kb.text(city.active ? "Pause" : "Resume", `sk:ct:${city.key}`).row();
    for (const ch of chats) {
        kb.text(`${chatLabel(ch)}${listSuffix({ ...ch, cityActive: city.active })}`, `sk:chat:${ch.id}`).row();
    }
    kb.text("← Back", "sk:home");
    return { text: lines.join("\n"), reply_markup: kb };
}

function stateWords(chat: ChatRow): string {
    if (pausedPending(chat)) return "paused, will join after Resume";
    const detail = chat.stateDetail ? ` (${esc(chat.stateDetail)})` : "";
    switch (chat.state) {
        case "JOINED":
            return chat.active ? "reading" : "paused";
        case "PENDING_JOIN": {
            if (chat.stateDetail === RECHECK_DETAIL) return "checking that the reader is back in the chat…";
            const q = queuedUntil(chat.stateDetail);
            return q === null || q <= Date.now() ? "joining…" : `queued until ~${formatQueueTime(q, Date.now())}`;
        }
        case "AWAITING_APPROVAL":
            return `waiting for admin approval${detail}`;
        case "FAILED":
            return chat.stateDetail ? SEEKER_CHAT_TEXTS.failed(esc(chat.stateDetail)) : SEEKER_CHAT_TEXTS.failedShort;
        case "PENDING_LEAVE":
            return "leaving the chat…";
        case "LEFT":
            return "left the chat";
    }
}

/** Чат уже доданий: показуємо його, а не створюємо другий. */
export function renderDuplicateChat(chat: ChatRow): CardView {
    const text = `Already added: <b>${esc(chatLabel(chat))}</b> · ${esc(chat.cityUk)} · ${stateWords(chat)}`;
    const kb = new InlineKeyboard().text("Open chat", `sk:chat:${chat.id}`).row().text("← Back", "sk:home");
    return { text, reply_markup: kb };
}

export function renderChatScreen(chat: ChatRow, stats: { hits7d: number; contacted7d: number }): CardView {
    const lines = [
        `<b>${esc(chatLabel(chat))}</b>`,
        `City: ${esc(chat.cityUk)}`,
        `Status: ${stateWords(chat)}`,
        "",
        `Last 7 days: ${stats.hits7d} ${stats.hits7d === 1 ? "alert" : "alerts"}, marked "Contacted": ${stats.contacted7d}`,
    ];
    const kb = new InlineKeyboard();
    if (isRemovedFailure(chat)) kb.text(CAPTCHA_BUTTON, captchaScreenCallback(chat.id)).row();
    kb.text(chat.active ? "Pause" : "Resume", `sk:cht:${chat.id}`)
        .row()
        .text("Move to another city", `sk:mv:${chat.id}`)
        .row()
        .text("Delete", `sk:del:${chat.id}`)
        .row()
        .text("← Back", `sk:city:${chat.city}`);
    return { text: lines.join("\n"), reply_markup: kb };
}

export function renderDeleteConfirm(chat: ChatRow): CardView {
    const kb = new InlineKeyboard().text("Delete", `sk:delok:${chat.id}`).row().text("← Back", `sk:chat:${chat.id}`);
    return { text: `Delete chat <b>${esc(chatLabel(chat))}</b>? The reader will leave it.`, reply_markup: kb };
}

export function renderCityPicker(cities: OurCity[], purpose: "add" | { moveChatId: string }, heading?: string): CardView {
    const kb = new InlineKeyboard();
    for (const c of cities) {
        kb.text(c.key, purpose === "add" ? `sk:addc:${c.key}` : `sk:mvto:${purpose.moveChatId}:${c.key}`).row();
    }
    kb.text("← Back", purpose === "add" ? "sk:home" : `sk:chat:${purpose.moveChatId}`);
    const text = purpose === "add" ? `<b>${heading ?? "Which city is this chat in?"}</b>` : "<b>Which city should the chat move to?</b>";
    return { text, reply_markup: kb };
}

/** Посилання на анкету для людини: рекрутер пише своїми словами, переходи рахуються як джерело Radar. */
export function renderCandidateLink(botUsername: string): string {
    return `https://t.me/${botUsername}?start=source_radar`;
}

/** Закріплене повідомлення групи: вхід у налаштування і одне посилання на анкету, яке копіюється дотиком. */
export function renderGroupPin(botUsername: string): string {
    return [
        "<b>Talent Radar</b>",
        "",
        "Application form link: tap to copy it and paste it into your message:",
        `<code>${esc(renderCandidateLink(botUsername))}</code>`,
    ].join("\n");
}
