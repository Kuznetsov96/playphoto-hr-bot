import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createScratchDb, isTestDb } from "./helpers/scratch-db.js";
import { FROM_AD, HR_ID, incoming, INTAKE_ENV, MARKERS, outgoing, PERSON_ID } from "./helpers/hr-chat.js";

/** Кто написал HR первым и откуда он: настоящая база, замоканы только журнал и вебапп. */
const log = vi.hoisted(() => vi.fn());
vi.mock("../../core/logger.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../core/logger.js")>()),
    default: { debug: log, info: log, warn: log, error: log, trace: log },
}));

const SECRET = "СЕКРЕТ-123";

describe.skipIf(!isTestDb)("приём сообщений HR", () => {
    let db: Awaited<ReturnType<typeof createScratchDb>>;
    let prisma: typeof import("../../db/core.js").default;
    let intake: typeof import("../intake.js");
    let outbox: typeof import("../outbox.js");
    let cache: typeof import("../marker-cache.js");
    let telegramBlocklist: typeof import("../../services/telegram-blocklist.js").telegramBlocklist;

    beforeAll(async () => {
        db = await createScratchDb("hr_intake_test");
        Object.assign(process.env, INTAKE_ENV, { DATABASE_URL: db.url });
        prisma = (await import("../../db/core.js")).default;
        outbox = await import("../outbox.js");
        cache = await import("../marker-cache.js");
        intake = await import("../intake.js");
        ({ telegramBlocklist } = await import("../../services/telegram-blocklist.js"));
    }, 60_000);
    afterAll(async () => {
        await prisma?.$disconnect();
        await db?.drop();
    });
    beforeEach(async () => {
        log.mockReset();
        await prisma.adTouchOutbox.deleteMany();
        await prisma.hrDialog.deleteMany();
        await cache.refreshMarkers({ getAdMarkers: async () => MARKERS });
    });

    const take = (message: any) => intake.takeHrMessage(message);
    const touches = async () =>
        (await prisma.adTouchOutbox.findMany({ orderBy: { id: "asc" } })).map((row) => ({ key: row.key, ...(row.payload as any) }));
    const dialog = () => prisma.hrDialog.findUnique({ where: { telegramId: BigInt(PERSON_ID) } });

    it("первое сообщение с меткой: одно касание с площадкой, вариантом и временем сообщения", async () => {
        await take(incoming(71, "2026-12-23T10:00:00Z", { text: FROM_AD }));
        expect(await touches()).toEqual([{
            key: "hr:111:71", telegramId: "111", username: "olia_k", name: "Оля Коваль", channel: "HR",
            at: "2026-12-23T10:00:00.000Z", platformCode: "p1", variantCodes: ["v1"],
        }]);
        expect(await dialog()).toMatchObject({ startedBy: "IN", incomingCount: 1, resolvedAt: expect.any(Date) });
    });

    it("исходящее с «Борщагівка» касания не даёт", async () => {
        await take(outgoing(71, "2026-12-23T10:00:00Z", { text: "Ви з групи Борщагівка?" }));
        expect(await touches()).toEqual([]);
        expect(await dialog()).toMatchObject({ startedBy: "OUT", incomingCount: 0 });
    });

    it("текст HR не становится источником человека", async () => {
        await take(incoming(71, "2026-12-23T10:00:00Z", { text: "Привіт" }));
        await take(outgoing(72, "2026-12-23T10:01:00Z", { text: "Ви з групи Борщагівка?" }));
        expect((await touches()).map((t) => t.platformCode)).toEqual([null]);
    });

    it("HR написал первым: ответ касания не даёт, даже с меткой", async () => {
        await take(outgoing(71, "2026-12-23T10:00:00Z", { text: "Добрий день" }));
        await take(incoming(72, "2026-12-23T10:01:00Z", { text: FROM_AD }));
        expect(await touches()).toEqual([]);
    });

    it("исходящее 10:05 обработано раньше входящего 10:00: начал человек, касание есть", async () => {
        await take(outgoing(72, "2026-12-23T10:05:00Z"));
        await take(incoming(71, "2026-12-23T10:00:00Z", { text: FROM_AD }));
        expect(await dialog()).toMatchObject({ startedBy: "IN", startedAt: new Date("2026-12-23T10:00:00Z") });
        expect(await touches()).toHaveLength(1);
    });

    it("ответ 10:05 обработан раньше исходящего 10:00: неотправленное касание снято", async () => {
        await take(incoming(72, "2026-12-23T10:05:00Z", { text: FROM_AD }));
        expect(await touches()).toHaveLength(1);
        await take(outgoing(71, "2026-12-23T10:00:00Z"));
        expect(await touches()).toEqual([]);
        expect(await dialog()).toMatchObject({ startedBy: "OUT" });
    });

    it("«Привіт», затем метка: два касания, второе с площадкой; дальше не проверяем", async () => {
        await take(incoming(71, "2026-12-23T10:00:00Z", { text: "Привіт" }));
        await take(incoming(72, "2026-12-23T10:01:00Z", { text: FROM_AD }));
        await take(incoming(73, "2026-12-23T10:02:00Z", { text: "з групи Позняки" }));
        expect((await touches()).map((t) => t.platformCode)).toEqual([null, "p1"]);
    });

    it("четвёртое сообщение и сообщение позже 24 ч: текст даже не читается", async () => {
        const read = vi.fn(() => FROM_AD);
        const watched = (message: any) => Object.defineProperty(message, "text", { get: read });
        for (const id of [71, 72, 73]) await take(incoming(id, `2026-12-23T10:0${id - 71}:00Z`, { text: "Привіт" }));
        await take(watched(incoming(74, "2026-12-23T10:05:00Z")));
        expect(await touches()).toHaveLength(3);

        await take(incoming(81, "2026-12-23T10:00:00Z", { text: "Привіт" }, { id: 222 }));
        await take(watched(incoming(82, "2026-12-24T10:00:01Z", {}, { id: 222 })));
        expect((await touches()).filter((t) => t.telegramId === "222")).toHaveLength(1);
        await take(watched(outgoing(83, "2026-12-24T10:00:02Z")));
        expect(read).not.toHaveBeenCalled();
        await take(watched(incoming(91, "2026-12-23T10:00:00Z", {}, { id: 333 })));
        expect(read).toHaveBeenCalled();
    });

    it("одно message_id дважды: одна строка, и проверка не потрачена", async () => {
        const hello = incoming(71, "2026-12-23T10:00:00Z", { text: "Привіт" });
        await Promise.all([take(hello), take(hello), take(hello)]);
        await take(hello);
        expect(await touches()).toHaveLength(1);
        expect(await dialog()).toMatchObject({ incomingCount: 1 });
        await take(incoming(72, "2026-12-23T10:01:00Z", { text: FROM_AD }));
        expect((await touches()).at(-1)).toMatchObject({ platformCode: "p1" });
    });

    // Так повтор из фона встречается с новыми сообщениями: очередь по чату в гейте его не держит.
    it("шесть разных сообщений сразу: проверены ровно три", async () => {
        await Promise.all([71, 72, 73, 74, 75, 76].map((id) => take(incoming(id, "2026-12-23T10:00:00Z", { text: "Привіт" }))));
        expect(await touches()).toHaveLength(3);
        expect(await dialog()).toMatchObject({ incomingCount: 3 });
    });

    it.each([
        ["подпись к фото", { photo: [{ file_id: "f" }], caption: FROM_AD }, "p1"],
        ["пересланный пост", { text: FROM_AD, forward_origin: { type: "hidden_user", sender_user_name: "Хтось", date: 1 } }, "p1"],
        ["голосовое без текста", { voice: { file_id: "v", duration: 3 } }, null],
        ["метка только в цитате чужого сообщения", { text: "так", quote: { text: FROM_AD }, reply_to_message: { text: FROM_AD } }, null],
    ])("%s", async (_name, content, platformCode) => {
        await take(incoming(71, "2026-12-23T10:00:00Z", content));
        expect((await touches()).map((t) => t.platformCode)).toEqual([platformCode]);
    });

    it.each([
        ["от бота", incoming(71, "2026-12-23T10:00:00Z", { text: FROM_AD }, { is_bot: true })],
        ["без from", { ...incoming(71, "2026-12-23T10:00:00Z", { text: FROM_AD }), from: undefined }],
        ["HR самому себе", { ...outgoing(71, "2026-12-23T10:00:00Z", { text: FROM_AD }), chat: { id: HR_ID, type: "private" } }],
        ["группа", { ...incoming(71, "2026-12-23T10:00:00Z", { text: FROM_AD }), chat: { id: -100, type: "group", title: "Г" } }],
        ["служебный аккаунт Telegram", incoming(71, "2026-12-23T10:00:00Z", { text: FROM_AD }, { id: 777000 })],
    ])("не считается: %s", async (_name, message) => {
        await take(message);
        expect(await touches()).toEqual([]);
        expect(await prisma.hrDialog.count()).toBe(0);
    });

    it("администратор бота и человек из блок-листа не считаются, текст не читается", async () => {
        await telegramBlocklist.replaceAll([444n]);
        const read = vi.fn(() => FROM_AD);
        for (const id of [12345678, 444]) {
            await take(Object.defineProperty(incoming(71, "2026-12-23T10:00:00Z", {}, { id }), "text", { get: read }));
            await take({ ...outgoing(72, "2026-12-23T10:01:00Z"), chat: { id, type: "private" } });
        }
        expect(read).not.toHaveBeenCalled();
        expect(await prisma.hrDialog.count()).toBe(0);
        expect(await touches()).toEqual([]);
        await telegramBlocklist.replaceAll([]);
        await take(incoming(73, "2026-12-23T10:02:00Z", { text: FROM_AD }, { id: 444 }));
        expect(await touches()).toHaveLength(1);
    });

    it.each([
        ["не загрузился", { isLoaded: () => false, ensureLoaded: async () => false, isBlocked: () => true }],
        ["упал", { isLoaded: () => true, ensureLoaded: async () => true, isBlocked: () => { throw new TypeError(SECRET); } }],
    ])("блок-лист %s: человека считаем, в журнале только имя ошибки", async (_name, broken) => {
        const original = { ...telegramBlocklist };
        Object.assign(telegramBlocklist, broken);
        await take(incoming(71, "2026-12-23T10:00:00Z", { text: FROM_AD }));
        Object.assign(telegramBlocklist, original);
        expect(await touches()).toHaveLength(1);
        expect(JSON.stringify(log.mock.calls)).toMatch(/hr_intake\.blocklist_unknown.*(NotLoaded|TypeError)/u);
        expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
    });

    it("меток ещё нет: касание уходит без источника, следующее сообщение его находит", async () => {
        vi.resetModules();
        const [freshIntake, freshCache, freshDb] = [await import("../intake.js"), await import("../marker-cache.js"), await import("../../db/core.js")];
        await freshIntake.takeHrMessage(incoming(71, "2026-12-23T10:00:00Z", { text: FROM_AD }));
        expect(await touches()).toMatchObject([{ platformCode: null }]);
        expect(await dialog()).toMatchObject({ resolvedAt: null });
        await freshCache.refreshMarkers({ getAdMarkers: async () => MARKERS });
        await freshIntake.takeHrMessage(incoming(72, "2026-12-23T10:01:00Z", { text: FROM_AD }));
        expect((await touches()).map((t) => t.platformCode)).toEqual([null, "p1"]);
        await freshDb.default.$disconnect();
    });

    it("вебапп отвечает 502 дважды, затем 200: доставлено одно касание", async () => {
        const { AwsBusinessApiError } = await import("../../services/aws-business-client.js");
        const down = new AwsBusinessApiError(502, undefined, "bad gateway");
        const pushAdTouch = vi.fn().mockRejectedValueOnce(down).mockRejectedValueOnce(down)
            .mockResolvedValue({ enquiry: null, created: true, skipped: null });
        await take(incoming(71, "2026-12-23T10:00:00Z", { text: FROM_AD }));
        for (let i = 0; i < 4; i++) {
            await prisma.adTouchOutbox.updateMany({ data: { nextAttemptAt: new Date(0) } });
            await outbox.deliverDueTouches({ pushAdTouch });
        }
        expect(pushAdTouch).toHaveBeenCalledTimes(3);
        expect(new Set(pushAdTouch.mock.calls.map(([sent]) => sent.key))).toEqual(new Set(["hr:111:71"]));
        expect(await prisma.adTouchOutbox.count({ where: { sentAt: { not: null } } })).toBe(1);
    });

    it("вернулся после 90 дней тишины: новое касание, строка на человека одна", async () => {
        await take(incoming(71, "2026-06-01T10:00:00Z", { text: "Привіт" }));
        await prisma.hrDialog.updateMany({ data: { cardMessageId: 5, enquiryPublicId: "e1" } });
        await take(incoming(72, "2026-08-30T10:00:00Z", { text: FROM_AD }));
        expect(await touches()).toHaveLength(1);
        await prisma.hrDialog.updateMany({ data: { lastAt: new Date("2026-06-01T10:00:00Z") } });
        await take(incoming(73, "2026-08-30T10:00:01Z", { text: FROM_AD }));
        expect((await touches()).at(-1)).toMatchObject({ key: "hr:111:73", platformCode: "p1" });
        expect(await prisma.hrDialog.count()).toBe(1);
        expect(await dialog()).toMatchObject({ incomingCount: 1, cardMessageId: null, enquiryPublicId: null });
    });

    it("чистка: закончившиеся разговоры удалены, остальные на месте", async () => {
        const { finishedDialogs } = await import("../dialog.js");
        await take(incoming(71, "2026-06-01T10:00:00Z", { text: "Привіт" }));
        await take(incoming(72, "2026-12-01T10:00:00Z", { text: "Привіт" }, { id: 222 }));
        await prisma.hrDialog.deleteMany({ where: finishedDialogs(new Date("2026-12-23T10:00:00Z")) });
        expect((await prisma.hrDialog.findMany()).map((row) => row.telegramId)).toEqual([222n]);
    });

    describe("журнал объясняет, почему человека нет", () => {
        const PRIVATE = /111|222|333|444|12345678|olia|Оля|Коваль|СЕКРЕТ|Борщагівка/u;
        const outcomes = () => log.mock.calls.map(([entry]) => entry).filter((entry) => entry?.event === "hr_intake.message");
        const codes = () => outcomes().map(({ outcome, reason }) => (reason ? `${outcome}:${reason}` : outcome));
        const AT = "2026-12-23T10:00:00.000Z";
        // Память журнала живёт дольше теста: каждый тест — новый день.
        let days = 0;
        beforeEach(() => {
            const now = Date.now.bind(Date);
            days += 2;
            vi.spyOn(Date, "now").mockImplementation(() => now() + days * 86_400_000);
        });
        afterEach(() => {
            vi.restoreAllMocks();
            for (const entry of outcomes()) expect(JSON.stringify({ ...entry, at: null, outboxId: null })).not.toMatch(PRIVATE);
        });

        it("в очереди: номер строки, время сообщения, нашлась ли метка; повтор обновления виден", async () => {
            await take(incoming(71, AT, { text: `Привіт ${SECRET}` }));
            await take(incoming(72, "2026-12-23T10:01:00Z", { text: FROM_AD }));
            await take(incoming(71, AT, { text: "Привіт" }, { id: 222 }));
            await take(incoming(71, AT, { text: "Привіт" }, { id: 222 }));
            const [first, second] = await prisma.adTouchOutbox.findMany({ orderBy: { id: "asc" } });
            expect(outcomes().slice(0, 2)).toEqual([
                { event: "hr_intake.message", outcome: "queued", at: AT, outboxId: first!.id, platform: false },
                { event: "hr_intake.message", outcome: "queued", at: "2026-12-23T10:01:00.000Z", outboxId: second!.id, platform: true },
            ]);
            expect(codes()).toEqual(["queued", "queued", "queued", "repeat"]);
        });

        it.each([
            ["source_known", FROM_AD, 72, 1],
            ["three_checked", "Привіт", 74, 3],
        ])("не проверяем (%s): одна строка на человека в день, а не на каждое сообщение", async (reason, text, next, queued) => {
            for (let i = 71; i < next; i++) await take(incoming(i, `2026-12-23T10:00:${i}Z`.replace(/7(\d)Z/u, "0$1Z"), { text }));
            for (let i = 0; i < 40; i++) {
                await take(incoming(next + 2 * i, "2026-12-23T10:05:00Z", { text: "ще" }));
                await take(outgoing(next + 2 * i + 1, "2026-12-23T10:06:00Z", { text: "так" }));
            }
            expect(codes()).toEqual([...Array(queued).fill("queued"), `not_checked:${reason}`]);
        });

        it("сообщение через сутки после первого: не проверяем, причина видна", async () => {
            await take(incoming(71, AT, { text: "Привіт" }));
            await take(incoming(72, "2026-12-24T10:00:01Z", { text: FROM_AD }));
            expect(codes()).toEqual(["queued", "not_checked:after_24h"]);
        });

        it("первым написал HR: одна строка, ответы человека её не повторяют", async () => {
            await take(outgoing(71, AT));
            for (let i = 72; i < 80; i++) await take(incoming(i, "2026-12-23T10:01:00Z", { text: FROM_AD }));
            expect(codes()).toEqual(["hr_first"]);
        });

        it("опоздавшее исходящее сняло касание из очереди: это видно", async () => {
            await take(incoming(72, "2026-12-23T10:05:00Z", { text: "Привіт" }));
            await take(outgoing(71, AT));
            expect(outcomes().at(-1)).toEqual({ event: "hr_intake.message", outcome: "hr_first", at: AT, removed: 1 });
        });

        it("администратор и блок-лист: по строке на человека в день, назавтра снова", async () => {
            await telegramBlocklist.replaceAll([444n]);
            const both = async () => { for (const id of [12345678, 444, 444]) await take(incoming(71, AT, { text: SECRET }, { id })); };
            await both();
            await both();
            expect(codes()).toEqual(["ignored_admin", "ignored_blocklist"]);
            days++;
            await both();
            expect(codes()).toEqual(["ignored_admin", "ignored_blocklist", "ignored_admin", "ignored_blocklist"]);
            await telegramBlocklist.replaceAll([]);
        });

        it("меток нет, а проверить надо: предупреждение; без текста и дальше по разговору его нет", async () => {
            vi.resetModules();
            const [fresh, freshDb] = [await import("../intake.js"), await import("../../db/core.js")];
            await fresh.takeHrMessage(incoming(71, AT, { text: FROM_AD }));
            await fresh.takeHrMessage(incoming(72, AT, { voice: { file_id: "v", duration: 3 } }));
            const missing = log.mock.calls.map(([entry]) => entry).filter(({ event }) => event === "hr_intake.markers_missing");
            expect(missing).toEqual([{ event: "hr_intake.markers_missing", at: AT }]);
            await freshDb.default.$disconnect();
        });
    });

    describe("база недоступна", () => {
        beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
        afterEach(() => vi.useRealTimers());
        // Отказ с текстом внутри: так видно, что ошибка базы в журнал целиком не попадает.
        const breakDb = async () => {
            await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '${SECRET}'; END $$`);
            await prisma.$executeRawUnsafe(`CREATE TRIGGER refuse BEFORE INSERT ON "AdTouchOutbox" FOR EACH ROW EXECUTE FUNCTION refuse()`);
        };
        const repairDb = () => prisma.$executeRawUnsafe(`DROP TRIGGER refuse ON "AdTouchOutbox"`);

        it("наружу ничего не бросаем, текста нет нигде, касание приходит позже", async () => {
            await breakDb();
            await take(incoming(71, "2026-12-23T10:00:00Z", { text: `${FROM_AD} ${SECRET}` }));
            expect(await touches()).toEqual([]);
            // Счётчик и касание пишутся вместе или никак.
            expect(await dialog()).toBeNull();
            expect(JSON.stringify(log.mock.calls)).toContain("Error");
            await repairDb();
            await vi.advanceTimersByTimeAsync(5_000);
            await vi.waitFor(async () => expect(await touches()).toMatchObject([{ platformCode: "p1" }]));
            await vi.waitFor(() => expect(log.mock.calls.filter(([entry]) => entry?.outcome === "queued")).toHaveLength(1));
            expect(JSON.stringify([log.mock.calls, await touches(), await dialog()], (_k, v) => typeof v === "bigint" ? String(v) : v))
                .not.toContain(SECRET);
        });

        it("остановка бота: последняя попытка, и число потерянных видно", async () => {
            await breakDb();
            await take(incoming(71, "2026-12-23T10:00:00Z", { text: FROM_AD }));
            expect(await intake.saveLeftovers(3_000)).toBe(1);
            await repairDb();
            expect(await intake.saveLeftovers(3_000)).toBe(0);
            expect(await touches()).toHaveLength(1);
        });

        it("долгий сбой: ждёт не больше 1000 сообщений, лишнее отброшено с записью в журнал", async () => {
            await breakDb();
            for (let done = 0; done < 1_010; done += 10) {
                await Promise.all(Array.from({ length: 10 }, (_, i) => take(incoming(71, "2026-12-23T10:00:00Z", {}, { id: 10_000 + done + i }))));
            }
            expect(JSON.stringify(log.mock.calls).match(/hr_intake\.overflow/gu)).toHaveLength(10);
            await repairDb();
            // Тысяча транзакций разом на загруженной машине не вся получает соединение с первого раза.
            await vi.waitFor(async () => expect(await intake.saveLeftovers(20_000)).toBe(0), { timeout: 40_000 });
            expect(await touches()).toHaveLength(1_000);
        }, 60_000);
    });
});
