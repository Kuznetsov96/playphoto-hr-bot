import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.APP_ENCRYPTION_KEY ??= "test-key-test-key-test-key-test-key-0001";

const parcelFindMany = vi.fn();

vi.mock("../../db/core.js", () => ({
    default: { parcel: { findMany: (...a: unknown[]) => parcelFindMany(...a), update: vi.fn() } },
}));
vi.mock("../../core/bot.js", () => ({ bot: { api: { sendMessage: vi.fn().mockResolvedValue({}) } } }));
vi.mock("../nova-poshta-service.js", () => ({ novaPoshtaService: {} }));
vi.mock("../parcel-canonical-read.js", () => ({ parcelCanonicalReadService: {} }));

const { logisticsService } = await import("../logistics-service.js");
const service = logisticsService as unknown as { remindPhotoUpload(): Promise<void> };

beforeEach(() => {
    parcelFindMany.mockReset().mockResolvedValue([]);
});

// Fly Kids (Рівне), 02.12.2026: «завантаж фото вмісту» о 14:50 по посилці, яку о 12:18
// лише погодились забрати, — доручення не було, коробка лежала в поштоматі.
describe("photo reminder", () => {
    it("goes only to parcels that are already on site, never to ones just taken on", async () => {
        await service.remindPhotoUpload();

        const where = parcelFindMany.mock.calls[0]![0].where;
        expect(where.status).toBe("DELIVERED");
    });

    it("counts the two hours from the pick-up, not from «Так, заберу»", async () => {
        const before = Date.now();
        await service.remindPhotoUpload();

        const where = parcelFindMany.mock.calls[0]![0].where;
        const deliveredBound = where.OR[1].deliveredAt.lt as Date;
        expect(where.OR[0]).toEqual({ deliveredAt: null });
        expect(before - deliveredBound.getTime()).toBeGreaterThanOrEqual(2 * 60 * 60 * 1000 - 1000);
    });
});
