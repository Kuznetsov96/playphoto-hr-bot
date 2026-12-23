import type { AdMarkers } from "./contract.js";

const APOSTROPHES = /[’‘ʼ′`´]/gu;

/**
 * Копия `normalizeMarker` вебаппа (apps/api/src/recruiting/ad-sources/ad-links.ts): вебапп по ней
 * запрещает спорные метки, бот ищет их в сообщении. Менять только вместе, примеры в тестах общие.
 */
export function normalizeMarker(text: string): string {
    return (
        text
            .normalize("NFC")
            .toLowerCase()
            .replace(/ё/gu, "е")
            .replace(APOSTROPHES, "'")
            .replace(/[^\p{L}\p{M}\p{N}']+/gu, " ")
            // Апостроф остаётся только внутри слова: по краям это кавычка.
            .replace(/(?<![\p{L}\p{M}])'|'(?![\p{L}\p{M}])/gu, " ")
            .replace(/\s+/gu, " ")
            .trim()
    );
}

/**
 * Метки в тексте сообщения, целыми словами. Две разные площадки — источник неизвестен
 * (`platformCode: null`), а не первая попавшаяся; несколько меток одной площадки — это она.
 */
export function matchMarkers(
    text: string,
    markers: AdMarkers,
): { platformCode: string | null; variantCodes: string[] } {
    // Пробелы по краям: метка внутри чужого слова не совпадёт.
    const words = ` ${normalizeMarker(text)} `;
    const codesIn = (rows: AdMarkers["platforms"]): string[] => {
        const found = rows.filter(({ marker }) => {
            const phrase = normalizeMarker(marker);
            return phrase !== "" && words.includes(` ${phrase} `);
        });
        return [...new Set(found.map(({ code }) => code))];
    };
    const platforms = codesIn(markers.platforms);
    return {
        platformCode: platforms.length === 1 ? platforms[0]! : null,
        variantCodes: codesIn(markers.variants),
    };
}
