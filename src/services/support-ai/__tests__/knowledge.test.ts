import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error — .mjs без типів
import { htmlToGuideText } from "../../../../scripts/support-ai/build-guide-md.mjs";
import { assertKnowledgeAtStartup, loadKnowledge } from "../knowledge.js";

async function fixtureRoot(skip?: string) {
    const root = await mkdtemp(path.join(os.tmpdir(), "knowledge-"));
    await mkdir(path.join(root, "knowledge/support"), { recursive: true });
    await mkdir(path.join(root, "docs"), { recursive: true });
    const files = ["rules", "processes", "systems", "examples", "guide"].map((n) => [`knowledge/support/${n}.md`, `TEXT_${n}`]);
    files.push(["docs/support-tone.md", "TEXT_tone"]);
    for (const [file, text] of files) if (file !== skip) await writeFile(path.join(root, file!), text!);
    return root;
}

describe("loadKnowledge", () => {
    it("order is rules, processes, systems, examples, guide, tone", async () => {
        const { system } = await loadKnowledge(await fixtureRoot());
        const at = ["rules", "processes", "systems", "examples", "guide", "tone"].map((n) => system.indexOf(`TEXT_${n}`));
        expect(at.every((i) => i >= 0)).toBe(true);
        expect([...at].sort((a, b) => a - b)).toEqual(at);
    });

    it("processes wins note present", async () => {
        const { system } = await loadKnowledge(await fixtureRoot());
        expect(system).toContain("Processes wins");
    });

    it("version is a stable sha1 of the text", async () => {
        const root = await fixtureRoot();
        const a = await loadKnowledge(root);
        const b = await loadKnowledge(root);
        expect(a.version).toMatch(/^[0-9a-f]{40}$/);
        expect(b.version).toBe(a.version);
    });

    it("real knowledge files load from the app root", async () => {
        const { system } = await loadKnowledge();
        expect(system).toContain("Правила відповідей");
        expect(system).toContain("Підтримка");
        expect(system).toContain("Системи та інструменти");
        expect(system).toContain("lastFailureReason");
        expect(system).not.toContain("До змісту гіда");
    });

    it("missing file throws at startup when SUPPORT_AI_ENABLED", async () => {
        const root = await fixtureRoot("knowledge/support/rules.md");
        await expect(assertKnowledgeAtStartup(true, root)).rejects.toThrow();
        await expect(assertKnowledgeAtStartup(false, root)).resolves.toBeUndefined();
    });
});

describe("htmlToGuideText", () => {
    it("keeps headings and text, drops scripts, styles and images", () => {
        const text = htmlToGuideText(
            `<html><head><title>T</title></head><body><script>evil()</script><style>a{}</style>
             <h2>Відкриття <b>зміни</b></h2><p>Увімкни ноутбук &amp; камеру.</p><img src="x.png" alt="pic"><ul><li>Раз</li><li>Два</li></ul></body></html>`,
        );
        expect(text).toContain("## Відкриття зміни");
        expect(text).toContain("Увімкни ноутбук & камеру.");
        expect(text).toContain("- Раз");
        expect(text).not.toMatch(/evil|a\{\}|x\.png|<|T\n/);
    });

    it("drops guide navigation: skip link, header bar, nav chips, table-of-contents dialog, empty headings and bullets", () => {
        const text = htmlToGuideText(
            `<body><a class="skip" href="#look">До змісту гіда</a>
             <header class="bar"><a href="#top">Гід фотографа</a><nav><a href="#look">Вигляд</a></nav></header>
             <dialog class="toc"><h2>Зміст</h2><button>Закрити</button><ol><li><a href="#look">Як ми виглядаємо</a></li></ol></dialog>
             <h2>Відкриття</h2><h4 id="x"></h4><ul><li><img src="a.png"></li><li>Увімкни ноутбук</li></ul></body>`,
        );
        expect(text).not.toMatch(/До змісту|Зміст|Закрити|Вигляд|Як ми виглядаємо/);
        expect(text).toContain("## Відкриття");
        expect(text).toContain("- Увімкни ноутбук");
        expect(text).not.toMatch(/^#+\s*$/m);
        expect(text).not.toMatch(/^-$/m);
    });
});
