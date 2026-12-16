import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../config.js", () => ({
    AWS_BUSINESS_API_URL: "https://api.example.test/api/v1/internal/bot/",
    AWS_BUSINESS_API_TOKEN: "a".repeat(32),
}));

const ID = "11111111-1111-4111-8111-111111111111";

const body = {
    generatedAt: "2026-12-16T10:00:00.000Z",
    location: { publicId: "22222222-2222-4222-8222-222222222222", name: "Shark Park", city: "Kyiv" },
    notOnShiftToday: false,
    today: {
        shiftStartsAt: "2026-12-16T08:00:00.000Z",
        shiftEndsAt: "2026-12-16T18:00:00.000Z",
        tillShiftOpen: true,
        tillShiftOpenedAt: "2026-12-16T08:05:00.000Z",
        colleaguesOnShift: 1,
    },
    devices: [
        {
            kind: "PHOTO_WINDOW",
            online: true,
            minutesSinceHeartbeat: 2,
            agentVersion: "1.0.27",
            photoWindowVersion: "1.0.24",
            usbRead: "ACTIVE",
            photoWindowUpdateState: null,
        },
    ],
    issues: [{ code: "PRINTER_NOT_READY", since: "2026-12-16T09:00:00.000Z", detail: null }],
    printer: { model: "DNP DS620", boxPercent: 40, platenPercent: null, state: "ok", failedJobsToday: 0, notReady: false },
    till: { pendingSales: 2, oldestPendingAt: "2026-12-16T09:30:00.000Z" },
    deliveries: { stuckUploading: 0, returned: 1 },
    parcels: { inTransit: 1, arrivedAwaitingReceipt: 0 },
    replacement: [{ status: "FOUND", shiftDate: "2026-12-17" }],
    deviceLogin: { lastSuccessAt: null, failuresLastHour: 1, lastFailureReason: "EXPIRED" },
};

describe("AwsBusinessClient.supportLiveState", () => {
    beforeEach(() => {
        vi.stubGlobal("fetch", vi.fn());
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("GETs /support/live-state with employeePublicId and telegramId and parses the response", async () => {
        vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
        const { AwsBusinessClient } = await import("../aws-business-client.js");

        const result = await new AwsBusinessClient().supportLiveState(ID, 123456789);

        expect(result).toEqual(body);
        const [url, init] = vi.mocked(fetch).mock.calls[0]!;
        expect(url).toBe(
            `https://api.example.test/api/v1/internal/bot/support/live-state?employeePublicId=${ID}&telegramId=123456789`,
        );
        expect(init).toMatchObject({ method: "GET" });
    });

    it("accepts a null location and null printer", async () => {
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify({ ...body, location: null, printer: null, notOnShiftToday: true }), { status: 200 }),
        );
        const { AwsBusinessClient } = await import("../aws-business-client.js");

        const result = await new AwsBusinessClient().supportLiveState(ID, 1);
        expect(result.location).toBeNull();
        expect(result.printer).toBeNull();
    });

    it("drops unknown fields", async () => {
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify({ ...body, secret: "x", till: { ...body.till, extra: 1 } }), { status: 200 }),
        );
        const { AwsBusinessClient } = await import("../aws-business-client.js");

        const result = await new AwsBusinessClient().supportLiveState(ID, 1);
        expect(result).not.toHaveProperty("secret");
        expect(result.till).toEqual(body.till);
    });

    it.each([
        ["missing deviceLogin", (() => { const { deviceLogin: _d, ...r } = body; return r; })()],
        ["unknown device kind", { ...body, devices: [{ ...body.devices[0], kind: "TOASTER" }] }],
        ["unknown printer state", { ...body, printer: { ...body.printer!, state: "later" } }],
        ["unknown login failure reason", { ...body, deviceLogin: { ...body.deviceLogin, lastFailureReason: "BAD" } }],
    ])("rejects a malformed response: %s", async (_name, bad) => {
        vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(bad), { status: 200 }));
        const { AwsBusinessClient } = await import("../aws-business-client.js");

        await expect(new AwsBusinessClient().supportLiveState(ID, 1)).rejects.toThrow();
    });

    it.each([
        [404, "BOT_SUPPORT_EMPLOYEE_NOT_FOUND"],
        [403, "BOT_SUPPORT_IDENTITY_MISMATCH"],
    ])("maps %i %s to AwsBusinessApiError", async (status, code) => {
        vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ code }), { status }));
        const { AwsBusinessClient, AwsBusinessApiError } = await import("../aws-business-client.js");

        const error = await new AwsBusinessClient().supportLiveState(ID, 1).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(AwsBusinessApiError);
        expect(error).toMatchObject({ status, code });
    });

    it("aborts the fetch after timeoutMs", async () => {
        vi.mocked(fetch).mockImplementation(
            (_url, init) =>
                new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
                }),
        );
        const { AwsBusinessClient } = await import("../aws-business-client.js");

        await expect(new AwsBusinessClient().supportLiveState(ID, 1, { timeoutMs: 20 })).rejects.toThrow();
    });
});
