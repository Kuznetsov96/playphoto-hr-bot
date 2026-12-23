import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { vi } from "vitest";

export const tooMany = (seconds: number) => ({
    error_code: 429, description: `Too Many Requests: retry after ${seconds}`, parameters: { retry_after: seconds },
});
export const INTERNAL = { error_code: 500, description: "Internal Server Error" };
export const FORBIDDEN = { error_code: 403, description: "Forbidden: bot was blocked by the user" };
export const BAD_REQUEST = { error_code: 400, description: "Bad Request: can't parse entities" };
type Answer = { error_code: number; description: string } | "html502" | "late" | "drop";

/** Сроки ожидания в этих тестах истекают по команде сервера, а не по часам: загруженная машина их не сдвинет. */
const deadlines = new Set<AbortController>();
const expire = () => {
    for (const deadline of deadlines) deadline.abort(new DOMException("Timed out", "TimeoutError"));
    deadlines.clear();
};

/** Telegram как настоящий HTTP-сервер: ответы разбирает grammY, а не тест. Память бота о карточках живёт дольше теста: номера сообщений в одном файле не повторять. */
export async function telegramServer(messageId = 100) {
    const requests: { method: string; chatId: number; body: any }[] = [];
    let answers: Answer[] = [];
    const respond = (response: ServerResponse, method: string) => {
        const answer = answers.shift();
        const accept = () => response.end(JSON.stringify({ ok: true, result: method === "sendMessage" ? { message_id: ++messageId } : true }));
        if (answer === undefined) accept();
        else if (answer === "drop") response.socket!.destroy();
        // Запрос принят, но ответа бот уже не дождётся.
        else if (answer === "late") expire();
        else if (answer === "html502") response.writeHead(502, { "content-type": "text/html" }).end("<html><h1>502 Bad Gateway</h1></html>");
        else response.writeHead(answer.error_code, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, ...answer }));
    };
    const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk) => chunks.push(chunk)).on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
            const method = request.url!.split("/").at(-1)!;
            requests.push({ method, chatId: body.chat_id, body });
            respond(response, method);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return {
        requests,
        options: { apiRoot: `http://127.0.0.1:${port}` },
        /** Ответы на следующие запросы; кончились — успех. */
        answer: (...next: Answer[]) => { answers = next; },
        sent: (chatId: number) => requests.filter((request) => request.method === "sendMessage" && request.chatId === chatId).length,
        close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
    };
}

/** Срок ожидания истекает, только когда сервер отвечает `late`. */
export function deadlinesByServer(): void {
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
        const deadline = new AbortController();
        deadlines.add(deadline);
        return deadline.signal;
    });
}

/** Часы процесса вперёд: паузу Telegram ждать не нужно. */
export function clockAhead(ms: number): void {
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + ms);
}
