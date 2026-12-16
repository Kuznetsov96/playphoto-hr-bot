// Weekly Support AI report: per category outcomes, latency, tokens, cost, samples.
// Input for the owner's decision on which topics to trust to autopilot.
//
// Run inside the bot container (needs dist/ and node_modules):
//
//   node scripts/support-ai-weekly-report.mjs [--days 7]
//
// Read-only. Uses the bot's own Prisma client from dist/db/core.js so that the
// encrypted reply/humanReplyText are decrypted; samples are redacted once more
// and truncated. No person names (no User joins). Output is kept under ~18 KB
// because SSM output is capped at 24,000 chars.
//
// Writes no files: decrypted samples go to stdout only. The runner saves stdout
// to a local file; docs/support-ai-release.md (section 4) wraps the call so that
// copy is removed on exit.

// Prices in USD per 1M tokens for Sonnet 4.6 on Bedrock. These are placeholders:
// CHECK THEM AGAINST THE CURRENT AWS BEDROCK PRICE LIST before trusting the cost line.
const PRICE_INPUT_PER_MTOK = 3;
const PRICE_OUTPUT_PER_MTOK = 15;
const PRICE_CACHE_READ_PER_MTOK = 0.3;
// Cache write is billed at 1.25x input (same check against the price list).
const PRICE_CACHE_WRITE_PER_MTOK = PRICE_INPUT_PER_MTOK * 1.25;

const SAMPLE_LIMIT = 3;
const SAMPLE_CHARS = 200;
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

const sec = (ms) => (ms === null ? "-" : `${(ms / 1000).toFixed(1)}s`);
const usd = (n) => `$${n.toFixed(2)}`;
const pct = (a, b) => (b === 0 ? "-" : `${Math.round((a / b) * 100)}%`);

async function main() {
    let prisma;
    try {
        const days = parseDays();
        ({ default: prisma } = await import(new URL("../dist/db/core.js", import.meta.url).href));
        const { redactForAi } = await import(new URL("../dist/services/support-ai/redact.js", import.meta.url).href);
        const clean = (text) => {
            const flat = redactForAi(text ?? "").replace(/\s+/g, " ").trim();
            return flat.length > SAMPLE_CHARS ? `${flat.slice(0, SAMPLE_CHARS)}…` : flat;
        };

        const since = new Date(Date.now() - days * 86_400_000);
        const rows = await prisma.supportAiDraft.findMany({
            where: { createdAt: { gte: since } },
            orderBy: { createdAt: "asc" },
        });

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

        out.push("Note: humanReplyText samples may contain names written by people; card/phone/PIN masked only.");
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

        const sampleBlock = (title, pick) => {
            const lines = [];
            for (const [cat, list] of categories) {
                const matching = list.filter(pick);
                if (matching.length === 0) continue;
                const picked = matching.slice(-SAMPLE_LIMIT);
                lines.push(`[${cat}] (${matching.length} total, last ${picked.length})`);
                for (const r of picked) {
                    lines.push(`  AI:    ${clean(r.reply)}`);
                    lines.push(`  Human: ${clean(r.humanReplyText)}`);
                }
            }
            if (lines.length > 0) {
                out.push("");
                out.push(title);
                out.push(...lines);
            }
        };

        sampleBlock("SUPERSEDED samples (draft vs human reply)", (r) => r.outcome === "SUPERSEDED" && r.humanReplyText);
        sampleBlock("HELD answered samples (autopilot held; draft vs first human reply)", (r) => r.outcome === "HELD" && r.humanReplyText);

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

// Declared last: main() uses the helper consts above (no TDZ).
const code = await main();
process.exitCode = code;
setTimeout(() => process.exit(code), 200).unref();
