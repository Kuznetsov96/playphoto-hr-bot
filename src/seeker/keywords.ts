// Швидкий фільтр «шукаю роботу»: дешевий перший прохід. Хибнопозитивні
// (наприклад «Шукаю людей на роботу») допустимі — їх відсікає модель (Task 3).
// Хибнонегативних бути не повинно.

/** Слова першої особи: «шукаю/шукаєм/ищу/потрібна/нужна». */
const SEEKER_STEMS: readonly string[] = ["шукаю", "шукаем", "ищу", "потрібна", "потрібен", "нужна", "нужен"];

/** Корені слів про роботу. */
const WORK_STEMS: readonly string[] = ["робот", "підробіт", "работ", "подработ", "вакансі"];

/** Максимум слів між ключовим словом і словом про роботу. */
const MAX_WORDS_BETWEEN = 3;

const LATIN_TO_CYRILLIC: Readonly<Record<string, string>> = {
  a: "а",
  e: "е",
  i: "і",
  o: "о",
  p: "р",
  c: "с",
  x: "х",
};

export function normalizeSeekerText(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[’ʼ‘`´']/g, "'")
    .replace(/[aeiopcx]/g, (ch) => LATIN_TO_CYRILLIC[ch] ?? ch)
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(normalized: string): string[] {
  return normalized.split(/[^\p{L}']+/u).filter((w) => w.length > 0);
}

export function matchesSeekerKeywords(text: string): boolean {
  const words = tokenize(normalizeSeekerText(text));
  const isSeeker = words.map((w) => SEEKER_STEMS.some((s) => w === s));
  const isWork = words.map((w) => WORK_STEMS.some((s) => w.startsWith(s)));
  for (let i = 0; i < words.length; i++) {
    if (!isSeeker[i]) continue;
    const from = Math.max(0, i - MAX_WORDS_BETWEEN - 1);
    const to = Math.min(words.length - 1, i + MAX_WORDS_BETWEEN + 1);
    for (let j = from; j <= to; j++) {
      if (j !== i && isWork[j]) return true;
    }
  }
  return false;
}
