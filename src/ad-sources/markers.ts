import type { AdMarkers } from "./contract.js";

/** Вариации эмодзи, рамка цифры и невидимые знаки: часть из них — `\p{M}` и прилипла бы к слову. */
const INVISIBLE = /\uFE0E|\uFE0F|\u20E3|[\u200B-\u200F]|\u2060|\uFEFF/gu;
const STRESS = /\u0300|\u0301/gu;
const APOSTROPHES = /[’‘ʼ′`´]/gu;
const LATIN_TWINS: Record<string, string> = { a: "а", c: "с", e: "е", i: "і", o: "о", p: "р", x: "х", y: "у" };

/** «Борщагiвка» с латинской i — та же метка. Слово целиком на латинице не меняется. */
const foldTwins = (word: string): string =>
    /\p{Script=Cyrillic}/u.test(word) ? word.replace(/[aceiopxy]/gu, (letter) => LATIN_TWINS[letter]!) : word;

/**
 * Копия `normalizeMarker` вебаппа (apps/api/src/recruiting/ad-sources/ad-links.ts): вебапп по ней
 * запрещает спорные метки, бот ищет их в сообщении. Менять только вместе, примеры в тестах общие.
 */
export function normalizeMarker(text: string): string {
    return (
        text
            .replace(INVISIBLE, "")
            .normalize("NFC")
            // После NFC: й и ї уже собраны, отдельным знаком осталось только ударение.
            .replace(STRESS, "")
            .toLowerCase()
            .replace(/ё/gu, "е")
            .replace(APOSTROPHES, "'")
            .replace(/[^\p{L}\p{M}\p{N}']+/gu, " ")
            // Апостроф остаётся только внутри слова: по краям это кавычка.
            .replace(/(?<![\p{L}\p{M}])'|'(?![\p{L}\p{M}])/gu, " ")
            .replace(/\s+/gu, " ")
            .trim()
            // Слова здесь уже разделены одним пробелом.
            .replace(/\S+/gu, foldTwins)
    );
}

/**
 * Метки в тексте сообщения, целыми словами. Две разные площадки — источник неизвестен
 * (`platformCode: null`), а не первая попавшаяся; несколько меток одной площадки — это она.
 * Вариант ищется в остатке текста: слова из названия площадки вариантом не считаются.
 */
export function matchMarkers(
    text: string,
    markers: AdMarkers,
): { platformCode: string | null; variantCodes: string[] } {
    // Пробелы по краям: метка внутри чужого слова не совпадёт.
    let rest = ` ${normalizeMarker(text)} `;
    const find = (rows: AdMarkers["platforms"]) =>
        rows
            .map(({ code, marker }) => ({ code, phrase: normalizeMarker(marker) }))
            .filter(({ phrase }) => phrase !== "" && rest.includes(` ${phrase} `));

    const platforms = find(markers.platforms);
    // Длинные первыми: короткая метка может быть частью длинной.
    for (const { phrase } of [...platforms].sort((a, b) => b.phrase.length - a.phrase.length)) {
        // Черта не даёт словам по обе стороны площадки сложиться в чужую фразу.
        while (rest.includes(` ${phrase} `)) rest = rest.replace(` ${phrase} `, " | ");
    }
    const platformCodes = new Set(platforms.map(({ code }) => code));
    return {
        platformCode: platformCodes.size === 1 ? platforms[0]!.code : null,
        variantCodes: [...new Set(find(markers.variants).map(({ code }) => code))],
    };
}
