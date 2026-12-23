import { autoRetry } from "@grammyjs/auto-retry";
import { Api, type ApiClientOptions } from "grammy";
import { chatLogTransformer } from "../middleware/chat-logger.js";
import { installBlocklistOutgoingGuard } from "../services/telegram-blocklist-outgoing.js";

/**
 * Как `bot.api`, но оборванный запрос не повторяется сам: Telegram мог его принять, и человек
 * получил бы то же сообщение ещё раз. Повторять ли, решает тот, кто отправляет.
 */
export function onceApi(token: string, options?: ApiClientOptions): Api {
    const api = new Api(token, options);
    api.config.use(autoRetry({ rethrowHttpErrors: true }));
    api.config.use(chatLogTransformer);
    installBlocklistOutgoingGuard(api);
    return api;
}
