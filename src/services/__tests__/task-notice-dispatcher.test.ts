import { describe, expect, it, vi } from "vitest";
import { GrammyError, HttpError } from "grammy";
import { taskNoticeSchema } from "../aws-business-client.js";
import { createTaskNoticeDispatcher, renderTaskNotice, type TaskNoticeSentStore } from "../task-notice-dispatcher.js";

const notice = {
    publicId: "6f1c0000-0000-4000-8000-000000000001",
    telegramId: "900000001",
    title: "Card holder <Shark & Park>",
    urgent: false,
    due: "tomorrow",
    from: "Vitalii",
    silent: true,
    openUrl: "https://app.example/owner/tasks/6f1c0000-0000-4000-8000-0000000000aa",
};
const second = { ...notice, publicId: "6f1c0000-0000-4000-8000-000000000002", telegramId: "900000002" };

function fakeClient(items: unknown[], invalidPublicIds: string[] = []) {
    return {
        pendingTaskNotices: vi.fn().mockResolvedValue({ items, invalidPublicIds, unidentifiableCount: 0 }),
        markTaskNoticeDelivered: vi.fn().mockResolvedValue(undefined),
        markTaskNoticeFailed: vi.fn().mockResolvedValue(undefined),
    };
}

function memoryStore(): TaskNoticeSentStore {
    const sent = new Set<string>();
    return {
        has: vi.fn(async (id: string) => sent.has(id)),
        remember: vi.fn(async (id: string) => { sent.add(id); }),
    };
}

const tgError = (code: number, description = "x") =>
    new GrammyError("secret text", { ok: false, error_code: code, description }, "sendMessage", {});

function setup(items: unknown[], sendMessage = vi.fn().mockResolvedValue({ message_id: 1 }), store = memoryStore()) {
    const client = fakeClient(items);
    const dispatcher = createTaskNoticeDispatcher({ sendMessage } as never, client as never, store);
    return { client, sendMessage, store, dispatcher };
}

describe("TaskNoticeDispatcher", () => {
    it("renders English text and escapes what people typed", () => {
        expect(renderTaskNotice(notice)).toBe(
            "<b>New task</b>\nCard holder &lt;Shark &amp; Park&gt;\nDue tomorrow · from Vitalii",
        );
        expect(renderTaskNotice({ ...notice, urgent: true })).toMatch(/^<b>Urgent task<\/b>\n/u);
    });

    it("sends to the assignee with one Open task button, silently when asked", async () => {
        const { client, sendMessage, dispatcher } = setup([notice]);
        await dispatcher.runOnce();
        const [chat, , options] = sendMessage.mock.calls[0]!;
        expect(chat).toBe(900000001);
        expect(options).toMatchObject({
            parse_mode: "HTML",
            disable_notification: true,
            link_preview_options: { is_disabled: true },
        });
        expect(options.reply_markup.inline_keyboard).toEqual([[{ text: "Open task", url: notice.openUrl }]]);
        expect(client.markTaskNoticeDelivered).toHaveBeenCalledWith(notice.publicId);
    });

    it("keeps the sound when not silent", async () => {
        const { sendMessage, dispatcher } = setup([{ ...notice, silent: false }]);
        await dispatcher.runOnce();
        expect(sendMessage.mock.calls[0]![2].disable_notification).toBe(false);
    });

    it("does not send twice when the delivered mark was lost: only repeats the mark", async () => {
        const { client, sendMessage, dispatcher } = setup([notice]);
        client.markTaskNoticeDelivered.mockRejectedValueOnce(new Error("api down"));
        await dispatcher.runOnce();
        await dispatcher.runOnce();
        expect(sendMessage).toHaveBeenCalledTimes(1);
        expect(client.markTaskNoticeDelivered).toHaveBeenCalledTimes(2);
        expect(client.markTaskNoticeFailed).not.toHaveBeenCalled();
    });

    it("does not send twice even when Redis did not remember the message", async () => {
        const store: TaskNoticeSentStore = {
            has: vi.fn().mockResolvedValue(false),
            remember: vi.fn().mockRejectedValue(new Error("redis down")),
        };
        const { client, sendMessage, dispatcher } = setup([notice], undefined, store);
        client.markTaskNoticeDelivered.mockRejectedValueOnce(new Error("api down"));
        await dispatcher.runOnce();
        await dispatcher.runOnce();
        expect(sendMessage).toHaveBeenCalledTimes(1);
    });

    it("skips the notice when Redis cannot say whether it was sent", async () => {
        const store: TaskNoticeSentStore = { has: vi.fn().mockRejectedValue(new Error("down")), remember: vi.fn() };
        const { client, sendMessage, dispatcher } = setup([notice], undefined, store);
        await dispatcher.runOnce();
        expect(sendMessage).not.toHaveBeenCalled();
        expect(client.markTaskNoticeFailed).not.toHaveBeenCalled();
    });

    it.each([
        ["403", tgError(403, "Forbidden: bot was blocked by the user")],
        ["chat not found", tgError(400, "Bad Request: chat not found")],
    ])("reports %s as BLOCKED", async (_name, error) => {
        const { client, dispatcher } = setup([notice], vi.fn().mockRejectedValue(error));
        await dispatcher.runOnce();
        expect(client.markTaskNoticeFailed).toHaveBeenCalledWith(notice.publicId, "BLOCKED");
    });

    it("reports another Telegram refusal by its code only", async () => {
        const { client, dispatcher } = setup([notice], vi.fn().mockRejectedValue(tgError(400, "Card holder")));
        await dispatcher.runOnce();
        expect(client.markTaskNoticeFailed).toHaveBeenCalledWith(notice.publicId, "TG_400");
    });

    it.each([
        ["429", tgError(429)],
        ["502", tgError(502)],
        ["network", new HttpError("net", new Error("reset"))],
    ])("leaves the notice pending on a passing failure (%s) and goes on", async (_name, error) => {
        const send = vi.fn().mockRejectedValueOnce(error).mockResolvedValue({ message_id: 2 });
        const { client, dispatcher } = setup([notice, second], send);
        await dispatcher.runOnce();
        expect(client.markTaskNoticeFailed).not.toHaveBeenCalled();
        expect(client.markTaskNoticeDelivered).toHaveBeenCalledExactlyOnceWith(second.publicId);
    });

    it("reports rows that failed validation and survives a failed report", async () => {
        const client = fakeClient([second], ["bad-1"]);
        client.markTaskNoticeFailed.mockRejectedValueOnce(new Error("api down"));
        const sendMessage = vi.fn().mockResolvedValue({ message_id: 1 });
        await createTaskNoticeDispatcher({ sendMessage } as never, client as never, memoryStore()).runOnce();
        expect(client.markTaskNoticeFailed).toHaveBeenCalledWith("bad-1", "PAYLOAD_INVALID");
        expect(sendMessage).toHaveBeenCalledTimes(1);
    });

    it("accepts the contract row and rejects a non-https link or a non-numeric chat", () => {
        expect(taskNoticeSchema.safeParse(notice).success).toBe(true);
        expect(taskNoticeSchema.safeParse({ ...notice, openUrl: "http://x.example" }).success).toBe(false);
        expect(taskNoticeSchema.safeParse({ ...notice, telegramId: "@me" }).success).toBe(false);
    });
});
