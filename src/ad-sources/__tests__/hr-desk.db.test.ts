import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createScratchDb, isTestDb } from "./helpers/scratch-db.js";
import { fakeTelegram, FORBIDDEN } from "./helpers/fake-telegram.js";
import { makeCard } from "./helpers/fake-webapp.js";
import { HR_ID } from "./helpers/hr-chat.js";
import { BAD_REQUEST, clockAhead, FORBIDDEN as BLOCKED, INTERNAL, deadlinesByServer, telegramServer, tooMany } from "./helpers/telegram-server.js";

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
    let alerts: typeof import("../connection-alerts.js");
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
        alerts = await import("../connection-alerts.js");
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

    it("напоминание не выходит каждую минуту: одна строка на причину, вышло — ещё одна", async () => {
        vi.doMock("../once-api.js", () => ({ onceApi: () => telegram.api }));
        const { startHrDesk } = await import("../hr-desk.js");
        vi.doUnmock("../once-api.js");
        const { AwsBusinessApiError } = await import("../../services/aws-business-client.js");
        let failure: Error | null = new AwsBusinessApiError(503, undefined, "x");
        const overdueAdEnquiries = vi.fn(async () => { if (failure) throw failure; return { items: waiting }; });
        const changedAdCards = async () => ({ cards: [], cursor: "c0", more: false });
        const lines = () => log.mock.calls.map(([entry]) => entry).filter((entry) => entry.event?.startsWith("ad_reminder."));
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], now: TEN });
        const desk = startHrDesk({ token: "1:test" } as any, { ...client, overdueAdEnquiries, changedAdCards } as any);
        const minutesUntil = async (enough: () => boolean) => {
            for (let i = 0; i < 300 && !enough(); i++) {
                await vi.advanceTimersByTimeAsync(60_000);
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
        };
        try {
            await minutesUntil(() => overdueAdEnquiries.mock.calls.length >= 4);
            failure = new TypeError("x");
            await minutesUntil(() => overdueAdEnquiries.mock.calls.length >= 8);
            failure = null;
            await minutesUntil(() => lines().some(({ event }) => event === "ad_reminder.settled"));
        } finally {
            vi.useRealTimers();
        }
        expect(await desk.stop(5_000)).toBe(true);
        expect(lines()).toEqual([
            { event: "ad_reminder.failed", reason: "HTTP 503" }, { event: "ad_reminder.failed", reason: "TypeError" },
            { event: "ad_reminder.sent", count: 2 }, { event: "ad_reminder.settled" },
        ]);
    }, 30_000);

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
            for (let crashAt = 1; crashAt <= 4; crashAt++) {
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
                for (const minutes of [1, 31, 62]) await remind(plus(minutes * 60_000));
                expect(lists(), `crash at write ${crashAt}`).toHaveLength(1);
            }
        });

        it("Telegram принимает заголовок, но ответа не видно: за день не больше двух, люди придут завтра", async () => {
            telegram.fail("sendMessage", "lost", "lost", "lost");
            for (let minute = 0; minute < 600; minute += 1) await remind(plus(minute * 60_000)).catch(() => undefined);
            expect(telegram.of("sendMessage")).toHaveLength(2);
            expect(waiting).toHaveLength(2);
            telegram.fail("sendMessage");
            await remind(plus(DAY));
            expect(lists()).toHaveLength(1);
        });

        it("короткий сбой сети в 10:00 день не отнимает: второй раз — через полчаса", async () => {
            telegram.fail("sendMessage", new Error("network"));
            await expect(remind(TEN)).rejects.toThrow();
            await remind(plus(29 * 60_000));
            expect(telegram.of("sendMessage")).toHaveLength(1);
            await remind(plus(30 * 60_000));
            expect(lists()).toHaveLength(1);
        });

        it("отказ Telegram попыткой не считается", async () => {
            const refused = { error_code: 500, description: "Internal" };
            telegram.fail("sendMessage", refused, refused, refused);
            for (let minute = 0; minute < 3; minute++) await expect(remind(plus(minute * 60_000))).rejects.toThrow();
            await remind(plus(3 * 60_000));
            expect(lists()).toHaveLength(1);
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

    describe("подключение", () => {
        const MIN = 60_000;
        let now: number;
        /** Что Telegram ответит о нике прямо сейчас. */
        let confirm: () => Promise<string | null | undefined>;
        const hr = (over: object = {}) => ({ telegramId: String(HR_ID), username: "hr_nick" as string | null, enabled: true, ...over });
        const later = async (ms = MIN) => { now += ms; await alerts.finishConnectionAlerts(new Date(now)); };
        /** Изменение пришло; сообщение, если нужно, уходит через минуту. */
        const notice = async (next: object, previous: object | null, wait = MIN) => {
            alerts.noticeConnection(hr(next), previous && hr(previous), new Date(now));
            await alerts.finishConnectionAlerts(new Date(now));
            if (wait) await later(wait);
        };
        const on = {};
        const off = { enabled: false };
        const told = () => [telegram.chat(501).length, telegram.chat(502).length];
        beforeEach(() => {
            now = TEN.getTime();
            confirm = async () => "hr_nick";
            alerts.setAlertApi(telegram.api, () => confirm());
        });

        describe("отключение", () => {
            it("по одному сообщению каждому, повтор той же разницы молчит", async () => {
                await notice(on, null);
                expect(told()).toEqual([0, 0]);
                await notice(off, on);
                await notice(off, on);
                await notice(off, off);
                expect(told()).toEqual([1, 1]);
                expect(telegram.chat(501)[0]!.text).toContain("HR account is disconnected from the bot");
                expect(telegram.chat(HR_ID)).toEqual([]);
            });

            it("вернулось меньше чем за минуту: сообщения нет", async () => {
                await notice(on, null);
                await notice(off, on, 59_000);
                expect(told()).toEqual([0, 0]);
                await notice(on, off, 0);
                await later(10 * MIN);
                expect(told()).toEqual([0, 0]);
            });

            it("перезапуск в эту минуту: срок не забыт и не начинается заново", async () => {
                await notice(on, null);
                await notice(off, on, 30_000);
                vi.resetModules();
                const restarted = await import("../connection-alerts.js");
                restarted.setAlertApi(telegram.api, () => confirm());
                restarted.noticeConnection(hr(off), hr(off), new Date(now));
                await restarted.finishConnectionAlerts(new Date(now + 29_000));
                expect(told()).toEqual([0, 0]);
                await restarted.finishConnectionAlerts(new Date(now + 30_000));
                expect(told()).toEqual([1, 1]);
            });

            it("без разницы молчит: первое известное состояние, старт", async () => {
                await notice(off, null);
                await notice(off, off);
                await notice(on, off);
                await notice(on, on);
                expect(told()).toEqual([0, 0]);
            });

            it("подключили снова и опять отключили — это новое отключение", async () => {
                for (const [next, before] of [[on, null], [off, on], [on, off], [off, on]] as const) await notice(next, before);
                expect(told()).toEqual([2, 2]);
            });

            it("упал сразу после записи «выключено»: после перезапуска разницы нет, но сообщение приходит", async () => {
                await notice(on, null);
                await notice(off, off);
                expect(told()).toEqual([1, 1]);
            });

            it("Telegram отказал: досылаем только этому админу; заблокировавшего бота не мучаем", async () => {
                await notice(on, null);
                telegram.fail("sendMessage", { error_code: 500, description: "Internal" });
                await notice(off, on);
                expect(told()).toEqual([0, 1]);
                await later();
                expect(told()).toEqual([1, 1]);
                await notice(on, off);
                telegram.fail("sendMessage", FORBIDDEN);
                await notice(off, on);
                await later();
                expect(telegram.of("sendMessage").filter(({ chat_id }) => chat_id === 501)).toHaveLength(3);
            });

            it("Telegram принял, но ответа не видно: второй раз не пишем", async () => {
                await notice(on, null);
                telegram.fail("sendMessage", "lost");
                await notice(off, on);
                await later();
                await later();
                expect(told()).toEqual([1, 1]);
            });

            it("пока писали первому админу, HR вернулся: второму «отключено» не приходит", async () => {
                await notice(on, null);
                await notice(off, on, 0);
                telegram.state.before = async () => { alerts.noticeConnection(hr(on), hr(off), new Date(now)); telegram.state.before = async () => {}; };
                await later();
                await later();
                expect(told()).toEqual([1, 0]);
                // Новое отключение — новое сообщение обоим.
                await notice(off, on);
                expect(told()).toEqual([2, 1]);
            });

            it("пока писали первому, пришла та же разница: второй узнаёт", async () => {
                await notice(on, null);
                await notice(off, on, 0);
                telegram.state.before = async () => { alerts.noticeConnection(hr(off), hr(off), new Date(now)); telegram.state.before = async () => {}; };
                await later();
                await later();
                expect(told()).toEqual([1, 1]);
            });

            it("база недоступна в этот момент: отключение не забыто", async () => {
                await notice(on, null);
                const spy = vi.spyOn(state, "getJson").mockRejectedValue(new Error("db"));
                await notice(off, on);
                expect(told()).toEqual([0, 0]);
                spy.mockRestore();
                await later();
                expect(told()).toEqual([1, 1]);
            });

            it("в настройках другой аккаунт HR: старое «включено» к нему не относится", async () => {
                await notice({ telegramId: "12345" }, null);
                await notice(off, null);
                expect(told()).toEqual([0, 0]);
            });
        });

        describe("лишние права", () => {
            const rights = async (list: string[], wait = MIN) => {
                alerts.noticeRights(String(HR_ID), list, new Date(now));
                await alerts.finishConnectionAlerts(new Date(now));
                if (wait) await later(wait);
            };

            it("прав нет — тишина; дали — одно сообщение каждому, повтор и перезапуск молчат", async () => {
                await rights([]);
                expect(told()).toEqual([0, 0]);
                await rights(["can_reply", "can_read_messages"]);
                await rights(["can_read_messages", "can_reply"]);
                vi.resetModules();
                const restarted = await import("../connection-alerts.js");
                restarted.setAlertApi(telegram.api, () => confirm());
                restarted.noticeRights(String(HR_ID), ["can_reply", "can_read_messages"], new Date(now));
                await restarted.finishConnectionAlerts(new Date(now + MIN));
                expect(told()).toEqual([1, 1]);
                expect(telegram.chat(501)).toEqual([{
                    text: "<b>The bot has rights it does not need</b>\n\nWith them it could act in HR's chats. It needs no rights at all.\nAsk HR to turn them all off: Telegram Settings → Chat Automation. Keep the bot connected.",
                    keyboard: [],
                }]);
                expect(telegram.chat(HR_ID)).toEqual([]);
            });

            it("убрали — тишина; дали снова или добавили ещё — новое сообщение", async () => {
                await rights(["can_reply"]);
                await rights([]);
                expect(told()).toEqual([1, 1]);
                await rights(["can_reply"]);
                expect(told()).toEqual([2, 2]);
                await rights(["can_reply", "can_edit_name"]);
                expect(told()).toEqual([3, 3]);
                await rights(["can_edit_name"]);
                expect(told()).toEqual([3, 3]);
            });

            it("убрали меньше чем за минуту: сообщения нет", async () => {
                await rights(["can_reply"], 30_000);
                await rights([]);
                expect(told()).toEqual([0, 0]);
            });

            it("отказ — досылаем только этому админу; неизвестный исход — второй раз не пишем", async () => {
                telegram.fail("sendMessage", { error_code: 500, description: "Internal" }, "lost");
                await rights(["can_reply"]);
                expect(told()).toEqual([0, 1]);
                await later();
                await later();
                expect(told()).toEqual([1, 1]);
            });

            it("убрали, пока писали первому: второму не приходит", async () => {
                telegram.state.before = async () => { telegram.state.before = async () => {}; alerts.noticeRights(String(HR_ID), [], new Date(now)); };
                await rights(["can_reply"]);
                await later();
                expect(told()).toEqual([1, 0]);
            });
        });

        describe("ник HR", () => {
            const rename = async (from: string | null, to: string | null, wait = MIN) => {
                confirm = async () => to;
                await notice({ username: to }, { username: from }, wait);
            };
            const texts = () => telegram.chat(501).map(({ text }) => text);

            it("сменился: одно сообщение каждому, ника нет ни в тексте, ни в журнале", async () => {
                await notice(on, null);
                await rename("hr_nick", "hr_new");
                await later();
                await notice({ username: "hr_new" }, { username: "hr_nick" });
                expect(told()).toEqual([1, 1]);
                expect(telegram.chat(501)[0]).toEqual({
                    text: "<b>HR username has changed</b>\n\nPosts with the old link no longer lead to HR.\nOpen Ad sources, copy the new link for each active post and update the posts.",
                    keyboard: [[{ text: "Open Ad sources", url: "https://webapp.playphoto.com.ua/owner/recruiting/ad-sources" }]],
                });
                expect(JSON.stringify(log.mock.calls)).not.toMatch(/hr_n/u);
            });

            it("следующая смена — новое сообщение", async () => {
                await rename("hr_nick", "hr_new");
                await rename("hr_new", "hr_newest");
                expect(told()).toEqual([2, 2]);
            });

            it("ник убрали: своё сообщение; вернули тот же — молчим, поставили другой — сообщаем", async () => {
                await rename("hr_nick", null);
                expect(texts()).toEqual(["<b>HR account has no username</b>\n\nPosts with the old link no longer lead to HR, and new links to HR cannot be built.\nAsk HR to set the same username again in Telegram Settings. If it is taken, set a new one and update the posts."]);
                await rename(null, "hr_nick");
                expect(told()).toEqual([1, 1]);
                await rename("hr_nick", null);
                await rename(null, "hr_new");
                expect(texts()).toHaveLength(3);
                expect(texts()[2]).toContain("HR username has changed");
            });

            it("только регистр, первый ник и первое знакомство — не смена", async () => {
                await notice(on, null);
                await rename("hr_nick", "HR_Nick");
                expect(told()).toEqual([0, 0]);
                await prisma.systemState.deleteMany();
                await notice({ username: null }, null);
                await rename(null, "hr_first");
                expect(told()).toEqual([0, 0]);
            });

            it("старый ник из опоздавшего обновления: Telegram подтверждает нынешний, сообщения нет", async () => {
                await rename("hr_nick", "hr_new");
                expect(told()).toEqual([1, 1]);
                await notice({ username: "hr_nick" }, { username: "hr_new" });
                await later();
                expect(told()).toEqual([1, 1]);
            });

            it("пока писали первому админу, прежний ник вернули: второй не узнаёт ни о смене, ни о возврате", async () => {
                await notice(on, null);
                telegram.state.before = async () => {
                    telegram.state.before = async () => {};
                    confirm = async () => "hr_nick";
                    alerts.noticeConnection(hr(on), hr({ username: "hr_new" }), new Date(now));
                };
                await rename("hr_nick", "hr_new");
                expect(told()).toEqual([1, 0]);
                // Первый уже мог обновить посты: возврат для него — новая смена.
                await later();
                await later();
                expect(told()).toEqual([2, 0]);
            });

            it("пока писали первому, пришло опоздавшее обновление, а ник прежний новый: второй узнаёт, первый не повторно", async () => {
                await notice(on, null);
                telegram.state.before = async () => {
                    telegram.state.before = async () => {};
                    alerts.noticeConnection(hr(on), hr({ username: "hr_new" }), new Date(now));
                };
                await rename("hr_nick", "hr_new");
                await later();
                await later();
                expect(told()).toEqual([1, 1]);
            });

            const refused = { error_code: 500, description: "Internal" };
            it("всем отказ, а ник вернули: никому ничего", async () => {
                await notice(on, null);
                telegram.fail("sendMessage", refused, refused);
                await rename("hr_nick", "hr_new");
                expect(told()).toEqual([0, 0]);
                await rename("hr_new", "hr_nick");
                await later();
                expect(told()).toEqual([0, 0]);
                await rename("hr_nick", "hr_newest");
                expect(told()).toEqual([1, 1]);
            });

            it("отказ одному, ник вернули: о возврате узнаёт только тот, кому сказали о смене", async () => {
                await notice(on, null);
                telegram.fail("sendMessage", refused);
                await rename("hr_nick", "hr_new", 0);
                telegram.fail("sendMessage", refused);
                await later();
                expect(told()).toEqual([0, 1]);
                await rename("hr_new", "hr_nick", 0);
                await later();
                await later();
                expect(told()).toEqual([0, 2]);
            });

            it("одному отказ на двух сменах подряд, потом вернули первый ник: он молчит", async () => {
                await notice(on, null);
                for (const [from, to] of [["hr_nick", "hr_b"], ["hr_b", "hr_c"]] as const) {
                    telegram.fail("sendMessage", refused);
                    await rename(from, to);
                }
                expect(told()).toEqual([0, 2]);
                await rename("hr_c", "hr_nick");
                await later();
                expect(told()).toEqual([0, 3]);
            });

            it("о смене не сказали, ник сняли и вернули новый: узнаёт, что старый не работает", async () => {
                await notice(on, null);
                telegram.fail("sendMessage", refused);
                await rename("hr_nick", "hr_new");
                expect(told()).toEqual([0, 1]);
                await rename("hr_new", null);
                expect(told()).toEqual([1, 2]);
                await rename(null, "hr_new");
                expect(texts().at(-1)).toContain("HR username has changed");
                expect(told()).toEqual([2, 2]);
            });

            it("Telegram не подтвердил: ждём, а не гадаем", async () => {
                confirm = async () => { throw new Error("hr_new"); };
                await notice({ username: "hr_new" }, on);
                confirm = async () => undefined;
                await later();
                expect(told()).toEqual([0, 0]);
                confirm = async () => "hr_new";
                await later();
                expect(told()).toEqual([1, 1]);
                expect(JSON.stringify(log.mock.calls)).not.toContain("hr_new");
            });

            it("бот упал на любой записи: сообщение каждому одно", async () => {
                const save = state.setJson.bind(state);
                for (let crashAt = 1; crashAt <= 5; crashAt++) {
                    await prisma.systemState.deleteMany();
                    telegram = fakeTelegram();
                    alerts.setAlertApi(telegram.api, () => confirm());
                    await notice(on, null);
                    let writes = 0;
                    const spy = vi.spyOn(state, "setJson").mockImplementation(async (key, value) => {
                        if (++writes === crashAt) throw new Error("crash");
                        await save(key, value);
                    });
                    await rename("hr_nick", "hr_new");
                    spy.mockRestore();
                    await later();
                    await later();
                    expect(told().every((count) => count === 1), `crash at write ${crashAt}: ${told()}`).toBe(true);
                }
            });
        });
    });

    describe("настоящий HTTP", () => {
        const MIN = 60_000;
        const NICK = { telegramId: String(HR_ID), username: "hr_nick", enabled: true };
        let server: Awaited<ReturnType<typeof telegramServer>>;
        let api: ReturnType<typeof import("../once-api.js").onceApi>;
        beforeEach(async () => {
            server = await telegramServer();
            api = (await import("../once-api.js")).onceApi("1:test", server.options);
            alerts.setAlertApi(api, async () => "hr_new");
            deadlinesByServer();
        });
        afterEach(async () => { vi.restoreAllMocks(); await server.close(); });
        const remindAt = (minutes: number) => reminder.remindHr(api, client, plus(minutes * MIN)).then(() => "ok", (error: Error) => error.name);
        const attempts = async () => (await state.getJson<{ attempts?: number }>("ad_hr_reminder"))?.attempts;
        const admins = () => [server.sent(501), server.sent(502)];

        describe("напоминание", () => {
            it.each([["429 на 1 с", tooMany(1)], ["429 на 30 с", tooMany(30)], ["500 JSON", INTERNAL]])(
                "%s: попытка не потрачена, список приходит через минуту", async (_name, answer) => {
                    server.answer(answer);
                    expect(await remindAt(0)).toBe("GrammyError");
                    expect(await attempts()).toBe(0);
                    clockAhead(MIN);
                    expect(await remindAt(1)).toBe("ok");
                    expect(server.sent(HR_ID)).toBe(2);
                    expect(waiting).toEqual([]);
                });

            it("429 на 10 минут: каждую минуту Telegram не дёргаем", async () => {
                server.answer(tooMany(600));
                for (let minute = 0; minute < 10; minute++) await remindAt(minute);
                expect(server.requests).toHaveLength(1);
                clockAhead(10 * MIN + 1_000);
                expect(await remindAt(11)).toBe("ok");
            });

            it.each([["502 HTML", "html502"], ["ответ опоздал", "late"], ["соединение оборвалось", "drop"]] as const)(
                "%s: могло дойти — попытка потрачена, вторая через полчаса, третьей нет", async (_name, answer) => {
                    server.answer(answer, answer, answer);
                    for (const minute of [0, 1, 29]) await remindAt(minute);
                    expect(await attempts()).toBe(1);
                    expect(server.sent(HR_ID)).toBe(1);
                    for (const minute of [30, 60, 90]) await remindAt(minute);
                    expect(server.sent(HR_ID)).toBe(2);
                    expect(waiting).toHaveLength(2);
                });

            it.each([["400", BAD_REQUEST, [0, 0]], ["403", BLOCKED, [1, 1]]] as const)("%s: сегодня больше не шлём", async (_name, answer, told) => {
                server.answer(answer);
                for (const minute of [0, 1, 31]) await remindAt(minute);
                expect(server.sent(HR_ID)).toBe(1);
                expect(admins()).toEqual(told);
                expect(waiting).toHaveLength(2);
            });
        });

        describe.each([
            ["отключение", { ...NICK, enabled: false }],
            ["смена ника", { ...NICK, username: "hr_new" }],
        ])("сообщение админам: %s", (_kind, next) => {
            const tick = (minutes: number) => alerts.finishConnectionAlerts(plus(minutes * MIN));
            beforeEach(async () => {
                alerts.noticeConnection(NICK, null, TEN);
                alerts.noticeConnection(next, NICK, TEN);
                await tick(0);
            });

            it.each([["429 на 1 с", tooMany(1), [1, 0]], ["429 на 30 с", tooMany(30), [1, 0]], ["500 JSON", INTERNAL, [1, 1]]] as const)(
                "%s: этому админу досылаем, другому второй раз не пишем", async (_name, answer, first) => {
                    server.answer(answer);
                    await tick(1);
                    expect(admins()).toEqual(first);
                    clockAhead(MIN);
                    for (const minute of [2, 3]) await tick(minute);
                    expect(admins()).toEqual([2, 1]);
                });

            it.each([["502 HTML", "html502"], ["ответ опоздал", "late"], ["соединение оборвалось", "drop"], ["403", BLOCKED], ["400", BAD_REQUEST]] as const)(
                "%s: второй раз не пишем", async (_name, answer) => {
                    server.answer(answer);
                    for (const minute of [1, 2, 3]) await tick(minute);
                    expect(admins()).toEqual([1, 1]);
                });
        });
    });
});
