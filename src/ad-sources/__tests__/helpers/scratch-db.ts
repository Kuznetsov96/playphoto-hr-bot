import { execFileSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";

/**
 * Своя база на файл тестів: диспетчери черги в сусідніх файлах забирали б чужі рядки.
 * Створюється лише поруч із тестовою базою CI (`test_db`) — базу розробника не чіпаємо.
 */
const baseUrl = process.env.DATABASE_URL ?? "";
export const isTestDb = /\/test_db(\?|$)/u.test(baseUrl);

// У CI мовчазний пропуск видав би неперевірене за перевірене.
if (!isTestDb && process.env.CI) throw new Error("DATABASE_URL must point to test_db in CI");

export async function createScratchDb(name: string): Promise<{ url: string; drop: () => Promise<void> }> {
    const admin = new PrismaClient({ datasourceUrl: baseUrl });
    const url = baseUrl.replace("/test_db", `/${name}`);
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE ${name}`);
    execFileSync("npx", ["prisma", "db", "push", "--skip-generate"], {
        env: { ...process.env, DATABASE_URL: url }, stdio: "pipe",
    });
    return {
        url,
        async drop() {
            await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
            await admin.$disconnect();
        },
    };
}
