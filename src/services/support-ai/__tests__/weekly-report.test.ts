import { describe, expect, it } from "vitest";
// @ts-expect-error — .mjs без типів
import { flagCountsLine, sampleBlock, sampleLine } from "../../../../scripts/support-ai-weekly-report.mjs";

/**
 * G5: вивід звіту лишається в SSM StandardOutputContent — у ньому не має бути жодного тексту
 * повідомлень. Зразок — категорія, дата (Київ), підсумок, id чернетки й посилання на картку в темі.
 */

const SUPPORT_CHAT = -1001234567890n;
const link = (chatId: bigint, messageId: number) => `https://t.me/c/${String(chatId).replace(/^-100/, "")}/${messageId}`;

const row = (over: Record<string, unknown> = {}) => ({
    id: "cmj8x2k4h0000abcdefghijkl",
    threadId: "t1",
    category: "printer",
    outcome: "SUPERSEDED",
    createdAt: new Date("2026-12-19T21:10:00Z"),
    topicMessageId: 4321,
    reply: "Олено, перезапусти вікно 💛",
    humanReplyText: "Ірина: зараз підключусь",
    ...over,
});

describe("weekly report samples carry no message texts", () => {
    it("one sample line: Kyiv date, outcome, draft id and a t.me/c link to the copilot card", () => {
        const line = sampleLine(row(), new Map([["t1", SUPPORT_CHAT]]), link);
        expect(line).toBe("  2026-12-19 23:10 Kyiv | SUPERSEDED | draft cmj8x2k4h0000abcdefghijkl | https://t.me/c/1234567890/4321");
    });

    it("no topic message (card never posted) — said so, no link", () => {
        expect(sampleLine(row({ topicMessageId: null }), new Map([["t1", SUPPORT_CHAT]]), link)).toBe(
            "  2026-12-19 23:10 Kyiv | SUPERSEDED | draft cmj8x2k4h0000abcdefghijkl | no card in the topic",
        );
    });

    it("a block per category never contains the draft or the human reply", () => {
        const rows = [row(), row({ id: "d2", outcome: "HELD", createdAt: new Date("2026-12-20T07:00:00Z") })];
        const lines: string[] = sampleBlock("Samples", [["printer", rows]], () => true, new Map([["t1", SUPPORT_CHAT]]), link);
        const text = lines.join("\n");
        expect(lines[0]).toBe("");
        expect(lines[1]).toBe("Samples");
        expect(lines[2]).toBe("[printer] (2 total, last 2)");
        expect(text).toContain("2026-12-20 09:00 Kyiv | HELD | draft d2 | https://t.me/c/1234567890/4321");
        expect(text).not.toContain("перезапусти");
        expect(text).not.toContain("Ірина");
        expect(text).not.toMatch(/AI:|Human:/);
    });

    it("nothing matching — no block at all", () => {
        expect(sampleBlock("Samples", [["printer", [row()]]], () => false, new Map(), link)).toEqual([]);
    });
});

describe("person_name samples (false-flag review)", () => {
    it("links only, no text: sampleBlock picks drafts flagged person_name", () => {
        const rows = [row({ flags: ["person_name"] }), row({ id: "d2", flags: ["money"] }), row({ id: "d3", flags: [] })];
        const lines: string[] = sampleBlock("person_name samples", [["printer", rows]], (r: { flags?: string[] }) => r.flags?.includes("person_name"), new Map([["t1", SUPPORT_CHAT]]), link);
        expect(lines).toEqual(["", "person_name samples", "[printer] (1 total, last 1)", "  2026-12-19 23:10 Kyiv | SUPERSEDED | draft cmj8x2k4h0000abcdefghijkl | https://t.me/c/1234567890/4321"]);
    });
});

describe("flag counts per guardrail reason", () => {
    it("counts each reason once per draft, person_name included, most frequent first", () => {
        const rows = [{ flags: ["person_name", "money"] }, { flags: ["person_name"] }, { flags: [] }, { flags: ["link_in_hint"] }];
        expect(flagCountsLine(rows)).toBe("Flags (drafts with each guardrail reason): person_name=2 money=1 link_in_hint=1; flagged drafts 3 of 4");
    });

    it("no flags — said so", () => {
        expect(flagCountsLine([{ flags: [] }])).toBe("Flags (drafts with each guardrail reason): none; flagged drafts 0 of 1");
    });
});
