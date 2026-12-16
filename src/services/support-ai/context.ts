import type { Api } from "grammy";
import { BOT_TOKEN } from "../../config.js";
import logger from "../../core/logger.js";
import prisma from "../../db/core.js";
import { supportThreadRepository } from "../../repositories/support-thread-repository.js";
import { awsBusinessClient, type SupportLiveState } from "../aws-business-client.js";
import { threadPeople } from "../support-thread-runtime.js";
import type { ThreadPeople } from "../support-thread-service.js";
import { formatThreadPlace, kyivDay } from "../../utils/support-thread-format.js";
import { formatStaffShiftTime, SHIFT_TIME_NOT_SET } from "../../utils/staff-shift-time.js";
import { redactForAi } from "./redact.js";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export const CONVERSATION_WINDOW_MS = 72 * 60 * MINUTE_MS;
export const CONVERSATION_LIMIT = 20;
export const IMAGE_WINDOW_MS = 30 * MINUTE_MS;
export const IMAGE_LIMIT = 3;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const LIVE_STATE_TIMEOUT_MS = 3_000;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 5_000;
const SCHEDULE_DAYS_AHEAD = 7;
/** Перші 30 днів після виходу — «нова»: їй пояснюють докладніше. */
const NEW_STAFF_DAYS = 30;

export type DraftContext = {
    threadId: string;
    mode: "COPILOT" | "AUTOPILOT";
    /** `2026-12-16 14:05 Wed`, Київ. */
    nowKyiv: string;
    person: {
        /** Лише ім'я — щоб звернутися до неї; прізвище, телефон, нік моделі не потрібні. */
        firstName: string | null;
        homeLocation: string | null;
        daysSinceOnboarding: number | null;
        isNew: boolean;
        isActive: boolean;
    };
    schedule: {
        today: { location: string; time: string | null } | null;
        next7Days: { date: string; location: string; time: string | null }[];
        replacements: { shiftDate: string; status: string }[];
    };
    liveState: SupportLiveState | null;
    conversation: { role: "photographer" | "support" | "bot"; at: string; text: string; media?: string }[];
    images: { mediaType: string; base64: string }[];
};

type ConversationRow = {
    direction: string;
    text: string | null;
    mediaKind: string | null;
    mediaFileId: string | null;
    createdAt: Date;
};

type PersonExtras = {
    telegramId: bigint;
    awsEmployeePublicId: string | null;
    onboardingDate: Date | null;
};

export type ContextDeps = {
    repo: {
        findById(id: string): Promise<{ userId: string } | null>;
        listConversation(threadId: string, since: Date, limit: number): Promise<ConversationRow[]>;
    };
    people: Pick<ThreadPeople, "getPerson" | "todayShift">;
    personExtras(userId: string): Promise<PersonExtras | null>;
    upcomingShifts(staffId: string, from: Date, to: Date): Promise<{ date: string; location: string; time: string | null }[]>;
    replacements(staffId: string, from: Date): Promise<{ shiftDate: string; status: string }[]>;
    liveState(employeePublicId: string, telegramId: number, options: { timeoutMs: number }): Promise<SupportLiveState>;
    downloadImage(api: Api, fileId: string): Promise<{ mediaType: string; base64: string } | null>;
};

export class ThreadNotFound extends Error {
    constructor(threadId: string) {
        super(`Support thread ${threadId} has no person`);
        this.name = "ThreadNotFound";
    }
}

export function kyivStamp(at: Date, withWeekday = false): string {
    const time = at.toLocaleTimeString("en-GB", { timeZone: "Europe/Kyiv", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const weekday = withWeekday ? ` ${at.toLocaleDateString("en-US", { timeZone: "Europe/Kyiv", weekday: "short" })}` : "";
    return `${kyivDay(at)} ${time}${weekday}`;
}

/** `Прізвище Ім'я [По батькові]` → ім'я. */
export function firstNameOf(fullName: string): string | null {
    return fullName.trim().split(/\s+/)[1] ?? null;
}

const ROLE_BY_DIRECTION: Record<string, DraftContext["conversation"][number]["role"]> = {
    IN: "photographer",
    OUT: "support",
    CONTEXT: "bot",
};

function mediaTypeOf(filePath: string): string {
    const ext = filePath.split(".").pop()?.toLowerCase();
    if (ext === "png") return "image/png";
    if (ext === "webp") return "image/webp";
    if (ext === "gif") return "image/gif";
    return "image/jpeg";
}

/** Фото з Telegram: getFile → файл за токеном бота. Помилка чи понад 5 МБ — null, чернетка без нього. */
export async function downloadTelegramImage(api: Api, fileId: string): Promise<{ mediaType: string; base64: string } | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
        const file = await Promise.race([
            api.getFile(fileId),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("getFile timeout")), IMAGE_DOWNLOAD_TIMEOUT_MS);
            }),
        ]);
        clearTimeout(timer);
        if (!file.file_path || (file.file_size ?? 0) > IMAGE_MAX_BYTES) return null;
        const response = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`, {
            signal: AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT_MS),
        });
        if (!response.ok) return null;
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > IMAGE_MAX_BYTES) return null;
        return { mediaType: mediaTypeOf(file.file_path), base64: bytes.toString("base64") };
    } catch (err) {
        clearTimeout(timer);
        logger.warn({ event: "support_ai.image_download_failed", error: err instanceof Error ? err.message : String(err) }, "support AI image skipped");
        return null;
    }
}

const defaultDeps: ContextDeps = {
    repo: supportThreadRepository,
    people: threadPeople,
    async personExtras(userId) {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { telegramId: true, staffProfile: { select: { awsEmployeePublicId: true, onboardingDate: true } } },
        });
        if (!user) return null;
        return {
            telegramId: user.telegramId,
            awsEmployeePublicId: user.staffProfile?.awsEmployeePublicId ?? null,
            onboardingDate: user.staffProfile?.onboardingDate ?? null,
        };
    },
    async upcomingShifts(staffId, from, to) {
        const shifts = await prisma.workShift.findMany({
            where: { staffId, date: { gt: from, lte: to } },
            include: { location: true },
            orderBy: { date: "asc" },
        });
        return shifts.map(shift => {
            const time = formatStaffShiftTime(shift);
            return {
                date: shift.date.toISOString().slice(0, 10),
                location: formatThreadPlace({ name: shift.location.name, branch: shift.location.branch ?? null, city: shift.location.city ?? "" }),
                time: time === SHIFT_TIME_NOT_SET ? null : time.replace("-", "–"),
            };
        });
    },
    async replacements(staffId, from) {
        const rows = await prisma.replacementRequest.findMany({
            where: { requesterStaffId: staffId, status: { in: ["ACTIVE", "FOUND"] }, shiftDate: { gte: from } },
            select: { shiftDate: true, status: true },
            orderBy: { shiftDate: "asc" },
        });
        return rows.map(row => ({ shiftDate: row.shiftDate.toISOString().slice(0, 10), status: row.status }));
    },
    liveState: (employeePublicId, telegramId, options) => awsBusinessClient.supportLiveState(employeePublicId, telegramId, options),
    downloadImage: downloadTelegramImage,
};

/** Живий стан не тримає чернетку: будь-яка помилка чи понад 3 с — null. */
async function readLiveState(deps: ContextDeps, extras: PersonExtras | null): Promise<SupportLiveState | null> {
    if (!extras?.awsEmployeePublicId) return null;
    let timer: NodeJS.Timeout | undefined;
    try {
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("live state timeout")), LIVE_STATE_TIMEOUT_MS);
        });
        return await Promise.race([
            deps.liveState(extras.awsEmployeePublicId, Number(extras.telegramId), { timeoutMs: LIVE_STATE_TIMEOUT_MS }),
            timeout,
        ]);
    } catch (err) {
        logger.warn({ event: "support_ai.live_state_unavailable", error: err instanceof Error ? err.message : String(err) }, "support AI live state unavailable");
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function readImages(api: Api, deps: ContextDeps, rows: ConversationRow[], now: Date): Promise<DraftContext["images"]> {
    const border = now.getTime() - IMAGE_WINDOW_MS;
    const fileIds = rows
        .filter(row => row.direction === "IN" && row.mediaKind === "photo" && row.mediaFileId && row.createdAt.getTime() >= border)
        .slice(-IMAGE_LIMIT)
        .map(row => row.mediaFileId as string);
    const images = await Promise.all(fileIds.map(fileId => deps.downloadImage(api, fileId)));
    return images.filter((image): image is DraftContext["images"][number] => image !== null);
}

/** Збирає все, що модель бачить про одну тему, у момент виконання job. */
export async function buildContext(
    threadId: string,
    mode: "COPILOT" | "AUTOPILOT",
    api: Api,
    now: Date,
    overrides: Partial<ContextDeps> = {},
): Promise<DraftContext> {
    const deps: ContextDeps = { ...defaultDeps, ...overrides };
    const thread = await deps.repo.findById(threadId);
    const person = thread ? await deps.people.getPerson(thread.userId) : null;
    if (!thread || !person) throw new ThreadNotFound(threadId);

    const since = new Date(now.getTime() - CONVERSATION_WINDOW_MS);
    const today = new Date(`${kyivDay(now)}T00:00:00.000Z`);
    const [rows, extras, todayShift, next7Days, replacements] = await Promise.all([
        deps.repo.listConversation(threadId, since, CONVERSATION_LIMIT),
        deps.personExtras(thread.userId),
        deps.people.todayShift(person.staffId, now),
        deps.upcomingShifts(person.staffId, today, new Date(today.getTime() + SCHEDULE_DAYS_AHEAD * DAY_MS)),
        deps.replacements(person.staffId, today),
    ]);
    const conversationRows = rows.filter(row => row.createdAt.getTime() >= since.getTime()).slice(-CONVERSATION_LIMIT);

    const [liveState, images] = await Promise.all([
        readLiveState(deps, extras),
        readImages(api, deps, conversationRows, now),
    ]);

    const daysSinceOnboarding = extras?.onboardingDate
        ? Math.max(0, Math.floor((now.getTime() - extras.onboardingDate.getTime()) / DAY_MS))
        : null;

    return {
        threadId,
        mode,
        nowKyiv: kyivStamp(now, true),
        person: {
            firstName: firstNameOf(person.fullName),
            homeLocation: person.homeLocation ? formatThreadPlace(person.homeLocation) : null,
            daysSinceOnboarding,
            isNew: daysSinceOnboarding !== null && daysSinceOnboarding < NEW_STAFF_DAYS,
            isActive: person.isActive,
        },
        schedule: {
            today: todayShift ? { location: formatThreadPlace(todayShift.location), time: todayShift.time } : null,
            next7Days,
            replacements,
        },
        liveState,
        conversation: conversationRows.map(row => ({
            role: ROLE_BY_DIRECTION[row.direction] ?? "bot",
            at: kyivStamp(row.createdAt),
            text: redactForAi(row.text ?? ""),
            ...(row.mediaKind ? { media: row.mediaKind } : {}),
        })),
        images,
    };
}
