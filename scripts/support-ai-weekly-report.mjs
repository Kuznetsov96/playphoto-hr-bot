// Weekly Support AI report: per category outcomes, latency, tokens, cost, samples.
// Input for the owner's decision on which topics to trust to autopilot.
//
// Run inside the bot container (needs dist/ and node_modules):
//
//   node scripts/support-ai-weekly-report.mjs [--days 7]
//
// Read-only. Prints NO message texts: the output stays in SSM StandardOutputContent
// in AWS. A sample is category, date (Kyiv), outcome, draft id and a Telegram link
// to the copilot card in the support topic; the texts are read in Telegram.
// No person names (no User joins, no thread titles). Output is kept under ~18 KB
// because SSM output is capped at 24,000 chars.

import path from "node:path";
import { fileURLToPath } from "node:url";

// Prices in USD per 1M tokens for Sonnet 4.6 on Bedrock. These are placeholders:
// CHECK THEM AGAINST THE CURRENT AWS BEDROCK PRICE LIST before trusting the cost line.
const PRICE_INPUT_PER_MTOK = 3;
const PRICE_OUTPUT_PER_MTOK = 15;
const PRICE_CACHE_READ_PER_MTOK = 0.3;
// Cache write is billed at 1.25x input (same check against the price list).
const PRICE_CACHE_WRITE_PER_MTOK = PRICE_INPUT_PER_MTOK * 1.25;

const SAMPLE_LIMIT = 3;
const MAX_BYTES = 18_000;
const SHOWN_OUTCOMES = ["SHOWN", "SENT_AS_IS", "SUPERSEDED", "DISMISSED", "OUTDATED"];
const OUTCOMES = ["SENT_AS_IS", "SUPERSEDED", "DISMISSED", "OUTDATED", "SHOWN", "PENDING", "AUTO_SENT", "AUTO_REVERTED", "HELD", "FAILED"];

function parseDays() {
    const i = process.argv.indexOf("--days");
    if (i === -1) return 7;
    const n = Number(process.argv[i + 1]);
    if (!Number.isInteger(n) || n < 1 || n > 365) throw new Error("--days must be an integer 1..365");
    return n;
}

function median(values) {
    if (values.length === 0) return null;
    const s = [...values].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

const KYIV_TIME = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

/**
 * One sample without any text: Kyiv date, outcome, draft id, link to the card in the topic.
 * `chatIds` — threadId → support chat id; `link(chatId, messageId)` — topicLink from the bot.
 */
export function sampleLine(r, chatIds, link) {
    const chatId = chatIds.get(r.threadId);
    const where = chatId !== undefined && r.topicMessageId ? link(chatId, r.topicMessageId) : "no card in the topic";
    return `  ${KYIV_TIME.format(r.createdAt)} Kyiv | ${r.outcome} | draft ${r.id} | ${where}`;
}

/** Drafts per guardrail reason (each reason once per draft), most frequent first. */
export function flagCountsLine(rows) {
    const counts = new Map();
    let flagged = 0;
    for (const r of rows) {
        const reasons = new Set(r.flags ?? []);
        if (reasons.size > 0) flagged++;
        for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
    }
    const parts = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([reason, n]) => `${reason}=${n}`);
    return `Flags (drafts with each guardrail reason): ${parts.length > 0 ? parts.join(" ") : "none"}; flagged drafts ${flagged} of ${rows.length}`;
}

/** Last SAMPLE_LIMIT matching drafts per category; [] when nothing matches. */
export function sampleBlock(title, categories, pick, chatIds, link) {
    const lines = [];
    for (const [cat, list] of categories) {
        const matching = list.filter(pick);
        if (matching.length === 0) continue;
        const picked = matching.slice(-SAMPLE_LIMIT);
        lines.push(`[${cat}] (${matching.length} total, last ${picked.length})`);
        for (const r of picked) lines.push(sampleLine(r, chatIds, link));
    }
    return lines.length > 0 ? ["", title, ...lines] : [];
}

const sec = (ms) => (ms === null ? "-" : `${(ms / 1000).toFixed(1)}s`);
const usd = (n) => `$${n.toFixed(2)}`;
const pct = (a, b) => (b === 0 ? "-" : `${Math.round((a / b) * 100)}%`);

async function main() {
    let prisma;
    try {
        const days = parseDays();
        ({ default: prisma } = await import(new URL("../dist/db/core.js", import.meta.url).href));
        // Same t.me/c/<chat without -100>/<id> link the bot builds for topics.
        const { topicLink } = await import(new URL("../dist/services/support-thread-service.js", import.meta.url).href);

        const since = new Date(Date.now() - days * 86_400_000);
        // No reply/hint: texts are not needed. humanReplyText only becomes a yes/no below.
        const rows = (await prisma.supportAiDraft.findMany({
            where: { createdAt: { gte: since } },
            orderBy: { createdAt: "asc" },
            select: {
                id: true, threadId: true, category: true, outcome: true, createdAt: true, topicMessageId: true, latencyMs: true,
                inputTokens: true, outputTokens: true, cacheReadTokens: true, cacheWriteTokens: true, humanReplyText: true, flags: true,
            },
        })).map(({ humanReplyText, ...r }) => ({ ...r, answered: Boolean(humanReplyText) }));

        const out = [];
        out.push(`Support AI report: last ${days} d since ${since.toISOString().slice(0, 16)}Z, ${rows.length} drafts`);
        if (rows.length === 0) {
            console.log(out.join("\n"));
            return 0;
        }

        const byCategory = new Map();
        for (const r of rows) {
            const key = r.category ?? "(none)";
            if (!byCategory.has(key)) byCategory.set(key, []);
            byCategory.get(key).push(r);
        }

        const totals = { input: 0, output: 0, cache: 0, write: 0 };
        const sumTokens = (list) => {
            const t = { input: 0, output: 0, cache: 0, write: 0 };
            for (const r of list) {
                t.input += r.inputTokens ?? 0;
                t.output += r.outputTokens ?? 0;
                t.cache += r.cacheReadTokens ?? 0;
                t.write += r.cacheWriteTokens ?? 0;
            }
            return t;
        };
        // input_tokens excludes cache reads and cache writes: all three are billed separately.
        const cost = (t) => (t.input * PRICE_INPUT_PER_MTOK + t.output * PRICE_OUTPUT_PER_MTOK + t.cache * PRICE_CACHE_READ_PER_MTOK + t.write * PRICE_CACHE_WRITE_PER_MTOK) / 1e6;

        const count = (list, o) => list.filter((r) => r.outcome === o).length;
        const categories = [...byCategory.entries()].sort((a, b) => b[1].length - a[1].length);

        out.push("");
        out.push(`Per category (n=drafts; shown = ${SHOWN_OUTCOMES.join("+")}; percentages are of shown)`);
        for (const [cat, list] of categories) {
            const shown = list.filter((r) => SHOWN_OUTCOMES.includes(r.outcome)).length;
            const t = sumTokens(list);
            totals.input += t.input;
            totals.output += t.output;
            totals.cache += t.cache;
            totals.write += t.write;
            const lat = median(list.map((r) => r.latencyMs).filter((v) => v !== null));
            const asIs = count(list, "SENT_AS_IS");
            const sup = count(list, "SUPERSEDED");
            const fmt = (names) => names.map((o) => [o, count(list, o)]).filter(([, n]) => n > 0).map(([o, n]) => `${o}=${n}`).join(" ");
            // Each outcome appears once: shown ones inside the parentheses, the rest after them.
            const shownRest = fmt(SHOWN_OUTCOMES.filter((o) => o !== "SENT_AS_IS" && o !== "SUPERSEDED"));
            const rest = fmt(OUTCOMES.filter((o) => !SHOWN_OUTCOMES.includes(o)));
            out.push(`- ${cat}: n=${list.length} shown=${shown}${shownRest ? ` [${shownRest}]` : ""} SENT_AS_IS=${asIs} (${pct(asIs, shown)}) SUPERSEDED=${sup} (${pct(sup, shown)}) ${rest} | median latency ${sec(lat)} | ${usd(cost(t))}`);
        }

        const allLat = median(rows.map((r) => r.latencyMs).filter((v) => v !== null));
        out.push("");
        out.push(`Overall: median latency ${sec(allLat)}`);
        out.push(`Tokens: input ${totals.input}, output ${totals.output}, cache-read ${totals.cache}, cache-write ${totals.write}`);
        out.push(`Cost estimate: ${usd(cost(totals))} (input ${PRICE_INPUT_PER_MTOK}/M, output ${PRICE_OUTPUT_PER_MTOK}/M, cache-read ${PRICE_CACHE_READ_PER_MTOK}/M, cache-write ${PRICE_CACHE_WRITE_PER_MTOK}/M USD; check against the AWS price list)`);
        out.push(flagCountsLine(rows));

        // Chat id only (no titles: they carry the photographer's name).
        const threadIds = [...new Set(rows.filter((r) => r.topicMessageId).map((r) => r.threadId))];
        const threads = threadIds.length > 0
            ? await prisma.supportThread.findMany({ where: { id: { in: threadIds } }, select: { id: true, chatId: true } })
            : [];
        const chatIds = new Map(threads.map((t) => [t.id, t.chatId]));

        out.push("");
        out.push("Samples: no texts here (they would stay in SSM output); open the card link in Telegram.");
        out.push(...sampleBlock("SUPERSEDED samples (draft vs human reply)", categories, (r) => r.outcome === "SUPERSEDED" && r.answered, chatIds, topicLink));
        // Перевірка хибних person_name: картки за посиланнями, без тексту тут.
        out.push(...sampleBlock("person_name samples (flagged: check the card for a real name)", categories, (r) => r.flags?.includes("person_name"), chatIds, topicLink));
        out.push(...sampleBlock("HELD answered samples (autopilot held; draft vs first human reply)", categories, (r) => r.outcome === "HELD" && r.answered, chatIds, topicLink));

        let text = out.join("\n");
        if (Buffer.byteLength(text) > MAX_BYTES) {
            // Cut on a line boundary so the head (the tables) always survives.
            const lines = text.split("\n");
            while (Buffer.byteLength(lines.join("\n")) > MAX_BYTES - 40) lines.pop();
            lines.push("… truncated (size cap)");
            text = lines.join("\n");
        }
        console.log(text);
        return 0;
    } catch (error) {
        console.error(error);
        return 1;
    } finally {
        try {
            if (prisma) await prisma.$disconnect();
        } catch {
            // best effort
        }
    }
}

// Declared last: main() uses the helper consts above (no TDZ). Imported by a test — no run.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const code = await main();
    process.exitCode = code;
    setTimeout(() => process.exit(code), 200).unref();
}
