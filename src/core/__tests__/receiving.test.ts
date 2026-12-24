import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HR_ID, INTAKE_ENV } from "../../ad-sources/__tests__/helpers/hr-chat.js";

/** Порядок запуска и остановки приёма: его задаёт core/receiving.ts, main.ts только вызывает. */
const { order, config, log, run, stopRunner, getAdMarkers, putAdConnection, finishHrUpdates } = vi.hoisted(() => ({
    order: [] as string[], config: { HR_INTAKE_ENABLED: true, HR_BUSINESS_TELEGRAM_ID: 900 as number | undefined },
    log: vi.fn(), run: vi.fn(), stopRunner: vi.fn(), getAdMarkers: vi.fn(), putAdConnection: vi.fn(), finishHrUpdates: vi.fn(),
}));
vi.mock("@grammyjs/runner", async (importOriginal) => ({ ...(await importOriginal<typeof import("@grammyjs/runner")>()), run }));
vi.mock("../../config.js", async (importOriginal) => {
    const real = await importOriginal<typeof import("../../config.js")>();
    return {
        ...real, BUSINESS_DATA_SOURCE: "aws",
        get HR_INTAKE_ENABLED() { return config.HR_INTAKE_ENABLED; },
        get HR_BUSINESS_TELEGRAM_ID() { return config.HR_BUSINESS_TELEGRAM_ID; },
    };
});
vi.mock("../logger.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../logger.js")>()),
    default: { debug: log, info: log, warn: log, error: log, trace: log },
}));
vi.mock("../../services/aws-business-client.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../services/aws-business-client.js")>()),
    awsBusinessClient: { getAdMarkers, putAdConnection },
}));
vi.mock("../../repositories/system-state-repository.js", () => ({
    systemStateRepository: { getJson: async () => { order.push("stored connection"); return null; }, setJson: vi.fn() },
}));
vi.mock("../../middleware/hr-business-gate.js", () => ({ finishHrUpdates }));
Object.assign(process.env, INTAKE_ENV);

const { startReceiving } = await import("../receiving.js");
const bot = { api: {} } as any;
const allowed = () => run.mock.calls[0]![1].runner.fetch.allowed_updates;

beforeEach(() => {
    vi.clearAllMocks();
    order.length = 0;
    Object.assign(config, { HR_INTAKE_ENABLED: true, HR_BUSINESS_TELEGRAM_ID: HR_ID });
    getAdMarkers.mockImplementation(async () => { order.push("markers"); return { platforms: [], variants: [] }; });
    putAdConnection.mockResolvedValue(undefined);
    run.mockImplementation(() => { order.push("run"); return { isRunning: () => true, stop: stopRunner }; });
    stopRunner.mockImplementation(async () => { await Promise.resolve(); order.push("runner stopped"); });
    finishHrUpdates.mockImplementation(async () => { order.push("hr finished"); return 0; });
});

describe("startReceiving", () => {
    it("метки и подключение запрошены до первого обновления, но запуск их не ждёт", async () => {
        const receiving = startReceiving(bot);
        expect(order).toEqual(["markers", "stored connection", "run"]);
        expect(allowed()).toContain("business_message");
        expect(putAdConnection).not.toHaveBeenCalled();
        await receiving.stop();
    });

    it("остановка: сначала приём обновлений, потом начатое; потерянные видны в журнале", async () => {
        finishHrUpdates.mockImplementation(async () => { order.push("hr finished"); return 2; });
        const receiving = startReceiving(bot);
        order.length = 0;
        await receiving.stop();
        expect(order).toEqual(["runner stopped", "hr finished"]);
        expect(log).toHaveBeenCalledWith({ event: "hr_intake.lost", count: 2 }, expect.any(String));
    });

    it("после остановки метки больше не запрашиваются", async () => {
        vi.useFakeTimers();
        await startReceiving(bot).stop();
        await vi.advanceTimersByTimeAsync(600_000);
        expect(getAdMarkers).toHaveBeenCalledTimes(1);
        vi.useRealTimers();
    });

    it("приём выключен, id известен: вебапп узнаёт, запуск не ждёт и не падает", async () => {
        config.HR_INTAKE_ENABLED = false;
        putAdConnection.mockImplementation(() => new Promise(() => {}));
        startReceiving(bot);
        expect(order).toEqual(["run"]);
        expect(allowed()).not.toContain("business_message");
        expect(putAdConnection).toHaveBeenCalledTimes(1);
        expect(putAdConnection).toHaveBeenCalledWith({ telegramId: String(HR_ID), enabled: false });
    });

    it("id нет: вебаппу сказать нечего", () => {
        Object.assign(config, { HR_INTAKE_ENABLED: false, HR_BUSINESS_TELEGRAM_ID: undefined });
        startReceiving(bot);
        expect(putAdConnection).not.toHaveBeenCalled();
    });
});

it("main.ts получает обновления только через startReceiving и останавливает его до закрытия Redis и базы", () => {
    const source = readFileSync(fileURLToPath(new URL("../../main.ts", import.meta.url)), "utf8");
    expect(source).not.toMatch(/@grammyjs\/runner/u);
    const [stop, redis, db] = ["receiving?.stop()", "redis.quit();", "prisma.$disconnect();"].map((part) => source.indexOf(part));
    expect(stop).toBeGreaterThan(-1);
    expect(stop).toBeLessThan(redis!);
    expect(redis).toBeLessThan(db!);
});

it("main.ts включает карточки и напоминания HR только при включённом приёме", () => {
    const source = readFileSync(fileURLToPath(new URL("../../main.ts", import.meta.url)), "utf8");
    expect(source.match(/startHrDesk\(/gu)).toHaveLength(1);
    expect(source).toContain("if (HR_INTAKE_ENABLED) hrDesk = startHrDesk(bot.api, awsBusinessClient);");
    expect(source).toContain("startAdTouchDispatcher(awsBusinessClient, hrDesk?.onDelivered)");
    expect(source.indexOf("hrDesk?.stop(")).toBeLessThan(source.indexOf("receiving?.stop()"));
});
