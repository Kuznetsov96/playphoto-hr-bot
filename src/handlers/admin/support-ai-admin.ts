import { Composer, InlineKeyboard } from "grammy";
import type { MyContext } from "../../types/context.js";
import { ADMIN_IDS, SUPPORT_AI } from "../../config.js";
import prisma from "../../db/core.js";
import { ADMIN_TEXTS } from "../../constants/admin-texts.js";
import { kyivDateStr } from "../../utils/format-deadline.js";
import logger from "../../core/logger.js";
import {
    loadSettings,
    saveSettings,
    resolveMode,
    type SupportAiCategory,
    type SupportAiSettings,
} from "../../services/support-ai/settings.js";

/** Усі теми, що можна дозволити для автопілота (порядок = порядок кнопок). */
export const SUPPORT_AI_CATEGORIES: readonly SupportAiCategory[] = [
    "camera", "printer", "laptop_till", "card_reader_import", "power_outage", "air_alert",
    "schedule_replacement", "late_absent_sick", "permission", "money_salary", "materials_parcels",
    "digital_photos", "resignation_terms", "complaint_conflict", "other",
];

const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0]; // Mon…Sun
const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const OUTCOMES = [
    "PENDING", "SHOWN", "SENT_AS_IS", "SUPERSEDED", "DISMISSED",
    "OUTDATED", "AUTO_SENT", "AUTO_REVERTED", "HELD", "FAILED",
] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Кнопка й екран лише для власника (ADMIN_IDS). */
export function isSupportAiAdmin(ctx: MyContext): boolean {
    return !!ctx.from && ADMIN_IDS.includes(ctx.from.id);
}

export async function countOutcomesLast7Days(now = new Date()): Promise<Record<string, number>> {
    const rows = await prisma.supportAiDraft.groupBy({
        by: ["outcome"],
        where: { createdAt: { gte: new Date(now.getTime() - 7 * DAY_MS) } },
        _count: { _all: true },
    });
    const out: Record<string, number> = {};
    for (const r of rows) out[r.outcome] = r._count._all;
    return out;
}

function onCallLabel(id: number | null): string {
    if (id === null) return "not set";
    return ADMIN_IDS.includes(id) ? "owner" : String(id);
}

export async function renderSupportAiScreen(now = new Date()): Promise<{ text: string; reply_markup: InlineKeyboard }> {
    const s = await loadSettings();
    const stats = await countOutcomesLast7Days(now);
    const today = kyivDateStr(now);
    const override = s.autopilotToday && s.autopilotToday.day === today ? s.autopilotToday.on : null;

    const lines: string[] = [`<b>${ADMIN_TEXTS["admin-sai-title"]}</b>`];
    if (!SUPPORT_AI.enabled) lines.push(ADMIN_TEXTS["admin-sai-off-flag"]);
    lines.push(ADMIN_TEXTS["admin-sai-mode"]({ mode: resolveMode(now, s) }));
    lines.push(ADMIN_TEXTS["admin-sai-days"]({
        days: WEEKDAY_ORDER.filter((d) => s.autopilotWeekdays.includes(d)).map((d) => WEEKDAY_NAMES[d]).join(", ") || "none",
    }));
    lines.push(ADMIN_TEXTS["admin-sai-today"]({ state: override === null ? "default" : override ? "on" : "off" }));
    lines.push(ADMIN_TEXTS["admin-sai-oncall"]({ who: onCallLabel(s.onCallTelegramId) }));
    const statLine = OUTCOMES.filter((o) => stats[o]).map((o) => `${o} ${stats[o]}`).join(", ") || "no drafts";
    lines.push(ADMIN_TEXTS["admin-sai-stats"]({ stats: statLine }));

    const kb = new InlineKeyboard();
    kb.text(`${override === true ? "✅ " : ""}${ADMIN_TEXTS["admin-sai-today-on"]}`, "sai:a:today:on")
        .text(`${override === false ? "✅ " : ""}${ADMIN_TEXTS["admin-sai-today-off"]}`, "sai:a:today:off").row();
    for (const d of WEEKDAY_ORDER) {
        kb.text(`${s.autopilotWeekdays.includes(d) ? "✅" : "▫️"} ${WEEKDAY_NAMES[d]}`, `sai:a:wd:${d}`);
    }
    kb.row();
    SUPPORT_AI_CATEGORIES.forEach((c, i) => {
        kb.text(`${s.allowedCategories.includes(c) ? "✅" : "▫️"} ${c}`, `sai:a:cat:${c}`);
        if (i % 2 === 1) kb.row();
    });
    kb.row().text(ADMIN_TEXTS["admin-sai-back"], "admin_radar_back");
    return { text: lines.join("\n"), reply_markup: kb };
}

async function show(ctx: MyContext): Promise<void> {
    const { text, reply_markup } = await renderSupportAiScreen();
    await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup }).catch((err: unknown) => {
        // «message is not modified» — повторне натискання без зміни стану.
        if (!String((err as Error)?.message).includes("not modified")) throw err;
    });
}

/** Вхід з адмінки (кнопка «🤖 Support AI»). */
export async function openSupportAiFromAdmin(ctx: MyContext): Promise<void> {
    if (!isSupportAiAdmin(ctx)) return;
    await show(ctx);
}

/** Завжди load → змінити одне поле → save: невалідний об'єкт скидає всі налаштування. */
async function mutate(fn: (s: SupportAiSettings) => void): Promise<void> {
    const s = await loadSettings();
    fn(s);
    await saveSettings(s);
}

export const supportAiAdminHandlers = new Composer<MyContext>();

supportAiAdminHandlers.callbackQuery(/^sai:a:/, async (ctx) => {
    if (!isSupportAiAdmin(ctx)) {
        await ctx.answerCallbackQuery({ text: ADMIN_TEXTS["admin-sai-refused"], show_alert: true }).catch(() => { });
        return;
    }
    const [, , kind, arg] = ctx.callbackQuery.data.split(":");
    try {
        if (kind === "cat" && (SUPPORT_AI_CATEGORIES as readonly string[]).includes(arg ?? "")) {
            const c = arg as SupportAiCategory;
            await mutate((s) => {
                s.allowedCategories = s.allowedCategories.includes(c)
                    ? s.allowedCategories.filter((x) => x !== c)
                    : [...s.allowedCategories, c];
            });
        } else if (kind === "today" && (arg === "on" || arg === "off")) {
            await mutate((s) => { s.autopilotToday = { day: kyivDateStr(new Date()), on: arg === "on" }; });
        } else if (kind === "wd" && /^[0-6]$/.test(arg ?? "")) {
            const d = Number(arg);
            await mutate((s) => {
                s.autopilotWeekdays = s.autopilotWeekdays.includes(d)
                    ? s.autopilotWeekdays.filter((x) => x !== d)
                    : [...s.autopilotWeekdays, d].sort((a, b) => a - b);
            });
        }
        await show(ctx);
    } catch (err) {
        logger.error({ err }, "support-ai admin callback failed");
    }
    await ctx.answerCallbackQuery().catch(() => { });
});
