import { beforeEach, describe, expect, it, vi } from "vitest";
import { Api, Context, GrammyError } from "grammy";
import { Menu } from "@grammyjs/menu";
import type { Update, UserFromGetMe } from "grammy/types";

const findWithStaffProfileByTelegramId = vi.fn();
const getGuideLink = vi.fn();
const createInviteLink = vi.fn();
const warn = vi.fn();

const SECRET = "https://guide.playphoto.com.ua/g/SECRET-TOKEN";

vi.mock("../../config.js", async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    BUSINESS_DATA_SOURCE: "aws",
}));
vi.mock("../../core/logger.js", () => ({
    REDACT_CONFIG: { paths: [], censor: "[PROTECTED]" },
    default: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), warn },
}));
vi.mock("../../repositories/user-repository.js", () => ({
    userRepository: { findWithStaffProfileByTelegramId },
}));
vi.mock("../../services/aws-business-client.js", () => ({
    awsBusinessClient: { getGuideLink, employeeMoney: vi.fn() },
}));
vi.mock("../../services/access-service.js", () => ({
    accessService: { createInviteLink },
}));
vi.mock("../../modules/staff/services/staff-today-shift.js", () => ({
    getStaffShiftToday: vi.fn().mockResolvedValue(null),
}));

const { staffHubMenu, STAFF_HUB_LAYOUT_VERSION } = await import("../staff.js");
const { STAFF_TEXTS } = await import("../../constants/staff-texts.js");

const ME = { id: 1, is_bot: true, first_name: "bot", username: "bot" } as UserFromGetMe;
type Call = { method: string; payload: Record<string, unknown> };

let failGuideSend = false;

function makeCtx(data: string) {
    const calls: Call[] = [];
    const api = new Api("123:abc");
    api.config.use(async (_prev, method, payload) => {
        calls.push({ method, payload: payload as Record<string, unknown> });
        if (failGuideSend && method === "sendMessage" && JSON.stringify(payload).includes("guide.playphoto")) {
            throw new GrammyError("Bad Request: wrong url", { ok: false, error_code: 400, description: "Bad Request" } as never, method, payload as never);
        }
        return { ok: true, result: true } as never;
    });
    const update = {
        update_id: 1,
        callback_query: {
            id: "cb1",
            chat_instance: "ci",
            from: { id: 777, is_bot: false, first_name: "Оля" },
            data,
            message: { message_id: 55, date: 0, chat: { id: 777, type: "private", first_name: "Оля" }, text: "menu" },
        },
    } as Update;
    const ctx = new Context(update, api, ME) as Context & { session: Record<string, unknown> };
    ctx.session = { step: "menu", navStack: [], messagesToDelete: [] };
    return { ctx, calls };
}

async function dataOf(menu: Menu<any>, label: string): Promise<string> {
    const { ctx } = makeCtx("x");
    const rows = (await (menu as any).render(ctx)) as Array<Array<{ text: string; callback_data?: string }>>;
    const b = rows.flat().find((x) => x.text === label);
    if (!b?.callback_data) throw new Error(`no button ${label}`);
    return b.callback_data;
}

async function pressKnowledgeBase() {
    const data = await dataOf(staffHubMenu, STAFF_TEXTS["channel-btn-get-link"]);
    const made = makeCtx(data);
    await staffHubMenu.middleware()(made.ctx as never, async () => { });
    await new Promise((r) => setImmediate(r));
    return made.calls;
}

function urlButtons(calls: Call[]): Array<{ text: string; url: string }> {
    const send = calls.find((c) => c.method === "sendMessage");
    const kb = (send?.payload.reply_markup as { inline_keyboard: Array<Array<{ text: string; url: string }>> } | undefined);
    return kb?.inline_keyboard.flat() ?? [];
}

beforeEach(() => {
    vi.clearAllMocks();
    failGuideSend = false;
    findWithStaffProfileByTelegramId.mockResolvedValue({
        id: "u1",
        staffProfile: { id: "sp1", isActive: true, awsEmployeePublicId: "emp-1" },
    });
    createInviteLink.mockResolvedValue("https://t.me/+invite");
    getGuideLink.mockResolvedValue({ url: SECRET, expiresAt: "2026-12-20T00:00:00Z" });
});

describe("staff hub → «📚 База знань» з гідом", () => {
    it("лишається v2: розкладка хаба не змінилась", () => {
        expect(STAFF_HUB_LAYOUT_VERSION).toBe("v2");
    });

    it("канал і гід — дві URL-кнопки", async () => {
        const calls = await pressKnowledgeBase();
        expect(getGuideLink).toHaveBeenCalledWith("emp-1");
        expect(urlButtons(calls)).toEqual([
            { text: STAFF_TEXTS["channel-btn-join"], url: "https://t.me/+invite" },
            { text: "Відкрити гід фотографа", url: SECRET },
        ]);
    });

    it.each([
        ["гід null", () => getGuideLink.mockResolvedValue(null)],
        ["гід кидає", () => getGuideLink.mockRejectedValue(new Error("boom"))],
    ])("%s → лише кнопка каналу", async (_n, arrange) => {
        arrange();
        const calls = await pressKnowledgeBase();
        expect(urlButtons(calls)).toEqual([{ text: STAFF_TEXTS["channel-btn-join"], url: "https://t.me/+invite" }]);
    });

    it("канал недоступний, гід є → лише кнопка гіда", async () => {
        createInviteLink.mockResolvedValue(null);
        const calls = await pressKnowledgeBase();
        expect(urlButtons(calls)).toEqual([{ text: "Відкрити гід фотографа", url: SECRET }]);
    });

    it("обидва відмовили → channel-invite-denied", async () => {
        createInviteLink.mockResolvedValue(null);
        getGuideLink.mockResolvedValue(null);
        const calls = await pressKnowledgeBase();
        expect(calls).toContainEqual(expect.objectContaining({
            method: "answerCallbackQuery",
            payload: expect.objectContaining({ text: STAFF_TEXTS["channel-invite-denied"], show_alert: true }),
        }));
        expect(calls.map((c) => c.method)).not.toContain("sendMessage");
    });

    it("збій гіда пишеться в лог без ланки й токена", async () => {
        getGuideLink.mockRejectedValue(Object.assign(new Error(`fail ${SECRET}`), { status: 503 }));
        await pressKnowledgeBase();
        // Меню пишет и чужие предупреждения (в конце месяца — окно пожеланий на следующий),
        // поэтому считаем только запись о гиде.
        const guideWarns = warn.mock.calls.filter((c) => String(c[1] ?? c[0]).startsWith("Guide link"));
        expect(guideWarns).toHaveLength(1);
        expect(JSON.stringify(warn.mock.calls)).not.toContain("SECRET-TOKEN");
    });

    it.each([
        ["http://", "http://guide.playphoto.com.ua/g/x"],
        ["чужий хост", "https://evil.example.com/g/x"],
        ["сміття", "not a url"],
    ])("небезпечна ланка (%s) → лише канал", async (_n, url) => {
        getGuideLink.mockResolvedValue({ url, expiresAt: "2026-12-20T00:00:00Z" });
        const calls = await pressKnowledgeBase();
        expect(urlButtons(calls)).toEqual([{ text: STAFF_TEXTS["channel-btn-join"], url: "https://t.me/+invite" }]);
        expect(JSON.stringify(warn.mock.calls)).not.toContain(url);
    });

    it("Telegram 400 на клавіатурі з гідом → повтор лише з каналом", async () => {
        failGuideSend = true;
        const calls = await pressKnowledgeBase();
        const sends = calls.filter((c) => c.method === "sendMessage");
        expect(sends).toHaveLength(2);
        expect(urlButtons([sends[1]!])).toEqual([{ text: STAFF_TEXTS["channel-btn-join"], url: "https://t.me/+invite" }]);
    });

    it("без awsEmployeePublicId → лише канал, API не викликається", async () => {
        findWithStaffProfileByTelegramId.mockResolvedValue({
            id: "u1",
            staffProfile: { id: "sp1", isActive: true, awsEmployeePublicId: null },
        });
        const calls = await pressKnowledgeBase();
        expect(getGuideLink).not.toHaveBeenCalled();
        expect(urlButtons(calls)).toEqual([{ text: STAFF_TEXTS["channel-btn-join"], url: "https://t.me/+invite" }]);
    });

    it("лише гід → текст без «посилання на базу знань»", async () => {
        createInviteLink.mockResolvedValue(null);
        const calls = await pressKnowledgeBase();
        const send = calls.find((c) => c.method === "sendMessage");
        expect(send?.payload.text).toBe(STAFF_TEXTS["guide-link-note"]);
    });
});
