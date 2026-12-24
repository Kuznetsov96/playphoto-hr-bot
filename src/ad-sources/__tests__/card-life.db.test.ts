import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createScratchDb, isTestDb } from "./helpers/scratch-db.js";
import { fakeTelegram, FORBIDDEN, labels } from "./helpers/fake-telegram.js";
import { CHOICES, ENQUIRY, fakeWebapp, makeCard, refusal } from "./helpers/fake-webapp.js";
import { HR_ID, incoming, PERSON_ID } from "./helpers/hr-chat.js";
import { clockAhead, FORBIDDEN as BLOCKED, BAD_REQUEST, INTERNAL, deadlinesByServer, telegramServer, tooMany } from "./helpers/telegram-server.js";

/** Жизнь карточки: доставка и нажатия. База настоящая, Telegram и вебапп — нет. */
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

const ADMIN = 501;
const telegramId = BigInt(PERSON_ID);
const START = "2026-12-23T10:00:00Z";
const touch = (over: object = {}): any => ({
    key: "hr:111:71", telegramId: String(PERSON_ID), username: "olya", name: "Оля", channel: "HR", at: START, ...over,
});
const unknown = makeCard({ platformName: null, variantLetter: null, platformChoices: CHOICES });
const DECISIONS = [["Suitable", "Not suitable"], ["Not a candidate"]];

describe.skipIf(!isTestDb)("карточка HR", () => {
    let db: Awaited<ReturnType<typeof createScratchDb>>;
    let prisma: typeof import("../../db/core.js").default;
    let delivery: typeof import("../card-delivery.js");
    let handlers: typeof import("../../handlers/ad-sources.js");
    let outbox: typeof import("../outbox.js");
    let intake: typeof import("../intake.js");
    let telegram: ReturnType<typeof fakeTelegram>;
    let webapp: ReturnType<typeof fakeWebapp>;

    beforeAll(async () => {
        db = await createScratchDb("hr_card_test");
        process.env.DATABASE_URL = db.url;
        prisma = (await import("../../db/core.js")).default;
        delivery = await import("../card-delivery.js");
        handlers = await import("../../handlers/ad-sources.js");
        outbox = await import("../outbox.js");
        intake = await import("../intake.js");
    }, 60_000);
    afterAll(async () => {
        await prisma?.$disconnect();
        await db?.drop();
    });
    beforeEach(async () => {
        log.mockReset();
        telegram = fakeTelegram();
        webapp = fakeWebapp();
        await prisma.systemState.deleteMany();
        await prisma.adTouchOutbox.deleteMany();
        await prisma.hrDialog.deleteMany();
        await prisma.hrDialog.create({ data: { telegramId, startedAt: new Date(START), startedBy: "IN", incomingCount: 1, lastAt: new Date(START) } });
    });

    /** Отвечает, есть ли у HR карточка: это видно в журнале доставки. */
    const deliver = (over: object = {}) => delivery.createCardDelivery(telegram.api, webapp as any)(touch(over), webapp.result());
    /** Сдвигает занятое место в прошлое: как будто прошло время. */
    const pass = async (ms: number) => {
        const { cardReservedAt } = await prisma.hrDialog.findUniqueOrThrow({ where: { telegramId } });
        if (cardReservedAt) await prisma.hrDialog.update({ where: { telegramId }, data: { cardReservedAt: new Date(cardReservedAt.getTime() - ms) } });
    };
    const dialog = () => prisma.hrDialog.findUniqueOrThrow({ where: { telegramId } });
    const card = () => { const chat = telegram.chat(HR_ID); expect(chat).toHaveLength(1); return chat[0]!; };
    const press = async (data: string, { from = HR_ID, message = {} as object } = {}) => {
        const bot = telegram.bot();
        bot.use(handlers.createAdSourceHandlers(webapp as any) as any);
        const [key, shown] = [...telegram.messages].at(-1)!;
        await bot.handleUpdate({
            update_id: 1,
            callback_query: {
                id: "q", chat_instance: "c", data, from: { id: from, is_bot: false, first_name: "HR" },
                message: { message_id: Number(key.split(":")[1]), date: 1, chat: { id: HR_ID, type: "private", first_name: "HR" }, text: shown.text, ...message },
            },
        } as any);
        return telegram.of("answerCallbackQuery").at(-1);
    };

    describe("доставка", () => {
        it("журналу доставки видно, пришла ли карточка: отправили, обновили, не для карточки, HR недоступен, прошлый разговор", async () => {
            const card = webapp.state.card;
            expect(await deliver()).toBe(true);
            expect(await deliver({ key: "hr:111:72" })).toBe(true);
            expect(await deliver({ at: "2026-09-01T10:00:00Z" })).toBe(false);
            webapp.state.card = makeCard({ channel: "BOT" });
            expect(await deliver()).toBe(false);
            webapp.state.card = card;
            await prisma.hrDialog.update({ where: { telegramId }, data: { cardMessageId: null, cardAttempts: 0, cardReservedAt: null } });
            telegram.fail("sendMessage", FORBIDDEN);
            expect(await deliver()).toBe(false);
        });

        it("новый человек: одна карточка в чате HR с ботом, номер записан", async () => {
            await deliver();
            expect(card()).toMatchObject({ text: "New enquiry: Оля, @olya\nБорщагівка · variant A · 23.12" });
            expect(labels(card().keyboard)).toEqual(DECISIONS);
            expect(await dialog()).toMatchObject({ enquiryPublicId: ENQUIRY, cardMessageId: 101, cardReservedAt: null, cardTouchKey: "hr:111:71" });
        });

        it.each(["BOT", "MANUAL"] as const)("канал %s: карточки нет", async (channel) => {
            webapp.state.card = makeCard({ channel });
            await deliver();
            webapp.state.card = null;
            await deliver();
            expect(telegram.calls).toEqual([]);
        });

        it("повтор доставки, даже одновременный: карточка одна", async () => {
            await Promise.all([deliver(), deliver(), deliver()]);
            await deliver();
            expect(telegram.of("sendMessage")).toHaveLength(1);
            card();
        });

        it("второе сообщение назвало площадку: меняется та же карточка", async () => {
            webapp.state.card = unknown;
            await deliver();
            expect(labels(card().keyboard)).toEqual([["Борщагівка", "Позняки"], ["OLX"], ["Other"], ...DECISIONS]);
            webapp.state.card = makeCard();
            await deliver({ key: "hr:111:72" });
            expect(card().text).toContain("Борщагівка · variant A");
            expect(labels(card().keyboard)).toEqual(DECISIONS);
        });

        it("упал между занятием места и отправкой: минуту место занято, потом карточка приходит", async () => {
            await prisma.hrDialog.update({ where: { telegramId }, data: { cardReservedAt: new Date(), enquiryPublicId: ENQUIRY } });
            await expect(deliver()).rejects.toMatchObject({ name: "CardBusyError" });
            expect(telegram.calls).toEqual([]);
            await prisma.hrDialog.update({ where: { telegramId }, data: { cardReservedAt: new Date(Date.now() - 61_000) } });
            await deliver();
            expect(labels(card().keyboard)).toEqual(DECISIONS);
        });

        it("упал между отправкой и записью номера: лишний текст без кнопок, карточка с кнопками одна", async () => {
            telegram.fail("sendMessage", "lost");
            await expect(deliver()).rejects.toThrow();
            await pass(61_000);
            await deliver();
            expect(telegram.chat(HR_ID)).toHaveLength(2);
            expect(telegram.chat(HR_ID).filter(({ keyboard }) => keyboard.length > 0)).toHaveLength(1);
        });

        it("текст ушёл, кнопки — нет: повтор добавляет их в то же сообщение", async () => {
            telegram.fail("editMessageReplyMarkup", new Error("network"));
            await expect(deliver()).rejects.toThrow();
            expect(card().keyboard).toEqual([]);
            await deliver();
            expect(labels(card().keyboard)).toEqual(DECISIONS);
        });

        it("Telegram не принял: место свободно сразу, очередь касаний присылает карточку повтором", async () => {
            await outbox.enqueueTouch(touch());
            telegram.fail("sendMessage", { error_code: 500, description: "Internal" });
            const onDelivered = delivery.createCardDelivery(telegram.api, webapp as any);
            await outbox.deliverDueTouches(webapp as any, onDelivered);
            expect(telegram.chat(HR_ID)).toEqual([]);
            expect(await prisma.adTouchOutbox.findFirst()).toMatchObject({ sentAt: null });
            await prisma.adTouchOutbox.updateMany({ data: { nextAttemptAt: new Date(0) } });
            await outbox.deliverDueTouches(webapp as any, onDelivered);
            card();
            expect(await prisma.adTouchOutbox.findFirst()).toMatchObject({ sentAt: expect.any(Date) });
        });

        it("Telegram завис: вызов обрывается раньше срока очереди", async () => {
            telegram.fail("sendMessage", "hang");
            const started = Date.now();
            await expect(deliver()).rejects.toThrow();
            expect(Date.now() - started).toBeLessThan(9_000);
        }, 15_000);

        it("Telegram принимает, но отвечает поздно: повторы всё реже, всего не больше четырёх текстов", async () => {
            telegram.fail("sendMessage", "lost", "lost", "lost", "lost", "lost", "lost");
            const sent = () => telegram.of("sendMessage").length;
            // Сразу после неизвестного исхода не шлём; следующая попытка — через 1, 10 и 60 минут.
            for (const [i, minutes] of [1, 10, 60].entries()) {
                await expect(deliver()).rejects.toThrow("connection reset");
                expect(sent()).toBe(i + 1);
                await pass((minutes - 0.5) * 60_000);
                await expect(deliver()).rejects.toMatchObject({ name: "CardBusyError" });
                expect(sent()).toBe(i + 1);
                await pass(40_000);
            }
            await expect(deliver()).rejects.toThrow("connection reset");
            await pass(86_400_000);
            await deliver();
            expect(sent()).toBe(4);
            expect(telegram.chat(HR_ID).every(({ keyboard }) => keyboard.length === 0)).toBe(true);
            expect(JSON.stringify(log.mock.calls)).toContain("ad_card.gave_up");
        });

        it("отказ Telegram попыткой не считается: после него карточка приходит", async () => {
            const refused = { error_code: 500, description: "Internal" };
            telegram.fail("sendMessage", refused, refused, refused, refused, refused);
            for (let i = 0; i < 5; i++) await expect(deliver()).rejects.toThrow();
            await deliver();
            card();
        });

        it("место потеряно, пока шла отправка: кнопок не добавляем, номер чужой карточки не трогаем", async () => {
            telegram.state.before = async ({ method }) => {
                if (method === "sendMessage") await prisma.hrDialog.update({ where: { telegramId }, data: { cardMessageId: 55, cardReservedAt: null } });
            };
            await expect(deliver()).rejects.toMatchObject({ name: "CardBusyError" });
            expect(telegram.of("editMessageReplyMarkup")).toEqual([]);
            expect((await dialog()).cardMessageId).toBe(55);
        });

        const skipped = { enquiry: null, created: false, skipped: "NOT_CANDIDATE" };
        const ERASED = { text: "New enquiry: Name erased\n23.12", labels: [["Suitable", "Not suitable"], ["✓ Not a candidate"]] };
        const expectErased = () => {
            expect(card().text).toBe(ERASED.text);
            expect(labels(card().keyboard)).toEqual(ERASED.labels);
            expect(card().keyboard[1]![0].callback_data).toBe(`ad:d:x:${ENQUIRY}`);
        };

        it("«не кандидат» поставили в вебаппе: следующее касание убирает имя с карточки", async () => {
            await deliver();
            webapp.result = () => skipped;
            await delivery.createCardDelivery(telegram.api, webapp as any)(touch({ key: "hr:111:72" }), skipped);
            expectErased();
        });

        it("«не кандидат» поставили между касанием и правкой: повтор вернул пустое обращение, имени нет", async () => {
            await deliver();
            const stale = webapp.result();
            webapp.result = () => skipped;
            await delivery.createCardDelivery(telegram.api, webapp as any)(touch({ key: "hr:111:72" }), stale);
            expectErased();
        });

        it("касание пропущено как «не кандидат», а HR успел нажать Suitable: на карточке его решение", async () => {
            await deliver();
            await press(`ad:d:x:${ENQUIRY}`);
            await press(`ad:d:s:${ENQUIRY}`);
            await delivery.createCardDelivery(telegram.api, webapp as any)(touch({ key: "hr:111:72" }), skipped);
            expect(labels(card().keyboard)[0]![0]).toBe("✓ Suitable");
            // Ключ пропущенного касания вебапп не хранит: с ним это было бы новое касание, а не чтение.
            expect(webapp.reads.at(-1)!.key).toBe("hr:111:71");
            expect((await dialog()).cardTouchKey).toBe("hr:111:71");
        });

        it("касание пропущено, а карточки нет или причина другая: ничего не шлём", async () => {
            const onDelivered = delivery.createCardDelivery(telegram.api, webapp as any);
            await onDelivered(touch(), skipped);
            expect(telegram.calls).toEqual([]);
            await deliver();
            const before = telegram.calls.length;
            await onDelivered(touch({ key: "hr:111:72" }), { ...skipped, skipped: "EMPLOYEE" });
            expect(telegram.calls).toHaveLength(before);
        });

        it("HR нажал решение, пока шло второе касание: старый ответ его не стирает", async () => {
            await deliver();
            const stale = webapp.result();
            await press(`ad:d:s:${ENQUIRY}`);
            await delivery.createCardDelivery(telegram.api, webapp as any)(touch({ key: "hr:111:72" }), stale);
            expect(labels(card().keyboard)[0]![0]).toBe("✓ Suitable");
        });

        it("HR удалил карточку: вторая не приходит, касание закрывается", async () => {
            await deliver();
            telegram.messages.clear();
            await deliver({ key: "hr:111:72" });
            expect(telegram.of("sendMessage")).toHaveLength(1);
        });

        it("касание прошлого разговора карточку не шлёт; строки разговора нет — тоже", async () => {
            await deliver({ at: "2026-09-01T10:00:00Z" });
            await prisma.hrDialog.deleteMany();
            await deliver();
            expect(telegram.calls).toEqual([]);
        });

        it("обращения слили: следующее касание продолжает ту же карточку", async () => {
            await deliver();
            webapp.state.card = makeCard({ publicId: ENQUIRY.replace("0b", "ff"), platformName: "Позняки" });
            await deliver({ key: "hr:111:72" });
            expect(card().text).toContain("Позняки");
            expect((await dialog()).enquiryPublicId).toBe(ENQUIRY.replace("0b", "ff"));
        });

        it("сообщение человека, записанное одновременно с карточкой, её номер не стирает", async () => {
            const writes = Array.from({ length: 12 }, (_, i) => intake.takeHrMessage(incoming(80 + i, `2026-12-23T10:01:${10 + i}Z`)));
            await Promise.all([deliver(), ...writes]);
            expect((await dialog()).cardMessageId).toBe(101);
        });
    });

    describe("настоящий HTTP", () => {
        let server: Awaited<ReturnType<typeof telegramServer>>;
        let send: () => Promise<unknown>;
        beforeEach(async () => {
            const { onceApi } = await import("../once-api.js");
            server = await telegramServer();
            const api = onceApi("1:test", server.options);
            send = () => delivery.createCardDelivery(api, webapp as any)(touch(), webapp.result());
            deadlinesByServer();
        });
        afterEach(async () => { vi.restoreAllMocks(); await server.close(); });

        it.each([["429 на 1 с", tooMany(1)], ["429 на 30 с", tooMany(30)], ["500 JSON", INTERNAL]])(
            "%s: попытка не потрачена, место свободно, карточка приходит позже", async (_name, answer) => {
                server.answer(answer);
                await expect(send()).rejects.toMatchObject({ name: "GrammyError" });
                expect(await dialog()).toMatchObject({ cardAttempts: 0, cardReservedAt: null, cardMessageId: null });
                clockAhead(31_000);
                await send();
                expect(server.sent(HR_ID)).toBe(2);
                expect(await dialog()).toMatchObject({ cardMessageId: 101 });
            });

        it("429 на 30 с: повторы очереди раньше срока до Telegram не доходят и попыток не тратят", async () => {
            server.answer(tooMany(30));
            for (let i = 0; i < 6; i++) await expect(send()).rejects.toMatchObject({ error_code: 429 });
            expect(server.requests).toHaveLength(1);
            expect((await dialog()).cardAttempts).toBe(0);
        });

        it("429 на кнопках: текст второй раз не уходит, кнопки добавляются позже", async () => {
            const { onceApi } = await import("../once-api.js");
            const api = onceApi("1:test", server.options);
            const plain = api.editMessageReplyMarkup.bind(api);
            vi.spyOn(api, "editMessageReplyMarkup").mockImplementationOnce((...args) => { server.answer(tooMany(30)); return plain(...args); });
            const deliverCard = () => delivery.createCardDelivery(api, webapp as any)(touch(), webapp.result());
            await expect(deliverCard()).rejects.toMatchObject({ error_code: 429 });
            clockAhead(31_000);
            await deliverCard();
            expect(server.sent(HR_ID)).toBe(1);
            expect(server.requests.at(-1)).toMatchObject({ method: "editMessageText", body: { message_id: 101 } });
        });

        it.each([["502 HTML", "html502"], ["ответ опоздал", "late"], ["соединение оборвалось", "drop"]] as const)(
            "%s: могло дойти — попытка потрачена, сразу не повторяем", async (_name, answer) => {
                server.answer(answer);
                await expect(send()).rejects.toThrow();
                expect(await dialog()).toMatchObject({ cardAttempts: 1, cardReservedAt: expect.any(Date), cardMessageId: null });
                await expect(send()).rejects.toMatchObject({ name: "CardBusyError" });
                expect(server.sent(HR_ID)).toBe(1);
            });

        it("400: касание закрыто, повтора нет; 403: ещё и сообщение админам", async () => {
            server.answer(BAD_REQUEST);
            await send();
            expect(server.requests).toHaveLength(1);
            server.answer(BLOCKED);
            await send();
            expect([server.sent(HR_ID), server.sent(501), server.sent(502)]).toEqual([2, 1, 1]);
        });

        it.each([["429", tooMany(30), [1, 0]], ["500", INTERNAL, [1, 1]]] as const)(
            "HR недоступен, а сообщение админу получило %s: досылаем позже и только ему", async (_name, answer, first) => {
                const { onceApi } = await import("../once-api.js");
                const { finishUnreachableAlert } = await import("../admin-alerts.js");
                server.answer(BLOCKED, answer);
                await send();
                expect([server.sent(501), server.sent(502)]).toEqual(first);
                clockAhead(31_000);
                const api = onceApi("1:test", server.options);
                await finishUnreachableAlert(api);
                await finishUnreachableAlert(api);
                expect([server.sent(501), server.sent(502)]).toEqual([2, 1]);
            });

        it("HR недоступен, а ответ на сообщение админу опоздал: второй раз не пишем", async () => {
            const { onceApi } = await import("../once-api.js");
            const { finishUnreachableAlert } = await import("../admin-alerts.js");
            server.answer(BLOCKED, "late");
            await send();
            await finishUnreachableAlert(onceApi("1:test", server.options));
            expect([server.sent(501), server.sent(502)]).toEqual([1, 1]);
        });
    });

    describe("HR не нажал «Старт»", () => {
        it("касание закрыто, каждому админу одно сообщение в сутки, назавтра ещё одно", async () => {
            const { tellHrUnreachable } = await import("../admin-alerts.js");
            telegram.fail("sendMessage", FORBIDDEN);
            await deliver();
            expect(telegram.chat(HR_ID)).toEqual([]);
            expect(telegram.chat(ADMIN)).toHaveLength(1);
            expect(telegram.chat(ADMIN)[0]!.text).toContain("HR does not get enquiry cards");
            telegram.fail("sendMessage", { error_code: 400, description: "Bad Request: chat not found" });
            await deliver({ key: "hr:111:72" });
            expect([telegram.chat(ADMIN).length, telegram.chat(502).length]).toEqual([1, 1]);
            await tellHrUnreachable(telegram.api, new Date(Date.now() + 86_400_000));
            expect([telegram.chat(ADMIN).length, telegram.chat(502).length]).toEqual([2, 2]);
            // Место свободно: HR нажал «Старт», следующее сообщение человека даёт карточку.
            await deliver({ key: "hr:111:73" });
            card();
        });
    });

    describe("нажатия", () => {
        beforeEach(async () => { await deliver(); });

        it("решение: отметка стоит, остальные кнопки остаются, решение можно изменить", async () => {
            expect(await press(`ad:d:s:${ENQUIRY}`)).toMatchObject({ text: "Saved" });
            expect(labels(card().keyboard)).toEqual([["✓ Suitable", "Not suitable"], ["Not a candidate"]]);
            await press(`ad:d:n:${ENQUIRY}`);
            expect(labels(card().keyboard)).toEqual([["Suitable", "✓ Not suitable"], ["Not a candidate"]]);
            await press(`ad:d:x:${ENQUIRY}`);
            expect(card().text).toContain("New enquiry: Name erased");
        });

        it("та же кнопка второй раз: «message is not modified» — не ошибка", async () => {
            await press(`ad:d:s:${ENQUIRY}`);
            expect(await press(`ad:d:s:${ENQUIRY}`)).toMatchObject({ text: "Saved", show_alert: false });
        });

        it("площадка выбрана: строка источника меняется, кнопки площадок уходят", async () => {
            webapp.state.card = unknown;
            await deliver({ key: "hr:111:72" });
            await press(`ad:p:p2:${ENQUIRY}`);
            expect(card().text).toContain("Позняки · 23.12");
            expect(labels(card().keyboard)).toEqual(DECISIONS);
        });

        it.each([
            ["500", refusal(500)],
            ["404 без кода обращения: маршрута нет", refusal(404, "NOT_FOUND")],
        ])("%s: «Not saved. Try again.», карточка прежняя", async (_name, failure) => {
            const before = structuredClone(card());
            webapp.state.failure = failure;
            expect(await press(`ad:d:s:${ENQUIRY}`)).toMatchObject({ text: "Not saved. Try again.", show_alert: true });
            expect(card()).toEqual(before);
        });

        const timeout = () => new DOMException("Timed out", "TimeoutError");
        /** Вебапп сохранил, а ответ не дошёл. */
        const saveThenFail = (failure: unknown) => {
            const { setAdDecision, setAdPlatform } = webapp;
            webapp.setAdDecision = async (id, decision) => { await setAdDecision.call(webapp, id, decision); throw failure; };
            webapp.setAdPlatform = async (id, code) => { await setAdPlatform.call(webapp, id, code); throw failure; };
        };

        it.each([["тайм-аут", timeout()], ["нечитаемый ответ", new SyntaxError("json")], ["504 от прокси", refusal(504)]])(
            "сохранилось, но %s: карточка перечитана, «Saved»", async (_name, failure) => {
                saveThenFail(failure);
                expect(await press(`ad:d:s:${ENQUIRY}`)).toMatchObject({ text: "Saved", show_alert: false });
                expect(labels(card().keyboard)[0]![0]).toBe("✓ Suitable");
                expect(webapp.reads).toHaveLength(1);
            });

        it("«не кандидат» сохранилось без ответа: «Saved», имени на карточке нет", async () => {
            saveThenFail(timeout());
            webapp.result = () => ({ enquiry: null, created: false, skipped: "NOT_CANDIDATE" });
            expect(await press(`ad:d:x:${ENQUIRY}`)).toMatchObject({ text: "Saved" });
            expect(card().text).toBe("New enquiry: Name erased\n23.12");
        });

        it("площадка сохранилась без ответа: «Saved»; встала другая — «Not saved»", async () => {
            for (const [saved, text] of [["p2", "Saved"], ["p1", "Not saved. Try again."]] as const) {
                webapp.state.card = unknown;
                await deliver({ key: "hr:111:72" });
                webapp.setAdPlatform = async () => {
                    webapp.state.card = makeCard({ platformName: CHOICES.find(({ code }) => code === saved)!.name });
                    throw timeout();
                };
                const { keyboard } = card();
                expect(await press(`ad:p:p2:${ENQUIRY}`, { message: { reply_markup: { inline_keyboard: keyboard } } })).toMatchObject({ text });
            }
        });

        it("не сохранилось и это видно при чтении: «Not saved. Try again.», карточка перерисована", async () => {
            webapp.setAdDecision = async () => { throw timeout(); };
            webapp.state.card = makeCard({ decision: "NOT_SUITABLE" });
            expect(await press(`ad:d:s:${ENQUIRY}`)).toMatchObject({ text: "Not saved. Try again.", show_alert: true });
            expect(labels(card().keyboard)[0]![1]).toBe("✓ Not suitable");
        });

        it("вебапп молчит и при чтении: «Could not confirm. Try again.», карточка прежняя", async () => {
            const before = structuredClone(card());
            webapp.state.failure = new TypeError("fetch failed");
            expect(await press(`ad:d:s:${ENQUIRY}`)).toMatchObject({ text: "Could not confirm. Try again.", show_alert: true });
            expect(card()).toEqual(before);
        });

        it("после слияния нажата старая кнопка, а карточку как раз обновило касание: кнопки целы", async () => {
            const survivor = ENQUIRY.replace("0b", "ff");
            webapp.setAdDecision = async () => { throw refusal(404, "AD_ENQUIRY_NOT_FOUND"); };
            webapp.state.card = makeCard({ publicId: survivor, platformName: "Позняки" });
            // Касание занимает очередь первым и держит её, нажатие приходит следом.
            let release = () => {};
            const held = new Promise<void>((resolve) => { release = resolve; });
            webapp.state.delay = () => held;
            const refreshed = deliver({ key: "hr:111:72" });
            await vi.waitFor(() => expect(webapp.reads).toHaveLength(1));
            const pressed = press(`ad:d:s:${ENQUIRY}`);
            await new Promise((resolve) => setTimeout(resolve, 50));
            release();
            await refreshed;
            expect(await pressed).toMatchObject({ text: "This enquiry was merged or deleted." });
            expect(card().text).toContain("Позняки");
            expect(card().keyboard[0]![0].callback_data).toBe(`ad:d:s:${survivor}`);
            // И позже, когда в базе уже другое обращение.
            await press(`ad:d:s:${ENQUIRY}`);
            expect(labels(card().keyboard)).toEqual(DECISIONS);
        });

        it("обращение слили или удалили: кнопок нет, строка пояснения, имя с разметкой не ломается", async () => {
            webapp.state.failure = refusal(404, "AD_ENQUIRY_NOT_FOUND");
            const entities = [{ type: "bold", offset: 0, length: 3 }];
            expect(await press(`ad:d:s:${ENQUIRY}`, { message: { text: "New enquiry: <Оля>", entities } })).toMatchObject({ show_alert: false });
            expect(card()).toEqual({ text: "New enquiry: <Оля>\n\nThis enquiry was merged or deleted.", keyboard: [] });
            expect(telegram.of("editMessageText").at(-1)).toMatchObject({ entities });
            expect(telegram.of("editMessageText").at(-1).parse_mode).toBeUndefined();
        });

        it("старая карточка приходит без текста: кнопки всё равно уходят", async () => {
            webapp.state.failure = refusal(404, "AD_ENQUIRY_NOT_FOUND");
            await press(`ad:d:s:${ENQUIRY}`, { message: { text: undefined, date: 0 } });
            expect(card().keyboard).toEqual([]);
        });

        it.each([
            ["AD_ENQUIRY_NOT_CANDIDATE", 409, `ad:d:x:${ENQUIRY}`, "already hired"],
            ["AD_ENQUIRY_SOURCE_KNOWN", 409, `ad:p:p2:${ENQUIRY}`, "already known from the link"],
            ["AD_PLATFORM_NOT_FOUND", 404, `ad:p:p2:${ENQUIRY}`, "no longer exists"],
        ])("%s: сказано прямо, карточка показывает нынешнее состояние", async (code, status, data, words) => {
            webapp.setAdDecision = webapp.setAdPlatform = async () => { throw refusal(status, code); };
            webapp.state.card = makeCard({ decision: "SUITABLE", platformName: "Позняки" });
            const said = await press(data);
            expect(said).toMatchObject({ show_alert: true, text: expect.stringContaining(words) });
            expect(said.text).not.toContain("Try again");
            expect(card().text).toContain("Позняки");
            expect(labels(card().keyboard)[0]![0]).toBe("✓ Suitable");
            expect(webapp.reads.at(-1)).toMatchObject({ key: "hr:111:71", telegramId: "111" });
        });

        it("двое нажали одновременно: карточка показывает то, что осталось в вебаппе", async () => {
            // Правка после первого решения идёт дольше второй: без очереди она легла бы последней.
            const delays = [100, 0];
            telegram.state.before = async ({ method }) => {
                if (method === "editMessageText") await new Promise((resolve) => setTimeout(resolve, delays.shift() ?? 0));
            };
            await Promise.all([press(`ad:d:s:${ENQUIRY}`), press(`ad:d:n:${ENQUIRY}`, { from: ADMIN })]);
            const expected = webapp.state.card!.decision === "SUITABLE" ? "✓ Suitable" : "✓ Not suitable";
            expect(labels(card().keyboard)[0]!.filter((label: string) => label.startsWith("✓"))).toEqual([expected]);
        });

        it("чужой: отказ, вебапп не тронут", async () => {
            const save = vi.spyOn(webapp, "setAdDecision");
            expect(await press(`ad:d:s:${ENQUIRY}`, { from: 777 })).toMatchObject({ text: "Only HR can use this card." });
            expect(save).not.toHaveBeenCalled();
            await press(`ad:d:s:${ENQUIRY}`, { from: ADMIN });
            expect(save).toHaveBeenCalledTimes(1);
        });

        it.each([
            ["испорченные данные", "ad:d:z:1", {}],
            ["кнопка из переписки HR", `ad:d:s:${ENQUIRY}`, { business_connection_id: "conn-hr" }],
            ["кнопка в группе", `ad:d:s:${ENQUIRY}`, { chat: { id: -5, type: "group", title: "g" } }],
        ])("%s: ничего не меняем", async (_name, data, message) => {
            const edits = telegram.calls.length;
            expect(await press(data, { message })).toMatchObject({ text: "This notification is out of date." });
            expect(telegram.calls).toHaveLength(edits + 1);
        });

        it("решение сохранено, а карточку перерисовать не вышло: «Saved», не «Not saved»", async () => {
            telegram.fail("editMessageText", { error_code: 500, description: "Internal" });
            expect(await press(`ad:d:s:${ENQUIRY}`)).toMatchObject({ text: "Saved" });
            expect(telegram.of("answerCallbackQuery")).toHaveLength(1);
        });
    });

    it("ни один вызов не идёт в переписку HR и не только в свои чаты; имён в журнале нет", async () => {
        await deliver();
        await deliver({ key: "hr:111:72" });
        await press(`ad:d:s:${ENQUIRY}`);
        telegram.fail("editMessageText", { error_code: 500, description: "Internal" }, FORBIDDEN);
        await press(`ad:d:n:${ENQUIRY}`);
        await deliver({ key: "hr:111:73" });
        webapp.state.failure = refusal(404, "AD_ENQUIRY_NOT_FOUND");
        await press(`ad:d:n:${ENQUIRY}`);
        for (const { method, payload } of telegram.calls) {
            expect(JSON.stringify(payload)).not.toContain("business_connection_id");
            if (method !== "answerCallbackQuery") expect([HR_ID, ADMIN, 502]).toContain(payload.chat_id);
        }
        expect(new Set(telegram.calls.map(({ method }) => method))).toEqual(
            new Set(["sendMessage", "editMessageReplyMarkup", "editMessageText", "answerCallbackQuery"]));
        expect(log).toHaveBeenCalled();
        expect(JSON.stringify(log.mock.calls)).not.toMatch(/Оля|olya/u);
    });
});
