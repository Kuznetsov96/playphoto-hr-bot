import { describe, expect, it } from "vitest";
import { finishedDialogs, nextDialog } from "../dialog.js";

/** Правила одного разговора без базы. */
const START = Date.parse("2026-01-01T10:00:00Z");
const DAY = 86_400_000;
const at = (ms: number) => new Date(START + ms);
const row = (fields: object = {}) => ({
    telegramId: 111n, startedAt: at(0), startedBy: "IN" as const, incomingCount: 1, lastAt: at(0),
    resolvedAt: null, enquiryPublicId: "e1", cardMessageId: 5, cardReservedAt: null, cardAttempts: 0, cardTouchKey: "k", ...fields,
});

describe("nextDialog", () => {
    it("нет строки: первый написавший начинает разговор", () => {
        expect(nextDialog(null, { direction: "IN", at: at(0) })).toMatchObject({ check: true, state: { startedBy: "IN", startedAt: at(0), incomingCount: 0 } });
        expect(nextDialog(null, { direction: "OUT", at: at(0) })).toMatchObject({ check: false, state: { startedBy: "OUT" } });
    });

    it.each([
        ["третье сообщение через 24 ч ровно", { incomingCount: 2 }, DAY, true],
        ["позже 24 ч", {}, DAY + 1000, false],
        ["четвёртое", { incomingCount: 3 }, 1000, false],
        ["источник уже найден", { resolvedAt: at(0) }, 1000, false],
        ["HR написал первым", { startedBy: "OUT" as const }, 1000, false],
    ])("проверять ли текст: %s → %s", (_name, fields, ms, check) => {
        expect(nextDialog(row(fields), { direction: "IN", at: at(ms) }).check).toBe(check);
    });

    it("более раннее сообщение, пришедшее позже, меняет начавшего", () => {
        expect(nextDialog(row({ startedBy: "OUT", incomingCount: 0 }), { direction: "IN", at: at(-1000) }))
            .toMatchObject({ check: true, hrWasFirst: false, state: { startedBy: "IN", startedAt: at(-1000), lastAt: at(0) } });
        expect(nextDialog(row(), { direction: "OUT", at: at(-1000) }))
            .toMatchObject({ check: false, hrWasFirst: true, state: { startedBy: "OUT", startedAt: at(-1000) } });
    });

    it("одна секунда: первым считается человек — это автоответ HR", () => {
        expect(nextDialog(row(), { direction: "OUT", at: at(0) }).state.startedBy).toBe("IN");
        expect(nextDialog(row({ startedBy: "OUT" }), { direction: "IN", at: at(0) }).state.startedBy).toBe("IN");
    });

    // Граница вебаппа: обращение не старше 90 дней включительно — то же самое.
    it.each([
        ["ровно 90 дней, давно молчали", 90 * DAY, 0, false],
        ["больше 90 дней, давно молчали", 90 * DAY + 1000, 0, true],
        ["больше 90 дней, переписка идёт", 95 * DAY, 89 * DAY, false],
        ["больше 90 дней, молчали больше недели", 100 * DAY, 92 * DAY, true],
    ])("новый разговор: %s", (_name, ms, lastMs, fresh) => {
        const { state } = nextDialog(row({ lastAt: at(lastMs) }), { direction: "IN", at: at(ms) });
        expect(state.startedAt).toEqual(fresh ? at(ms) : at(0));
        // Карточка прошлого обращения к новому не относится.
        expect(state.cardMessageId).toBe(fresh ? null : 5);
        expect(state.enquiryPublicId).toBe(fresh ? null : "e1");
    });
});

it("чистка удаляет только закончившиеся разговоры, с запасом в сутки на поздние обновления", () => {
    expect(finishedDialogs(at(100 * DAY))).toEqual({
        startedAt: { lt: at(9 * DAY) }, lastAt: { lt: at(92 * DAY) },
        // Карточку ещё понадобится исправить: вебапп стирает имена через полгода.
        OR: [{ cardMessageId: null }, { lastAt: { lt: at(-266 * DAY) } }],
    });
});
