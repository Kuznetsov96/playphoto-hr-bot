import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SUPPORT_AI } from "../../config.js";

/**
 * Корінь застосунку: з src/services/support-ai (tsx/vitest) і з
 * dist/services/support-ai (node dist/main.js) — це три рівні вгору.
 */
const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Порядок важливий: правила → процеси → системи → приклади → гід → тон. */
const KNOWLEDGE_FILES = [
    ["Rules", "knowledge/support/rules.md"],
    ["Processes", "knowledge/support/processes.md"],
    ["Systems", "knowledge/support/systems.md"],
    ["Examples", "knowledge/support/examples.md"],
    ["Photographer guide", "knowledge/support/guide.md"],
    ["Tone of voice", "docs/support-tone.md"],
] as const;

const PRECEDENCE_NOTE =
    "Precedence: if the photographer guide contradicts the Processes section, Processes wins.";

export type SupportKnowledge = { system: string; version: string };

let cached: SupportKnowledge | undefined;

export async function loadKnowledge(root: string = APP_ROOT): Promise<SupportKnowledge> {
    if (root === APP_ROOT && cached) return cached;
    const parts: string[] = [PRECEDENCE_NOTE];
    for (const [title, relative] of KNOWLEDGE_FILES) {
        const text = await readFile(path.join(root, relative), "utf8");
        parts.push(`<knowledge name="${title}">\n${text.trim()}\n</knowledge>`);
    }
    const system = parts.join("\n\n");
    const result = { system, version: createHash("sha1").update(system).digest("hex") };
    if (root === APP_ROOT) cached = result;
    return result;
}

/** Старт бота: якщо ШІ увімкнено, а файл знань відсутній — падаємо одразу. */
export async function assertKnowledgeAtStartup(enabled: boolean = SUPPORT_AI.enabled, root?: string): Promise<void> {
    if (!enabled) return;
    await loadKnowledge(root);
}

export function resetKnowledgeCacheForTests(): void {
    cached = undefined;
}
