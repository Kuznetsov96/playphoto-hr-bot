import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createScratchDb, isTestDb } from "./helpers/scratch-db.js";

/** Ссылка размещения открыта всем: сколько ни нажимай, строк в очереди немного. База настоящая. */
const log = vi.hoisted(() => vi.fn());
vi.mock("../../core/logger.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../core/logger.js")>()),
    default: { debug: log, info: log, warn: log, error: log, trace: log },
}));

const PERSON = 1112223334;
const NOON = Date.parse("2026-12-23T10:00:00Z");
const code = (n: number) => `code${String(n).padStart(4, "0")}`;

describe.skipIf(!isTestDb)("/start p_<код> и очередь", () => {
    let db: Awaited<ReturnType<typeof createScratchDb>>;
    let prisma: typeof import("../../db/core.js").default;
    let record: typeof import("../start-link.js").recordAdLinkStart;
    let outbox: typeof import("../outbox.js");
    let messageId = 0;

    beforeAll(async () => {
        db = await createScratchDb("hr_start_test");
        process.env.DATABASE_URL = db.url;
        prisma = (await import("../../db/core.js")).default;
        record = (await import("../start-link.js")).recordAdLinkStart;
        outbox = await import("../outbox.js");
    }, 60_000);
    afterAll(async () => {
        await prisma?.$disconnect();
        await db?.drop();
    });
    beforeEach(async () => {
        log.mockReset();
        await prisma.adTouchOutbox.deleteMany();
    });

    const start = (n: number, { at = NOON, id = PERSON } = {}) => record({
        from: { id, is_bot: false, first_name: "Іра", username: "ira_k" },
        message: { message_id: ++messageId, date: at / 1000 }, update: { update_id: 1 },
    } as any, `p_${code(n)}`);
    const keys = async () => (await prisma.adTouchOutbox.findMany({ orderBy: { id: "asc" } })).map(({ key }) => key);

    it("одна ссылка дважды в день — одно касание, даже одновременно; время — первого нажатия", async () => {
        await start(1);
        await Promise.all([1, 2, 3, 4].map((i) => start(1, { at: NOON + i * 60_000 })));
        expect(await keys()).toEqual([`bot:${PERSON}:${code(1)}:2026-12-23`]);
        expect((await prisma.adTouchOutbox.findFirstOrThrow()).payload).toMatchObject({ at: new Date(NOON).toISOString() });
    });

    it("уже доставленное касание в тот же день второй раз не встаёт в очередь", async () => {
        await start(1);
        await outbox.deliverDueTouches({ pushAdTouch: async () => ({ enquiry: null, created: true, skipped: null }) });
        await start(1);
        expect(await prisma.adTouchOutbox.count({ where: { sentAt: null } })).toBe(0);
        expect(await keys()).toHaveLength(1);
    });

    it("повторное нажатие в тот же день не выглядит в журнале новым успехом", async () => {
        const tracked = () => log.mock.calls.filter(([entry]) => entry.event === "candidate.ad_link.tracked").length;
        await start(1);
        expect(tracked()).toBe(1);
        await start(1);
        await start(1);
        expect(tracked()).toBe(1);
        await start(2);
        expect(tracked()).toBe(2);
    });

    it("другое объявление, другой день по Киеву и другой человек записываются", async () => {
        await start(1, { at: Date.parse("2026-12-23T21:59:00Z") });
        await start(1, { at: Date.parse("2026-12-23T22:00:00Z") });
        await start(2);
        await start(1, { id: 5 });
        expect(await keys()).toEqual([
            `bot:${PERSON}:${code(1)}:2026-12-23`, `bot:${PERSON}:${code(1)}:2026-12-24`, `bot:${PERSON}:${code(2)}:2026-12-23`, `bot:5:${code(1)}:2026-12-23`,
        ]);
    });

    it("больше десяти разных ссылок за день, все сразу: строк десять, в журнале нет id, завтра снова можно", async () => {
        await Promise.all(Array.from({ length: 25 }, (_, n) => start(n)));
        expect(await keys()).toHaveLength(10);
        const capped = log.mock.calls.filter(([entry]) => entry.event === "candidate.ad_link.capped");
        expect(capped).toHaveLength(15);
        expect(JSON.stringify(capped)).not.toMatch(new RegExp(`${PERSON}|ira_k|Іра`, "u"));
        await start(1, { id: 5 });
        await start(1, { at: NOON + 86_400_000 });
        expect(await keys()).toHaveLength(12);
    });

    it("касание HR уходит раньше, чем вся накопившаяся очередь ссылок", async () => {
        for (let n = 0; n < 5; n++) await start(n);
        await outbox.enqueueTouch({ key: "hr:7:1", telegramId: "7", channel: "HR", at: new Date(NOON).toISOString() });
        const sent: string[] = [];
        await outbox.deliverDueTouches({ pushAdTouch: async ({ key }) => { sent.push(key); return { enquiry: null, created: true, skipped: null }; } });
        expect(sent[0]).toBe("hr:7:1");
        expect(sent).toHaveLength(6);
    });

    it("самый длинный ключ проходит договор с вебаппом", async () => {
        const { adTouchSchema } = await import("../contract.js");
        await start(1, { id: 999_999_999_999_999 });
        expect(adTouchSchema.shape.key.safeParse((await keys())[0]).success).toBe(true);
    });
});
