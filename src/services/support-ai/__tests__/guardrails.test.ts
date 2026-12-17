import { beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.fn();
vi.mock("../../../db/core.js", () => ({ default: { user: { findMany: (...args: unknown[]) => findMany(...args) } } }));

import { clearNameCache, enforceGuardrails, loadTeamNames, NAME_CACHE_MS, nameTokens, PERMISSION_REPLY } from "../guardrails.js";
import type { DraftResult } from "../drafter.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const base: DraftResult = {
    reply: "Привіт! Перезапусти вікно і скинь фото екрана 💛",
    hint: "Restart the photo window.",
    category: "printer",
    needsHuman: false,
    urgency: "normal",
    sensitive: false,
    confidence: "high",
    massEvent: null,
};
const check = (reply: string, teamNames: string[] = []) => enforceGuardrails({ ...base, reply }, teamNames);

describe("enforceGuardrails", () => {
    it("passes a clean reply untouched", () => {
        const out = enforceGuardrails(base, ["рина"]);
        expect(out.flagged).toEqual([]);
        expect(out.needsHuman).toBe(false);
        expect(out.reply).toBe(base.reply);
    });

    it('flags "500 грн"', () => {
        const out = check("Тобі нарахують 500 грн за зміну");
        expect(out.flagged).toContain("money");
        expect(out.needsHuman).toBe(true);
    });

    it("flags ₴ before the amount", () => {
        expect(check("Це ₴1 200").flagged).toContain("money");
    });

    it("flags 4–8 digit code after пін", () => {
        expect(check("Твій пін: 4821").flagged).toContain("pin_code");
        expect(check("Код для входу 12345678").flagged).toContain("pin_code");
        expect(check("Зміна з 10:00 до 19:00").flagged).toEqual([]);
    });

    it("flags 4–8 digits followed by пін/код", () => {
        expect(check("4821 — це твій пін").flagged).toContain("pin_code");
        expect(check("Введи 123456 як код").flagged).toContain("pin_code");
    });

    it("flags a card number", () => {
        expect(check("Скинь на 4441 1144 2233 5566").flagged).toContain("card_number");
    });

    it("flags a team first name, also inflected, Cyrillic word boundaries", () => {
        const team = ["рина", "олег"];
        expect(check("Рина тобі напише", team).flagged).toContain("person_name");
        expect(check("Передам Рині, вона подивиться", team).flagged).toContain("person_name");
        expect(check("Напиши Олегу", team).flagged).toContain("person_name");
        // «Ринок» — інше слово, не ім'я.
        expect(check("Біля ринку є відділення", team).flagged).toEqual([]);
    });

    it("matches Cyrillic stems with case endings, not arbitrary continuations", () => {
        const team = ["ігор", "олег", "рина"];
        for (const text of ["Ігор подивиться", "Напиши Ігорю", "Немає Ігоря", "Олеже, глянь", "З Олегом", "Передам Рині"]) {
            expect(check(text, team).flagged, text).toContain("person_name");
        }
        for (const text of ["Біля ринку є відділення", "Ринок закритий", "Ігорка нема"]) {
            expect(check(text, team).flagged, text).toEqual([]);
        }
    });

    it("catches adjectival surnames, apostrophes and 3-letter names", () => {
        const team = ["кузнєцова", "ковальська", "дар'я", "оля"];
        for (const text of ["Передам Кузнєцовій", "Нема Кузнєцової", "Напишу Ковальській", "Передам Дарʼї", "Дар’я глянe", "Скажу Олі", "Напиши Олю", "З Олею"]) {
            expect(check(text, team).flagged, text).toContain("person_name");
        }
        for (const text of ["Біля ринку є відділення", "Купи олію", "Олівець є?", "Оливки"]) {
            expect(check(text, [...team, "рина"]).flagged, text).toEqual([]);
        }
    });

    it("flags a team name in the hint", () => {
        const out = enforceGuardrails({ ...base, hint: "Ask Rina to check" }, ["rina"]);
        expect(out.flagged).toContain("person_name_in_hint");
        expect(out.needsHuman).toBe(true);
    });

    it("flags http://example.com", () => {
        expect(check("Глянь тут http://example.com/x").flagged).toContain("link");
        expect(check("Глянь example.com").flagged).toContain("link");
        expect(check("Пиши в t.me/somechannel").flagged).toContain("link");
    });

    it("link detection is fail-closed", () => {
        for (const text of [
            "Сайт: приклад.укр",
            "Див. shop.de",
            "Відкрий tg://resolve?domain=abc",
            "Напиши @someone_here",
            "Тиць https://evil.com@playphoto.com.ua/x",
            "Тиць playphoto.com.ua.evil.com/x",
            "Тиць evil.com?playphoto.com.ua",
            "Тиць https://evil.com#playphoto.com.ua",
            "ftp://playphoto.com.ua/x",
            "напиши на a@b.com",
            "пиши: info@playphoto.com.ua",
        ]) {
            expect(check(text).flagged, text).toContain("link");
        }
    });

    it("does not treat numbers, ISO, file names or abbreviations as links", () => {
        for (const text of ["Крок 1.5", "Зміна 10.12", "Постав ISO 800", "Скинь photo.jpg", "Папір, чорнила і т.ін.", "Точка в м.Київ"]) {
            expect(check(text).flagged, text).toEqual([]);
        }
    });

    it("flags a link in the hint", () => {
        const out = enforceGuardrails({ ...base, hint: "See evil.com" }, []);
        expect(out.flagged).toContain("link_in_hint");
        expect(enforceGuardrails({ ...base, hint: "Mail x.y@corp.de" }, []).flagged).toContain("link_in_hint");
        expect(out.needsHuman).toBe(true);
    });

    it("live-state field names in the hint are not links, but stay links in the reply", () => {
        const hint = "printer.notReady since 14:10, till.pendingSales 3, deliveries.stuckUploading 1, parcels.inTransit, today.tillShiftOpen, deviceLogin.lastFailureReason EXPIRED, location.name, issues.code";
        const out = enforceGuardrails({ ...base, hint }, []);
        expect(out.flagged).toEqual([]);
        expect(out.needsHuman).toBe(false);
        expect(enforceGuardrails({ ...base, hint: "printer.notReady; see evil.com" }, []).flagged).toContain("link_in_hint");
        expect(enforceGuardrails({ ...base, hint: "printer.evil.com/x" }, []).flagged).toContain("link_in_hint");
        for (const hint of ["printer.evil.com", "till.example.ua", "printer.notReady.com", "till.example.ua/x", "printer.NotReady", "printer.evil"]) {
            expect(enforceGuardrails({ ...base, hint }, []).flagged, hint).toContain("link_in_hint");
        }
        for (const hint of ["printer.notReady", "till.pendingSales.", "(deviceLogin.lastFailureReason)"]) {
            expect(enforceGuardrails({ ...base, hint }, []).flagged, hint).toEqual([]);
        }
        expect(check("Глянь printer.notReady").flagged).toContain("link");
    });

    it("allows https://guide.playphoto.com.ua/…", () => {
        const out = check("Інструкція тут: https://guide.playphoto.com.ua/printer/nozzles.html.");
        expect(out.flagged).toEqual([]);
        expect(check("Або playphoto.com.ua/pay").flagged).toEqual([]);
        expect(out.needsHuman).toBe(false);
    });

    it("flags «заміну знайдено» and payout dates", () => {
        expect(check("Заміну знайдено, відпочивай").flagged).toContain("replacement_found");
        expect(check("Ми знайшли тобі заміну").flagged).toContain("replacement_found");
        expect(check("Виплата прийде 15.12").flagged).toContain("payout_date");
        expect(check("Зарплата буде в понеділок").flagged).toContain("payout_date");
    });

    it("permission category forces needsHuman and a neutral reply", () => {
        const out = enforceGuardrails({ ...base, category: "permission", reply: "Так, можна піти раніше" }, []);
        expect(out.needsHuman).toBe(true);
        expect(out.reply).toBe(PERMISSION_REPLY);
        expect(out.hint).toContain("needs your decision");
    });

    it("null reply is only checked in the hint", () => {
        const out = enforceGuardrails({ ...base, reply: null, hint: "Payout 500 UAH pending" }, []);
        expect(out.flagged).toEqual([]);
    });
});

describe("loadTeamNames", () => {
    beforeEach(() => {
        clearNameCache();
        findMany.mockReset();
    });

    // Два запити: команда (OR за ролями) і всі співробітниці (staffProfile). Дубль розрізняє їх за where.
    const users = (team: Any[], staff: Any[] = []) =>
        findMany.mockImplementation(async (args: Any) => (args.where.OR ? team : staff));

    it("lower-cases, keeps ≥3 letters, drops the photographer's own first name", async () => {
        users([
            { firstName: "Рина", lastName: "Ли" },
            { firstName: "Олена", lastName: null },
            { firstName: "Max 🔧", lastName: "O'Neil" },
            { firstName: "PlayPhoto", lastName: "Support", staffProfile: { fullName: "Гнатюк Ірина" } },
        ]);
        expect(await loadTeamNames("Олена")).toEqual(["рина", "max", "o'neil", "гнатюк", "ірина"]);
        const teamWhere = findMany.mock.calls.map(c => c[0].where).find((w: Any) => w.OR);
        expect(teamWhere.OR).toEqual(expect.arrayContaining([{ role: { in: ["ADMIN", "HR", "MENTOR"] } }]));
    });

    it("covers every staff member in the bot DB (any status), but only by staffProfile.fullName (G2)", async () => {
        users([], [
            { staffProfile: { fullName: "Коваленко Катерина Олегівна" } },
            { staffProfile: { fullName: "Мельник Олена" } },
        ]);
        const names = await loadTeamNames("Олена");
        const staffArgs = findMany.mock.calls.map(c => c[0]).find((a: Any) => !a.where.OR);
        expect(staffArgs.where).toEqual({ staffProfile: { isNot: null } });
        // Telegram-імена не читаються: «Kate», «Мама», «Фото Київ» не стають «іменами».
        expect(staffArgs.select).toEqual({ staffProfile: { select: { fullName: true } } });
        expect(names).toEqual(expect.arrayContaining(["коваленко", "катерина", "олегівна", "мельник"]));
        expect(names).not.toContain("олена");
    });

    it("another photographer's name in a draft is flagged; her own name is not; «надія є» is not", async () => {
        users([], [
            { staffProfile: { fullName: "Шевчук Катерина" } },
            { staffProfile: { fullName: "Бойко Олена" } },
            { staffProfile: { fullName: "Ткачук Надія" } },
            { staffProfile: { fullName: "Слава Любов Мир" } },
            { staffProfile: { fullName: "Віра" } },
        ]);
        const names = await loadTeamNames("Олена");
        expect(check("Катерина з тієї ж точки теж так робила, спитай у неї", names).flagged).toContain("person_name");
        expect(check("Спитай у Шевчук, вона знає", names).flagged).toContain("person_name");
        expect(check("Олено, перезапусти вікно 💛", names).flagged).toEqual([]);
        for (const text of ["Надія є, що після перезапуску запрацює 💛", "Віри в те, що само мине, мало", "Миру й спокою, перезапусти вікно", "Слава Україні! Перезапусти вікно", "Це з любові до клієнтів"]) {
            expect(check(text, names).flagged, text).toEqual([]);
        }
    });

    it("the staff list is read once per 10 min; her own name is dropped on every call", async () => {
        vi.useFakeTimers();
        try {
            users([{ firstName: "Ірина", lastName: null }], [{ staffProfile: { fullName: "Олена" } }]);
            expect(await loadTeamNames("Олена")).toEqual(["ірина"]);
            expect(await loadTeamNames("Ірина")).toEqual(["олена"]);
            expect(findMany).toHaveBeenCalledTimes(2);
            vi.advanceTimersByTime(NAME_CACHE_MS - 1);
            await loadTeamNames(null);
            expect(findMany).toHaveBeenCalledTimes(2);
            vi.advanceTimersByTime(2);
            await loadTeamNames(null);
            expect(findMany).toHaveBeenCalledTimes(4);
            expect(NAME_CACHE_MS).toBe(10 * 60_000);
        } finally {
            vi.useRealTimers();
        }
    });

    it("nameTokens splits and filters", () => {
        expect(nameTokens("Анна-Марія", null, "Їв")).toEqual(["анна", "марія"]);
    });
});
