import { Api, Bot } from "grammy";

type Reply = { error_code: number; description: string } | Error | "hang" | "lost";
type Call = { method: string; payload: any };

/** Настоящий grammY поверх ненастоящего Telegram: помнит вызовы и то, что сейчас видно в чатах. */
export function fakeTelegram() {
    const calls: Call[] = [];
    /** Ответы на следующие вызовы метода; кончились — успех. */
    const replies = new Map<string, Reply[]>();
    const messages = new Map<string, { text: string; keyboard: any[][] }>();
    const state = { before: async (_call: Call) => {} };
    let lastId = 100;
    const transformer = async (_prev: unknown, method: string, payload: any, signal?: AbortSignal): Promise<any> => {
        calls.push({ method, payload: structuredClone(payload) });
        await state.before({ method, payload });
        const reply = replies.get(method)?.shift();
        if (reply === "hang") return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new Error("aborted"))));
        if (reply instanceof Error) throw reply;
        if (reply && reply !== "lost") return { ok: false, ...reply };
        if (method === "answerCallbackQuery") return { ok: true, result: true };
        const keyboard = payload.reply_markup?.inline_keyboard ?? [];
        if (method === "sendMessage") {
            messages.set(`${payload.chat_id}:${++lastId}`, { text: payload.text, keyboard });
            // Дошло, но ответа бот не увидел: то же, что падение до записи номера.
            if (reply === "lost") throw new Error("connection reset");
            return { ok: true, result: { message_id: lastId } };
        }
        const shown = messages.get(`${payload.chat_id}:${payload.message_id}`);
        if (!shown) return { ok: false, error_code: 400, description: "Bad Request: message to edit not found" };
        const next = { text: payload.text ?? shown.text, keyboard };
        if (JSON.stringify(next) === JSON.stringify(shown)) {
            return { ok: false, error_code: 400, description: "Bad Request: message is not modified" };
        }
        messages.set(`${payload.chat_id}:${payload.message_id}`, next);
        return { ok: true, result: true };
    };
    const api = new Api("1:test");
    api.config.use(transformer as any);
    return {
        api, calls, messages, state,
        of: (method: string) => calls.filter((call) => call.method === method).map((call) => call.payload),
        fail: (method: string, ...next: Reply[]) => { replies.set(method, next); },
        chat: (chatId: number) => [...messages].filter(([key]) => key.startsWith(`${chatId}:`)).map(([, message]) => message),
        bot() {
            const bot = new Bot("1:test", { botInfo: { id: 1, is_bot: true, first_name: "Бот", username: "b" } as any });
            bot.api.config.use(transformer as any);
            return bot;
        },
    };
}
export const FORBIDDEN = { error_code: 403, description: "Forbidden: bot can't initiate conversation with a user" };
export const labels = (keyboard: any[][]) => keyboard.map((row) => row.map((button) => button.text));
