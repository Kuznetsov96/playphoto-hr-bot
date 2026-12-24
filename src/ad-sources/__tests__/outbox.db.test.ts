import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";

/**
 * Те, чого мок не доведе: унікальний ключ і гонка двох процесів за рядок. Лише на тестовій базі
 * CI (`test_db`, міграції там уже застосовані) — робочу базу розробника тест не чіпає.
 */
const isTestDb = /\/test_db(\?|$)/u.test(process.env.DATABASE_URL ?? "");

// У CI мовчазний пропуск видав би неперевірене за перевірене.
if (!isTestDb && process.env.CI) throw new Error("outbox.db.test.ts: DATABASE_URL must point to test_db in CI");

describe.skipIf(!isTestDb)("AdTouchOutbox на справжній базі", async () => {
    const prisma = new PrismaClient();
    const { deliverDueTouches, enqueueTouch, startAdTouchDispatcher } = await import("../outbox.js");
    const touch = (n: number) => ({
        key: `test-outbox:${n}`, telegramId: "111", username: null, name: "Оля",
        channel: "BOT" as const, at: "2026-12-23T10:00:00.000Z", placementCode: "a1b2c3d4",
    });
    const mine = { key: { startsWith: "test-outbox:" } };
    const answer = { enquiry: null, created: false, skipped: null };

    beforeEach(async () => { await prisma.adTouchOutbox.deleteMany({ where: mine }); });
    afterAll(async () => {
        await prisma.adTouchOutbox.deleteMany({ where: mine });
        await prisma.$disconnect();
    });

    it("одночасні повтори одного дотику дають один рядок", async () => {
        await Promise.all(Array.from({ length: 5 }, () => enqueueTouch(touch(1))));
        expect(await prisma.adTouchOutbox.count({ where: mine })).toBe(1);
    });

    it("рядок старший за 180 днів зникає в будь-якому стані, молодший лишається", async () => {
        const old = new Date(Date.now() - 181 * 86_400_000);
        const young = new Date(Date.now() - 179 * 86_400_000);
        const later = new Date(Date.now() + 86_400_000);
        for (const [n, state] of [{}, { stoppedAt: new Date() }, { sentAt: new Date() }].entries()) {
            await enqueueTouch(touch(n));
            await prisma.adTouchOutbox.update({ where: { key: touch(n).key }, data: { createdAt: old, nextAttemptAt: later, ...state } });
        }
        await enqueueTouch(touch(9));
        await prisma.adTouchOutbox.update({ where: { key: touch(9).key }, data: { createdAt: young, nextAttemptAt: later } });
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        const dispatcher = startAdTouchDispatcher({ pushAdTouch: async () => answer });
        await vi.advanceTimersByTimeAsync(5_000);
        vi.useRealTimers();
        await vi.waitFor(async () => {
            expect((await prisma.adTouchOutbox.findMany({ where: mine })).map(({ key }) => key)).toEqual([touch(9).key]);
        });
        await dispatcher.stop(5_000);
    });

    it("чотири диспетчери разом: кожен дотик доставлено рівно один раз", async () => {
        for (let n = 0; n < 12; n++) await enqueueTouch(touch(n));
        const pushAdTouch = vi.fn(async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return answer;
        });
        // Програвши гонку за рядок, диспетчер може закінчити прохід раніше — як і в житті, далі буде наступний.
        for (let i = 0; i < 3; i++) {
            await Promise.all(Array.from({ length: 4 }, () => deliverDueTouches({ pushAdTouch })));
        }
        const keys = (pushAdTouch.mock.calls as unknown as [{ key: string }][]).map(([sent]) => sent.key);
        expect(keys).toHaveLength(12);
        expect(new Set(keys).size).toBe(12);
        const rows = await prisma.adTouchOutbox.findMany({ where: mine });
        expect(rows.every((row) => row.sentAt !== null && JSON.stringify(row.payload) === "{}")).toBe(true);
    });
});
