const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

/** День `YYYY-MM-DD` и минута суток по Киеву, летом и зимой. */
export function kyivClock(at: Date): { day: string; minute: number } {
    const value = Object.fromEntries(parts.formatToParts(at).map((part) => [part.type, part.value]));
    return { day: `${value.year}-${value.month}-${value.day}`, minute: Number(value.hour) * 60 + Number(value.minute) };
}
