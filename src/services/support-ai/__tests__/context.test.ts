import { afterEach, describe, expect, it, vi } from "vitest";
import type { Api } from "grammy";

vi.mock("../../../core/logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../db/core.js", () => ({ default: {} }));
vi.mock("../../../repositories/support-thread-repository.js", () => ({ supportThreadRepository: {} }));
vi.mock("../../support-thread-runtime.js", () => ({ threadPeople: {} }));
vi.mock("../../aws-business-client.js", () => ({ awsBusinessClient: {} }));

import { buildContext, downloadTelegramImage, IMAGE_LIMIT, kyivStamp, type ContextDeps } from "../context.js";

const NOW = new Date("2026-12-16T12:00:00.000Z"); // 14:00 Київ, середа
const min = (m: number) => new Date(NOW.getTime() - m * 60_000);
const api = {} as Api;

type Row = { direction: string; text: string | null; mediaKind: string | null; mediaFileId: string | null; createdAt: Date };
const row = (over: Partial<Row>): Row => ({ direction: "IN", text: "текст", mediaKind: null, mediaFileId: null, createdAt: min(1), ...over });

function deps(rows: Row[], over: Partial<ContextDeps> = {}) {
    const listConversation = vi.fn(async () => rows);
    const downloadImage = vi.fn(async (_api: Api, fileId: string) => ({ mediaType: "image/jpeg", base64: fileId }));
    const liveState = vi.fn(async () => ({ generatedAt: "now" }) as never);
    const d: Partial<ContextDeps> = {
        repo: { findById: async () => ({ userId: "u1" }), listConversation },
        people: {
            getPerson: async () => ({
                userId: "u1", staffId: "s1", fullName: "Коваль Олена", surnameNameDot: null, phone: "+380501112233",
                username: "olena", isActive: true, homeLocation: { id: "l1", name: "Shark Park", branch: null, city: "Lviv" },
            }),
            todayShift: async () => ({ location: { id: "l1", name: "Shark Park", branch: null, city: "Lviv" }, time: "10:00–19:00" }),
        },
        personExtras: async () => ({ telegramId: 777n, awsEmployeePublicId: "emp_1", onboardingDate: new Date("2026-12-06T00:00:00Z") }),
        upcomingShifts: async () => [{ date: "2026-12-17", location: "Shark Park", time: null }],
        replacements: async () => [{ shiftDate: "2026-12-18", status: "ACTIVE" }],
        liveState,
        downloadImage,
        ...over,
    };
    return { d, listConversation, downloadImage, liveState };
}

afterEach(() => vi.useRealTimers());

describe("buildContext", () => {
    it("takes only last 20 within 72h", async () => {
        const old = row({ text: "старе", createdAt: new Date(NOW.getTime() - 73 * 3_600_000) });
        const recent = Array.from({ length: 22 }, (_, i) => row({ text: `m${i}`, createdAt: min(200 - i) }));
        const { d, listConversation } = deps([old, ...recent]);
        const ctx = await buildContext("t1", "COPILOT", api, NOW, d);
        expect(listConversation).toHaveBeenCalledWith("t1", new Date(NOW.getTime() - 72 * 3_600_000), 20);
        expect(ctx.conversation).toHaveLength(20);
        expect(ctx.conversation[0]!.text).toBe("m2");
        expect(ctx.conversation.at(-1)!.text).toBe("m21");
        expect(ctx.conversation.some(m => m.text === "старе")).toBe(false);
    });

    it("maps roles, Kyiv time, media and redacts text", async () => {
        const { d } = deps([
            row({ text: "мій пін 4821", createdAt: min(5) }),
            row({ direction: "OUT", text: "Перевір папір", createdAt: min(4) }),
            row({ text: null, mediaKind: "voice", createdAt: min(3) }),
        ]);
        const ctx = await buildContext("t1", "AUTOPILOT", api, NOW, d);
        expect(ctx.conversation).toEqual([
            { role: "photographer", at: "2026-12-16 13:55", text: "мій пін [пін]" },
            { role: "support", at: "2026-12-16 13:56", text: "Перевір папір" },
            { role: "photographer", at: "2026-12-16 13:57", text: "", media: "voice" },
        ]);
        expect(ctx.nowKyiv).toBe("2026-12-16 14:00 Wed");
        expect(ctx.mode).toBe("AUTOPILOT");
        expect(ctx.person).toEqual({ firstName: "Олена", homeLocation: "Lviv · Shark Park", daysSinceOnboarding: 10, isNew: true, isActive: true });
        expect(JSON.stringify(ctx)).not.toContain("380501112233");
        expect(ctx.schedule).toEqual({
            today: { location: "Lviv · Shark Park", time: "10:00–19:00" },
            next7Days: [{ date: "2026-12-17", location: "Shark Park", time: null }],
            replacements: [{ shiftDate: "2026-12-18", status: "ACTIVE" }],
        });
    });

    it("images only from last 30 min, max 3", async () => {
        const photo = (id: string, minutesAgo: number, direction = "IN") =>
            row({ direction, text: null, mediaKind: "photo", mediaFileId: id, createdAt: min(minutesAgo) });
        const { d, downloadImage } = deps([
            photo("old", 31),
            photo("p1", 25),
            photo("out", 20, "OUT"),
            photo("p2", 15),
            row({ mediaKind: "document", mediaFileId: "doc", createdAt: min(12) }),
            photo("p3", 10),
            photo("p4", 5),
        ]);
        const ctx = await buildContext("t1", "COPILOT", api, NOW, d);
        expect(downloadImage.mock.calls.map(c => c[1])).toEqual(["p2", "p3", "p4"]);
        expect(ctx.images.map(i => i.base64)).toEqual(["p2", "p3", "p4"]);
        expect(ctx.images.length).toBeLessThanOrEqual(IMAGE_LIMIT);
    });

    it("skips an image that failed to download", async () => {
        const { d } = deps([row({ mediaKind: "photo", mediaFileId: "p1" }), row({ mediaKind: "photo", mediaFileId: "p2" })], {
            downloadImage: async (_api, fileId) => (fileId === "p1" ? null : { mediaType: "image/jpeg", base64: fileId }),
        });
        const ctx = await buildContext("t1", "COPILOT", api, NOW, d);
        expect(ctx.images).toEqual([{ mediaType: "image/jpeg", base64: "p2" }]);
    });

    it("passes live state with 3 s timeout", async () => {
        const { d, liveState } = deps([row({})]);
        const ctx = await buildContext("t1", "COPILOT", api, NOW, d);
        expect(liveState).toHaveBeenCalledWith("emp_1", 777, { timeoutMs: 3000 });
        expect(ctx.liveState).toEqual({ generatedAt: "now" });
    });

    it("liveState null when client rejects or exceeds 3 s", async () => {
        const rejecting = deps([row({})], { liveState: async () => { throw new Error("403"); } });
        expect((await buildContext("t1", "COPILOT", api, NOW, rejecting.d)).liveState).toBeNull();

        vi.useFakeTimers();
        const hanging = deps([row({})], { liveState: () => new Promise(() => {}) });
        const pending = buildContext("t1", "COPILOT", api, NOW, hanging.d);
        await vi.advanceTimersByTimeAsync(3_000);
        expect((await pending).liveState).toBeNull();
    });

    it("liveState null without an employee public id", async () => {
        const { d, liveState } = deps([row({})], {
            personExtras: async () => ({ telegramId: 777n, awsEmployeePublicId: null, onboardingDate: null }),
        });
        const ctx = await buildContext("t1", "COPILOT", api, NOW, d);
        expect(liveState).not.toHaveBeenCalled();
        expect(ctx.liveState).toBeNull();
        expect(ctx.person.isNew).toBe(false);
    });
});

describe("downloadTelegramImage", () => {
    it("gives up on a hanging getFile after 5 s", async () => {
        vi.useFakeTimers();
        const hanging = { getFile: () => new Promise(() => {}) } as unknown as Api;
        const pending = downloadTelegramImage(hanging, "f1");
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await pending).toBeNull();
    });

    it("skips a file over 5 MB without downloading", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        const big = { getFile: async () => ({ file_path: "photos/a.jpg", file_size: 6 * 1024 * 1024 }) } as unknown as Api;
        expect(await downloadTelegramImage(big, "f1")).toBeNull();
        expect(fetchSpy).not.toHaveBeenCalled();
        fetchSpy.mockRestore();
    });
});

describe("kyivStamp", () => {
    it("uses 00 for the hour after midnight", () => {
        expect(kyivStamp(new Date("2026-12-15T22:30:00.000Z"))).toBe("2026-12-16 00:30");
    });
});
