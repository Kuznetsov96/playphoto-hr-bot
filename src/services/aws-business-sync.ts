import { randomUUID } from "node:crypto";
import type { Api } from "grammy";
import { Prisma, Role } from "@prisma/client";
import prisma from "../db/core.js";
import logger from "../core/logger.js";
import { systemStateRepository } from "../repositories/system-state-repository.js";
import { findUnresolvedCities, UNRESOLVED_CITIES_KEY } from "./unresolved-city-watch.js";
import { logBusinessEvent, logSecurityEvent } from "../core/log-events.js";
import { findShiftLocationLabelCollisions } from "../utils/logistics-formatters.js";
import { AWS_BUSINESS_SYNC_INTERVAL_MS } from "../config.js";
import { withSerializableRetry } from "../utils/serializable-retry.js";
import { rowDiffers, sameRowSet } from "../utils/row-diff.js";
import { telegramBlocklist } from "./telegram-blocklist.js";
import { topicLink } from "./support-thread-service.js";
import {
    awsBusinessClient,
    type AwsBusinessSnapshot,
    type LocationPay,
} from "./aws-business-client.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The share of the previous pass a snapshot must keep to be accepted.
 *
 * Set by what the two kinds of change look like from here. Venues close and staff
 * leave a few at a time, which against a base of ~16 and ~180 is a handful of
 * percent per pass. A backend fault — a filter that stopped matching, a half-read
 * table — drops a large fraction at once. 0.7 sits in the gap: ordinary change
 * never approaches it, and the smallest fault worth stopping clears it easily.
 */
const SNAPSHOT_SHRINK_LIMIT = 0.7;

/**
 * Ёмкость локации из вебаппа. До 30.09.2026 `neededCount` правился только
 * руками в админке бота, а владелец задаёт цель штата в карточке локации
 * вебаппа — анкета решала «есть место / очередь» по второй, забытой правде.
 * Старый бэкенд поле не шлёт — тогда счётчик не трогаем.
 */
function hiringNeed(location: { hiringDeficit?: number | undefined }): { neededCount?: number } {
    return location.hiringDeficit === undefined ? {} : { neededCount: location.hiringDeficit };
}

/**
 * Оплата точки для блоку «Твоя робота» (рішення власника 01.10.2026).
 * Відсутнє поле — старий бекенд, збережене не чіпаємо; null — умов не задано
 * (Json-колонка обнуляється через DbNull, а не через null).
 */
function locationPay(location: { pay?: LocationPay | null | undefined }): { pay?: Prisma.InputJsonValue | typeof Prisma.DbNull } {
    if (location.pay === undefined) return {};
    return { pay: location.pay === null ? Prisma.DbNull : location.pay };
}

/** Where each successful pass records its result, and the baseline for the next one. */
const LAST_SYNC_STATE_KEY = "aws-business-sync:last";
// The backend rejects a `links` payload larger than 500 entries outright.
const TELEGRAM_LINKS_CHUNK_SIZE = 500;

const LEGACY_SHEET_BY_LOCATION_CODE: Record<string, string> = {
    "volkland-1-baburka": "Volkland",
    "volkland-2-shevchenkivskyi": "Volkland 2",
    "volkland-3-peremohy": "Volkland 3",
    "fly-kids-kyiv": "FK Київ",
    "kidlandia-kyiv": "Kidlandia",
    "smile-park-darynok": "SP Даринок",
    "smile-park-kyiv-troieshchyna": "SP Київ",
    "karamel-kolomyia": "Карамель К",
    "dragon-park-lviv": "DragonP",
    "drive-city-lviv": "DriveCity",
    "fly-kids-lviv": "FK Львів",
    "leoland-lviv": "Leoland",
    "smile-park-lviv": "SP Львів",
    "fly-kids-rivne": "FK Рівне",
    "karamel-sambir": "Карамель С",
    "smile-park-kharkiv": "SP Харків",
    "dytiache-horyshche-khmelnytskyi": "DH Khmelnytskyi",
    "fantasy-town-cherkasy": "FT Черкаси",
    "karamel-sheptytskyi": "Карамель Ч",
};

interface SyncResult {
    generatedAt: string;
    activeBefore: number;
    activeAfter: number;
    employees: number;
    deactivatedMissingEmployees: number;
    locations: number;
    shiftsBefore: number;
    shiftsAfter: number;
    shiftsCreated: number;
    shiftsUpdated: number;
    shiftsDeleted: number;
    /** Скільки ID у копії списку після заміни; немає, якщо снимок без поля або заміна не вдалась. */
    blockedTelegramIds?: number;
}


/**
 * Посилка, закріплена за фотографинею, недоступна решті: «Ця посилка закріплена
 * за іншою фотографинею». Після звільнення в вебаппі вона лишалась за нею
 * назавжди — фото не могла завантажити жодна інша (10 посилок на 01.10.2026).
 *
 * Звільняємо лише в мить деактивації, а не всі старі: давні посилки звільнених
 * раптом почали б нагадувати теперішній зміні.
 */
async function releaseParcelsOf(transaction: Prisma.TransactionClient, staffIds: string[]) {
    if (staffIds.length === 0) return;
    // Уже забрана з відділення: лишається DELIVERED, будь-хто зі зміни може взяти її на фото.
    await transaction.parcel.updateMany({
        where: { responsibleStaffId: { in: staffIds }, status: "DELIVERED" },
        data: { responsibleStaffId: null, acceptedAt: null },
    });
    // Ще не забрана: повертаємо в чергу точки, як робить передача після кінця зміни.
    await transaction.parcel.updateMany({
        where: { responsibleStaffId: { in: staffIds }, status: "PICKUP_IN_PROGRESS" },
        data: { responsibleStaffId: null, acceptedAt: null, status: "ARRIVED" },
    });
}

export class AwsBusinessSyncService {
    private lastResult: SyncResult | null = null;
    private running: Promise<SyncResult> | null = null;

    async previewTeamSync(requestedBy?: number | bigint) {
        const snapshot = await this.fetchSnapshot();
        const activeBefore = await prisma.staffProfile.count({ where: { isActive: true } });
        const activeTelegramIds = new Set(
            snapshot.employees.filter((employee) => employee.status === "ACTIVE").map((employee) => employee.telegramId),
        );
        const currentActive = await prisma.staffProfile.findMany({
            where: { isActive: true },
            select: { id: true, fullName: true, user: { select: { telegramId: true } } },
        });
        const deactivationCandidates = currentActive
            .filter((staff) => !activeTelegramIds.has(staff.user.telegramId.toString()))
            .map((staff) => ({
                rowNumber: 0,
                fullName: staff.fullName,
                telegramId: staff.user.telegramId.toString(),
                existingUserId: "aws-snapshot",
                existingStaffId: staff.id,
                rawStatus: "Absent from complete AWS employee snapshot",
            }));
        const token = randomUUID();
        const preview = {
            token,
            generatedAt: snapshot.generatedAt,
            activeBefore,
            visibleStaffRows: snapshot.employees.length,
            hiddenStaffRows: 0,
            activeRows: activeTelegramIds.size,
            inactiveRows: snapshot.employees.length - activeTelegramIds.size,
            unknownStatusRows: 0,
            duplicateTelegramIds: [],
            deactivationCandidates,
            requiresConfirmation: deactivationCandidates.length > 0,
        };
        await prisma.systemState.upsert({
            where: { key: `team-sync-preview:${token}` },
            create: { key: `team-sync-preview:${token}`, value: JSON.stringify(preview) },
            update: { value: JSON.stringify(preview) },
        });
        logSecurityEvent({
            event: "security.staff.aws_snapshot_previewed",
            actorType: "admin",
            actorRole: "admin",
            result: "success",
            module: "aws-business-sync",
            operation: "previewTeamSync",
            telegramId: requestedBy,
            safeContext: {
                activeBefore,
                activeAfter: activeTelegramIds.size,
                deactivationCandidates: deactivationCandidates.length,
            },
        });
        return preview;
    }

    async syncTeam(_api?: Api) {
        const result = await this.syncAll();
        return {
            success: true,
            staffAdded: Math.max(0, result.employees - result.activeBefore),
            staffUpdated: result.employees,
            activeBefore: result.activeBefore,
            activeAfter: result.activeAfter,
            inactiveStaffProcessed: result.deactivatedMissingEmployees,
            inactiveStaffRemovedFromChats: 0,
            inactiveStaffRemovalFailures: [],
            unknownStatusRows: 0,
            duplicateTelegramIds: [],
            deactivationCandidates: [],
            teamMapping: {},
        };
    }

    async syncSchedule() {
        const result = await this.syncAll();
        return {
            success: true,
            count: result.shiftsAfter,
            shiftsBefore: result.shiftsBefore,
            shiftsAfter: result.shiftsAfter,
            created: result.shiftsCreated,
            updated: result.shiftsUpdated,
            deleted: result.shiftsDeleted,
            source: "AWS",
        };
    }

    async syncAll(): Promise<SyncResult> {
        if (this.running) return this.running;
        this.running = this.performSync();
        try {
            return await this.running;
        } finally {
            this.running = null;
        }
    }

    startLoop(): NodeJS.Timeout {
        const timer = setInterval(() => {
            void this.syncAll().catch((error: unknown) => {
                logger.error({ err: error }, "AWS business snapshot synchronization failed");
            });
        }, AWS_BUSINESS_SYNC_INTERVAL_MS);
        timer.unref();
        return timer;
    }

    private async performSync(): Promise<SyncResult> {
        const snapshot = await this.fetchSnapshot();
        const { droppedTelegramIds, activatedTelegramIds, deactivatedTelegramIds, ...employeeResult } =
            await this.syncEmployeesAndLocations(snapshot);
        await this.revokeDroppedEmployees(droppedTelegramIds);
        await this.applyStaffCommandsOnStatusChange(activatedTelegramIds, deactivatedTelegramIds);
        await this.reportTelegramLinks(snapshot);
        const shiftResult = await this.syncShifts(snapshot);
        const result: SyncResult = {
            generatedAt: snapshot.generatedAt,
            ...employeeResult,
            ...shiftResult,
        };
        // Збій списку не повинен ламати графік: синк вже зроблено.
        if (snapshot.blockedTelegramIds !== undefined) {
            try {
                const { after } = await telegramBlocklist.replaceAll(snapshot.blockedTelegramIds.map(id => BigInt(id)));
                result.blockedTelegramIds = after;
            } catch (error) {
                logger.error({ err: error }, "failed to apply blockedTelegramIds from the snapshot");
            }
        }
        this.lastResult = result;
        await prisma.systemState.upsert({
            where: { key: LAST_SYNC_STATE_KEY },
            create: { key: LAST_SYNC_STATE_KEY, value: JSON.stringify(result) },
            update: { value: JSON.stringify(result) },
        });
        // Список точек с городом вне справочника для watch-цикла. Сбой записи
        // не должен ронять проход синка.
        try {
            await systemStateRepository.setJson(
                UNRESOLVED_CITIES_KEY,
                findUnresolvedCities(snapshot.locations),
            );
        } catch (error) {
            logger.warn({ err: error }, "failed to record unresolved cities");
        }
        logBusinessEvent({
            event: "bot.aws_business_snapshot.synced",
            actorType: "system",
            actorRole: "system",
            result: "success",
            module: "aws-business-sync",
            operation: "syncAll",
            safeContext: { ...result },
        });
        return result;
    }

    /**
     * Refuses a snapshot that has lost a large share of its rows since the last
     * successful pass.
     *
     * The sync replaces the bot's mirror wholesale rather than applying a diff, so a
     * backend that answers with a partial dataset would silently erase whatever it
     * omitted — and the loss surfaces as a photographer standing at a venue whose
     * shift no longer exists, not as an error anywhere.
     *
     * The comparison is against the previous pass rather than a configured floor.
     * A floor encodes what was true on the day someone last edited it: closing
     * three venues, which is ordinary business, then stops the sync until a human
     * notices and redeploys. Re-baselining on every pass asks the question that
     * actually matters — what changed in the last five minutes — so ordinary
     * change flows through and only a cliff is held back.
     *
     * A cliff, not a single row: each pass is compared to the one before it, so a
     * business that shrinks gradually moves its own baseline down with it.
     */
    private async rejectIfSnapshotShrank(snapshot: AwsBusinessSnapshot): Promise<void> {
        const locations = snapshot.locations.length;
        const employees = snapshot.employees.length;

        // Zero is never a legitimate state for a running business, and with no
        // previous pass to compare against the ratio test alone would admit it.
        if (locations === 0 || employees === 0) {
            this.logSnapshotRejected({ locations, employees, previousLocations: null, previousEmployees: null });
            throw new Error(
                `AWS snapshot is empty: ${locations} locations, ${employees} employees`,
            );
        }

        const previous = await this.readLastSyncCounts();
        // First pass against an empty mirror has no baseline; refusing here would
        // mean the bot could never bootstrap.
        if (previous === null) return;

        const shrankLocations = locations < previous.locations * SNAPSHOT_SHRINK_LIMIT;
        const shrankEmployees = employees < previous.employees * SNAPSHOT_SHRINK_LIMIT;
        if (!shrankLocations && !shrankEmployees) return;

        this.logSnapshotRejected({
            locations,
            employees,
            previousLocations: previous.locations,
            previousEmployees: previous.employees,
        });
        const subject = shrankLocations ? "locations" : "employees";
        const was = shrankLocations ? previous.locations : previous.employees;
        const now = shrankLocations ? locations : employees;
        throw new Error(
            `AWS snapshot lost too many ${subject} since the last pass: ${was} -> ${now}`,
        );
    }

    /** Counts written by the last successful pass, or null when there is none yet. */
    private async readLastSyncCounts(): Promise<{ locations: number; employees: number } | null> {
        const record = await prisma.systemState.findUnique({ where: { key: LAST_SYNC_STATE_KEY } });
        if (!record) return null;
        try {
            const parsed: unknown = JSON.parse(String(record.value));
            if (typeof parsed !== "object" || parsed === null) return null;
            const { locations, employees } = parsed as { locations?: unknown; employees?: unknown };
            // A record written before this field existed, or a truncated one, is
            // treated as "no baseline" rather than as zero — zero would reject
            // every subsequent snapshot and wedge the sync permanently.
            if (typeof locations !== "number" || typeof employees !== "number") return null;
            if (locations <= 0 || employees <= 0) return null;
            return { locations, employees };
        } catch {
            return null;
        }
    }

    private logSnapshotRejected(context: {
        locations: number;
        employees: number;
        previousLocations: number | null;
        previousEmployees: number | null;
    }): void {
        logBusinessEvent({
            event: "bot.aws_business_snapshot.rejected",
            level: "error",
            actorType: "system",
            actorRole: "system",
            result: "degraded",
            reasonCode: "SNAPSHOT_SHRANK",
            module: "aws-business-sync",
            operation: "syncAll",
            safeContext: context,
        });
    }

    private async fetchSnapshot(): Promise<AwsBusinessSnapshot> {
        const today = localDate(new Date(), "Europe/Kyiv");
        const from = addDays(today, -30);
        const to = addDays(today, 62);
        const snapshot = await awsBusinessClient.snapshot(from, to);
        await this.rejectIfSnapshotShrank(snapshot);
        const employeeIds = new Set(snapshot.employees.map((employee) => employee.publicId));
        const locationIds = new Set(snapshot.locations.map((location) => location.publicId));
        if (
            snapshot.shifts.some(
                (shift) => !employeeIds.has(shift.employeePublicId) || !locationIds.has(shift.locationPublicId),
            )
        ) {
            throw new Error("AWS snapshot contains a shift with an unknown employee or location");
        }
        return snapshot;
    }

    private async syncEmployeesAndLocations(snapshot: AwsBusinessSnapshot) {
        // Хто випав зі знімка (видалена у вебаппі або змінила Telegram): вебапп
        // для таких рядка на відкликання доступу не ставить, тож бот прибирає
        // їх із чатів команди сам — після коміту, щоб не тримати транзакцію.
        const droppedTelegramIds: bigint[] = [];
        // Кому змінився статус: після коміту їм міняється список команд чату.
        const activatedTelegramIds: bigint[] = [];
        const deactivatedTelegramIds: bigint[] = [];
        const activeBefore = await prisma.staffProfile.count({ where: { isActive: true } });
        const result = await withSerializableRetry("syncEmployeesAndLocations", () => prisma.$transaction(async (transaction) => {
            // Повтор починає транзакцію заново: попередня спроба сюди вже дописала.
            droppedTelegramIds.length = 0;
            activatedTelegramIds.length = 0;
            deactivatedTelegramIds.length = 0;
            const locationIds = new Map<string, string>();
            for (const location of snapshot.locations) {
                const existing = await transaction.location.findFirst({
                    where: {
                        OR: [
                            { canonicalCode: location.canonicalCode },
                            { awsPublicId: location.publicId },
                            { sheet: LEGACY_SHEET_BY_LOCATION_CODE[location.canonicalCode] ?? "__missing__" },
                        ],
                    },
                    select: { id: true, address: true },
                });
                const saved = existing
                    ? await transaction.location.update({
                        where: { id: existing.id },
                        data: {
                            awsPublicId: location.publicId,
                            canonicalCode: location.canonicalCode,
                            name: location.name,
                            branch: location.branch,
                            city: location.city,
                            ...(location.address === undefined ? {} : { address: location.address }),
            ...(location.cityUk === undefined ? {} : { cityUk: location.cityUk }),
                            ...(location.mapsUrl === undefined ? {} : { googleMapsLink: location.mapsUrl }),
                            isHidden: false,
                            // Решение владельца из вебаппа; исторически правилось руками в
                            // админке бота, теперь снимок — источник истины.
                            isHiddenFromCandidates: location.isHiddenFromCandidates,
                            ...hiringNeed(location),
                            ...locationPay(location),
                        },
                        select: { id: true },
                    })
                    : await transaction.location.create({
                        data: {
                            awsPublicId: location.publicId,
                            canonicalCode: location.canonicalCode,
                            name: location.name,
                            branch: location.branch,
                            city: location.city,
                            ...(location.address === undefined ? {} : { address: location.address }),
            ...(location.cityUk === undefined ? {} : { cityUk: location.cityUk }),
                            ...(location.mapsUrl === undefined ? {} : { googleMapsLink: location.mapsUrl }),
                            isHidden: false,
                            // Решение владельца из вебаппа; исторически правилось руками в
                            // админке бота, теперь снимок — источник истины.
                            isHiddenFromCandidates: location.isHiddenFromCandidates,
                            ...hiringNeed(location),
                            ...locationPay(location),
                        },
                        select: { id: true },
                    });

                /**
                 * The canonical snapshot is authoritative, so replace the whole week rather
                 * than merging: a day the owner deleted upstream must disappear here too,
                 * otherwise a stale row would keep answering for it.
                 */
                // Тиждень той самий — нічого не переписуємо: інакше кожні п'ять хвилин
                // видалявся й створювався заново кожен рядок годин (rowDiffers у utils/row-diff).
                const currentHours = await transaction.locationOpeningHours.findMany({
                    where: { locationId: saved.id },
                    select: { dayOfWeek: true, opens: true, closes: true },
                });
                const hoursKey = (day: { dayOfWeek: number; opens: string; closes: string }) =>
                    `${day.dayOfWeek}|${day.opens}|${day.closes}`;
                const hoursUnchanged = sameRowSet(currentHours, location.openingHours, hoursKey);
                if (!hoursUnchanged) await transaction.locationOpeningHours.deleteMany({ where: { locationId: saved.id } });
                if (!hoursUnchanged && location.openingHours.length > 0) {
                    await transaction.locationOpeningHours.createMany({
                        data: location.openingHours.map((day) => ({
                            locationId: saved.id,
                            dayOfWeek: day.dayOfWeek,
                            opens: day.opens,
                            closes: day.closes,
                        })),
                    });
                }
                locationIds.set(location.canonicalCode, saved.id);
            }

            /**
             * The snapshot is complete and carries only ACTIVE locations, so a venue the owner
             * closed simply stops arriving. Left alone it kept its last flags and the
             * questionnaire went on offering it: in September 2026 candidates were still
             * picking three closed Zaporizhzhia Volklands. Hide whatever the snapshot no longer
             * carries; a reopened venue comes back through the upsert above, which resets both
             * flags. The shrink guard has already rejected a truncated snapshot by this point.
             */
            const closed = await transaction.location.updateMany({
                where: {
                    awsPublicId: { not: null, notIn: snapshot.locations.map((location) => location.publicId) },
                    NOT: { isHidden: true, isHiddenFromCandidates: true },
                },
                data: { isHidden: true, isHiddenFromCandidates: true },
            });
            // Рядки без awsPublicId вебапп не знає зовсім — службові чи старі
            // ручні. Кандидаткам їх не пропонуємо, але решту бота (логістика,
            // довідники) не чіпаємо: закритими їх назвати не можна.
            const unknown = await transaction.location.updateMany({
                where: { awsPublicId: null, isHiddenFromCandidates: false },
                data: { isHiddenFromCandidates: true },
            });
            if (closed.count > 0 || unknown.count > 0) {
                logger.info({ closed: closed.count, unknown: unknown.count }, "hid locations missing from the AWS snapshot");
            }

            /**
             * Shift labels omit the city, which is safe only while every venue sharing a name
             * with another carries a distinguishing `branch`. That is maintained in the canonical
             * catalogue, not here, so verify it on each snapshot instead of assuming it holds.
             *
             * A collision is reported, never repaired: inventing a discriminator is what produced
             * the bogus "Volkland 1", and the fix belongs in the catalogue. The sync itself is
             * unaffected — a duplicated label is a display defect, not a reason to reject data.
             */
            const labelCollisions = findShiftLocationLabelCollisions(snapshot.locations);
            for (const collision of labelCollisions) {
                logBusinessEvent({
                    event: "bot.location_label.collision",
                    level: "warn",
                    actorType: "system",
                    actorRole: "system",
                    result: "degraded",
                    reasonCode: "AMBIGUOUS_LOCATION_LABEL",
                    module: "aws-business-sync",
                    operation: "sync",
                    safeContext: {
                        label: collision.label,
                        canonicalCodes: collision.canonicalCodes,
                        hint: "add a canonical branch so photographers can tell these venues apart"
                    }
                });
            }

            const snapshotTelegramIds = snapshot.employees.map((employee) => BigInt(employee.telegramId));
            for (const employee of snapshot.employees) {
                const telegramId = BigInt(employee.telegramId);
                const userUpdate = {
                    username: employee.telegramUsername,
                    firstName: employee.firstName,
                    lastName: employee.lastName,
                    ...(employee.status === "ACTIVE" ? { role: Role.STAFF } : {}),
                };
                // Користувач уже такий самий — без запису. Нового або зміненого веде upsert,
                // як і раніше: він же переживає гонку з /start, що створює того самого User.
                const knownUser = await transaction.user.findUnique({
                    where: { telegramId },
                    select: { id: true, username: true, firstName: true, lastName: true, role: true },
                });
                const user = knownUser && !rowDiffers(knownUser, userUpdate)
                    ? knownUser
                    : await transaction.user.upsert({
                        where: { telegramId },
                        create: {
                            telegramId,
                            username: employee.telegramUsername,
                            firstName: employee.firstName,
                            lastName: employee.lastName,
                            role: Role.STAFF,
                        },
                        update: userUpdate,
                        select: { id: true },
                    });
                const current = await transaction.staffProfile.findUnique({
                    where: { userId: user.id },
                    // Усі поля, які пише `data` нижче: rowDiffers вважає невибране поле зміненим.
                    select: {
                        id: true, awsEmployeePublicId: true, fullName: true, surnameNameDot: true, phone: true,
                        birthDate: true, isActive: true, locationId: true, deactivatedAt: true,
                        deactivatedBy: true, deactivatedSource: true, deactivatedReason: true,
                    },
                });
                const isActive = employee.status === "ACTIVE";
                const primaryLocationCode = employee.assignments[0]?.locationCode;
                const locationId = primaryLocationCode ? locationIds.get(primaryLocationCode) ?? null : null;
                const data = {
                    awsEmployeePublicId: employee.publicId,
                    fullName: employee.fullName,
                    surnameNameDot: shortName(employee.lastName, employee.firstName),
                    phone: employee.phone,
                    birthDate: employee.birthDate ? new Date(`${employee.birthDate}T00:00:00.000Z`) : null,
                    isActive,
                    locationId,
                    deactivatedAt: isActive ? null : current?.deactivatedAt ?? new Date(),
                    deactivatedBy: isActive ? null : "system:aws-business-sync",
                    deactivatedSource: isActive ? null : "AWS_BUSINESS_SNAPSHOT",
                    deactivatedReason: isActive ? null : "Employee is deactivated in AWS",
                };
                if (isActive && !current?.isActive) activatedTelegramIds.push(telegramId);
                if (!isActive && current?.isActive) deactivatedTelegramIds.push(telegramId);
                if (current) {
                    if (rowDiffers(current, data)) {
                        await transaction.staffProfile.update({ where: { id: current.id }, data });
                    }
                    if (current.isActive && !isActive) {
                        await releaseParcelsOf(transaction, [current.id]);
                    }
                } else {
                    await transaction.staffProfile.create({ data: { ...data, userId: user.id } });
                }
            }

            const missing = await transaction.staffProfile.findMany({
                where: {
                    isActive: true,
                    user: { telegramId: { notIn: snapshotTelegramIds } },
                },
                select: { id: true, user: { select: { telegramId: true } } },
            });
            droppedTelegramIds.push(...missing.flatMap((staff) => staff.user ? [staff.user.telegramId] : []));
            await releaseParcelsOf(transaction, missing.map((staff) => staff.id));
            const deactivated = await transaction.staffProfile.updateMany({
                where: {
                    isActive: true,
                    user: { telegramId: { notIn: snapshotTelegramIds } },
                },
                data: {
                    isActive: false,
                    deactivatedAt: new Date(),
                    deactivatedBy: "system:aws-business-sync",
                    deactivatedSource: "AWS_BUSINESS_SNAPSHOT",
                    deactivatedReason: "Absent from complete AWS employee snapshot",
                },
            });
            return {
                activeBefore,
                activeAfter: snapshot.employees.filter((employee) => employee.status === "ACTIVE").length,
                employees: snapshot.employees.length,
                deactivatedMissingEmployees: deactivated.count,
                locations: snapshot.locations.length,
            };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 120_000 }));
        return {
            ...result,
            droppedTelegramIds,
            activatedTelegramIds,
            deactivatedTelegramIds: [...deactivatedTelegramIds, ...droppedTelegramIds],
        };
    }

    /**
     * Нанятій — «📸 Мій кабінет» і «🤍 Служба турботи» замість «⏳ Статус
     * анкети»; звільненій — загальне меню. Лише тим, у кого статус змінився:
     * не смикати Telegram для всієї команди на кожному проході синку.
     */
    private async applyStaffCommandsOnStatusChange(activated: bigint[], deactivated: bigint[]): Promise<void> {
        if (activated.length === 0 && deactivated.length === 0) return;
        const { applyStaffCommands } = await import("../utils/command-manager.js");
        for (const telegramId of activated) await applyStaffCommands(telegramId, true);
        for (const telegramId of deactivated) await applyStaffCommands(telegramId, false);
    }

    private async revokeDroppedEmployees(telegramIds: bigint[]): Promise<void> {
        if (telegramIds.length === 0) return;
        const { accessService } = await import("./access-service.js");
        for (const telegramId of telegramIds) {
            await accessService.syncUserAccess(telegramId, "Absent from the web app employee snapshot");
        }
        logBusinessEvent({
            event: "bot.aws_business_snapshot.dropped_access_revoked",
            actorType: "system",
            actorRole: "system",
            result: "success",
            module: "aws-business-sync",
            operation: "revokeDroppedEmployees",
            safeContext: { count: telegramIds.length },
        });
    }

    /**
     * Tells the backend which snapshot telegram ids the bot recognises, so the
     * owner sees a verification badge when onboarding, and which ones it knows
     * it cannot reach (blocked the bot), so the owner sees them flagged for
     * review. A row in the bot's own `User` table is the evidence a person has
     * interacted with the bot at all; `botBlockedAt` on that row is the
     * evidence delivery to them now fails.
     *
     * An id with no `User` row is neither of those — it is "not checked yet"
     * (e.g. a brand-new hire who has not opened the chat), and the API treats
     * every id in this payload as a binary verified/unreachable outcome with
     * no third state. So an unknown id is left out of `links` entirely rather
     * than guessed at either way: reporting it as unreachable would get a
     * newcomer offered up for deactivation, and reporting it as found would
     * falsely mark the link VERIFIED.
     *
     * This is advisory only — a failure here must never fail the sync, since
     * photographers losing their schedule is far worse than a stale badge.
     */
    private async reportTelegramLinks(snapshot: AwsBusinessSnapshot): Promise<void> {
        try {
            const snapshotTelegramIds = snapshot.employees.map((employee) => BigInt(employee.telegramId));
            const knownUsers = await prisma.user.findMany({
                where: { telegramId: { in: snapshotTelegramIds } },
                select: {
                    telegramId: true,
                    username: true,
                    botBlockedAt: true,
                    supportThread: { select: { chatId: true, topicId: true } },
                },
            });
            const known = new Map(knownUsers.map((user) => [
                user.telegramId.toString(),
                {
                    username: user.username,
                    reachable: user.botBlockedAt === null,
                    // Архівна тема — усе ще тема цієї людини, тож посилання йде й для неї.
                    supportTopicUrl: user.supportThread
                        ? topicLink(user.supportThread.chatId, user.supportThread.topicId)
                        : null,
                },
            ]));
            const links = snapshot.employees.flatMap((employee) => {
                const user = known.get(employee.telegramId);
                if (!user) return [];
                return [{
                    telegramId: employee.telegramId,
                    found: user.reachable,
                    ...(user.username ? { username: user.username } : {}),
                    // Явний null вебапп трактує як «очистити», відсутнє поле — «не чіпати».
                    supportTopicUrl: user.supportTopicUrl,
                }];
            });
            // Бот може викотитися раніше за вебапп: старий вебапп відбиває невідоме поле
            // з HTTP 400. Тоді шматок іде ще раз без supportTopicUrl (ніки доїдуть),
            // а попередження — одне на прохід.
            let warnedWithoutTopicUrl = false;
            for (let index = 0; index < links.length; index += TELEGRAM_LINKS_CHUNK_SIZE) {
                const chunk = links.slice(index, index + TELEGRAM_LINKS_CHUNK_SIZE);
                try {
                    await awsBusinessClient.reportTelegramLinks(chunk);
                } catch (error) {
                    if ((error as { status?: unknown } | null)?.status !== 400) throw error;
                    if (!warnedWithoutTopicUrl) {
                        warnedWithoutTopicUrl = true;
                        logger.warn("telegram-links: webapp rejected supportTopicUrl, sent without it");
                    }
                    await awsBusinessClient.reportTelegramLinks(
                        chunk.map(({ supportTopicUrl: _omitted, ...rest }) => rest),
                    );
                }
            }
        } catch (error) {
            logger.warn({ err: error }, "could not report telegram links");
        }
    }

    private async syncShifts(snapshot: AwsBusinessSnapshot) {
        const from = new Date(`${snapshot.scheduleWindow.from}T00:00:00.000Z`);
        const toExclusive = new Date(new Date(`${snapshot.scheduleWindow.to}T00:00:00.000Z`).getTime() + DAY_MS);
        return withSerializableRetry("syncShifts", () => prisma.$transaction(async (transaction) => {
            const existing = await transaction.workShift.findMany({
                where: { date: { gte: from, lt: toExclusive } },
                include: {
                    staff: { select: { id: true, user: { select: { telegramId: true } } } },
                    location: { select: { id: true, canonicalCode: true } },
                },
            });
            const shiftsBefore = existing.length;
            const existingByAwsId = new Map(
                existing.flatMap((shift) =>
                    shift.awsScheduledShiftPublicId ? [[shift.awsScheduledShiftPublicId, shift] as const] : [],
                ),
            );
            const legacyByNaturalKey = new Map<string, typeof existing>();
            for (const shift of existing) {
                if (shift.awsScheduledShiftPublicId) continue;
                const key = naturalShiftKey(
                    shift.staff.user.telegramId.toString(),
                    shift.location.canonicalCode,
                    shift.date.toISOString().slice(0, 10),
                );
                legacyByNaturalKey.set(key, [...(legacyByNaturalKey.get(key) ?? []), shift]);
            }
            const staff = await transaction.staffProfile.findMany({
                where: { user: { telegramId: { in: snapshot.shifts.map((shift) => BigInt(shift.employeeTelegramId)) } } },
                select: { id: true, user: { select: { telegramId: true } } },
            });
            const locations = await transaction.location.findMany({
                where: { canonicalCode: { in: snapshot.locations.map((location) => location.canonicalCode) } },
                select: { id: true, canonicalCode: true },
            });
            const staffIds = new Map(staff.map((item) => [item.user.telegramId.toString(), item.id]));
            const locationIds = new Map(locations.flatMap((item) => item.canonicalCode ? [[item.canonicalCode, item.id] as const] : []));
            const consumed = new Set<string>();
            let shiftsCreated = 0;
            let shiftsUpdated = 0;

            for (const shift of snapshot.shifts) {
                const staffId = staffIds.get(shift.employeeTelegramId);
                const locationId = locationIds.get(shift.locationCode);
                if (!staffId || !locationId) throw new Error("AWS shift projection mapping is incomplete");
                const data = {
                    staffId,
                    locationId,
                    date: new Date(`${shift.localDate}T00:00:00.000Z`),
                    startTime: new Date(shift.startsAt),
                    endTime: new Date(shift.endsAt),
                    awsScheduledShiftPublicId: shift.publicId,
                };
                const projected = existingByAwsId.get(shift.publicId);
                if (projected) {
                    // Та сама зміна — без UPDATE: раніше кожен прохід переписував усе вікно.
                    if (rowDiffers(projected, data)) {
                        await transaction.workShift.update({ where: { id: projected.id }, data });
                        shiftsUpdated++;
                    }
                    consumed.add(projected.id);
                    continue;
                }
                const key = naturalShiftKey(shift.employeeTelegramId, shift.locationCode, shift.localDate);
                const legacy = legacyByNaturalKey.get(key)?.shift();
                if (legacy) {
                    await transaction.workShift.update({ where: { id: legacy.id }, data });
                    consumed.add(legacy.id);
                    shiftsUpdated++;
                } else {
                    const created = await transaction.workShift.create({ data, select: { id: true } });
                    consumed.add(created.id);
                    shiftsCreated++;
                }
            }

            const staleIds = existing.filter((shift) => !consumed.has(shift.id)).map((shift) => shift.id);
            const deleted = staleIds.length
                ? await transaction.workShift.deleteMany({ where: { id: { in: staleIds } } })
                : { count: 0 };
            return {
                shiftsBefore,
                shiftsAfter: snapshot.shifts.length,
                shiftsCreated,
                shiftsUpdated,
                shiftsDeleted: deleted.count,
            };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 120_000 }));
    }
}

function naturalShiftKey(telegramId: string, locationCode: string | null, localDate: string): string {
    return `${telegramId}|${locationCode ?? "unmapped"}|${localDate}`;
}

function shortName(lastName: string, firstName: string): string {
    return `${lastName} ${[...firstName][0] ?? ""}.`.trim();
}

function localDate(date: Date, timeZone: string): string {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(date);
    const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${value.year}-${value.month}-${value.day}`;
}

function addDays(value: string, days: number): string {
    const date = new Date(`${value}T00:00:00.000Z`);
    return new Date(date.getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

export const awsBusinessSyncService = new AwsBusinessSyncService();
