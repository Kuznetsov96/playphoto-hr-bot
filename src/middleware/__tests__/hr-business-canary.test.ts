import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { INTAKE_ENV } from "../../ad-sources/__tests__/helpers/hr-chat.js";
import { normalizeMarker } from "../../ad-sources/markers.js";
import { createScratchDb, isTestDb } from "../../ad-sources/__tests__/helpers/scratch-db.js";

/**
 * Текст із чатів HR не лишається ніде: справжній бот у режимі production з LOG_LEVEL=trace і
 * DEBUG=* (сюди входить налагодження grammY і Prisma), усі файли журналів, уся база, Redis і
 * запити до вебаппа. Контрольний рядок доводить, що кожне з цих місць перевірка справді бачить.
 */
const CANARY = "Жщгдю-СЕКРЕТ-123";
/** Літери без латинських двійників: шматок лишається і після normalizeMarker, і в обрізаному тексті. */
const FRAGMENT = "жщгдю";
const CONTROL = "CONTROL-456-КОНТРОЛЬ";

describe.skipIf(!isTestDb)("маячок у повідомленнях HR", () => {
    let db: Awaited<ReturnType<typeof createScratchDb>>;
    const dir = mkdtempSync(path.join(tmpdir(), "hr-canary-"));
    const logDir = path.join(dir, "logs");
    let output = "";
    let requests = "";
    let exitCode: number | null = null;
    let result: { methods: string[]; inRedis: string[]; controlInRedis: boolean };

    beforeAll(async () => {
        db = await createScratchDb("hr_canary_test");
        const prisma = new PrismaClient({ datasourceUrl: db.url });
        await prisma.$executeRawUnsafe(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '${CANARY}'; END $$`);
        await prisma.$executeRawUnsafe(`CREATE TRIGGER refuse BEFORE INSERT ON "AdTouchOutbox" FOR EACH ROW WHEN (NEW.key LIKE 'hr:222:%') EXECUTE FUNCTION refuse()`);
        await prisma.$disconnect();
        const webapp = createServer((request, response) => {
            requests += `${request.url} ${JSON.stringify(request.headers)} `;
            request.on("data", (chunk) => { requests += chunk; });
            request.on("end", () => {
                response.writeHead(200, { "content-type": "application/json" });
                response.end(JSON.stringify({ enquiry: null, created: true, skipped: null }));
            });
        });
        await new Promise<void>((resolve) => webapp.listen(0, "127.0.0.1", resolve));
        const child = spawn(
            process.execPath,
            ["--import", "tsx", fileURLToPath(new URL("./helpers/canary-bot.ts", import.meta.url))],
            {
                env: {
                    ...process.env, ...INTAKE_ENV, NODE_ENV: "production", LOG_LEVEL: "trace", DEBUG: "*",
                    APP_ENCRYPTION_KEY: "k".repeat(32),
                    DATABASE_URL: db.url, AWS_BUSINESS_API_URL: `http://127.0.0.1:${(webapp.address() as AddressInfo).port}`,
                    CANARY, FRAGMENT, CONTROL, CANARY_LOG_DIR: logDir, CANARY_RESULT: path.join(dir, "result.json"),
                },
            },
        );
        child.stdout.on("data", (chunk) => { output += chunk; });
        child.stderr.on("data", (chunk) => { output += chunk; });
        exitCode = await new Promise((resolve) => child.on("close", resolve));
        webapp.close();
        if (exitCode === 0) result = JSON.parse(readFileSync(path.join(dir, "result.json"), "utf8"));
    }, 120_000);
    afterAll(async () => {
        rmSync(dir, { recursive: true, force: true });
        await db?.drop();
    });

    it("шматок маячка переживає нормалізацію", () => {
        expect(normalizeMarker(CANARY)).toContain(FRAGMENT);
        expect(CANARY.toLowerCase()).toContain(FRAGMENT);
    });

    it("бот відпрацював, і Telegram викликано лише щоб отримати оновлення й упізнати підключення", () => {
        expect(exitCode, output.slice(-3_000)).toBe(0);
        expect(new Set(result.methods)).toEqual(new Set(["getBusinessConnection", "getUpdates"]));
    });

    it("немає в stdout і stderr", () => {
        expect(output).toContain(CONTROL);
        expect(output).toContain("grammy:bot");
        expect(output).toContain("HR update dropped");
        expect(output).toContain("HR message not recorded");
        // Повтори запиту, повтор запису і зупинка справді були.
        expect(output).toContain("hr_intake.connection_lookup_failed");
        expect(output).toMatch(/"attempt":2/u);
        expect(output).toMatch(/"event":"hr_intake\.lost","count":2/u);
        expect(output.toLowerCase()).not.toContain(FRAGMENT);
    });

    it("немає у файлах журналів", () => {
        const files = readdirSync(logDir).sort();
        expect(files).toEqual(["audit.log", "product.log", "security.log"]);
        for (const file of files) {
            const content = readFileSync(path.join(logDir, file), "utf8");
            expect(content, file).toContain(CONTROL);
            expect(content.toLowerCase(), file).not.toContain(FRAGMENT);
        }
    });

    it("немає в жодній таблиці бази і в Redis", async () => {
        const prisma = new PrismaClient({ datasourceUrl: db.url });
        const tables = await prisma.$queryRaw<{ name: string }[]>`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'`;
        const holding = async (needle: string) => {
            const found: string[] = [];
            for (const { name } of tables) {
                // Порівнюємо тут: lower() у базі залежить від її локалі.
                const rows = await prisma.$queryRawUnsafe<{ row: string }[]>(`SELECT t::text AS row FROM "${name}" t`);
                if (rows.some(({ row }) => row.toLowerCase().includes(needle.toLowerCase()))) found.push(name);
            }
            return found;
        };
        expect(tables.length).toBeGreaterThan(20);
        expect(await holding(CONTROL)).toEqual(["ChatLog"]);
        expect(await holding(FRAGMENT)).toEqual([]);
        expect(await prisma.adTouchOutbox.findMany({ orderBy: { id: "asc" }, select: { key: true } })).toEqual([{ key: "hr:111:71" }, { key: "hr:111:72" }]);
        await prisma.$disconnect();
        expect(result.controlInRedis).toBe(true);
        expect(result.inRedis).toEqual([]);
    });

    it("немає в запитах до вебаппа, а площадка туди дійшла", () => {
        expect(requests).toContain('"platformCode":"p1"');
        expect(requests).toContain("/recruiting/ad-connection");
        expect(requests.toLowerCase()).not.toContain(FRAGMENT);
        expect(decodeURIComponent(requests.replace(/%(?![0-9A-F]{2})/giu, "")).toLowerCase()).not.toContain(FRAGMENT);
    });
});
