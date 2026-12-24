import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createScratchDb, isTestDb } from "../../ad-sources/__tests__/helpers/scratch-db.js";
import { fakeTelegram, labels } from "../../ad-sources/__tests__/helpers/fake-telegram.js";
import { ENQUIRY, fakeWebapp } from "../../ad-sources/__tests__/helpers/fake-webapp.js";
import { HR_ID } from "../../ad-sources/__tests__/helpers/hr-chat.js";

/** Нажатие карточки проходит настоящую цепочку обработчиков бота, а не только свой. */
const config = vi.hoisted(() => {
    Object.assign(process.env, {
        AWS_HR_INTAKE_ENABLED: "true", HR_BUSINESS_TELEGRAM_ID: "900", BUSINESS_DATA_SOURCE: "aws",
        AWS_BUSINESS_API_URL: "http://127.0.0.1:9", AWS_BUSINESS_API_TOKEN: "t".repeat(32), ADMIN_IDS: "501",
    });
    return { HR_INTAKE_ENABLED: true };
});
vi.mock("../../config.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../config.js")>()),
    get HR_INTAKE_ENABLED() { return config.HR_INTAKE_ENABLED; },
}));

describe.skipIf(!isTestDb)("карточка HR в цепочке бота", () => {
    let db: Awaited<ReturnType<typeof createScratchDb>>;
    let prisma: typeof import("../../db/core.js").default;
    let handlers: typeof import("../index.js").handlers;
    let client: typeof import("../../services/aws-business-client.js").awsBusinessClient;
    let telegram: ReturnType<typeof fakeTelegram>;
    let save: ReturnType<typeof vi.spyOn>;

    beforeAll(async () => {
        db = await createScratchDb("hr_chain_test");
        process.env.DATABASE_URL = db.url;
        prisma = (await import("../../db/core.js")).default;
        client = (await import("../../services/aws-business-client.js")).awsBusinessClient;
        handlers = (await import("../index.js")).handlers;
        // Рабочий аккаунт HR одновременно действующая сотрудница: её чужие кнопки бот удаляет вместе с сообщением.
        await prisma.user.create({ data: { telegramId: BigInt(HR_ID), staffProfile: { create: { fullName: "HR", isActive: true } } } });
    }, 60_000);
    afterAll(async () => {
        await prisma?.$disconnect();
        await db?.drop();
    });
    beforeEach(async () => {
        config.HR_INTAKE_ENABLED = true;
        telegram = fakeTelegram();
        const webapp = fakeWebapp();
        save = vi.spyOn(client, "setAdDecision").mockImplementation((id, decision) => webapp.setAdDecision(id, decision) as any);
        await telegram.api.sendMessage(HR_ID, "New enquiry: Оля, @olya");
    });

    const press = async (from: number) => {
        const bot = telegram.bot();
        bot.use(async (ctx: any, next) => { ctx.session = {}; await next(); });
        bot.use(handlers as any);
        await bot.handleUpdate({
            update_id: 1,
            callback_query: {
                id: "q", chat_instance: "c", data: `ad:d:s:${ENQUIRY}`, from: { id: from, is_bot: false, first_name: "HR" },
                message: { message_id: 101, date: 1, chat: { id: HR_ID, type: "private", first_name: "HR" }, text: "New enquiry: Оля, @olya" },
            },
        } as any);
        return telegram.of("answerCallbackQuery");
    };
    const methods = () => new Set(telegram.calls.map(({ method }) => method));

    it("решение сохранено, защита сотрудниц карточку не удаляет", async () => {
        expect(await press(HR_ID)).toMatchObject([{ text: "Saved" }]);
        expect(save).toHaveBeenCalledTimes(1);
        expect(labels(telegram.chat(HR_ID)[0]!.keyboard)[0]![0]).toBe("✓ Suitable");
        expect(methods()).toEqual(new Set(["sendMessage", "answerCallbackQuery", "editMessageText"]));
    });

    it.each([HR_ID, 501, 777])("приём выключен, нажал %s: нейтральный ответ, вебапп и карточка не тронуты", async (from) => {
        config.HR_INTAKE_ENABLED = false;
        save.mockClear();
        expect(await press(from)).toMatchObject([{ text: "This notification is out of date.", show_alert: false }]);
        expect(save).not.toHaveBeenCalled();
        expect(methods()).toEqual(new Set(["sendMessage", "answerCallbackQuery"]));
    });
});
