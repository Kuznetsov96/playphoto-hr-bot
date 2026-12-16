import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ value: null as string | null }));

vi.mock("../../../repositories/system-state-repository.js", () => ({
  systemStateRepository: {
    get: vi.fn(async () => store.value),
    set: vi.fn(async (_key: string, value: string) => {
      store.value = value;
    }),
  },
}));

import { DEFAULT_SETTINGS, loadSettings, resolveMode, saveSettings } from "../settings.js";

// 2026-12-18 is a Friday, 2026-12-19 a Saturday (Kyiv is UTC+2 in winter).
const FRIDAY_0005_KYIV = new Date("2026-12-17T22:05:00Z");
const THURSDAY_2359_KYIV = new Date("2026-12-17T21:59:00Z");
const SATURDAY_NOON_KYIV = new Date("2026-12-19T10:00:00Z");

// Після 2–3 тижнів Copilot власник сам відмічає пт і сб.
const FRI_SAT = { ...DEFAULT_SETTINGS, autopilotWeekdays: [5, 6] };

describe("resolveMode", () => {
  it("defaults: no autopilot days — Friday and Saturday are COPILOT", () => {
    expect(DEFAULT_SETTINGS.autopilotWeekdays).toEqual([]);
    expect(resolveMode(FRIDAY_0005_KYIV, DEFAULT_SETTINGS)).toBe("COPILOT");
    expect(resolveMode(SATURDAY_NOON_KYIV, DEFAULT_SETTINGS)).toBe("COPILOT");
  });

  it("Fri+Sat ticked: Friday 00:05 Kyiv is AUTOPILOT", () => {
    expect(resolveMode(FRIDAY_0005_KYIV, FRI_SAT)).toBe("AUTOPILOT");
  });

  it("Fri+Sat ticked: Thursday 23:59 Kyiv is COPILOT", () => {
    expect(resolveMode(THURSDAY_2359_KYIV, FRI_SAT)).toBe("COPILOT");
  });

  it("override off for today on Saturday gives COPILOT", () => {
    const s = { ...FRI_SAT, autopilotToday: { day: "2026-12-19", on: false } };
    expect(resolveMode(SATURDAY_NOON_KYIV, s)).toBe("COPILOT");
  });

  it("override on for today on a weekday gives AUTOPILOT", () => {
    const s = { ...DEFAULT_SETTINGS, autopilotToday: { day: "2026-12-17", on: true } };
    expect(resolveMode(THURSDAY_2359_KYIV, s)).toBe("AUTOPILOT");
  });

  it("override from yesterday is ignored", () => {
    const s = { ...FRI_SAT, autopilotToday: { day: "2026-12-18", on: false } };
    expect(resolveMode(SATURDAY_NOON_KYIV, s)).toBe("AUTOPILOT");
  });
});

describe("settings storage", () => {
  beforeEach(() => {
    store.value = null;
  });

  it("returns defaults when nothing is stored", async () => {
    expect(await loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it("returns defaults for invalid JSON", async () => {
    store.value = "{not json";
    expect(await loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it("returns defaults for a wrong shape", async () => {
    store.value = JSON.stringify({ autopilotWeekdays: "fri" });
    expect(await loadSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it("round-trips saved settings", async () => {
    const s = { ...DEFAULT_SETTINGS, autopilotWeekdays: [0], onCallTelegramId: 42 };
    await saveSettings(s);
    expect(await loadSettings()).toEqual(s);
  });
});
