// Usage: node scripts/support-ai/build-guide-md.mjs <path/to/index.html> [out.md]
// Перетворює гід фотографа (HTML) на текст для knowledge/support/guide.md:
// заголовки лишаються (#..######), картинки, скрипти, стилі й навігація (header/nav/dialog) прибираються.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ENTITIES = { "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'" };

export function htmlToGuideText(html) {
    let s = html;
    s = s.replace(/<!--[\s\S]*?-->/g, "");
    s = s.replace(/<head[\s\S]*?<\/head>/gi, "");
    s = s.replace(/<(script|style|svg|noscript|template)\b[\s\S]*?<\/\1>/gi, "");
    // Навігація гіда (панель розділів, діалог «Зміст», посилання «До змісту гіда») — шум для моделі.
    s = s.replace(/<(header|nav|dialog)\b[\s\S]*?<\/\1>/gi, "");
    s = s.replace(/<a\b[^>]*class="skip"[^>]*>[\s\S]*?<\/a>/gi, "");
    s = s.replace(/<img\b[^>]*>/gi, "");
    s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, inner) => {
        const text = inner.replace(/<[^>]+>/g, "").trim();
        return text ? `\n\n${"#".repeat(Number(n))} ${text}\n\n` : "\n\n";
    });
    s = s.replace(/<li\b[^>]*>/gi, "\n- ");
    s = s.replace(/<br\s*\/?>/gi, "\n");
    s = s.replace(/<\/(p|div|section|article|ul|ol|table|tr|header|footer|nav|main|figure|figcaption|blockquote)>/gi, "\n\n");
    s = s.replace(/<\/(td|th)>/gi, " | ");
    s = s.replace(/<[^>]+>/g, "");
    s = s.replace(/&(nbsp|amp|lt|gt|quot|apos|#39);/g, (m) => ENTITIES[m] ?? m);
    s = s.split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim()).join("\n");
    s = s.replace(/^-$/gm, ""); // порожній пункт списку (картка з картинкою без тексту)
    s = s.replace(/\n{3,}/g, "\n\n").trim();
    return `${s}\n`;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const [input, output] = process.argv.slice(2);
    if (!input) {
        console.error("Usage: node scripts/support-ai/build-guide-md.mjs <index.html> [out.md]");
        process.exit(1);
    }
    const out = output ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../knowledge/support/guide.md");
    writeFileSync(out, htmlToGuideText(readFileSync(input, "utf8")));
    console.log(`Written ${out}`);
}
