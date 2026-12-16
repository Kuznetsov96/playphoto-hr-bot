// Usage: node scripts/support-ai/build-guide-md.mjs <path/to/index.html> [out.md]
// Перетворює гід фотографа (HTML) на текст для knowledge/support/guide.md:
// заголовки лишаються (#..######), картинки, скрипти, стилі й навігація (header/nav/dialog) прибираються.
// Для підтримки зайве теж прибирається: розділи про підхід до гостей, гарний кадр і тест «Перевір себе»,
// психологія продажу з джерелами, тренажер камери й підписи кнопок (вони злипаються в рядок).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ENTITIES = { "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'" };

/** Розділи гіда, які не потрібні підтримці (id секції). */
const DROPPED_SECTIONS = ["guests", "frame", "quiz"];
/** Підрозділи (h3) про психологію продажу: до наступного h3. */
const DROPPED_SUBSECTIONS = ["Як продавати більше", "Якщо клієнт сумнівається"];

/** Прибирає елемент `<tag …>` з урахуванням вкладених тегів того ж імені. */
function removeBalanced(s, openRe, tag) {
    for (;;) {
        const m = openRe.exec(s);
        if (!m) return s;
        const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
        re.lastIndex = m.index + m[0].length;
        let depth = 1;
        let end = s.length;
        for (let t = re.exec(s); t; t = re.exec(s)) {
            depth += t[1] ? -1 : 1;
            if (depth === 0) {
                end = t.index + t[0].length;
                break;
            }
        }
        s = s.slice(0, m.index) + s.slice(end);
    }
}

function dropForSupport(s) {
    for (const id of DROPPED_SECTIONS) s = removeBalanced(s, new RegExp(`<section\\b[^>]*\\bid="${id}"[^>]*>`, "i"), "section");
    s = s.replace(/<details\b[^>]*class="reason[^"]*"[^>]*>[\s\S]*?<\/details>/gi, "");
    for (const title of DROPPED_SUBSECTIONS) {
        s = s.replace(new RegExp(`<h3\\b[^>]*>\\s*${title}\\s*</h3>[\\s\\S]*?(?=<h3\\b|</section>)`, "gi"), "");
    }
    s = removeBalanced(s, /<div\b[^>]*class="card trainer"[^>]*>/i, "div");
    s = removeBalanced(s, /<div\b[^>]*class="(?:models|modesw)\b[^"]*"[^>]*>/i, "div");
    s = s.replace(/<p\b[^>]*class="(?:tr-models|check__count|check__done)"[^>]*>[\s\S]*?<\/p>/gi, "");
    // Кнопки — керування сторінкою; лишаються лише клавіші меню бота (tg__key), кожна окремим рядком.
    s = s.replace(/<button\b(?![^>]*\btg__key\b)[^>]*>[\s\S]*?<\/button>/gi, "");
    s = s.replace(/<\/button>/gi, "\n");
    return s;
}

export function htmlToGuideText(html) {
    let s = html;
    s = s.replace(/<!--[\s\S]*?-->/g, "");
    s = dropForSupport(s);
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
