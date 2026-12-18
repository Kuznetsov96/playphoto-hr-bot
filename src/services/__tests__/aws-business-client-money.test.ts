import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../config.js", () => ({
    AWS_BUSINESS_API_URL: "https://api.example.test/api/v1/internal/bot/",
    AWS_BUSINESS_API_TOKEN: "a".repeat(32),
}));

const ID = "11111111-1111-4111-8111-111111111111";

const body = {
    handIn: [
        {
            amount: "1250.00",
            payUrl: "https://pay.playphoto.com.ua/l/xhzvztw6pn",
            requisites: {
                recipientName: "ФОП Тест",
                iban: "UA593052990000026000000000000",
                recipientCode: "1234567890",
                purpose: "За друк фото",
            },
        },
        {
            amount: "10.00",
            payUrl: null,
            requisites: {
                recipientName: "ФОП Тест",
                iban: "UA593052990000026000000000000",
                recipientCode: "1234567890",
                purpose: "За друк фото",
            },
        },
    ],
    unassigned: "200.00",
    salaryOwed: "340.00",
};

describe("AwsBusinessClient.employeeMoney", () => {
    beforeEach(() => {
        vi.stubGlobal("fetch", vi.fn());
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("POSTs employeePublicId and telegramId to /money and parses the response", async () => {
        vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
        const { AwsBusinessClient } = await import("../aws-business-client.js");

        const result = await new AwsBusinessClient().employeeMoney(ID, 123456789n);

        expect(result).toEqual(body);
        expect(fetch).toHaveBeenCalledWith(
            "https://api.example.test/api/v1/internal/bot/money",
            expect.objectContaining({
                method: "POST",
                body: JSON.stringify({ employeePublicId: ID, telegramId: "123456789" }),
            }),
        );
    });

    it("reads onlineTopUp when the webapp sends it, and a webapp without the field", async () => {
        const { AwsBusinessClient } = await import("../aws-business-client.js");
        const withTopUp = { ...body, onlineTopUp: { amount: "183.00", orders: 3 } };
        vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(withTopUp), { status: 200 }));
        await expect(new AwsBusinessClient().employeeMoney(ID, 1n)).resolves.toEqual(withTopUp);

        vi.mocked(fetch).mockResolvedValueOnce(
            new Response(JSON.stringify({ ...body, onlineTopUp: null }), { status: 200 }),
        );
        await expect(new AwsBusinessClient().employeeMoney(ID, 1n)).resolves.toMatchObject({ onlineTopUp: null });
    });

    it("rejects a malformed onlineTopUp", async () => {
        const { AwsBusinessClient } = await import("../aws-business-client.js");
        vi.mocked(fetch).mockResolvedValueOnce(
            new Response(JSON.stringify({ ...body, onlineTopUp: { amount: "183", orders: 3 } }), { status: 200 }),
        );
        await expect(new AwsBusinessClient().employeeMoney(ID, 1n)).rejects.toThrow();
    });

    it("rejects a response without salaryOwed", async () => {
        const { salaryOwed: _omit, ...rest } = body;
        vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify(rest), { status: 200 }));
        const { AwsBusinessClient } = await import("../aws-business-client.js");

        await expect(new AwsBusinessClient().employeeMoney(ID, 1n)).rejects.toThrow();
    });

    it.each([
        ["amount without kopecks", { handIn: [{ ...body.handIn[0], amount: "1250" }] }],
        ["negative unassigned", { unassigned: "-200.00" }],
        ["salaryOwed as a number-looking text", { salaryOwed: "340,00" }],
        ["salaryOwed with three decimals", { salaryOwed: "340.000" }],
    ])("rejects a malformed amount: %s", async (_name, patch) => {
        vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ ...body, ...patch }), { status: 200 }));
        const { AwsBusinessClient } = await import("../aws-business-client.js");

        await expect(new AwsBusinessClient().employeeMoney(ID, 1n)).rejects.toThrow();
    });

    it("maps 403 BOT_MONEY_FORBIDDEN to AwsBusinessApiError", async () => {
        vi.mocked(fetch).mockResolvedValue(
            new Response(JSON.stringify({ code: "BOT_MONEY_FORBIDDEN" }), { status: 403 }),
        );
        const { AwsBusinessClient, AwsBusinessApiError } = await import("../aws-business-client.js");

        const error = await new AwsBusinessClient().employeeMoney(ID, 1n).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(AwsBusinessApiError);
        expect(error).toMatchObject({ status: 403, code: "BOT_MONEY_FORBIDDEN" });
    });
});
