import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdCard } from "../contract.js";
import { createScratchDb, isTestDb } from "./helpers/scratch-db.js";
import { fakeTelegram, FORBIDDEN, labels } from "./helpers/fake-telegram.js";
import { fakeWebapp, makeCard, refusal } from "./helpers/fake-webapp.js";
import { HR_ID } from "./helpers/hr-chat.js";
import { clockAhead, deadlinesByServer, telegramServer, tooMany } from "./helpers/telegram-server.js";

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
    /** Что вебапп отвечает на повтор касания: нынешнее состояние. */
    let current: (key: string) => { enquiry: AdCard | null; created: boolean; skipped: string | null };
    const client = {
        pushAdTouch: vi.fn(async ({ key }: { key: string }) => current(key)),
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
        client.pushAdTouch.mockClear();
        current = () => ({ enquiry: null, created: false, skipped: "NOT_CANDIDATE" });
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

    const MIN = 60_000;
    const stored = async () => JSON.parse((await prisma.systemState.findUniqueOrThrow({ where: { key: "ad_card_changes" } })).value).postponed ?? [];
    const events = (name: string) => logged().filter(({ event }) => event === `ad_card_changes.${name}`);
    const works = async () => {};
    /** Карточка 1 не правится, 2 и 3 правятся: после десяти проходов первая отложена. */
    const postpone = async (card = erased(1)) => {
        for (const n of [1, 2]) await show(n);
        await sync();
        feed.push(card, erased(2));
        breakCard(1);
        for (let i = 0; i < 10; i++) await sync();
    };
    const pass = async (minutes: number) => { vi.restoreAllMocks(); clockAhead(minutes * MIN); await sync(); };

    it("десять проходов 500: карточка отложена вместе с курсором, без имён; позже имя уходит", async () => {
        for (const n of [1, 2]) await show(n);
        await sync();
        feed.push(erased(1), erased(2));
        breakCard(1);
        for (let i = 0; i < 9; i++) await sync();
        expect([await cursor(), await stored()]).toEqual(["c0", []]);
        await sync();
        expect(await cursor()).toBe("c2");
        expect(await stored()).toEqual([{ publicId: id(1), tries: 0, at: expect.any(Number) }]);
        expect(events("card_postponed")).toEqual([{ event: "ad_card_changes.card_postponed", publicId: id(1), passes: 10 }]);
        expect(shown(1).text).toContain("Людина1");

        telegram.state.before = works;
        await sync();
        expect(editsOf(1)).toBe(10);
        await pass(6);
        expect(shown(1).text).toContain("Name erased");
        expect(await stored()).toEqual([]);
        expect(events("card_caught_up")).toHaveLength(1);
        expect(JSON.stringify(log.mock.calls)).not.toMatch(/Людина|nick/u);
    });

    it("не выходит и позже: паузы растут до часа, лента идёт дальше, повтор в ней ничего не меняет", async () => {
        overlap = 5;
        await postpone();
        const at: number[] = [];
        for (let minute = 1; minute <= 200; minute++) {
            const before = editsOf(1);
            await pass(minute);
            if (editsOf(1) > before) at.push(minute);
        }
        // Паузы 5, 15, 60 и дальше по 60 минут.
        expect(at).toEqual([5, 20, 80, 140, 200]);
        await show(3);
        feed.push(erased(3));
        await pass(201);
        expect(shown(3).text).toContain("Name erased");
    });

    it("перезапуск между откладыванием и повтором: карточка не забыта", async () => {
        await postpone();
        telegram.state.before = works;
        sync = changes.createCardSync(telegram.api, client);
        await pass(6);
        expect(shown(1).text).toContain("Name erased");
        expect(await stored()).toEqual([]);
    });

    it("повтор показывает нынешнее, а не то, что не удалось: решение исправили", async () => {
        await postpone();
        telegram.state.before = works;
        current = () => ({ enquiry: enquiry(1, { name: null, username: null, decision: "SUITABLE" }), created: false, skipped: null });
        await pass(6);
        expect(client.pushAdTouch.mock.calls[0]![0]).toMatchObject({ key: "hr:1:1", telegramId: "1" });
        expect(shown(1).text).toContain("No name</a>");
        expect(labels(shown(1).keyboard)[0]![0]).toBe("✓ Suitable");
    });

    it("пока карточка отложена, обращение влили в другое, а контакты стёрли: показано оставшееся, id новый", async () => {
        await postpone();
        mergedFrom.set(id(50), id(1));
        feed.push(enquiry(50, { channel: "MANUAL", name: null, username: null }));
        await sync();
        telegram.state.before = works;
        current = () => ({ enquiry: enquiry(50, { channel: "MANUAL", name: null, username: null }), created: false, skipped: null });
        await pass(6);
        expect(shown(1).text).toContain("No name</a>");
        expect(shown(1).keyboard[0]![0].callback_data).toBe(`ad:d:s:${id(50)}`);
        expect((await prisma.hrDialog.findUniqueOrThrow({ where: { telegramId: 1n } })).enquiryPublicId).toBe(id(50));
        expect(await stored()).toEqual([]);
    });

    it("вебапп не читает отложенную карточку: лента не ждёт, карточка остаётся в списке", async () => {
        await postpone();
        telegram.state.before = works;
        current = () => { throw refusal(500); };
        await show(3);
        feed.push(erased(3));
        await pass(6);
        expect(shown(3).text).toContain("Name erased");
        expect(await stored()).toHaveLength(1);
        current = () => ({ enquiry: null, created: false, skipped: "NOT_CANDIDATE" });
        await pass(12);
        expect(shown(1).text).toContain("Name erased");
    });

    it.each([
        ["сообщение удалено", () => { telegram.messages.delete(`${HR_ID}:${messageOf.get(1)}`); }],
        ["карточка отвергнута", () => { telegram.fail("editMessageText", { error_code: 400, description: "Bad Request: can't parse entities" }); }],
        ["у человека новый разговор", async () => { await prisma.hrDialog.update({ where: { telegramId: 1n }, data: { cardMessageId: null } }); }],
    ])("%s: точный ответ, больше не пробуем", async (_name, change) => {
        await postpone();
        telegram.state.before = works;
        await change();
        await pass(6);
        expect(await stored()).toEqual([]);
        expect(events("card_caught_up").length + events("card_gone").length).toBe(1);
    });

    it("Telegram лежит 15 проходов: карточки отложены, лента не стоит; после — все доведены", async () => {
        for (const n of [1, 2, 3]) await show(n);
        await sync();
        feed.push(erased(1), erased(2), erased(3));
        telegram.state.before = async ({ method }) => { telegram.fail(method, INTERNAL); };
        for (let i = 0; i < 15; i++) await sync();
        expect(await cursor()).toBe("c3");
        expect((await stored()).map(({ publicId }: any) => publicId)).toEqual([id(1), id(2), id(3)]);
        telegram.state.before = works;
        await pass(6);
        expect([1, 2, 3].every((n) => shown(n).text.includes("Name erased"))).toBe(true);
        expect(await stored()).toEqual([]);
    });

    it("одна сбойная карточка в ленте, других правок нет: после десяти проходов отложена", async () => {
        await show(1);
        await sync();
        feed.push(erased(1));
        breakCard(1);
        for (let i = 0; i < 9; i++) await sync();
        expect(await cursor()).toBe("c0");
        await sync();
        expect(await cursor()).toBe("c1");
        expect(await stored()).toHaveLength(1);
    });

    /** Telegram молчит на эти карточки: исход правки неизвестен. */
    const silentFor = (...cards: number[]) => {
        const edit = telegram.api.editMessageText.bind(telegram.api);
        const tried: number[] = [];
        vi.spyOn(telegram.api, "editMessageText").mockImplementation(async (...args) => {
            const n = [...messageOf].find(([, messageId]) => messageId === args[1])![0];
            tried.push(n);
            if (cards.includes(n)) throw new DOMException("x", "TimeoutError");
            return edit(...args);
        });
        return tried;
    };

    it("Telegram молчит трижды подряд: страница прервана; эти карточки откладываются, и очередь доходит до следующих", async () => {
        for (const n of [1, 2, 3, 4, 5]) await show(n);
        await sync();
        feed.push(...[1, 2, 3, 4, 5].map((n) => erased(n)));
        const tried = silentFor(1, 2, 3);
        await sync();
        expect(tried).toEqual([1, 2, 3]);
        for (let i = 0; i < 9; i++) await sync();
        expect(tried).toHaveLength(30);
        expect(await stored()).toHaveLength(3);
        await sync();
        expect(tried.slice(30)).toEqual([4, 5]);
        expect(await cursor()).toBe("c5");
        expect(await stored()).toHaveLength(3);
    });

    it("молчание не подряд страницу не прерывает", async () => {
        for (const n of [1, 2, 3, 4, 5]) await show(n);
        await sync();
        feed.push(...[1, 2, 3, 4, 5].map((n) => erased(n)));
        const tried = silentFor(1, 2, 4, 5);
        await sync();
        expect(tried).toEqual([1, 2, 3, 4, 5]);
    });

    it("отложенные молчат: пробуем три, остальные ждут, лента идёт", async () => {
        for (const n of [1, 2, 3, 4, 5, 6]) await show(n);
        const postponed = [1, 2, 3, 4, 5].map((n) => ({ publicId: id(n), tries: 0, at: 0 }));
        await prisma.systemState.create({ data: { key: "ad_card_changes", value: JSON.stringify({ cursor: "c0", postponed }) } });
        feed.push(erased(6));
        const tried = silentFor(1, 2, 3, 4, 5);
        await sync();
        expect(tried).toEqual([1, 2, 3, 6]);
        expect((await stored()).map(({ tries }: any) => tries)).toEqual([1, 1, 1, 0, 0]);
        expect(await cursor()).toBe("c1");
    });

    it("вебапп не читает одну отложенную карточку: одна строка в журнале, через сутки она вне списка с ошибкой", async () => {
        await postpone();
        telegram.state.before = works;
        current = () => { throw refusal(400); };
        log.mockReset();
        for (let hour = 1; hour <= 20; hour++) for (const minute of [0, 10, 20, 40]) await pass(hour * 60 + minute);
        expect(await stored()).toHaveLength(1);
        for (let hour = 21; hour <= 30; hour++) await pass(hour * 60);
        expect(await stored()).toEqual([]);
        expect(logged()).toEqual([
            { event: "ad_card_changes.card_unreadable", publicId: id(1), reason: "HTTP 400" },
            { event: "ad_card_changes.card_dropped", publicId: id(1), reason: "HTTP 400" },
        ]);
    });

    it("лежит весь вебапп, хоть двое суток: отложенная карточка из списка не уходит", async () => {
        await postpone();
        telegram.state.before = works;
        current = () => { throw refusal(503); };
        failure = refusal(503);
        for (let hour = 1; hour <= 48; hour++) await pass(hour * 60);
        expect(await stored()).toHaveLength(1);
        failure = null;
        current = () => ({ enquiry: null, created: false, skipped: "NOT_CANDIDATE" });
        await pass(49 * 60);
        expect(shown(1).text).toContain("Name erased");
    });

    it("после слияния одна карточка дважды на странице: проход считается один раз", async () => {
        await show(1);
        await show(2);
        await sync();
        const survivor = enquiry(50, { channel: "MANUAL" });
        const answer = client.changedAdCards.getMockImplementation()!;
        client.changedAdCards.mockImplementation(async () => ({
            cards: [{ publicId: id(1), card: survivor }, { publicId: id(50), card: survivor }, { publicId: id(2), card: erased(2) }], cursor: "c9", more: false,
        }));
        breakCard(1);
        for (let i = 0; i < 9; i++) await sync();
        const before = await cursor();
        await sync();
        client.changedAdCards.mockImplementation(answer);
        expect([before, await cursor()]).toEqual(["c0", "c9"]);
        expect(editsOf(1)).toBe(10);
    });

    it.each([[1, 2], [2, 1]])("слили двух людей, карточек две, не правится у %i: другая доведена сразу, эта — повтором", async (bad, good) => {
        for (const n of [1, 2]) await show(n);
        await sync();
        // Первый ещё под прежним id, второй уже под оставшимся.
        mergedFrom.set(id(2), id(1));
        const survivor = enquiry(2, { name: null, username: null });
        feed.push(survivor);
        breakCard(bad);
        await sync();
        expect(shown(good).text).toContain("No name</a>");
        expect(await prisma.hrDialog.count({ where: { enquiryPublicId: id(2) } })).toBe(2);
        await show(3);
        feed.push(erased(3));
        for (let i = 0; i < 9; i++) await sync();
        expect(await stored()).toHaveLength(1);
        telegram.state.before = works;
        current = () => ({ enquiry: survivor, created: false, skipped: null });
        await pass(6);
        expect(shown(bad).text).toContain("No name</a>");
        expect(await stored()).toEqual([]);
    });

    it("обе карточки одного обращения отложены, одна снова не правится: другая доведена, запись остаётся", async () => {
        for (const n of [1, 2, 3]) await show(n);
        await prisma.hrDialog.update({ where: { telegramId: 2n }, data: { enquiryPublicId: id(1) } });
        await sync();
        feed.push(enquiry(1, { name: null, username: null }), erased(3));
        const breakBoth = async ({ method, payload }: any) => {
            if (method === "editMessageText") telegram.fail(method, ...(payload.message_id === messageOf.get(3) ? [] : [INTERNAL]));
        };
        telegram.state.before = breakBoth;
        for (let i = 0; i < 10; i++) await sync();
        expect(await stored()).toHaveLength(1);
        current = () => ({ enquiry: enquiry(1, { name: null, username: null }), created: false, skipped: null });
        breakCard(1);
        await pass(6);
        expect(shown(2).text).toContain("No name</a>");
        expect(await stored()).toMatchObject([{ publicId: id(1), tries: 1 }]);
        telegram.state.before = works;
        await pass(30);
        expect(shown(1).text).toContain("No name</a>");
        expect(await stored()).toEqual([]);
    });

    it("настоящий HTTP: на одну карточку Telegram каждый раз не отвечает вовремя — откладывается так же, потом доводится", async () => {
        const { onceApi } = await import("../once-api.js");
        const server = await telegramServer(900_000);
        const api = onceApi("1:test", server.options);
        await show(1, api);
        await show(2, api);
        const run = changes.createCardSync(api, client);
        await run();
        feed.push(erased(1), erased(2));
        deadlinesByServer();
        for (let i = 0; i < 10; i++) { server.answer("late"); await run(); }
        expect(await cursor()).toBe("c2");
        expect(await stored()).toHaveLength(1);
        clockAhead(6 * MIN);
        await run();
        expect(await stored()).toEqual([]);
        expect(server.requests.at(-1)!.body).toMatchObject({ message_id: messageOf.get(1), text: expect.stringContaining("Name erased") });
        await server.close();
    }, 20_000);

    it("ответ на правку потерян, а в вебаппе вернули прежнее: карточка не остаётся на потерянном", async () => {
        await show(1);
        await sync();
        feed.push(enquiry(1, { decision: "SUITABLE" }));
        await sync();
        feed.push(enquiry(1, { decision: "NOT_SUITABLE" }));
        // Telegram правку применил, но бот ответа не увидел.
        const applied = telegram.api.editMessageText.bind(telegram.api);
        vi.spyOn(telegram.api, "editMessageText").mockImplementationOnce(async (...args) => { await applied(...args); throw new Error("connection reset"); });
        await sync();
        expect(labels(shown(1).keyboard)[0]![1]).toBe("✓ Not suitable");
        feed.push(enquiry(1, { decision: "SUITABLE" }));
        await sync();
        expect(labels(shown(1).keyboard)[0]![0]).toBe("✓ Suitable");
    });

    it("список отложенных полон: ничего не выброшено, курсор стоит, в журнале ошибка; место есть — идём дальше", async () => {
        const full = Array.from({ length: 100 }, (_, i) => ({ publicId: id(1_000 + i), tries: 3, at: Date.now() + 86_400_000 }));
        for (const n of [1, 2]) await show(n);
        await prisma.systemState.create({ data: { key: "ad_card_changes", value: JSON.stringify({ cursor: "c0", postponed: full }) } });
        feed.push(erased(1), erased(2));
        breakCard(1);
        for (let i = 0; i < 12; i++) await sync();
        expect(await cursor()).toBe("c0");
        expect(await stored()).toEqual(full);
        expect(events("list_full")).toEqual([{ event: "ad_card_changes.list_full", limit: 100 }]);
        await prisma.systemState.update({ where: { key: "ad_card_changes" }, data: { value: JSON.stringify({ cursor: "c0", postponed: full.slice(1) }) } });
        await sync();
        expect(await cursor()).toBe("c2");
        expect(await stored()).toHaveLength(100);
    });

    it("успех между сбоями обнуляет счёт; 429 в счёт не идёт", async () => {
        for (const n of [1, 2]) await show(n);
        await sync();
        feed.push(erased(2), erased(1));
        for (let i = 0; i < 12; i++) {
            telegram.fail("editMessageText", ...(i ? [] : [undefined as any]), { error_code: 429, description: "Too Many Requests" });
            await sync();
        }
        expect(await cursor()).toBe("c0");
        breakCard(1);
        for (let i = 0; i < 9; i++) await sync();
        telegram.state.before = works;
        await sync();
        expect(await cursor()).toBe("c2");
        feed.push(enquiry(1, { decision: "SUITABLE" }));
        breakCard(1);
        for (let i = 0; i < 9; i++) await sync();
        expect(await cursor()).toBe("c2");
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
