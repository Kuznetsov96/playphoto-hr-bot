import prisma from "../db/core.js";

export type AuthorInfo =
    | { status: "skip" }
    | { status: "NEW" }
    | { status: "CANDIDATE" }
    | { status: "FORMER_STAFF"; note: string };

const MONTHS_GENITIVE = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
];

/** Місяць і рік у київському часі: «March 2026». */
function monthYearKyiv(date: Date): string {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Kyiv", year: "numeric", month: "numeric" }).formatToParts(date);
    const month = Number(parts.find((p) => p.type === "month")!.value);
    const year = parts.find((p) => p.type === "year")!.value;
    return `${MONTHS_GENITIVE[month - 1]} ${year}`;
}

export function formerStaffNote(cityUk: string | null, deactivatedAt: Date | null): string {
    const parts = ["Worked with us"];
    if (cityUk) parts.push(cityUk);
    if (deactivatedAt) parts.push(`until ${monthYearKyiv(deactivatedAt)}`);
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
        const city = loc ? loc.city : null;
        return { status: "FORMER_STAFF", note: formerStaffNote(city, staff.deactivatedAt) };
    }
    if (user.candidate) return { status: "CANDIDATE" };
    return { status: "NEW" };
}
