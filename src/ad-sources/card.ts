import type { InlineKeyboardButton, InlineKeyboardMarkup } from "grammy/types";
import { ADMIN_TEXTS } from "../constants/admin-texts.js";
import type { AdCard, AdDecision } from "./contract.js";

/** Как выглядят карточка и напоминание HR. HTML: имена и площадки экранируются здесь. */

const SOURCES_URL = "https://webapp.playphoto.com.ua/owner/recruiting/ad-sources";
const ENQUIRIES_URL = `${SOURCES_URL}/enquiries`;
/** Имя в Telegram — до 129 знаков, название площадки не ограничено. */
const MAX_NAME = 64;
const MAX_PLATFORM = 48;
const MAX_BUTTON = 28;

const DECISIONS: { code: string; decision: AdDecision; label: string }[] = [
    { code: "s", decision: "SUITABLE", label: ADMIN_TEXTS["ad-card-btn-suitable"] },
    { code: "n", decision: "NOT_SUITABLE", label: ADMIN_TEXTS["ad-card-btn-not-suitable"] },
    { code: "x", decision: "NOT_CANDIDATE", label: ADMIN_TEXTS["ad-card-btn-not-candidate"] },
];

export type AdPress = { publicId: string } & ({ decision: AdDecision } | { platformCode: string });

export const decisionData = (code: string, publicId: string): string => `ad:d:${code}:${publicId}`;
export const platformData = (code: string, publicId: string): string => `ad:p:${code}:${publicId}`;

export function parsePress(data: string): AdPress | null {
    const [, kind, code, publicId] = /^ad:([dp]):([^:]{1,16}):([0-9a-f-]{36})$/u.exec(data) ?? [];
    if (!code || !publicId) return null;
    if (kind === "p") return { publicId, platformCode: code };
    const decision = DECISIONS.find((item) => item.code === code)?.decision;
    return decision ? { publicId, decision } : null;
}

/**
 * `telegramId` — для человека без ника: имя становится ссылкой на его чат. Telegram открывает такую
 * ссылку не у всех, поэтому рядом подсказка искать чат по имени.
 */
export function renderAdCard(card: AdCard, telegramId?: string): { text: string; keyboard: InlineKeyboardMarkup } {
    const source = [
        card.platformName === null ? ADMIN_TEXTS["ad-card-unknown-source"] : escaped(card.platformName, MAX_PLATFORM),
        card.variantLetter === null ? null : ADMIN_TEXTS["ad-card-variant"]({ letter: escaped(card.variantLetter, 8) }),
        dayMonth(card.date),
    ].filter(Boolean).join(" · ");
    const lines = [`${ADMIN_TEXTS["ad-card-title"]}${person(card, telegramId)}`, source];
    if (card.name && !card.username && card.decision !== "NOT_CANDIDATE") lines.push(ADMIN_TEXTS["ad-card-no-username"]);

    const rows: InlineKeyboardButton[][] = [];
    if (card.platformName === null && card.decision !== "NOT_CANDIDATE") {
        const choices = card.platformChoices.map(({ code, name }): InlineKeyboardButton => ({
            text: platformLabel(name), callback_data: platformData(code, card.publicId),
        }));
        for (let i = 0; i < choices.length; i += 2) rows.push(choices.slice(i, i + 2));
        rows.push([{ text: ADMIN_TEXTS["ad-card-btn-other"], url: `${ENQUIRIES_URL}?filter=UNKNOWN` }]);
    }
    rows.push(...decisionRows(card.publicId, card.decision));
    return { text: lines.join("\n"), keyboard: { inline_keyboard: rows } };
}

/** «Не кандидат» из вебаппа: самого обращения он уже не отдаёт, поэтому источника здесь нет. */
export function renderErasedCard(publicId: string, day: string): { text: string; keyboard: InlineKeyboardMarkup } {
    return {
        text: `${ADMIN_TEXTS["ad-card-title"]}${ADMIN_TEXTS["ad-card-name-erased"]}\n${dayMonth(day)}`,
        keyboard: { inline_keyboard: decisionRows(publicId, "NOT_CANDIDATE") },
    };
}

/** «Not a candidate» отдельной строкой: втроём с отметкой на телефоне не помещается. */
function decisionRows(publicId: string, chosen: AdDecision | null): InlineKeyboardButton[][] {
    const buttons = DECISIONS.map(({ code, decision, label }) => ({
        text: chosen === decision ? `✓ ${label}` : label, callback_data: decisionData(code, publicId),
    }));
    return [buttons.slice(0, 2), buttons.slice(2)];
}

/** Как площадка подписана на кнопке. */
export const platformLabel = (name: string): string => clip(name, MAX_BUTTON);

/** `heading` одинаков до и после появления списка. `telegramIds` — по publicId обращения. */
export function renderReminder(
    people: AdCard[], more: boolean, telegramIds: Map<string, string>,
): { heading: string; text: string } {
    const heading = `${ADMIN_TEXTS["ad-reminder-title"]}${ADMIN_TEXTS["ad-reminder-people"]({ count: people.length })}`;
    const list = people.map((card, i) => {
        const source = card.platformName === null ? ADMIN_TEXTS["ad-card-unknown-source"] : escaped(card.platformName, MAX_PLATFORM);
        return `${i + 1}. ${person(card, telegramIds.get(card.publicId))} · ${source} · ${dayMonth(card.date)}`;
    }).join("\n");
    return { heading, text: [heading, list, ...(more ? [ADMIN_TEXTS["ad-reminder-more"]] : [])].join("\n\n") };
}

export const openEnquiries = (filter?: "NO_DECISION"): InlineKeyboardMarkup => ({
    inline_keyboard: [[{ text: ADMIN_TEXTS["ad-card-btn-open"], url: filter ? `${ENQUIRIES_URL}?filter=${filter}` : ENQUIRIES_URL }]],
});

export const openAdSources = (): InlineKeyboardMarkup => ({
    inline_keyboard: [[{ text: ADMIN_TEXTS["ad-card-btn-open-sources"], url: SOURCES_URL }]],
});

function person({ name, username, decision }: AdCard, telegramId: string | undefined): string {
    if (decision === "NOT_CANDIDATE") return ADMIN_TEXTS["ad-card-name-erased"];
    const nick = username ? `@${escaped(username, MAX_NAME)}` : null;
    if (!name && nick) return nick;
    const shown = name ? escaped(name, MAX_NAME, unlinked) : ADMIN_TEXTS["ad-card-no-name"];
    if (nick) return `${shown}, ${nick}`;
    return telegramId ? `<a href="tg://user?id=${telegramId}">${shown}</a>` : shown;
}

const dayMonth = (date: string): string => escaped(date.split("-").slice(1).reverse().join("."), 10);

/**
 * Имя пишет сам человек, а Telegram делает ссылку из любого `t.me/…`, `@ник`, `#слово` или `/команда`.
 * Невидимый U+2060 после знака это разрывает, а выглядит имя так же.
 */
const unlinked = (value: string): string => value.replace(/([@#/$.])(?=[^\s@#/$.])/gu, "$1\u2060");

/** Сначала обрезать, потом экранировать: иначе ножницы разрежут `&amp;`. */
const escaped = (value: string, max: number, change = (clipped: string) => clipped): string =>
    change(clip(value, max)).replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");

/** В одну строку и без знаков, меняющих направление письма: чужое имя не ломает карточку. */
function clip(value: string, max: number): string {
    const chars = Array.from(value.replace(/[\u202A-\u202E\u2066-\u2069]/gu, "").replace(/\s+/gu, " ").trim());
    return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}
