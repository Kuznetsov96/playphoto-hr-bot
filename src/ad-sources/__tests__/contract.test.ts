import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeCard } from "./helpers/fake-webapp.js";

/** Чему бот верит в ответах вебаппа. */
const log = vi.hoisted(() => vi.fn());
vi.mock("../../core/logger.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../core/logger.js")>()),
    default: { debug: log, info: log, warn: log, error: log, trace: log },
}));
vi.mock("../../config.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../config.js")>()),
    AWS_BUSINESS_API_URL: "https://api.example.test/", AWS_BUSINESS_API_TOKEN: "a".repeat(32),
}));
const { adCardSchema } = await import("../contract.js");
const { AwsBusinessClient } = await import("../../services/aws-business-client.js");
const client = new AwsBusinessClient();
const reply = (body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body))));
beforeEach(() => log.mockReset());
afterEach(() => vi.unstubAllGlobals());

const choices = (count: number) => Array.from({ length: count }, (_, i) => ({ code: `p${i}`, name: "OLX" }));
const BAD: [string, object][] = [
    ["дата с разметкой", { date: "2026-<b>-23" }], ["дата с временем", { date: "2026-12-23T10:00:00Z" }], ["нет такого дня", { date: "2026-13-41" }],
    ["id не uuid", { publicId: "1" }], ["id длиннее", { publicId: `${makeCard().publicId}0` }],
    ["площадок слишком много", { platformChoices: choices(21) }],
    ["код площадки не поместится в кнопку", { platformChoices: [{ code: "x".repeat(17), name: "OLX" }] }],
    ["код площадки ломает кнопку", { platformChoices: [{ code: "a:b", name: "OLX" }] }],
];

describe("карточка от вебаппа", () => {
    it("настоящая проходит, и с двенадцатью площадками", () => {
        expect(adCardSchema.safeParse(makeCard({ platformChoices: choices(12) })).success).toBe(true);
    });
    it.each(BAD)("%s — не принимается", (_name, over) => {
        expect(adCardSchema.safeParse(makeCard(over)).success).toBe(false);
    });

    it("касание принято, а карточка плохая: своя ошибка, без содержимого карточки", async () => {
        reply({ enquiry: makeCard({ date: "Оля" }), created: true, skipped: null });
        const error: any = await client.pushAdTouch({ key: "hr:1:1", telegramId: "1", channel: "HR", at: "2026-12-23T10:00:00Z" }).catch((e) => e);
        expect(error.name).toBe("InvalidAdCardError");
        expect(error.message).not.toContain("Оля");
    });

    it("в списке напоминания плохая карточка выпадает одна", async () => {
        reply({ items: [makeCard(), makeCard({ date: "x", name: "Іра" })] });
        expect((await client.overdueAdEnquiries()).items).toEqual([makeCard()]);
        expect(JSON.stringify(log.mock.calls)).toContain("ad_contract.items_dropped");
        expect(JSON.stringify(log.mock.calls)).not.toContain("Іра");
    });
});

describe("изменённые карточки", () => {
    it("адрес и ответ — по договору", async () => {
        reply({ cards: [{ publicId: makeCard().publicId, card: makeCard() }], cursor: "a/b+c=", more: true, addedLater: 1 });
        expect(await client.changedAdCards("x/y+z=", 20)).toEqual({ cards: [{ publicId: makeCard().publicId, card: makeCard() }], cursor: "a/b+c=", more: true });
        expect(vi.mocked(fetch).mock.calls[0]![0]).toBe("https://api.example.test/recruiting/cards/changed?limit=20&after=x%2Fy%2Bz%3D");
        await client.changedAdCards(null, 20);
        expect(vi.mocked(fetch).mock.calls[1]![0]).toBe("https://api.example.test/recruiting/cards/changed?limit=20");
    });
    it.each([["пустой", ""], ["длинный", "x".repeat(101)]])("курсор %s не принимается", async (_name, cursor) => {
        reply({ cards: [], cursor, more: false });
        await expect(client.changedAdCards(null, 20)).rejects.toThrow();
    });
    it("плохая карточка выпадает одна", async () => {
        reply({ cards: [{ publicId: makeCard().publicId, card: makeCard({ date: "x" }) }, { publicId: makeCard().publicId, card: makeCard() }], cursor: "c", more: false });
        expect((await client.changedAdCards("b", 20)).cards).toHaveLength(1);
    });
});

describe("список, где плохо всё", () => {
    it("метки: ошибка, а не пустой список", async () => {
        reply({ platforms: [{ code: "x".repeat(17), marker: "a" }], variants: [] });
        await expect(client.getAdMarkers()).rejects.toThrow();
        reply({ platforms: [], variants: [] });
        expect(await client.getAdMarkers()).toEqual({ platforms: [], variants: [] });
    });
    it("напоминание: ошибка, а не «напоминать не о ком»", async () => {
        reply({ items: [makeCard({ date: "x" })] });
        await expect(client.overdueAdEnquiries()).rejects.toThrow();
        reply({ items: [] });
        expect(await client.overdueAdEnquiries()).toEqual({ items: [] });
    });
});

describe("метки", () => {
    const good = { code: "p1", marker: "Борщагівка" };
    it("слишком длинный код выбрасывается один, остальные работают; в журнале одна строка, пока ничего не изменилось", async () => {
        reply({ platforms: [good, { code: "x".repeat(17), marker: "Позняки" }], variants: [{ code: "v".repeat(17), marker: "a" }, { code: "v1", marker: "b" }] });
        for (let i = 0; i < 3; i++) {
            expect(await client.getAdMarkers()).toEqual({ platforms: [good], variants: [{ code: "v1", marker: "b" }] });
        }
        expect(log.mock.calls.map(([entry]) => entry)).toEqual([
            { event: "ad_contract.items_dropped", kind: "platform markers", dropped: 1 },
            { event: "ad_contract.items_dropped", kind: "variant markers", dropped: 1 },
        ]);
    });
    it("списка нет совсем — это сбой, прежняя копия остаётся", async () => {
        reply({ platforms: [good] });
        await expect(client.getAdMarkers()).rejects.toThrow();
    });
});
