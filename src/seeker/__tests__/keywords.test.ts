import { describe, it, expect } from "vitest";
import { matchesSeekerKeywords } from "../keywords.js";

describe("matchesSeekerKeywords", () => {
  it.each([
    "Шукаю роботу на вихідні",
    "ищу работу, 19 лет",
    "Потрібна робота в Хмельницькому",
    "шукаю підробіток",
    "Шукаю роботу!!!",
    "ШУКАЮ РОБОТУ".replace("О", "O"),
    "Шукаю людей на роботу",
    "Шукаю  \n  роботу",
  ])("true: %s", (t) => {
    expect(matchesSeekerKeywords(t)).toBe(true);
  });

  it.each([
    "Шукаємо працівника",
    "Робота для студентів, пишіть",
    "Продам велосипед",
    "",
  ])("false: %s", (t) => {
    expect(matchesSeekerKeywords(t)).toBe(false);
  });
});
