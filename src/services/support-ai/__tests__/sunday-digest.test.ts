import type { Api } from "grammy";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../core/logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../db/core.js", () => ({ default: {} }));
vi.mock("../../../repositories/support-thread-repository.js", () => ({ supportThreadRepository: {} }));
vi.mock("../../../repositories/user-repository.js", () => ({ userRepository: {} }));

const { postSundayWaitingList, lastFridayStart } = await import("../sunday-digest.js");

// Неділя 2026-12-20, 10:00 Київ (UTC+2) = 08:00Z. П'ятниця 00:00 Київ = 2026-12-17T22:00Z... четвер 18.12 ні: п'ятниця 18.12.
const NOW = new Date("2026-12-20T08:00:00Z");

describe("lastFridayStart", () => {
    it("is Friday 00:00 Kyiv", () => {
        expect(lastFridayStart(NOW).toISOString()).toBe("2026-12-17T22:00:00.000Z");
    });
});

describe("postSundayWaitingList", () => {
    it("sunday list empty → no post", async () => {
        const api = { sendMessage: vi.fn() } as unknown as Pick<Api, "sendMessage">;
        const send = api.sendMessage as unknown as ReturnType<typeof vi.fn>;
        const listWaiting = vi.fn(async () => []);
        expect(await postSundayWaitingList(api, NOW, { listWaiting })).toBe(0);
        expect(send).not.toHaveBeenCalled();
    });

    it("lists only WAITING from Fri–Sun: asks for the Fri 00:00 .. now window and posts topic links", async () => {
        const send = vi.fn(async () => ({}));
        const api = { sendMessage: send } as unknown as Pick<Api, "sendMessage">;
        const listWaiting = vi.fn(async () => [
            { topicId: 11, lastQuestionAt: new Date("2026-12-18T09:20:00Z") },
            { topicId: 12, lastQuestionAt: new Date("2026-12-19T15:00:00Z") },
        ]);
        expect(await postSundayWaitingList(api, NOW, { listWaiting })).toBe(2);
        expect(listWaiting).toHaveBeenCalledWith(new Date("2026-12-17T22:00:00.000Z"), NOW);
        expect(send).toHaveBeenCalledTimes(1);
        const [, text, options] = send.mock.calls[0] as unknown as [number, string, Record<string, unknown>];
        expect(options).toMatchObject({ parse_mode: "HTML" });
        expect(options).not.toHaveProperty("message_thread_id");
        expect(text).toContain("2 threads are still waiting");
        expect(text).toMatch(/1\. <a href="https:\/\/t\.me\/c\/\d+\/11">Open thread<\/a> · waiting since Fri 11:20/);
        expect(text).toMatch(/2\. <a href="https:\/\/t\.me\/c\/\d+\/12">Open thread<\/a> · waiting since Sat 17:00/);
    });
});
