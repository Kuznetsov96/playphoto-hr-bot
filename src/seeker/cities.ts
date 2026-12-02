import prisma from "../db/core.js";
import { locationRepository } from "../repositories/location-repository.js";
import { formatCityUk } from "../utils/location-label.js";
import type { OurCity } from "./classifier.js";

/** Наші міста: ті самі, що бачать кандидатки (видимі точки), з назвою українською. */
export async function loadOurCities(): Promise<OurCity[]> {
    const keys = await locationRepository.findAllCities(true, true);
    if (!keys.length) return [];
    const rows = await prisma.location.findMany({ where: { city: { in: keys }, cityUk: { not: null } }, select: { city: true, cityUk: true } });
    const uk = new Map(rows.map((r) => [r.city, r.cityUk]));
    return keys.map((key) => ({ key, uk: formatCityUk(key, uk.get(key)) }));
}
