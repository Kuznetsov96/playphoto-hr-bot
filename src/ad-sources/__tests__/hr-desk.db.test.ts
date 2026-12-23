import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createScratchDb, isTestDb } from "./helpers/scratch-db.js";
import { fakeTelegram, FORBIDDEN } from "./helpers/fake-telegram.js";
import { makeCard } from "./helpers/fake-webapp.js";
import { HR_ID } from "./helpers/hr-chat.js";

/** Напоминание HR и сообщение об отключении: состояние в настоящей базе переживает «перезапуск». */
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

const people = (count: number, from = 0) =>
    Array.from({ length: count }, (_, i) => makeCard({ publicId: `e${from + i}`, name: `Людина${from + i}`, username: `n${from + i}` }));
/** 10:00 в Киеве зимой. */
const TEN = new Date("2026-12-23T08:00:00Z");
const DAY = 86_400_000;
const plus = (ms: number) => new Date(TEN.getTime() + ms);

describe.skipIf(!isTestDb)("рабочий стол HR", () => {
    let db: Awaited<ReturnType<typeof createScratchDb>>;
    let prisma: typeof import("../../db/core.js").default;
    let reminder: typeof import("../reminder.js");
    let alerts: typeof import("../admin-alerts.js");
    let state: typeof import("../../repositories/system-state-repository.js").systemStateRepository;
    let telegram: ReturnType<typeof fakeTelegram>;
    let waiting: ReturnType<typeof people>;
    let markFails: number;
    const client = {
        overdueAdEnquiries: vi.fn(async () => ({ items: waiting.slice(0, 100) })),
        markAdReminded: vi.fn(async (ids: string[]) => {
            if (markFails-- > 0) throw new Error("down");
            waiting = waiting.filter((card) => !ids.includes(card.publicId));
            return { updated: ids.length };
        }),
    };

    beforeAll(async () => {
        db = await createScratchDb("hr_desk_test");
        process.env.DATABASE_URL = db.url;
        prisma = (await import("../../db/core.js")).default;
        state = (await import("../../repositories/system-state-repository.js")).systemStateRepository;
        reminder = await import("../reminder.js");
        alerts = await import("../admin-alerts.js");
    }, 60_000);
    afterAll(async () => {
        await prisma?.$disconnect();
        await db?.drop();
    });
    beforeEach(async () => {
        vi.restoreAllMocks();
        log.mockReset();
        client.overdueAdEnquiries.mockClear();
        await prisma.systemState.deleteMany();
        await prisma.hrDialog.deleteMany();
        telegram = fakeTelegram();
        waiting = people(2);
        markFails = 0;
    });

    const remind = (now: Date) => reminder.remindHr(telegram.api, client, now);
    const lists = () => telegram.chat(HR_ID).map(({ text }) => text).filter((text) => text.includes("\n1. "));

    describe("напоминание", () => {
        it("одно сообщение в 10:00 со ссылкой на Enquiries, второй раз за день не приходит", async () => {
            await remind(plus(-60_000));
            expect(telegram.calls).toEqual([]);
            for (const ms of [0, 60_000, 3_600_000]) await remind(plus(ms));
            expect(telegram.chat(HR_ID)).toEqual([{
                text: "No decision for 3 days: 2 people\n\n1. Людина0, @n0 · Борщагівка · 23.12\n2. Людина1, @n1 · Борщагівка · 23.12",
                keyboard: [[{ text: "Open Enquiries", url: "https://webapp.playphoto.com.ua/owner/recruiting/ad-sources/enquiries?filter=NO_DECISION" }]],
            }]);
        });

        it.each([
            ["летом", "2026-07-15T06:59:00Z", "2026-07-15T07:00:00Z"],
            ["зимой", "2026-12-23T07:59:00Z", "2026-12-23T08:00:00Z"],
            ["в день перехода на лето", "2027-03-28T06:59:00Z", "2027-03-28T07:00:00Z"],
            ["в день перехода на зиму", "2026-10-25T07:59:00Z", "2026-10-25T08:00:00Z"],
        ])("10:00 по Киеву %s", async (_name, before, after) => {
            await remind(new Date(before));
            expect(telegram.calls).toEqual([]);
            await remind(new Date(after));
            expect(lists()).toHaveLength(1);
        });

        it("пусто — сообщения нет, и появившиеся днём ждут утра", async () => {
            waiting = [];
            await remind(TEN);
            waiting = people(1);
            await remind(plus(3_600_000));
            expect(telegram.calls).toEqual([]);
            await remind(plus(DAY));
            expect(lists()).toHaveLength(1);
        });

        it("21-й приходит завтра, о каждом напоминаем один раз", async () => {
            waiting = people(21);
            await remind(TEN);
            expect(lists()[0]).toContain("20. Людина19");
            expect(lists()[0]).not.toContain("Людина20");
            expect(lists()[0]).toContain("The rest will come tomorrow.");
            await remind(plus(DAY));
            await remind(plus(2 * DAY));
            expect(lists()).toHaveLength(2);
            expect(lists()[1]).toContain("1 person\n\n1. Людина20");
        });

        it("вебапп лежал в 10:00: напоминание приходит, когда поднялся, но не ночью", async () => {
            client.overdueAdEnquiries.mockRejectedValueOnce(new Error("down"));
            await expect(remind(TEN)).rejects.toThrow();
            await remind(plus(11 * 3_600_000));
            expect(telegram.calls).toEqual([]);
            await remind(plus(5 * 60_000));
            expect(lists()).toHaveLength(1);
        });

        it("перезапуск на любом шаге: список приходит, и только один", async () => {
            const save = state.setJson.bind(state);
            for (let crashAt = 1; crashAt <= 3; crashAt++) {
                await prisma.systemState.deleteMany();
                telegram = fakeTelegram();
                waiting = people(2);
                let writes = 0;
                const spy = vi.spyOn(state, "setJson").mockImplementation(async (key, value) => {
                    if (++writes === crashAt) throw new Error("crash");
                    await save(key, value);
                });
                await expect(remind(TEN)).rejects.toThrow("crash");
                spy.mockRestore();
                await remind(plus(60_000));
                await remind(plus(120_000));
                expect(lists(), `crash at write ${crashAt}`).toHaveLength(1);
            }
        });

        it("вебапп не принял отметку «напомнили»: ни сегодня, ни завтра те же люди не приходят", async () => {
            markFails = 1;
            await expect(remind(TEN)).rejects.toThrow("down");
            waiting = [...waiting, ...people(1, 7)];
            await remind(plus(DAY));
            expect(lists()).toHaveLength(2);
            expect(lists()[1]).toContain("1. Людина7");
            expect(lists()[1]).not.toContain("Людина0");
        });

        it("HR не нажал «Старт»: админы узнают один раз, люди не отмечены", async () => {
            telegram.fail("sendMessage", FORBIDDEN);
            await remind(TEN);
            await remind(plus(60_000));
            expect(telegram.chat(501)).toHaveLength(1);
            expect(waiting).toHaveLength(2);
            await remind(plus(DAY));
            expect(lists()).toHaveLength(1);
        });

        it("без ника: имя ведёт в чат человека", async () => {
            waiting = [makeCard({ publicId: "e9", username: null })];
            await prisma.hrDialog.create({ data: { telegramId: 111n, startedAt: TEN, startedBy: "IN", lastAt: TEN, enquiryPublicId: "e9" } });
            await remind(TEN);
            expect(lists()[0]).toContain("<a href=\"tg://user?id=111\">Оля</a>");
        });
    });

    describe("отключение", () => {
        const hr = (enabled: boolean, telegramId = String(HR_ID)) => ({ telegramId, username: "hr_nick", enabled });
        const notice = async (enabled: boolean, wasEnabled: boolean | null, id?: string) => {
            alerts.noticeConnection(hr(enabled, id), wasEnabled === null ? null : hr(wasEnabled, id));
            await alerts.finishDisconnectAlert();
        };
        const told = () => [telegram.chat(501).length, telegram.chat(502).length];
        beforeEach(() => alerts.setAlertApi(telegram.api));

        it("включено → выключено: по одному сообщению каждому, повтор той же разницы молчит", async () => {
            await notice(true, null);
            expect(told()).toEqual([0, 0]);
            await notice(false, true);
            await notice(false, true);
            await notice(false, false);
            expect(told()).toEqual([1, 1]);
            expect(telegram.chat(501)[0]!.text).toContain("HR account is disconnected from the bot");
            expect(telegram.chat(HR_ID)).toEqual([]);
        });

        it("без разницы молчит: первое известное состояние, старт, смена ника", async () => {
            await notice(false, null);
            await notice(false, false);
            await notice(true, false);
            await notice(true, true);
            expect(told()).toEqual([0, 0]);
        });

        it("подключили снова и опять отключили — это новое отключение", async () => {
            for (const [now, before] of [[true, null], [false, true], [true, false], [false, true]] as const) await notice(now, before);
            expect(told()).toEqual([2, 2]);
        });

        it("упал сразу после записи «выключено»: после перезапуска разницы нет, но сообщение приходит", async () => {
            await notice(true, null);
            await notice(false, false);
            expect(told()).toEqual([1, 1]);
        });

        it("одному админу не ушло: досылаем только ему; заблокировавшего бота не мучаем", async () => {
            await notice(true, null);
            telegram.fail("sendMessage", new Error("network"));
            await notice(false, true);
            await alerts.finishDisconnectAlert();
            expect(told()).toEqual([1, 1]);
            await notice(true, false);
            telegram.fail("sendMessage", FORBIDDEN);
            await notice(false, true);
            await alerts.finishDisconnectAlert();
            expect(telegram.of("sendMessage").filter(({ chat_id }) => chat_id === 501)).toHaveLength(3);
        });

        it("база недоступна в этот момент: отключение не забыто", async () => {
            await notice(true, null);
            const spy = vi.spyOn(state, "getJson").mockRejectedValue(new Error("db"));
            await notice(false, true);
            expect(told()).toEqual([0, 0]);
            spy.mockRestore();
            await alerts.finishDisconnectAlert();
            expect(told()).toEqual([1, 1]);
        });

        it("в настройках другой аккаунт HR: старое «включено» к нему не относится", async () => {
            await notice(true, null, "12345");
            await notice(false, null);
            expect(told()).toEqual([0, 0]);
        });
    });
});
