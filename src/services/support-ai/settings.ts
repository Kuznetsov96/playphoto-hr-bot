import { ADMIN_IDS } from "../../config.js";
import { systemStateRepository } from "../../repositories/system-state-repository.js";
import { kyivDateStr } from "../../utils/format-deadline.js";

export type SupportAiCategory =
  | "camera"
  | "printer"
  | "laptop_till"
  | "card_reader_import"
  | "power_outage"
  | "air_alert"
  | "schedule_replacement"
  | "late_absent_sick"
  | "permission"
  | "money_salary"
  | "materials_parcels"
  | "digital_photos"
  | "resignation_terms"
  | "complaint_conflict"
  | "other";

export type SupportAiSettings = {
  /** 0=Sun…6=Sat, Kyiv */
  autopilotWeekdays: number[];
  /** Ручне перемикання на один київський день (YYYY-MM-DD); інший день — ігнорується. */
  autopilotToday: { day: string; on: boolean } | null;
  allowedCategories: SupportAiCategory[];
  onCallTelegramId: number | null;
};

const SETTINGS_KEY = "support_ai_settings";

export const ALL_CATEGORIES: readonly SupportAiCategory[] = [
  "camera", "printer", "laptop_till", "card_reader_import", "power_outage", "air_alert",
  "schedule_replacement", "late_absent_sick", "permission", "money_salary", "materials_parcels",
  "digital_photos", "resignation_terms", "complaint_conflict", "other",
];

/**
 * Перший випуск — лише Copilot: днів автопілота немає. Пт (5) і сб (6) власник відмічає
 * сам у «Support AI» після 2–3 тижнів щотижневих звітів (docs/support-ai-release.md).
 */
export const DEFAULT_SETTINGS: SupportAiSettings = {
  autopilotWeekdays: [],
  autopilotToday: null,
  allowedCategories: ["camera", "printer", "card_reader_import", "digital_photos", "materials_parcels", "late_absent_sick"],
  onCallTelegramId: ADMIN_IDS[0] ?? null,
};

function defaults(): SupportAiSettings {
  return {
    ...DEFAULT_SETTINGS,
    autopilotWeekdays: [...DEFAULT_SETTINGS.autopilotWeekdays],
    allowedCategories: [...DEFAULT_SETTINGS.allowedCategories],
  };
}

function isValid(v: unknown): v is SupportAiSettings {
  if (!v || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  const today = s.autopilotToday;
  return (
    Array.isArray(s.autopilotWeekdays) &&
    s.autopilotWeekdays.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) &&
    (today === null ||
      (typeof today === "object" &&
        typeof (today as { day?: unknown }).day === "string" &&
        typeof (today as { on?: unknown }).on === "boolean")) &&
    Array.isArray(s.allowedCategories) &&
    s.allowedCategories.every((c) => ALL_CATEGORIES.includes(c as SupportAiCategory)) &&
    (s.onCallTelegramId === null || Number.isInteger(s.onCallTelegramId))
  );
}

export async function loadSettings(): Promise<SupportAiSettings> {
  const raw = await systemStateRepository.get(SETTINGS_KEY);
  if (!raw) return defaults();
  try {
    const parsed: unknown = JSON.parse(raw);
    return isValid(parsed) ? parsed : defaults();
  } catch {
    return defaults();
  }
}

export async function saveSettings(s: SupportAiSettings): Promise<void> {
  await systemStateRepository.set(SETTINGS_KEY, JSON.stringify(s));
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function kyivWeekday(now: Date): number {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Kyiv", weekday: "short" }).format(now);
  return WEEKDAY_INDEX[name] ?? 0;
}

export function resolveMode(now: Date, s: SupportAiSettings): "COPILOT" | "AUTOPILOT" {
  if (s.autopilotToday && s.autopilotToday.day === kyivDateStr(now)) {
    return s.autopilotToday.on ? "AUTOPILOT" : "COPILOT";
  }
  return s.autopilotWeekdays.includes(kyivWeekday(now)) ? "AUTOPILOT" : "COPILOT";
}

/**
 * Найближчий день людей (0=Sun…6=Sat, Київ), коли зараз автопілот: перший наступний день не з
 * `autopilotWeekdays` (ручне перемикання діє лише сьогодні). null — зараз уже день людей
 * (пізня job з учорашнього автопілота) або автопілот щодня: конкретний день обіцяти не можна.
 */
export function nextHumanWeekday(now: Date, s: SupportAiSettings): number | null {
  if (resolveMode(now, s) === "COPILOT") return null;
  const today = kyivWeekday(now);
  for (let ahead = 1; ahead <= 7; ahead++) {
    const day = (today + ahead) % 7;
    if (!s.autopilotWeekdays.includes(day)) return day;
  }
  return null;
}
