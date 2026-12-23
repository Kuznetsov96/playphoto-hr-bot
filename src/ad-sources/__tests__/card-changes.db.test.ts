import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdCard } from "../contract.js";
import { createScratchDb, isTestDb } from "./helpers/scratch-db.js";
import { fakeTelegram, FORBIDDEN, labels } from "./helpers/fake-telegram.js";
import { fakeWebapp, makeCard, refusal } from "./helpers/fake-webapp.js";
import { HR_ID } from "./helpers/hr-chat.js";
import { clockAhead, telegramServer, tooMany } from "./helpers/telegram-server.js";

/** Решение и источник, изменённые в вебаппе, доходят до карточки HR. База настоящая. */
const log = vi.hoisted(() => {
    // До любого импорта: config.ts читает настройки один раз.
    Object.assign(process.env, {
        AWS_HR_INTAKE_ENABLED: "true", HR_BUSINESS_TELEGRAM_ID: "900", BUSINESS_DATA_SOURCE: "aws",
        AWS_BUSINESS_API_URL: "http://127.0.0.1:9", AWS_BUSINESS_API_TOKEN: "t".repeat(32), ADMIN_IDS: "501,502",
    });
    return vi.fn();
});
vi.mock("../../core/logger.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../core/logger.js")>()),
    default: { debug: log, info: log, warn: log, error: log, trace: log },
}));

const START = new Date("2026-12-23T10:00:00Z");
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const enquiry = (n: number, over: Partial<AdCard> = {}) => makeCard({ publicId: id(n), name: `Людина${n}`, username: `nick${n}`, ...over });
const erased = (n: number) => enquiry(n, { name: null, username: null, decision: "NOT_CANDIDATE" });

describe.skipIf(!isTestDb)("карточка узнаёт об изменениях в вебаппе", () => {
    let db: Awaited<ReturnType<typeof createScratchDb>>;
    let prisma: typeof import("../../db/core.js").default;
    let changes: typeof import("../card-changes.js");
    let handlers: typeof import("../../handlers/ad-sources.js");
    let telegram: ReturnType<typeof fakeTelegram>;
    /** Лента вебаппа: курсор — номер последнего изменения; `overlap` повторяет последние. */
    let feed: AdCard[];
    /** Прежний id влитого обращения: он снаружи, внутри — оставшееся. */
    let mergedFrom: Map<string, string>;
    let overlap: number;
    let failure: Error | null;
    let firstId = 0;
    const client = {
        changedAdCards: vi.fn(async (after: string | null, limit: number) => {
            if (failure) throw failure;
            if (after === null) return { cards: [], cursor: `c${feed.length}`, more: false };
            const from = Math.max(0, Number(after.slice(1)) - overlap);
            const cards = feed.slice(from, from + limit);
            return {
                cards: cards.map((card) => ({ publicId: mergedFrom.get(card.publicId) ?? card.publicId, card: structuredClone(card) })),
                cursor: `c${Math.max(from + cards.length, Number(after.slice(1)))}`, more: from + limit < feed.length,
            };
        }),
    };

    beforeAll(async () => {
        db = await createScratchDb("hr_changes_test");
        process.env.DATABASE_URL = db.url;
        prisma = (await import("../../db/core.js")).default;
        changes = await import("../card-changes.js");
        handlers = await import("../../handlers/ad-sources.js");
    }, 60_000);
    afterAll(async () => {
        await prisma?.$disconnect();
        await db?.drop();
    });
    beforeEach(async () => {
        log.mockReset();
        client.changedAdCards.mockClear();
        await prisma.systemState.deleteMany();
        await prisma.hrDialog.deleteMany();
        // Номера сообщений в чате не повторяются, а память о карточках живёт дольше теста.
        telegram = fakeTelegram(firstId += 1_000);
        [feed, overlap, failure, mergedFrom] = [[], 0, null, new Map()];
        sync = changes.createCardSync(telegram.api, client);
    });
    afterEach(() => vi.restoreAllMocks());

    let sync: () => Promise<void>;
    const messageOf = new Map<number, number>();
    /** Карточка уже у HR. */
    const show = async (n: number, api = telegram.api) => {
        const { renderAdCard } = await import("../card.js");
        const { text, keyboard } = renderAdCard(enquiry(n), String(n));
        const { message_id } = await api.sendMessage(HR_ID, text, { reply_markup: keyboard });
        messageOf.set(n, message_id);
        await prisma.hrDialog.create({ data: {
            telegramId: BigInt(n), startedAt: START, startedBy: "IN", lastAt: START, incomingCount: 1,
            enquiryPublicId: id(n), cardMessageId: message_id, cardTouchKey: `hr:${n}:1`,
        } });
    };
    const shown = (n: number) => telegram.messages.get(`${HR_ID}:${messageOf.get(n)}`)!;
    const edits = () => telegram.of("editMessageText").length;
    const logged = () => log.mock.calls.map(([entry]) => entry);
    /** `on` — на чьей карточке нажали. */
    const press = async (n: number, code: string, webapp: ReturnType<typeof fakeWebapp>, on = n) => {
        const bot = telegram.bot();
        bot.use(handlers.createAdSourceHandlers(webapp as any) as any);
        await bot.handleUpdate({ update_id: 1, callback_query: {
            id: "q", chat_instance: "c", data: `ad:d:${code}:${id(n)}`, from: { id: HR_ID, is_bot: false, first_name: "HR" },
            message: { message_id: messageOf.get(on)!, date: 1, chat: { id: HR_ID, type: "private", first_name: "HR" }, text: "x" },
        } } as any);
    };

    it("«не кандидат» в вебаппе: имени и ника на карточке нет, решение отмечено", async () => {
        await show(1);
        await sync();
        feed.push(erased(1));
        await sync();
        expect(shown(1).text).toBe("New enquiry: Name erased\nБорщагівка · variant A · 23.12");
        expect(labels(shown(1).keyboard)).toEqual([["Suitable", "Not suitable"], ["✓ Not a candidate"]]);
        expect(JSON.stringify(shown(1))).not.toMatch(/Людина|nick|tg:/u);
    });

    it("решение и источник из вебаппа видны; передумали — видно и это", async () => {
        await show(1);
        await sync();
        feed.push(enquiry(1, { decision: "SUITABLE", platformName: "Позняки", variantLetter: null }));
        await sync();
        expect(shown(1).text).toContain("Позняки · 23.12");
        expect(labels(shown(1).keyboard)[0]![0]).toBe("✓ Suitable");
        feed.push(erased(1), enquiry(1, { name: null, username: null, decision: "SUITABLE" }));
        await sync();
        expect(shown(1).text).toContain("New enquiry: <a href=\"tg://user?id=1\">No name</a>");
    });

    it("перезапуск: курсор в базе, пропущенное за простой приходит", async () => {
        await show(1);
        await sync();
        feed.push(erased(1));
        await changes.createCardSync(telegram.api, client)();
        expect(shown(1).text).toContain("Name erased");
        expect(client.changedAdCards.mock.calls.map(([after]) => after)).toEqual([null, "c0"]);
    });

    it("одно и то же изменение повторяется: сообщение правим один раз", async () => {
        await show(1);
        await sync();
        overlap = 5;
        feed.push(erased(1));
        for (let i = 0; i < 4; i++) await sync();
        expect(edits()).toBe(1);
    });

    it("HR нажал другое, а вебапп вернул прежнее: карточка показывает нынешнее", async () => {
        await show(1);
        await sync();
        feed.push(enquiry(1, { decision: "SUITABLE" }));
        await sync();
        await press(1, "n", fakeWebapp(enquiry(1)));
        expect(labels(shown(1).keyboard)[0]![1]).toBe("✓ Not suitable");
        feed.push(enquiry(1, { decision: "SUITABLE" }));
        await sync();
        expect(labels(shown(1).keyboard)[0]![0]).toBe("✓ Suitable");
    });

    it("HR нажал «не кандидат», пока ответ с прежним именем был в пути: имя не возвращается", async () => {
        await show(1);
        await sync();
        feed.push(enquiry(1, { decision: "SUITABLE" }));
        const answer = client.changedAdCards.getMockImplementation()!;
        client.changedAdCards.mockImplementationOnce(async (after, limit) => {
            const page = await answer(after, limit);
            await press(1, "x", fakeWebapp(enquiry(1)));
            feed.push(erased(1));
            return page;
        });
        await sync();
        expect(shown(1).text).toContain("Name erased");
        await sync();
        expect(shown(1).text).toContain("Name erased");
        expect(await prisma.systemState.findUnique({ where: { key: "ad_card_changes" } })).toMatchObject({ value: JSON.stringify({ cursor: "c2" }) });
    });

    it("не больше 20 правок за раз, остальные — в следующий", async () => {
        for (let n = 1; n <= 25; n++) await show(n);
        await sync();
        for (let n = 1; n <= 25; n++) feed.push(erased(n));
        await sync();
        expect(edits()).toBe(20);
        await sync();
        expect(edits()).toBe(25);
        expect([...telegram.messages.values()].every(({ text }) => text.includes("Name erased"))).toBe(true);
    });

    it("людей без карточки пропускаем, и правок они не занимают", async () => {
        for (let n = 1; n <= 100; n++) feed.push(erased(n));
        feed.push(erased(101));
        await prisma.hrDialog.create({ data: { telegramId: 5n, startedAt: START, startedBy: "IN", lastAt: START, enquiryPublicId: id(5) } });
        await show(101);
        await prisma.systemState.create({ data: { key: "ad_card_changes", value: JSON.stringify({ cursor: "c0" }) } });
        await sync();
        expect(edits()).toBe(1);
        expect(shown(101).text).toContain("Name erased");
    });

    it("HR удалил карточку: лента идёт дальше", async () => {
        await show(1);
        await show(2);
        await sync();
        telegram.messages.delete(`${HR_ID}:${messageOf.get(1)}`);
        feed.push(erased(1), erased(2));
        await sync();
        await sync();
        expect(shown(2).text).toContain("Name erased");
        expect(edits()).toBe(2);
        expect(telegram.of("sendMessage")).toHaveLength(2);
    });

    it.each([["сеть", new Error("network")], ["HR заблокировал бота", FORBIDDEN]])("%s: курсор не сдвинут, следующий раз доводит", async (_name, reply) => {
        await show(1);
        await show(2);
        await sync();
        feed.push(erased(1), erased(2));
        telegram.fail("editMessageText", undefined as any, reply as any);
        await sync();
        expect(shown(2).text).toContain("Людина2");
        await sync();
        expect(shown(2).text).toContain("Name erased");
        expect(edits()).toBe(3);
    });

    it("429 через настоящий HTTP: до срока Telegram не трогаем, потом правим", async () => {
        const { onceApi } = await import("../once-api.js");
        const server = await telegramServer();
        const api = onceApi("1:test", server.options);
        await show(1, api);
        const run = changes.createCardSync(api, client);
        await run();
        feed.push(erased(1));
        server.answer(tooMany(90));
        await run();
        await run();
        expect(server.requests.filter(({ method }) => method === "editMessageText")).toHaveLength(1);
        clockAhead(91_000);
        await run();
        expect(server.requests.at(-1)!.body.text).toContain("Name erased");
        await server.close();
    });

    it("вебапп без маршрута или лежит: тихо, одна строка на смену состояния, потом догоняем", async () => {
        await show(1);
        await sync();
        feed.push(erased(1));
        log.mockReset();
        for (const error of [refusal(404), refusal(404), refusal(503), refusal(503)]) { failure = error; await sync(); }
        failure = null;
        await sync();
        await sync();
        expect(logged()).toEqual([
            { event: "ad_card_changes.failed", reason: "HTTP 404" }, { event: "ad_card_changes.failed", reason: "HTTP 503" }, { event: "ad_card_changes.recovered" },
        ]);
        expect(shown(1).text).toContain("Name erased");
    });

    it("вебапп не узнал курсор: начинаем заново без него", async () => {
        await show(1);
        await sync();
        failure = refusal(400, "AD_CURSOR_INVALID");
        client.changedAdCards.mockImplementationOnce(async () => { const error = failure!; failure = null; throw error; });
        await sync();
        expect(client.changedAdCards.mock.calls.at(-1)![0]).toBeNull();
        feed.push(erased(1));
        await sync();
        expect(shown(1).text).toContain("Name erased");
    });

    const cursor = async () => JSON.parse((await prisma.systemState.findUniqueOrThrow({ where: { key: "ad_card_changes" } })).value).cursor;
    const INTERNAL = { error_code: 500, description: "Internal Server Error" };
    /** Telegram отвечает 500 на правку этой карточки, остальные правит. */
    const breakCard = (n: number) => {
        telegram.state.before = async ({ method, payload }) => {
            if (method === "editMessageText") telegram.fail(method, ...(payload.message_id === messageOf.get(n) ? [INTERNAL] : []));
        };
    };
    const editsOf = (n: number) => telegram.of("editMessageText").filter(({ message_id }) => message_id === messageOf.get(n)).length;

    it("Telegram отвечает 500 на одну карточку: остальные доведены и второй раз не правятся, курсор на месте", async () => {
        for (const n of [1, 2, 3]) await show(n);
        await sync();
        feed.push(erased(1), erased(2), erased(3));
        breakCard(1);
        for (let i = 0; i < 3; i++) await sync();
        expect([1, 2, 3].map(editsOf)).toEqual([3, 1, 1]);
        expect(shown(3).text).toContain("Name erased");
        expect(await cursor()).toBe("c0");
        telegram.state.before = async () => {};
        await sync();
        expect(shown(1).text).toContain("Name erased");
        expect(await cursor()).toBe("c3");
    });

    it("десять проходов подряд 500: ошибка в журнале, идём дальше; повтор в ленте снова не держит, новое изменение пробуем", async () => {
        await show(1);
        await show(2);
        await sync();
        overlap = 5;
        feed.push(erased(1));
        breakCard(1);
        for (let i = 0; i < 9; i++) await sync();
        expect(await cursor()).toBe("c0");
        await sync();
        expect(await cursor()).toBe("c1");
        feed.push(erased(2));
        for (let i = 0; i < 3; i++) await sync();
        expect(await cursor()).toBe("c2");
        expect(shown(2).text).toContain("Name erased");
        expect(editsOf(1)).toBe(10);
        expect(logged().filter(({ event }) => event === "ad_card_changes.card_skipped")).toEqual([{ event: "ad_card_changes.card_skipped", publicId: id(1), passes: 10 }]);
        telegram.state.before = async () => {};
        feed.push(enquiry(1, { decision: "SUITABLE" }));
        await sync();
        expect(labels(shown(1).keyboard)[0]![0]).toBe("✓ Suitable");
    });

    it("успех между сбоями обнуляет счёт; 429 и обрыв сети в счёт не идут", async () => {
        await show(1);
        await sync();
        feed.push(erased(1));
        for (let i = 0; i < 12; i++) {
            telegram.fail("editMessageText", i % 2 ? new Error("network") : { error_code: 429, description: "Too Many Requests" });
            await sync();
        }
        expect(await cursor()).toBe("c0");
        breakCard(1);
        for (let i = 0; i < 9; i++) await sync();
        telegram.state.before = async () => {};
        await sync();
        expect(await cursor()).toBe("c1");
        feed.push(enquiry(1, { decision: "SUITABLE" }));
        breakCard(1);
        for (let i = 0; i < 9; i++) await sync();
        expect(await cursor()).toBe("c1");
    });

    it("HR нажал кнопку: лента приносит то же самое, лишней правки нет", async () => {
        await show(1);
        await sync();
        await press(1, "s", fakeWebapp(enquiry(1)));
        expect(edits()).toBe(1);
        feed.push(enquiry(1, { decision: "SUITABLE" }));
        await sync();
        expect(edits()).toBe(1);
        expect(await cursor()).toBe("c1");
        expect(labels(shown(1).keyboard)[0]![0]).toBe("✓ Suitable");
    });

    it("нажатие не перерисовалось: лента доводит", async () => {
        await show(1);
        await sync();
        telegram.fail("editMessageText", new Error("network"));
        await press(1, "s", fakeWebapp(enquiry(1)));
        feed.push(enquiry(1, { decision: "SUITABLE" }));
        await sync();
        expect(labels(shown(1).keyboard)[0]![0]).toBe("✓ Suitable");
    });

    describe("слияние", () => {
        /** Карточка HR была у обращения 1; осталось заведённое руками 50. */
        const survivor = (over: Partial<AdCard> = {}) => enquiry(50, { channel: "MANUAL", name: "Ручна", username: null, ...over });
        beforeEach(async () => {
            await show(1);
            await sync();
            mergedFrom.set(id(50), id(1));
        });

        it("карточка находится по прежнему id и показывает оставшееся; нажатие идёт уже ему", async () => {
            feed.push(survivor());
            await sync();
            expect(shown(1).text).toContain("New enquiry: <a href=\"tg://user?id=1\">Ручна</a>");
            expect(shown(1).keyboard[0]![0].callback_data).toBe(`ad:d:s:${id(50)}`);
            expect((await prisma.hrDialog.findFirstOrThrow()).enquiryPublicId).toBe(id(50));
            const webapp = fakeWebapp(survivor());
            const save = vi.spyOn(webapp, "setAdDecision");
            await press(50, "s", webapp, 1);
            expect(save).toHaveBeenCalledWith(id(50), "SUITABLE", expect.any(Number));
            expect(labels(shown(1).keyboard)[0]![0]).toBe("✓ Suitable");
        });

        it.each([["прежний id снаружи", true], ["уже только новый id", false]])("«не кандидат» на оставшемся (%s): имени на карточке нет", async (_name, old) => {
            feed.push(survivor());
            await sync();
            if (!old) mergedFrom.clear();
            feed.push(survivor({ name: null, decision: "NOT_CANDIDATE" }));
            await sync();
            expect(shown(1).text).toContain("Name erased");
            expect(JSON.stringify(shown(1))).not.toMatch(/Ручна|Людина|tg:/u);
        });

        it("новый id не записался: курсор не сдвинут, следующий проход записывает", async () => {
            feed.push(survivor());
            await prisma.$executeRawUnsafe(`ALTER TABLE "HrDialog" ADD CONSTRAINT refuse CHECK ("enquiryPublicId" <> '${id(50)}')`);
            await sync();
            expect(await cursor()).toBe("c0");
            await prisma.$executeRawUnsafe(`ALTER TABLE "HrDialog" DROP CONSTRAINT refuse`);
            await sync();
            expect(await cursor()).toBe("c1");
            expect((await prisma.hrDialog.findFirstOrThrow()).enquiryPublicId).toBe(id(50));
        });
    });

    it("рабочий стол HR сам делает это раз в минуту и досылает отложенное сообщение админам", async () => {
        vi.doMock("../once-api.js", () => ({ onceApi: () => telegram.api }));
        const { startHrDesk } = await import("../hr-desk.js");
        await show(1);
        await sync();
        feed.push(erased(1));
        await prisma.systemState.create({ data: { key: "ad_hr_unreachable", value: JSON.stringify({ day: "2026-12-23", told: [501], pending: true }) } });
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        const desk = startHrDesk({ token: "1:test" } as any, { ...client, overdueAdEnquiries: async () => ({ items: [] }) } as any);
        await vi.advanceTimersByTimeAsync(60_000);
        vi.useRealTimers();
        expect(await desk.stop(5_000)).toBe(true);
        expect(shown(1).text).toContain("Name erased");
        expect([telegram.chat(501).length, telegram.chat(502).length]).toEqual([0, 1]);
    });

    it("ни имён, ни ников в журнале; пишем только в чат HR с ботом", async () => {
        await show(1);
        await sync();
        feed.push(enquiry(1, { decision: "SUITABLE" }));
        telegram.fail("editMessageText", new Error("Людина1"));
        await sync();
        await sync();
        expect(JSON.stringify(log.mock.calls)).not.toMatch(/Людина|nick1/u);
        for (const { payload } of telegram.calls) {
            expect(payload.chat_id).toBe(HR_ID);
            expect(payload).not.toHaveProperty("business_connection_id");
        }
    });
});
