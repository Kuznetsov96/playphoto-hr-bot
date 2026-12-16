import { describe, expect, it, vi } from "vitest";

vi.mock("../../../core/logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../db/core.js", () => ({ default: {} }));

import { purgeSupportAiTexts } from "../retention.js";

describe("purgeSupportAiTexts", () => {
    it("purges everything older than 180 days", async () => {
        const repo = { purgeTextsOlderThan: vi.fn(async () => ({ links: 2, drafts: 1 })) };
        const now = new Date("2026-12-16T00:00:00Z");
        const result = await purgeSupportAiTexts(now, repo);
        expect(repo.purgeTextsOlderThan).toHaveBeenCalledWith(new Date("2026-06-19T00:00:00Z"));
        expect(result).toEqual({ links: 2, drafts: 1 });
    });
});
