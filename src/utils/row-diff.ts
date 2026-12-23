/**
 * Чи треба писати рядок: true, якщо хоч одне поле з `next` відрізняється від `current`.
 *
 * Навіщо. Синхронізація зі знімком вебаппа йде кожні п'ять хвилин і раніше
 * переписувала кожен рядок вікна без перевірки: 15,7 млн UPDATE `WorkShift` за
 * 82 дні на 4,8 тис. рядків (замір 23.12.2026). Postgres на кожен UPDATE пише нову
 * версію рядка, WAL і роботу автовакууму, навіть коли значення ті самі.
 *
 * Правила порівняння — зсув лише в бік зайвого запису, ніколи в бік пропущеного:
 * - `undefined` у `next` означає «не чіпати» (так Prisma трактує data) — поле пропускається;
 * - поля, якого немає в `current` (його не вибрали в select), вважається зміненим;
 * - дати порівнюються за часом, null і undefined у `current` рівні між собою.
 */
export function rowDiffers(current: Record<string, unknown>, next: Record<string, unknown>): boolean {
    for (const [key, value] of Object.entries(next)) {
        if (value === undefined) continue;
        if (!(key in current)) return true;
        if (!sameValue(current[key], value)) return true;
    }
    return false;
}

function sameValue(current: unknown, next: unknown): boolean {
    if (current instanceof Date || next instanceof Date) {
        return current instanceof Date && next instanceof Date && current.getTime() === next.getTime();
    }
    return (current ?? null) === (next ?? null);
}

/** Однаковий набір рядків без огляду на порядок (тиждень годин роботи точки). */
export function sameRowSet<T>(current: readonly T[], next: readonly T[], key: (row: T) => string): boolean {
    if (current.length !== next.length) return false;
    const a = current.map(key).sort();
    const b = next.map(key).sort();
    return a.every((value, index) => value === b[index]);
}
