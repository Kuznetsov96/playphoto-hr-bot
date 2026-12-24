import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

/** Черга в памʼяті: логіка повторів. Унікальність і гонку двох процесів на справжній базі перевіряє outbox.db.test.ts. */
type Row = {
    id: number; key: string; payload: any; attempts: number; nextAttemptAt: Date;
    sentAt: Date | null; stoppedAt: Date | null; lastError: string | null;
};
const { rows, createMany, updateMany, deleteMany, deleteDialogs, log } = vi.hoisted(() => ({
    rows: [] as any[], createMany: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn(), deleteDialogs: vi.fn(), log: vi.fn(),
}));
vi.mock("../../db/core.js", () => ({
    default: {
        hrDialog: { deleteMany: deleteDialogs },
        adTouchOutbox: {
            createMany,
            updateMany,
            deleteMany,
            findFirst: async ({ where }: any) => {
                const due = (rows as Row[])
                    .filter((r) => !r.sentAt && !r.stoppedAt && r.nextAttemptAt <= where.nextAttemptAt.lte && r.key.startsWith(where.key?.startsWith ?? ""))
                    .sort((a, b) => +a.nextAttemptAt - +b.nextAttemptAt || a.id - b.id)[0];
                return due ? { ...due } : null;
            },
        },
    },
}));
vi.mock("../../core/logger.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../core/logger.js")>()),
    default: { debug: log, info: log, warn: log, error: log, trace: log },
}));

const { deliverDueTouches, enqueueTouch, startAdTouchDispatcher } = await import("../outbox.js");
const { AwsBusinessApiError } = await import("../../services/aws-business-client.js");
const { InvalidAdCardError } = await import("../contract.js");

const touch = {
    key: "bot:111:71", telegramId: "111", username: "olia", name: "Оля Маячок",
    channel: "BOT" as const, at: "2026-12-23T10:00:00.000Z", placementCode: "a1b2c3d4",
};
const answer = { enquiry: null, created: false, skipped: null };
const NOW = new Date("2026-12-23T10:00:01.000Z");
const secondsToNext = () => (+rows[0].nextAttemptAt - Date.now()) / 1000;

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    vi.clearAllMocks();
    rows.length = 0;
    createMany.mockImplementation(async ({ data, skipDuplicates }: any) => {
        if (rows.some((r) => r.key === data.key)) {
            if (!skipDuplicates) throw new Error("unique");
            return { count: 0 };
        }
        rows.push({ id: rows.length + 1, attempts: 0, badCards: 0, nextAttemptAt: new Date(), sentAt: null, stoppedAt: null, lastError: null, ...data });
        return { count: 1 };
    });
    updateMany.mockImplementation(async ({ where, data }: any) => {
        const row = rows.find((r) => r.id === where.id
            && (!("sentAt" in where) || r.sentAt === null)
            && (!("stoppedAt" in where) || r.stoppedAt === null)
            && (!where.nextAttemptAt || +r.nextAttemptAt === +where.nextAttemptAt));
        if (!row) return { count: 0 };
        const { attempts, badCards, ...rest } = data;
        Object.assign(row, rest);
        if (badCards) row.badCards += badCards.increment;
        if (attempts) row.attempts += attempts.increment;
        return { count: 1 };
    });
    deleteMany.mockResolvedValue({ count: 0 });
});
afterEach(() => vi.useRealTimers());

describe("enqueueTouch", () => {
    it("той самий ключ двічі — один рядок", async () => {
        await enqueueTouch(touch);
        await enqueueTouch(touch);
        expect(rows).toHaveLength(1);
        expect(rows[0].payload).toEqual(touch);
    });

    it("зайве поле, наприклад текст повідомлення, у чергу не потрапляє", async () => {
        await enqueueTouch({ ...touch, text: "СЕКРЕТ-123" } as any);
        expect(JSON.stringify(rows)).not.toContain("СЕКРЕТ-123");
    });

    it("варіантів не більше, ніж приймає вебапп: лишаються найновіші, обрізання видно в журналі", async () => {
        const codes = (count: number) => Array.from({ length: count }, (_, i) => `v${i}`);
        await enqueueTouch({ ...touch, variantCodes: codes(200) });
        expect(rows[0].payload.variantCodes).toHaveLength(200);
        expect(log).not.toHaveBeenCalled();

        await enqueueTouch({ ...touch, key: "bot:111:72", variantCodes: codes(210) });
        expect(rows[1].payload.variantCodes).toHaveLength(200);
        expect(rows[1].payload.variantCodes.at(-1)).toBe("v209");
        expect(log).toHaveBeenCalledWith({ event: "ad_touch.variants_trimmed", total: 210, kept: 200 }, expect.any(String));
        expect(JSON.stringify(log.mock.calls)).not.toMatch(/Маячок|111/u);
    });

    it("помилка бази доходить до того, хто кликав", async () => {
        createMany.mockRejectedValue(new Error("down"));
        await expect(enqueueTouch(touch)).rejects.toThrow("down");
    });
});

describe("deliverDueTouches", () => {
    it("доставлений рядок закрито, імені в ньому більше немає, вдруге не йде", async () => {
        const pushAdTouch = vi.fn().mockResolvedValue(answer);
        await enqueueTouch(touch);
        await deliverDueTouches({ pushAdTouch });
        await deliverDueTouches({ pushAdTouch });
        expect(pushAdTouch).toHaveBeenCalledTimes(1);
        expect(pushAdTouch).toHaveBeenCalledWith(touch, 10_000);
        expect(rows[0]).toMatchObject({ sentAt: NOW, payload: {}, lastError: null });
    });

    it("доставлено: один рядок журналу з номером, каналом, відповіддю вебаппа й карткою, без особистого", async () => {
        const delivered = () => log.mock.calls.map(([entry]) => entry).filter(({ event }) => event === "ad_touch.delivered");
        const publicId = "00000000-0000-4000-8000-000000000001";
        const enquiry = { publicId, channel: "BOT", name: "Оля Маячок", username: "olia" };
        const pushAdTouch = vi.fn()
            .mockRejectedValueOnce(new AwsBusinessApiError(500, undefined, "x"))
            .mockResolvedValueOnce({ enquiry, created: true, skipped: null })
            .mockResolvedValue({ enquiry: null, created: false, skipped: "EMPLOYEE" });
        await enqueueTouch({ ...touch, key: "hr:111:71", channel: "HR" });
        await deliverDueTouches({ pushAdTouch }, async () => true);
        expect(delivered()).toEqual([]);
        vi.setSystemTime(rows[0].nextAttemptAt);
        await deliverDueTouches({ pushAdTouch }, async () => true);
        await enqueueTouch(touch);
        await deliverDueTouches({ pushAdTouch });
        expect(delivered()).toEqual([
            { event: "ad_touch.delivered", outboxId: 1, channel: "HR", created: true, skipped: null, publicId, enquiryChannel: "BOT", card: true },
            { event: "ad_touch.delivered", outboxId: 2, channel: "BOT", created: false, skipped: "EMPLOYEE", publicId: null, enquiryChannel: null, card: false },
        ]);
        expect(JSON.stringify(log.mock.calls)).not.toMatch(/Маячок|olia|:111/u);
    });

    it("повтори через 5 с, 30 с, 2 хв, далі щоразу 10 хв, без межі", async () => {
        const pushAdTouch = vi.fn().mockRejectedValue(new AwsBusinessApiError(502, undefined, "x"));
        await enqueueTouch(touch);
        const waits: number[] = [];
        for (let i = 0; i < 7; i++) {
            await deliverDueTouches({ pushAdTouch });
            waits.push(secondsToNext());
            vi.setSystemTime(rows[0].nextAttemptAt);
        }
        expect(waits).toEqual([5, 30, 120, 600, 600, 600, 600]);
        expect(rows[0]).toMatchObject({ stoppedAt: null, sentAt: null, lastError: "HTTP 502" });
        pushAdTouch.mockResolvedValue(answer);
        await deliverDueTouches({ pushAdTouch });
        expect(rows[0].sentAt).not.toBeNull();
    });

    it.each([
        ["404 — вебапп ще без цього маршруту", new AwsBusinessApiError(404, "NOT_FOUND", "x")],
        ["401 — ключ сервісу розійшовся", new AwsBusinessApiError(401, "BOT_SERVICE_AUTH_REQUIRED", "x")],
        ["403", new AwsBusinessApiError(403, undefined, "x")],
        ["405", new AwsBusinessApiError(405, undefined, "x")],
        ["408", new AwsBusinessApiError(408, undefined, "x")],
        ["429", new AwsBusinessApiError(429, undefined, "x")],
        ["500", new AwsBusinessApiError(500, undefined, "x")],
        ["мережа", new TypeError("fetch failed")],
    ])("%s — рядок чекає повтору", async (_name, error) => {
        await enqueueTouch(touch);
        await deliverDueTouches({ pushAdTouch: vi.fn().mockRejectedValue(error) });
        expect(rows[0]).toMatchObject({ stoppedAt: null, sentAt: null });
        expect(secondsToNext()).toBe(5);
    });

    it.each([400, 409, 413, 422])("%i — рядок зупинено з кодом помилки", async (status) => {
        const pushAdTouch = vi.fn().mockRejectedValue(new AwsBusinessApiError(status, "AD_TOUCH_TIME_INVALID", "x"));
        await enqueueTouch(touch);
        await deliverDueTouches({ pushAdTouch });
        vi.setSystemTime(+NOW + 86_400_000);
        await deliverDueTouches({ pushAdTouch });
        expect(pushAdTouch).toHaveBeenCalledTimes(1);
        expect(rows[0]).toMatchObject({ stoppedAt: NOW, lastError: `HTTP ${status} AD_TOUCH_TIME_INVALID` });
    });

    it("зупинений рядок не затримує наступних", async () => {
        const pushAdTouch = vi.fn()
            .mockRejectedValueOnce(new AwsBusinessApiError(400, undefined, "x"))
            .mockResolvedValue(answer);
        await enqueueTouch(touch);
        await enqueueTouch({ ...touch, key: "bot:112:5" });
        await deliverDueTouches({ pushAdTouch });
        expect(rows.map((r) => Boolean(r.sentAt))).toEqual([false, true]);
    });

    it.each<[string, unknown]>([
        ["мережа", new TypeError("fetch failed")],
        ["тайм-аут", new DOMException("x", "TimeoutError")],
        ...[401, 403, 404, 408, 429, 500, 503].map((status): [string, unknown] => [String(status), new AwsBusinessApiError(status, undefined, "x")]),
    ])("%s — вебапп недоступний, прохід закінчено", async (_name, error) => {
        const pushAdTouch = vi.fn().mockRejectedValue(error);
        await enqueueTouch(touch);
        await enqueueTouch({ ...touch, key: "bot:112:5" });
        await deliverDueTouches({ pushAdTouch });
        expect(pushAdTouch).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["не та форма", z.object({ enquiry: z.string() }).safeParse({}).error],
        ["не JSON", new SyntaxError("Unexpected token")],
    ])("відповідь 200, яку не прочитати (%s): рядок чекає, черга йде далі", async (_name, error) => {
        const pushAdTouch = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(answer);
        await enqueueTouch(touch);
        await enqueueTouch({ ...touch, key: "bot:112:5" });
        await deliverDueTouches({ pushAdTouch });
        expect(rows[0]).toMatchObject({ sentAt: null, stoppedAt: null });
        expect(rows[1].sentAt).not.toBeNull();
    });

    it("дотик прийнято, а картка не читається: повтори скінченні, рядок зупинено, черга йде далі", async () => {
        const pushAdTouch = vi.fn(async (sent: { key: string }) => {
            if (sent.key === touch.key) throw new InvalidAdCardError();
            return answer;
        });
        await enqueueTouch(touch);
        await enqueueTouch({ ...touch, key: "bot:112:5" });
        for (let i = 0; i < 30; i++) {
            await deliverDueTouches({ pushAdTouch });
            vi.setSystemTime(Date.now() + 600_000);
        }
        expect(pushAdTouch.mock.calls.filter(([sent]) => sent.key === touch.key)).toHaveLength(10);
        expect(rows[0]).toMatchObject({ sentAt: null, stoppedAt: expect.any(Date), lastError: "InvalidAdCardError", payload: {} });
        expect(rows[1].sentAt).not.toBeNull();
    });

    it("довгий збій вебаппа до межі поганих карток не зараховується", async () => {
        const pushAdTouch = vi.fn().mockRejectedValue(new AwsBusinessApiError(503, undefined, "x"));
        await enqueueTouch(touch);
        const pass = async (times: number) => {
            for (let i = 0; i < times; i++) {
                await deliverDueTouches({ pushAdTouch });
                vi.setSystemTime(Date.now() + 600_000);
            }
        };
        await pass(15);
        pushAdTouch.mockRejectedValue(new InvalidAdCardError());
        await pass(9);
        expect(rows[0]).toMatchObject({ stoppedAt: null, payload: touch });
        await pass(1);
        expect(rows[0]).toMatchObject({ stoppedAt: expect.any(Date), payload: {} });
    });

    it("картка не читається вже в onDelivered: межа та сама", async () => {
        const pushAdTouch = vi.fn().mockResolvedValue(answer);
        const onDelivered = vi.fn().mockRejectedValue(new InvalidAdCardError());
        await enqueueTouch(touch);
        for (let i = 0; i < 30; i++) {
            await deliverDueTouches({ pushAdTouch }, onDelivered);
            vi.setSystemTime(Date.now() + 600_000);
        }
        expect(onDelivered).toHaveBeenCalledTimes(10);
        expect(rows[0].stoppedAt).not.toBeNull();
    });

    it("рядок, на якому вебапп щоразу падає, не заважає здоровому", async () => {
        const pushAdTouch = vi.fn(async (sent: { key: string }) => {
            if (sent.key === touch.key) throw new AwsBusinessApiError(500, undefined, "x");
            return answer;
        });
        await enqueueTouch(touch);
        await enqueueTouch({ ...touch, key: "bot:112:5" });
        await deliverDueTouches({ pushAdTouch });
        vi.setSystemTime(+NOW + 5_000);
        await deliverDueTouches({ pushAdTouch });
        expect(rows[1].sentAt).not.toBeNull();
        expect(rows[0].sentAt).toBeNull();
    });

    it.each([500, 400])("чужу оренду запізніла відповідь %i не чіпає", async (status) => {
        let fail!: (error: unknown) => void;
        await enqueueTouch(touch);
        const slow = deliverDueTouches({ pushAdTouch: () => new Promise((_, reject) => { fail = reject; }) });
        await vi.advanceTimersByTimeAsync(0);
        vi.setSystemTime(+NOW + 60_000);
        void deliverDueTouches({ pushAdTouch: () => new Promise(() => {}) });
        await vi.advanceTimersByTimeAsync(0);
        const lease = +rows[0].nextAttemptAt;
        fail(new AwsBusinessApiError(status, undefined, "x"));
        await slow;
        expect(+rows[0].nextAttemptAt).toBe(lease);
        expect(rows[0]).toMatchObject({ stoppedAt: null, lastError: null });
    });

    it("процес упав під час відправки — рядок іде знову після оренди, тим самим ключем", async () => {
        await enqueueTouch(touch);
        const hung = vi.fn().mockReturnValue(new Promise(() => {}));
        void deliverDueTouches({ pushAdTouch: hung });
        await vi.advanceTimersByTimeAsync(0);
        expect(hung).toHaveBeenCalledTimes(1);

        const pushAdTouch = vi.fn().mockResolvedValue(answer);
        await deliverDueTouches({ pushAdTouch });
        expect(pushAdTouch).not.toHaveBeenCalled();
        vi.setSystemTime(+NOW + 60_000);
        await deliverDueTouches({ pushAdTouch });
        expect(pushAdTouch).toHaveBeenCalledWith(touch, 10_000);
        expect(rows[0].sentAt).not.toBeNull();
    });

    it("запізніла невдача одного процесу не перекриває успіх іншого", async () => {
        let fail!: (error: unknown) => void;
        await enqueueTouch(touch);
        const slow = deliverDueTouches({ pushAdTouch: () => new Promise((_, reject) => { fail = reject; }) });
        await vi.advanceTimersByTimeAsync(0);
        vi.setSystemTime(+NOW + 60_000);
        await deliverDueTouches({ pushAdTouch: vi.fn().mockResolvedValue(answer) });
        fail(new AwsBusinessApiError(400, undefined, "x"));
        await slow;
        expect(rows[0]).toMatchObject({ stoppedAt: null, lastError: null });
        expect(rows[0].sentAt).not.toBeNull();
    });

    it("відповідь отримує onDelivered; його збій повторює рядок, а не губить картку", async () => {
        const pushAdTouch = vi.fn().mockResolvedValue(answer);
        const onDelivered = vi.fn().mockRejectedValueOnce(new AwsBusinessApiError(400, undefined, "x")).mockResolvedValue(undefined);
        await enqueueTouch(touch);
        await deliverDueTouches({ pushAdTouch }, onDelivered);
        expect(rows[0]).toMatchObject({ sentAt: null, stoppedAt: null });
        vi.setSystemTime(rows[0].nextAttemptAt);
        await deliverDueTouches({ pushAdTouch }, onDelivered);
        expect(onDelivered).toHaveBeenLastCalledWith(touch, answer);
        expect(rows[0].sentAt).not.toBeNull();
    });

    it.each([
        ["упав", () => Promise.reject(new Error("x")), "onDelivered: Error"],
        ["завис", () => new Promise<void>(() => {}), "onDelivered: TimeoutError"],
    ])("onDelivered %s — рядок повториться, черга йде далі, оренда не минає", async (_name, broken, lastError) => {
        const pushAdTouch = vi.fn().mockResolvedValue(answer);
        const onDelivered = vi.fn().mockImplementationOnce(broken).mockResolvedValue(undefined);
        await enqueueTouch(touch);
        await enqueueTouch({ ...touch, key: "bot:112:5" });
        const pass = deliverDueTouches({ pushAdTouch }, onDelivered);
        await vi.advanceTimersByTimeAsync(10_000);
        await pass;
        expect(rows[0]).toMatchObject({ sentAt: null, stoppedAt: null, lastError });
        expect(rows[1].sentAt).not.toBeNull();
    });

    it("ні в журналі, ні в рядку немає тексту помилки, імені й ніка", async () => {
        await enqueueTouch(touch);
        await deliverDueTouches({ pushAdTouch: vi.fn().mockRejectedValue(new Error("Оля Маячок СЕКРЕТ-123")) });
        const written = JSON.stringify(log.mock.calls) + rows[0].lastError;
        expect(log).toHaveBeenCalled();
        for (const secret of ["Маячок", "olia", "СЕКРЕТ-123"]) expect(written).not.toContain(secret);
    });
});

describe("startAdTouchDispatcher", () => {
    it("раз на 5 с і без накладання; збій бази не зупиняє цикл", async () => {
        const pushAdTouch = vi.fn().mockReturnValue(new Promise(() => {}));
        deleteMany.mockRejectedValueOnce(new Error("db down"));
        await enqueueTouch(touch);
        await enqueueTouch({ ...touch, key: "bot:112:5" });
        const { timer } = startAdTouchDispatcher({ pushAdTouch });
        await vi.advanceTimersByTimeAsync(4_999);
        expect(pushAdTouch).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(15_000);
        expect(pushAdTouch).toHaveBeenCalledTimes(1);
        clearInterval(timer);
    });

    it("зупинка чекає поточну відправку й нової не починає", async () => {
        let finish!: (result: typeof answer) => void;
        const pushAdTouch = vi.fn(() => new Promise<typeof answer>((resolve) => { finish = resolve; }));
        await enqueueTouch(touch);
        await enqueueTouch({ ...touch, key: "bot:112:5" });
        const dispatcher = startAdTouchDispatcher({ pushAdTouch });
        await vi.advanceTimersByTimeAsync(5_000);
        const stopped = dispatcher.stop(10_000);
        finish(answer);
        await expect(stopped).resolves.toBe(true);
        expect(rows[0].sentAt).not.toBeNull();
        expect(pushAdTouch).toHaveBeenCalledTimes(1);
    });

    it("зупинка не чекає довше за межу", async () => {
        await enqueueTouch(touch);
        const dispatcher = startAdTouchDispatcher({ pushAdTouch: () => new Promise(() => {}) });
        await vi.advanceTimersByTimeAsync(5_000);
        const stopped = dispatcher.stop(3_000);
        await vi.advanceTimersByTimeAsync(3_000);
        await expect(stopped).resolves.toBe(false);
    });

    it("щогодини прибирає старі рядки: доставлені за 30 днів, будь-які за 180 від створення", async () => {
        const { timer } = startAdTouchDispatcher({ pushAdTouch: vi.fn() });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(deleteMany).toHaveBeenCalledTimes(1);
        const { OR } = deleteMany.mock.calls[0]![0].where;
        const days = (date: Date) => Math.round((+NOW - +date) / 86_400_000);
        expect(days(OR[0].sentAt.lt)).toBe(30);
        expect(days(OR[1].createdAt.lt)).toBe(180);
        expect(days(deleteDialogs.mock.calls[0]![0].where.startedAt.lt)).toBe(91);
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(deleteMany).toHaveBeenCalledTimes(2);
        clearInterval(timer);
    });
});
