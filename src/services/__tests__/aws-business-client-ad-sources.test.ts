import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../config.js", () => ({
    AWS_BUSINESS_API_URL: "https://api.example.test/api/v1/internal/bot/",
    AWS_BUSINESS_API_TOKEN: "a".repeat(32),
}));

const BASE = "https://api.example.test/api/v1/internal/bot/recruiting";
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const card = {
    publicId: ID, name: "Оля", username: "olia", platformName: null, variantLetter: null,
    date: "2026-12-23", channel: "HR", decision: null, platformChoices: [{ code: "borsch", name: "Борщагівка" }],
};
const touch = { key: "bot:1:2", telegramId: "1", channel: "BOT" as const, at: "2026-12-23T10:00:00.000Z", placementCode: "a1b2c3d4" };

const { AwsBusinessClient, AwsBusinessApiError } = await import("../aws-business-client.js");
const client = new AwsBusinessClient();
const reply = (body: unknown, status = 200) =>
    vi.mocked(fetch).mockResolvedValue(new Response(status === 204 ? null : JSON.stringify(body), { status }));

/** Форма запросов и ответов: apps/api/src/recruiting/ad-sources/ad-sources-bot.controller.ts вебаппа. */
describe("AwsBusinessClient: ad sources", () => {
    beforeEach(() => { vi.stubGlobal("fetch", vi.fn()); });
    afterEach(() => { vi.unstubAllGlobals(); });

    it.each([
        ["getAdMarkers", () => client.getAdMarkers(), "GET", "/ad-markers", undefined,
            { platforms: [{ code: "borsch", marker: "Борщагівка" }, { code: "borsch", marker: "Борщага" }], variants: [] }],
        ["pushAdTouch", () => client.pushAdTouch(touch), "POST", "/ad-touches", touch,
            { enquiry: card, created: true, skipped: null }],
        ["setAdDecision", () => client.setAdDecision(ID, "NOT_CANDIDATE"), "POST", `/ad-enquiries/${ID}/decision`, { decision: "NOT_CANDIDATE" }, card],
        ["setAdPlatform", () => client.setAdPlatform(ID, "borsch"), "POST", `/ad-enquiries/${ID}/platform`, { platformCode: "borsch" }, card],
        ["overdueAdEnquiries", () => client.overdueAdEnquiries(), "GET", "/ad-enquiries/overdue", undefined, { items: [card] }],
        ["markAdReminded", () => client.markAdReminded([ID]), "POST", "/ad-enquiries/reminded", { publicIds: [ID] }, { updated: 1 }],
    ] as const)("%s", async (_name, call, method, path, body, answer) => {
        reply({ ...answer, addedLater: "x" });
        await expect(call()).resolves.toEqual(answer);
        const [url, init] = vi.mocked(fetch).mock.calls[0]!;
        expect(url).toBe(`${BASE}${path}`);
        expect(init?.method).toBe(method);
        expect(init?.body === undefined ? undefined : JSON.parse(init.body as string)).toEqual(body);
    });

    it("putAdConnection accepts the empty 204; an absent nick stays absent", async () => {
        reply(null, 204);
        await expect(client.putAdConnection({ telegramId: "7", enabled: false })).resolves.toBeUndefined();
        const [url, init] = vi.mocked(fetch).mock.calls[0]!;
        expect(url).toBe(`${BASE}/ad-connection`);
        expect(init?.method).toBe("PUT");
        expect(JSON.parse(init!.body as string)).toEqual({ telegramId: "7", enabled: false });
    });

    it("accepts a skip reason it does not know yet", async () => {
        const answer = { enquiry: null, created: false, skipped: "SOMETHING_NEW" };
        reply(answer);
        await expect(client.pushAdTouch(touch)).resolves.toEqual(answer);
    });

    it("keeps the problem code of a refusal", async () => {
        reply({ code: "AD_ENQUIRY_SOURCE_KNOWN" }, 409);
        const error = await client.setAdPlatform(ID, "borsch").catch((e: unknown) => e);
        expect(error).toBeInstanceOf(AwsBusinessApiError);
        expect(error).toMatchObject({ status: 409, code: "AD_ENQUIRY_SOURCE_KNOWN" });
    });
});
