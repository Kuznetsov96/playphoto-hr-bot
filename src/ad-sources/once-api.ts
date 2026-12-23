import { Api, type ApiClientOptions, type Transformer } from "grammy";
import { chatLogTransformer } from "../middleware/chat-logger.js";
import { installBlocklistOutgoingGuard } from "../services/telegram-blocklist-outgoing.js";

/**
 * Как `bot.api`, но без повторов внутри: один вызов — один запрос, и отказ Telegram виден сразу.
 * С `autoRetry` отказ прятался бы за ожиданием, а оборванный запрос ушёл бы второй раз. Повторять
 * ли, решает тот, кто отправляет.
 */
export function onceApi(token: string, options?: ApiClientOptions): Api {
    const api = new Api(token, options);
    api.config.use(logUnlessRefused);
    // Снаружи журнала: запроса не было — записывать нечего.
    api.config.use(respectRetryAfter());
    installBlocklistOutgoingGuard(api);
    return api;
}

/** Отказ Telegram в ChatLog выглядел бы отправленным сообщением, по строке на каждый повтор. */
const logUnlessRefused: Transformer = async (prev, method, payload, signal) => {
    const outcome = prev(method, payload, signal);
    const response = await outcome.catch(() => null);
    return response?.ok === false ? response : chatLogTransformer(() => outcome as never, method, payload, signal);
};

/** После 429 до названного срока запросов не делаем ни в один чат: вызов сразу получает тот же отказ. */
function respectRetryAfter(): Transformer {
    let until = 0;
    return async (prev, method, payload, signal) => {
        const seconds = Math.ceil((until - Date.now()) / 1000);
        if (seconds > 0) {
            return { ok: false, error_code: 429, description: `Too Many Requests: retry after ${seconds}`, parameters: { retry_after: seconds } };
        }
        const response = await prev(method, payload, signal);
        if (!response.ok && response.parameters?.retry_after) {
            until = Math.max(until, Date.now() + response.parameters.retry_after * 1000);
        }
        return response;
    };
}
