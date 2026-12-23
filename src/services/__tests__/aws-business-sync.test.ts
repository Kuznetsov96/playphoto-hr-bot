import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../config.js", () => ({
    AWS_BUSINESS_SYNC_INTERVAL_MS: 300_000,
}));

const loggerMock = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
vi.mock("../../core/logger.js", () => ({ default: loggerMock }));
vi.mock("../../core/log-events.js", () => ({ logBusinessEvent: vi.fn(), logSecurityEvent: vi.fn() }));

const awsBusinessClientMock = {
    snapshot: vi.fn(),
    reportTelegramLinks: vi.fn(),
};
vi.mock("../aws-business-client.js", () => ({ awsBusinessClient: awsBusinessClientMock }));

/**
 * A transaction object generous enough for both `syncEmployeesAndLocations`
 * and `syncShifts` to run against without special-casing per test: no
 * existing locations/staff/shifts, so every snapshot row is a plain create.
 */
function transactionStub() {
    return {
        location: {
            findFirst: vi.fn().mockResolvedValue(null),
            update: vi.fn(),
            create: vi.fn().mockResolvedValue({ id: "location-1" }),
            findMany: vi.fn().mockResolvedValue([]),
            updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
        locationOpeningHours: {
            findMany: vi.fn().mockResolvedValue([]),
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
            createMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
        user: {
            findUnique: vi.fn().mockResolvedValue(null),
            upsert: vi.fn().mockResolvedValue({ id: "user-1" }),
        },
        staffProfile: {
            findUnique: vi.fn().mockResolvedValue(null),
            create: vi.fn().mockResolvedValue({ id: "staff-1" }),
            update: vi.fn(),
            updateMany: vi.fn().mockResolvedValue({ count: 0 }),
            findMany: vi.fn().mockResolvedValue([]),
        },
        workShift: {
            findMany: vi.fn().mockResolvedValue([]),
            create: vi.fn().mockResolvedValue({ id: "shift-1" }),
            update: vi.fn(),
            deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
    };
}

const blocklistMock = vi.hoisted(() => ({ replaceAll: vi.fn() }));
vi.mock("../telegram-blocklist.js", () => ({ telegramBlocklist: blocklistMock }));

const prismaMock = {
    staffProfile: {
        count: vi.fn().mockResolvedValue(0),
        findMany: vi.fn().mockResolvedValue([]),
    },
    user: {
        findMany: vi.fn().mockResolvedValue([]),
    },
    systemState: {
        upsert: vi.fn().mockResolvedValue(undefined),
        findUnique: vi.fn().mockResolvedValue(null),
    },
    $transaction: vi.fn((callback: (tx: ReturnType<typeof transactionStub>) => unknown) =>
        callback(transactionStub())),
};
vi.mock("../../db/core.js", () => ({ default: prismaMock }));

/** Minimal complete snapshot: no locations/shifts needed once the min guards are mocked to 0. */
function snapshot(employees: Array<{ telegramId: string }>) {
    return {
        schemaVersion: 1 as const,
        generatedAt: "2026-08-10T12:00:00.000Z",
        completeEmployeeSnapshot: true as const,
        completeLocationSnapshot: true as const,
        scheduleWindow: { from: "2026-08-01", to: "2026-08-31" },
        locations: [{
            publicId: "22222222-2222-4222-8222-222222222200",
            canonicalCode: "location-0",
            name: "Location 0",
            city: "Kyiv",
            isActive: true,
            openingHours: [],
        }],
        employees: employees.map((employee, index) => ({
            publicId: `11111111-1111-4111-8111-11111111111${index}`,
            telegramId: employee.telegramId,
            fullName: "Test Employee",
            firstName: "Test",
            lastName: "Employee",
            patronymic: null,
            phone: null,
            telegramUsername: null,
            birthDate: null,
            hiredAt: null,
            status: "ACTIVE" as const,
            assignments: [],
        })),
        shifts: [],
    };
}

describe("AwsBusinessSyncService — reportTelegramLinks", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        prismaMock.staffProfile.count.mockResolvedValue(0);
        prismaMock.staffProfile.findMany.mockResolvedValue([]);
        prismaMock.user.findMany.mockResolvedValue([]);
        prismaMock.systemState.upsert.mockResolvedValue(undefined);
        prismaMock.$transaction.mockImplementation((callback: (tx: ReturnType<typeof transactionStub>) => unknown) =>
            callback(transactionStub()));
        awsBusinessClientMock.reportTelegramLinks.mockResolvedValue({ updated: 0 });
    });

    it("does not fail the sync when reporting telegram links fails", async () => {
        awsBusinessClientMock.snapshot.mockResolvedValue(snapshot([{ telegramId: "486213975" }]));
        prismaMock.user.findMany.mockResolvedValue([
            { telegramId: 486213975n, username: null, botBlockedAt: null },
        ]);
        awsBusinessClientMock.reportTelegramLinks.mockRejectedValue(new Error("backend unavailable"));
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        const result = await new AwsBusinessSyncService().syncAll();

        expect(result.employees).toBe(1);
        expect(loggerMock.warn).toHaveBeenCalledWith(
            expect.objectContaining({ err: expect.any(Error) }),
            "could not report telegram links",
        );
    });

    it("derives found from the User table lookup and omits username when absent", async () => {
        awsBusinessClientMock.snapshot.mockResolvedValue(snapshot([
            { telegramId: "486213975" },
            { telegramId: "486213976" },
            { telegramId: "486213977" },
        ]));
        prismaMock.user.findMany.mockResolvedValue([
            { telegramId: 486213975n, username: "ivan_petrov", botBlockedAt: null },
            { telegramId: 486213977n, username: null, botBlockedAt: null },
        ]);
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        // 486213976 has no User row at all — "not checked yet", not "unreachable" — so it must
        // be left out of the payload entirely rather than sent with any found value.
        expect(awsBusinessClientMock.reportTelegramLinks).toHaveBeenCalledWith([
            { telegramId: "486213975", found: true, username: "ivan_petrov", supportTopicUrl: null },
            { telegramId: "486213977", found: true, supportTopicUrl: null },
        ]);
    });

    it("sends the support topic link for a user with a thread and explicit null without one", async () => {
        awsBusinessClientMock.snapshot.mockResolvedValue(snapshot([
            { telegramId: "486213975" },
            { telegramId: "486213976" },
            { telegramId: "486213977" },
        ]));
        prismaMock.user.findMany.mockResolvedValue([
            { telegramId: 486213975n, username: null, botBlockedAt: null, supportThread: { chatId: -1001234567890n, topicId: 42 } },
            { telegramId: 486213976n, username: null, botBlockedAt: null, supportThread: null },
            // Чат без префікса -100 — як його будує topicLink.
            { telegramId: 486213977n, username: null, botBlockedAt: null, supportThread: { chatId: -555n, topicId: 7 } },
        ]);
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        expect(awsBusinessClientMock.reportTelegramLinks).toHaveBeenCalledWith([
            { telegramId: "486213975", found: true, supportTopicUrl: "https://t.me/c/1234567890/42" },
            { telegramId: "486213976", found: true, supportTopicUrl: null },
            { telegramId: "486213977", found: true, supportTopicUrl: "https://t.me/c/555/7" },
        ]);
    });

    it("retries a chunk without supportTopicUrl on HTTP 400, warning once", async () => {
        awsBusinessClientMock.snapshot.mockResolvedValue(snapshot([{ telegramId: "486213975" }]));
        prismaMock.user.findMany.mockResolvedValue([
            { telegramId: 486213975n, username: "ivan_petrov", botBlockedAt: null, supportThread: { chatId: -1001n, topicId: 2 } },
        ]);
        awsBusinessClientMock.reportTelegramLinks
            .mockRejectedValueOnce(Object.assign(new Error("bad request"), { status: 400 }))
            .mockResolvedValueOnce({ updated: 1 });
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        expect(awsBusinessClientMock.reportTelegramLinks).toHaveBeenCalledTimes(2);
        expect(awsBusinessClientMock.reportTelegramLinks).toHaveBeenNthCalledWith(2, [
            { telegramId: "486213975", found: true, username: "ivan_petrov" },
        ]);
        expect(loggerMock.warn).toHaveBeenCalledWith("telegram-links: webapp rejected supportTopicUrl, sent without it");
    });

    it("does not retry on a non-400 error", async () => {
        awsBusinessClientMock.snapshot.mockResolvedValue(snapshot([{ telegramId: "486213975" }]));
        prismaMock.user.findMany.mockResolvedValue([
            { telegramId: 486213975n, username: null, botBlockedAt: null, supportThread: null },
        ]);
        awsBusinessClientMock.reportTelegramLinks.mockRejectedValue(Object.assign(new Error("boom"), { status: 500 }));
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        expect(awsBusinessClientMock.reportTelegramLinks).toHaveBeenCalledTimes(1);
    });

    it("chunks at 500 entries and the chunks reproduce the input exactly", async () => {
        const employees = Array.from({ length: 501 }, (_, index) => ({
            telegramId: String(100000000 + index),
        }));
        awsBusinessClientMock.snapshot.mockResolvedValue(snapshot(employees));
        prismaMock.user.findMany.mockResolvedValue(
            employees.map((employee) => ({
                telegramId: BigInt(employee.telegramId),
                username: null,
                botBlockedAt: null,
            })),
        );
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        expect(awsBusinessClientMock.reportTelegramLinks).toHaveBeenCalledTimes(2);
        const firstChunk = awsBusinessClientMock.reportTelegramLinks.mock.calls.at(0)?.[0];
        const secondChunk = awsBusinessClientMock.reportTelegramLinks.mock.calls.at(1)?.[0];
        expect(firstChunk).toHaveLength(500);
        expect(secondChunk).toHaveLength(1);
        expect([...(firstChunk ?? []), ...(secondChunk ?? [])]).toEqual(
            employees.map((employee) => ({ telegramId: employee.telegramId, found: true, supportTopicUrl: null })),
        );
    });

    it("issues no HTTP request when no employee has a User row to report", async () => {
        // The snapshot itself carries staff — an empty one is data loss and the
        // shrink guard rejects it before this code runs. What empties the payload
        // is every employee being unknown to the User table.
        awsBusinessClientMock.snapshot.mockResolvedValue(snapshot([{ telegramId: "486213975" }]));
        prismaMock.user.findMany.mockResolvedValue([]);
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        expect(awsBusinessClientMock.reportTelegramLinks).not.toHaveBeenCalled();
    });
});

describe("AwsBusinessSyncService — locations missing from the snapshot", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        prismaMock.staffProfile.count.mockResolvedValue(0);
        prismaMock.staffProfile.findMany.mockResolvedValue([]);
        prismaMock.user.findMany.mockResolvedValue([]);
        prismaMock.systemState.upsert.mockResolvedValue(undefined);
    });

    it("hides every location the complete snapshot no longer carries", async () => {
        // The web app sends only ACTIVE locations, so a closed venue simply stops
        // arriving. Without this it stayed in the questionnaire forever: three closed
        // Zaporizhzhia Volklands were still offered to candidates in September 2026.
        const transaction = transactionStub();
        prismaMock.$transaction.mockImplementation((callback: (tx: ReturnType<typeof transactionStub>) => unknown) =>
            callback(transaction));
        awsBusinessClientMock.snapshot.mockResolvedValue(snapshot([{ telegramId: "486213975" }]));
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        expect(transaction.location.updateMany).toHaveBeenCalledWith({
            where: {
                awsPublicId: { not: null, notIn: ["22222222-2222-4222-8222-222222222200"] },
                NOT: { isHidden: true, isHiddenFromCandidates: true },
            },
            data: { isHidden: true, isHiddenFromCandidates: true },
        });
        // Строки, которых вебапп не знает вовсе, прячутся только от кандидаток:
        // закрытыми их назвать нельзя, логистика и справочники их видят.
        expect(transaction.location.updateMany).toHaveBeenCalledWith({
            where: { awsPublicId: null, isHiddenFromCandidates: false },
            data: { isHiddenFromCandidates: true },
        });
    });
});

describe("AwsBusinessSyncService — hiring deficit from the web app", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        prismaMock.staffProfile.count.mockResolvedValue(0);
        prismaMock.staffProfile.findMany.mockResolvedValue([]);
        prismaMock.user.findMany.mockResolvedValue([]);
        prismaMock.systemState.upsert.mockResolvedValue(undefined);
    });

    async function syncWith(location: Record<string, unknown>) {
        const transaction = transactionStub();
        prismaMock.$transaction.mockImplementation((callback: (tx: ReturnType<typeof transactionStub>) => unknown) =>
            callback(transaction));
        const base = snapshot([{ telegramId: "486213975" }]);
        awsBusinessClientMock.snapshot.mockResolvedValue({ ...base, locations: [{ ...base.locations[0], ...location }] });
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");
        await new AwsBusinessSyncService().syncAll();
        return transaction;
    }

    it("writes the web app's deficit into neededCount — one truth for the questionnaire", async () => {
        const transaction = await syncWith({ hiringDeficit: 2 });

        expect(transaction.location.create).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ neededCount: 2 }),
        }));
    });

    it("leaves neededCount alone when an older backend omits the field", async () => {
        const transaction = await syncWith({});

        const data = transaction.location.create.mock.calls[0]?.[0]?.data;
        expect(data).not.toHaveProperty("neededCount");
    });
});

describe("AwsBusinessSyncService — parcels of a photographer leaving the team", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        prismaMock.staffProfile.count.mockResolvedValue(0);
        prismaMock.staffProfile.findMany.mockResolvedValue([]);
        prismaMock.user.findMany.mockResolvedValue([]);
        prismaMock.systemState.upsert.mockResolvedValue(undefined);
    });

    function stubWithParcels() {
        return { ...transactionStub(), parcel: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) } };
    }

    // 01.10.2026: 10 посилок лишились за звільненими, і фото не могла завантажити
    // жодна інша фотографиня.
    it("releases her parcels at the moment the web app deactivates her", async () => {
        const transaction = stubWithParcels();
        transaction.staffProfile.findUnique.mockResolvedValue({ id: "staff-9", deactivatedAt: null, isActive: true });
        prismaMock.$transaction.mockImplementation(((callback: (tx: unknown) => unknown) => callback(transaction)) as never);
        const base = snapshot([{ telegramId: "486213975" }]);
        awsBusinessClientMock.snapshot.mockResolvedValue({
            ...base,
            employees: base.employees.map((employee) => ({ ...employee, status: "INACTIVE" })),
        });
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        expect(transaction.parcel.updateMany).toHaveBeenCalledWith({
            where: { responsibleStaffId: { in: ["staff-9"] }, status: "DELIVERED" },
            data: { responsibleStaffId: null, acceptedAt: null },
        });
        expect(transaction.parcel.updateMany).toHaveBeenCalledWith({
            where: { responsibleStaffId: { in: ["staff-9"] }, status: "PICKUP_IN_PROGRESS" },
            data: { responsibleStaffId: null, acceptedAt: null, status: "ARRIVED" },
        });
    });

    it("leaves parcels of someone deactivated long ago untouched", async () => {
        const transaction = stubWithParcels();
        transaction.staffProfile.findUnique.mockResolvedValue({
            id: "staff-9", deactivatedAt: new Date("2026-08-01T00:00:00Z"), isActive: false,
        });
        prismaMock.$transaction.mockImplementation(((callback: (tx: unknown) => unknown) => callback(transaction)) as never);
        const base = snapshot([{ telegramId: "486213975" }]);
        awsBusinessClientMock.snapshot.mockResolvedValue({
            ...base,
            employees: base.employees.map((employee) => ({ ...employee, status: "INACTIVE" })),
        });
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        expect(transaction.parcel.updateMany).not.toHaveBeenCalled();
    });

    it("releases parcels of someone who dropped out of the snapshot", async () => {
        const transaction = stubWithParcels();
        // Перший виклик — пошук тих, кого знімок більше не містить; далі синк змін.
        transaction.staffProfile.findMany.mockResolvedValueOnce([{ id: "staff-gone" }]);
        prismaMock.$transaction.mockImplementation(((callback: (tx: unknown) => unknown) => callback(transaction)) as never);
        awsBusinessClientMock.snapshot.mockResolvedValue(snapshot([{ telegramId: "486213975" }]));
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        expect(transaction.parcel.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { responsibleStaffId: { in: ["staff-gone"] }, status: "DELIVERED" },
        }));
    });
});

describe("AwsBusinessSyncService — legacy bot block", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        prismaMock.staffProfile.count.mockResolvedValue(0);
        prismaMock.staffProfile.findMany.mockResolvedValue([]);
        prismaMock.user.findMany.mockResolvedValue([]);
        prismaMock.systemState.upsert.mockResolvedValue(undefined);
    });

    // Блокування тепер живе в BlockedTelegramId; синк співробітників User.isBlocked не чіпає.
    it("does not touch the legacy isBlocked flag for an active employee", async () => {
        const transaction = transactionStub();
        prismaMock.$transaction.mockImplementation(((callback: (tx: unknown) => unknown) => callback(transaction)) as never);
        awsBusinessClientMock.snapshot.mockResolvedValue(snapshot([{ telegramId: "486213975" }]));
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        const call = transaction.user.upsert.mock.calls[0]![0] as { update: Record<string, unknown> };
        expect(call.update).toEqual(expect.objectContaining({ role: "STAFF" }));
        expect(call.update).not.toHaveProperty("isBlocked");
    });
});

const syncUserAccess = vi.fn();
vi.mock("../access-service.js", () => ({ accessService: { syncUserAccess: (...a: unknown[]) => syncUserAccess(...a) } }));

describe("AwsBusinessSyncService — employee dropped from the snapshot", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        prismaMock.staffProfile.count.mockResolvedValue(0);
        prismaMock.staffProfile.findMany.mockResolvedValue([]);
        prismaMock.user.findMany.mockResolvedValue([]);
        prismaMock.systemState.upsert.mockResolvedValue(undefined);
    });

    // Вебапп ставить рядок на відкликання доступу лише при деактивації. Видалена
    // або з новим Telegram людина просто зникала зі знімка й лишалась у чатах.
    it("removes her from the team chats after the sync commits", async () => {
        const transaction = { ...transactionStub(), parcel: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) } };
        transaction.staffProfile.findMany.mockResolvedValueOnce([{ id: "staff-gone", user: { telegramId: 555n } }]);
        prismaMock.$transaction.mockImplementation(((callback: (tx: unknown) => unknown) => callback(transaction)) as never);
        awsBusinessClientMock.snapshot.mockResolvedValue(snapshot([{ telegramId: "486213975" }]));
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        expect(syncUserAccess).toHaveBeenCalledWith(555n, "Absent from the web app employee snapshot");
    });
});

const applyStaffCommands = vi.fn();
vi.mock("../../utils/command-manager.js", () => ({ applyStaffCommands: (...a: unknown[]) => applyStaffCommands(...a) }));

/**
 * 04.12.2026: після найму в меню чату лишалось «⏳ Статус анкети» — список
 * команд ставив тільки /start. Синк ставить його, коли змінюється статус.
 */
describe("AwsBusinessSyncService — command menu follows employee status", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        prismaMock.staffProfile.count.mockResolvedValue(0);
        prismaMock.staffProfile.findMany.mockResolvedValue([]);
        prismaMock.user.findMany.mockResolvedValue([]);
        prismaMock.systemState.upsert.mockResolvedValue(undefined);
    });

    async function syncWith(current: { isActive: boolean } | null, status: "ACTIVE" | "INACTIVE", gone: unknown[] = []) {
        const transaction = { ...transactionStub(), parcel: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) } };
        transaction.staffProfile.findUnique.mockResolvedValue(
            current ? { id: "staff-1", deactivatedAt: null, ...current } : null,
        );
        transaction.staffProfile.findMany.mockResolvedValueOnce(gone);
        prismaMock.$transaction.mockImplementation(((callback: (tx: unknown) => unknown) => callback(transaction)) as never);
        const base = snapshot([{ telegramId: "486213975" }]);
        awsBusinessClientMock.snapshot.mockResolvedValue({
            ...base,
            employees: base.employees.map((employee) => ({ ...employee, status })),
        });
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");
        await new AwsBusinessSyncService().syncAll();
    }

    it("ставить кабінет новій співробітниці", async () => {
        await syncWith(null, "ACTIVE");
        expect(applyStaffCommands).toHaveBeenCalledWith(486213975n, true);
    });

    it("ставить кабінет, коли вебапп знову вмикає співробітницю", async () => {
        await syncWith({ isActive: false }, "ACTIVE");
        expect(applyStaffCommands).toHaveBeenCalledWith(486213975n, true);
    });

    it("не чіпає меню, коли статус не змінився", async () => {
        await syncWith({ isActive: true }, "ACTIVE");
        expect(applyStaffCommands).not.toHaveBeenCalled();
    });

    it("прибирає кабінет звільненій", async () => {
        await syncWith({ isActive: true }, "INACTIVE");
        expect(applyStaffCommands).toHaveBeenCalledWith(486213975n, false);
    });

    it("прибирає кабінет тій, що випала зі знімка", async () => {
        await syncWith({ isActive: true }, "ACTIVE", [{ id: "staff-gone", user: { telegramId: 555n } }]);
        expect(applyStaffCommands).toHaveBeenCalledWith(555n, false);
        expect(applyStaffCommands).not.toHaveBeenCalledWith(486213975n, expect.anything());
    });
});

/**
 * Оплата точки для блоку «Твоя робота» (рішення власника 01.10.2026):
 * відсутнє поле — старий бекенд, не чіпаємо; null — обнуляємо колонку.
 */
describe("AwsBusinessSyncService — location pay", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        prismaMock.staffProfile.count.mockResolvedValue(0);
        prismaMock.staffProfile.findMany.mockResolvedValue([]);
        prismaMock.user.findMany.mockResolvedValue([]);
        prismaMock.systemState.upsert.mockResolvedValue(undefined);
    });

    async function syncWithLocation(extra: Record<string, unknown>) {
        const transaction = { ...transactionStub(), parcel: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) } };
        prismaMock.$transaction.mockImplementation(((callback: (tx: unknown) => unknown) => callback(transaction)) as never);
        const base = snapshot([{ telegramId: "486213975" }]);
        awsBusinessClientMock.snapshot.mockResolvedValue({
            ...base,
            locations: base.locations.map((location) => ({ ...location, ...extra })),
        });
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");
        await new AwsBusinessSyncService().syncAll();
        return transaction.location.create.mock.calls[0]![0].data as Record<string, unknown>;
    }

    it("stores the pay terms the webapp sent", async () => {
        const pay = {
            weekdayPercent: 25, weekendPercent: 30, weekdayPairPercent: 18,
            weekendPairPercent: 20, weekdayGuarantee: 500, weekendGuarantee: 1000,
        };

        expect((await syncWithLocation({ pay, address: "Київ" }))).toMatchObject({ pay, address: "Київ" });
    });

    it("clears the column when the webapp says there are no terms", async () => {
        const { Prisma } = await import("@prisma/client");

        expect((await syncWithLocation({ pay: null })).pay).toBe(Prisma.DbNull);
    });

    it("leaves pay and address alone when an older backend omits them", async () => {
        const data = await syncWithLocation({});

        expect(data).not.toHaveProperty("pay");
        expect(data).not.toHaveProperty("address");
    });

    it("writes cityUk from the snapshot, null included", async () => {
        expect((await syncWithLocation({ cityUk: "Дніпро" }))).toMatchObject({ cityUk: "Дніпро" });
        expect((await syncWithLocation({ cityUk: null }))).toHaveProperty("cityUk", null);
    });

    it("does not touch cityUk when an older webapp omits it", async () => {
        expect(await syncWithLocation({})).not.toHaveProperty("cityUk");
    });

    it("writes the map link from the webapp card into googleMapsLink, null included", async () => {
        const url = "https://maps.app.goo.gl/KoKPu6ZDqgEfdshX8";

        expect(await syncWithLocation({ mapsUrl: url })).toHaveProperty("googleMapsLink", url);
        expect(await syncWithLocation({ mapsUrl: null })).toHaveProperty("googleMapsLink", null);
    });

    it("does not touch googleMapsLink when an older webapp omits it", async () => {
        expect(await syncWithLocation({})).not.toHaveProperty("googleMapsLink");
    });
});

describe("AwsBusinessSyncService — конфлікт серіалізації", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        prismaMock.staffProfile.count.mockResolvedValue(0);
        prismaMock.staffProfile.findMany.mockResolvedValue([]);
        prismaMock.user.findMany.mockResolvedValue([]);
        prismaMock.systemState.upsert.mockResolvedValue(undefined);
    });

    it("повторює транзакцію, не падає прохід і не задвоює тих, кому знімаємо доступ", async () => {
        // Конфлікт із ранковим дайджестом о 08:00: перша спроба встигла зібрати випалих.
        const transaction = {
            ...transactionStub(),
            parcel: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
        };
        transaction.staffProfile.findMany.mockResolvedValue([
            { id: "gone", user: { telegramId: 555n } },
        ]);
        transaction.staffProfile.updateMany
            .mockRejectedValueOnce(Object.assign(new Error("conflict"), { code: "P2034" }))
            .mockResolvedValue({ count: 1 });
        prismaMock.$transaction.mockImplementation((callback: (tx: ReturnType<typeof transactionStub>) => unknown) =>
            callback(transaction));
        awsBusinessClientMock.snapshot.mockResolvedValue(snapshot([{ telegramId: "486213975" }]));
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await expect(new AwsBusinessSyncService().syncAll()).resolves.toBeDefined();

        expect(syncUserAccess).toHaveBeenCalledTimes(1);
        expect(syncUserAccess.mock.calls[0]?.[0]).toBe(555n);
    });
});

describe("AwsBusinessSyncService — blockedTelegramIds", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        prismaMock.staffProfile.count.mockResolvedValue(0);
        prismaMock.staffProfile.findMany.mockResolvedValue([]);
        prismaMock.user.findMany.mockResolvedValue([]);
        prismaMock.systemState.upsert.mockResolvedValue(undefined);
        prismaMock.$transaction.mockImplementation((callback: (tx: ReturnType<typeof transactionStub>) => unknown) =>
            callback(transactionStub()));
        awsBusinessClientMock.reportTelegramLinks.mockResolvedValue({ updated: 0 });
        blocklistMock.replaceAll.mockImplementation(async (ids: bigint[]) => ({ before: 0, after: ids.length }));
    });

    async function run(blockedTelegramIds?: string[]) {
        awsBusinessClientMock.snapshot.mockResolvedValue({
            ...snapshot([{ telegramId: "486213975" }]),
            ...(blockedTelegramIds === undefined ? {} : { blockedTelegramIds }),
        });
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");
        return new AwsBusinessSyncService().syncAll();
    }

    it("replaces the list with bigint ids and reports the count", async () => {
        const result = await run(["838713502", "8523647505"]);

        expect(blocklistMock.replaceAll).toHaveBeenCalledWith([838713502n, 8523647505n]);
        expect(result.blockedTelegramIds).toBe(2);
    });

    it("keeps precision for ids above 2^53", async () => {
        await run(["9007199254740993"]);

        expect(blocklistMock.replaceAll).toHaveBeenCalledWith([9007199254740993n]);
    });

    it("does not touch the list when the snapshot has no field", async () => {
        const result = await run();

        expect(blocklistMock.replaceAll).not.toHaveBeenCalled();
        expect(result).not.toHaveProperty("blockedTelegramIds");
    });

    it("clears the list for an empty array", async () => {
        const result = await run([]);

        expect(blocklistMock.replaceAll).toHaveBeenCalledWith([]);
        expect(result.blockedTelegramIds).toBe(0);
    });

    it("finishes the sync and logs when replaceAll throws", async () => {
        blocklistMock.replaceAll.mockRejectedValue(new Error("db down"));

        const result = await run(["838713502"]);

        expect(result.generatedAt).toBe("2026-08-10T12:00:00.000Z");
        expect(result).not.toHaveProperty("blockedTelegramIds");
        expect(prismaMock.systemState.upsert).toHaveBeenCalled();
        expect(loggerMock.error).toHaveBeenCalledWith(
            expect.objectContaining({ err: expect.any(Error) }),
            expect.any(String),
        );
    });
});

// 23.12.2026: прохід кожні п'ять хвилин переписував усе вікно — 15,7 млн UPDATE
// `WorkShift` за 82 дні на 4,8 тис. рядків. Тепер пишеться лише те, що змінилося.
describe("AwsBusinessSyncService — пише лише змінене", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        prismaMock.staffProfile.count.mockResolvedValue(0);
        prismaMock.staffProfile.findMany.mockResolvedValue([]);
        prismaMock.user.findMany.mockResolvedValue([]);
        prismaMock.systemState.upsert.mockResolvedValue(undefined);
    });

    const SHIFT_ID = "33333333-3333-4333-8333-333333333300";
    const LOCATION = {
        publicId: "22222222-2222-4222-8222-222222222200",
        canonicalCode: "location-0",
        name: "Location 0",
        city: "Kyiv",
        isActive: true,
        openingHours: [{ dayOfWeek: 1, opens: "10:00", closes: "21:00" }, { dayOfWeek: 2, opens: "10:00", closes: "21:00" }],
    };

    function withShift(startsAt: string) {
        const base = snapshot([{ telegramId: "486213975" }]);
        return {
            ...base,
            locations: [LOCATION],
            shifts: [{
                publicId: SHIFT_ID,
                employeePublicId: base.employees[0]!.publicId,
                employeeTelegramId: "486213975",
                locationPublicId: LOCATION.publicId,
                locationCode: "location-0",
                localDate: "2026-08-10",
                startsAt,
                endsAt: "2026-08-10T18:00:00.000Z",
            }],
        };
    }

    function knownWorld() {
        const transaction = { ...transactionStub(), parcel: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) } };
        transaction.location.findFirst.mockResolvedValue({ id: "location-1", address: null });
        transaction.location.update.mockResolvedValue({ id: "location-1" });
        transaction.location.findMany.mockResolvedValue([{ id: "location-1", canonicalCode: "location-0" }]);
        // Порядок навмисно інший, ніж у знімку: набір той самий.
        transaction.locationOpeningHours.findMany.mockResolvedValue([
            { dayOfWeek: 2, opens: "10:00", closes: "21:00" },
            { dayOfWeek: 1, opens: "10:00", closes: "21:00" },
        ]);
        transaction.user.findUnique.mockResolvedValue({
            id: "user-1", username: null, firstName: "Test", lastName: "Employee", role: "STAFF",
        });
        transaction.staffProfile.findUnique.mockResolvedValue({
            id: "staff-1", awsEmployeePublicId: "11111111-1111-4111-8111-111111111110", fullName: "Test Employee",
            surnameNameDot: "Employee T.", phone: null, birthDate: null, isActive: true, locationId: null,
            deactivatedAt: null, deactivatedBy: null, deactivatedSource: null, deactivatedReason: null,
        });
        transaction.staffProfile.findMany.mockImplementation(((args: { where?: { isActive?: boolean } }) =>
            Promise.resolve(args?.where?.isActive ? [] : [{ id: "staff-1", user: { telegramId: 486213975n } }])) as never);
        transaction.workShift.findMany.mockResolvedValue([{
            id: "shift-1",
            awsScheduledShiftPublicId: SHIFT_ID,
            staffId: "staff-1",
            locationId: "location-1",
            date: new Date("2026-08-10T00:00:00.000Z"),
            startTime: new Date("2026-08-10T08:00:00.000Z"),
            endTime: new Date("2026-08-10T18:00:00.000Z"),
            staff: { id: "staff-1", user: { telegramId: 486213975n } },
            location: { id: "location-1", canonicalCode: "location-0" },
        }]);
        prismaMock.$transaction.mockImplementation(((callback: (tx: unknown) => unknown) => callback(transaction)) as never);
        return transaction;
    }

    it("повторний прохід із тим самим знімком нічого не переписує", async () => {
        const transaction = knownWorld();
        awsBusinessClientMock.snapshot.mockResolvedValue(withShift("2026-08-10T08:00:00.000Z"));
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        expect(transaction.workShift.update).not.toHaveBeenCalled();
        expect(transaction.workShift.create).not.toHaveBeenCalled();
        expect(transaction.workShift.deleteMany).not.toHaveBeenCalled();
        expect(transaction.staffProfile.update).not.toHaveBeenCalled();
        expect(transaction.user.upsert).not.toHaveBeenCalled();
        expect(transaction.locationOpeningHours.deleteMany).not.toHaveBeenCalled();
        expect(transaction.locationOpeningHours.createMany).not.toHaveBeenCalled();
    });

    it("переписує зміну, якій зсунули початок", async () => {
        const transaction = knownWorld();
        awsBusinessClientMock.snapshot.mockResolvedValue(withShift("2026-08-10T09:00:00.000Z"));
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        expect(transaction.workShift.update).toHaveBeenCalledTimes(1);
        expect(transaction.workShift.update).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: "shift-1" },
            data: expect.objectContaining({ startTime: new Date("2026-08-10T09:00:00.000Z") }),
        }));
    });

    it("оновлює профіль і користувача, коли у вебаппі змінились телефон і нік", async () => {
        const transaction = knownWorld();
        const base = withShift("2026-08-10T08:00:00.000Z");
        awsBusinessClientMock.snapshot.mockResolvedValue({
            ...base,
            employees: base.employees.map((employee) => ({ ...employee, phone: "+380501112233", telegramUsername: "new_nick" })),
        });
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        expect(transaction.staffProfile.update).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ phone: "+380501112233" }),
        }));
        expect(transaction.user.upsert).toHaveBeenCalledWith(expect.objectContaining({
            update: expect.objectContaining({ username: "new_nick" }),
        }));
    });

    it("переписує тиждень, коли змінилась година закриття", async () => {
        const transaction = knownWorld();
        const base = withShift("2026-08-10T08:00:00.000Z");
        awsBusinessClientMock.snapshot.mockResolvedValue({
            ...base,
            locations: [{ ...LOCATION, openingHours: [{ dayOfWeek: 1, opens: "10:00", closes: "22:00" }, LOCATION.openingHours[1]!] }],
        });
        const { AwsBusinessSyncService } = await import("../aws-business-sync.js");

        await new AwsBusinessSyncService().syncAll();

        expect(transaction.locationOpeningHours.deleteMany).toHaveBeenCalledWith({ where: { locationId: "location-1" } });
        expect(transaction.locationOpeningHours.createMany).toHaveBeenCalledTimes(1);
    });
});
