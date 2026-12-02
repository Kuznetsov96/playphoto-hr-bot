import prisma from "../db/core.js";
import { formatCityUk } from "../utils/location-label.js";

export type AuthorInfo =
    | { status: "skip" }
    | { status: "NEW" }
    | { status: "CANDIDATE" }
    | { status: "FORMER_STAFF"; note: string };

const MONTHS_GENITIVE = [
    "січня", "лютого", "березня", "квітня", "травня", "червня",
    "липня", "серпня", "вересня", "жовтня", "листопада", "грудня",
];

/** Місяць і рік у київському часі: «березня 2026». */
function monthYearKyiv(date: Date): string {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Kyiv", year: "numeric", month: "numeric" }).formatToParts(date);
    const month = Number(parts.find((p) => p.type === "month")!.value);
    const year = parts.find((p) => p.type === "year")!.value;
    return `${MONTHS_GENITIVE[month - 1]} ${year}`;
}

export function formerStaffNote(cityUk: string | null, deactivatedAt: Date | null): string {
    const parts = ["Працювала у нас"];
    if (cityUk) parts.push(cityUk);
    if (deactivatedAt) parts.push(`до ${monthYearKyiv(deactivatedAt)}`);
    return parts.join(" · ");
}

export async function resolveAuthor(tgId: bigint): Promise<AuthorInfo> {
    const blocked = await prisma.blockedTelegramId.findUnique({ where: { telegramId: tgId } });
    if (blocked) return { status: "skip" };

    const user = await prisma.user.findUnique({
        where: { telegramId: tgId },
        select: {
            role: true,
            candidate: { select: { id: true } },
            staffProfile: { select: { isActive: true, deactivatedAt: true, location: { select: { city: true, cityUk: true } } } },
        },
    });
    if (!user) return { status: "NEW" };

    const staff = user.staffProfile;
    if (staff?.isActive && user.role !== "CANDIDATE") return { status: "skip" };
    if (staff && !staff.isActive) {
        const loc = staff.location;
        const city = loc ? formatCityUk(loc.city, loc.cityUk) : null;
        return { status: "FORMER_STAFF", note: formerStaffNote(city, staff.deactivatedAt) };
    }
    if (user.candidate) return { status: "CANDIDATE" };
    return { status: "NEW" };
}
