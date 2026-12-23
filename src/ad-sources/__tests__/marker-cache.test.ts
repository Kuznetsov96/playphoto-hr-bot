import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => vi.fn());
vi.mock("../../core/logger.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../core/logger.js")>()),
    default: { debug: log, info: log, warn: log, error: log, trace: log },
}));

const first = { platforms: [{ code: "p1", marker: "Борщагівка" }], variants: [] };
const second = { platforms: [{ code: "p2", marker: "Позняки" }], variants: [] };
let cache: typeof import("../marker-cache.js");

beforeEach(async () => {
    vi.resetModules();
    log.mockReset();
    cache = await import("../marker-cache.js");
    vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("копия меток", () => {
    it("загружается сразу и обновляется раз в минуту", async () => {
        const getAdMarkers = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(second);
        const { timer } = cache.startMarkerRefresh({ getAdMarkers });
        await vi.advanceTimersByTimeAsync(0);
        expect(await cache.currentMarkers()).toEqual(first);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(await cache.currentMarkers()).toEqual(second);
        expect(getAdMarkers).toHaveBeenCalledTimes(2);
        clearInterval(timer);
    });

    it("вебапп лёг: остаётся последняя копия, запросов не больше одного в минуту", async () => {
        const getAdMarkers = vi.fn().mockResolvedValueOnce(first).mockRejectedValue(new Error("Борщагівка"));
        const { timer } = cache.startMarkerRefresh({ getAdMarkers });
        await vi.advanceTimersByTimeAsync(600_000);
        for (let i = 0; i < 50; i++) expect(await cache.currentMarkers()).toEqual(first);
        expect(getAdMarkers).toHaveBeenCalledTimes(11);
        expect(JSON.stringify(log.mock.calls)).not.toContain("Борщагівка");
        clearInterval(timer);
    });

    it("в журнале по строке на смену состояния, а не раз в минуту", async () => {
        const getAdMarkers = vi.fn().mockResolvedValueOnce(first);
        for (let i = 0; i < 5; i++) getAdMarkers.mockRejectedValueOnce(new TypeError("x"));
        for (let i = 0; i < 5; i++) getAdMarkers.mockRejectedValueOnce(new SyntaxError("x"));
        getAdMarkers.mockResolvedValue(second);
        const { timer } = cache.startMarkerRefresh({ getAdMarkers });
        await vi.advanceTimersByTimeAsync(900_000);
        expect(log.mock.calls.map(([entry]) => entry).filter((entry) => typeof entry === "object")).toEqual([
            { event: "ad_markers.failed", reason: "TypeError" }, { event: "ad_markers.failed", reason: "SyntaxError" }, { event: "ad_markers.recovered" },
        ]);
        clearInterval(timer);
    });

    it("обновление висит: сообщение его не ждёт, второго запроса нет", async () => {
        const getAdMarkers = vi.fn().mockResolvedValueOnce(first).mockReturnValue(new Promise(() => {}));
        const { timer } = cache.startMarkerRefresh({ getAdMarkers });
        await vi.advanceTimersByTimeAsync(300_000);
        expect(await cache.currentMarkers()).toEqual(first);
        expect(getAdMarkers).toHaveBeenCalledTimes(2);
        clearInterval(timer);
    });

    it("копии ещё нет: первую загрузку ждём не дольше 3 с", async () => {
        let finish!: (markers: typeof first) => void;
        const { timer } = cache.startMarkerRefresh({ getAdMarkers: () => new Promise((resolve) => { finish = resolve; }) });
        const late = cache.currentMarkers();
        await vi.advanceTimersByTimeAsync(3_000);
        expect(await late).toBeNull();
        const inTime = cache.currentMarkers();
        finish(first);
        expect(await inTime).toEqual(first);
        clearInterval(timer);
    });
});
