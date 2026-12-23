import type { MyContext } from "../types/context.js";
import { logBusinessEvent } from "../core/log-events.js";
import { describeError, enqueueTouch } from "./outbox.js";

/** Код размещения из ссылки `?start=p_<код>`; выдаёт его вебапп — 8 знаков. */
const PLACEMENT_PAYLOAD = /^p_([a-z0-9]{8})$/u;
/** Дольше меню кандидата очередь не ждёт; запись при этом продолжается. */
const ENQUEUE_WAIT_MS = 2_000;

/** Записывает вход по ссылке размещения. Никогда не бросает: `/start` важнее учёта. */
export async function recordAdLinkStart(ctx: MyContext, payload: unknown): Promise<void> {
    const placementCode = typeof payload === "string" ? PLACEMENT_PAYLOAD.exec(payload)?.[1] : undefined;
    const { from, message } = ctx;
    if (!placementCode || !from || !message) return;

    const log = (result: "success" | "failed", reasonCode?: string) =>
        logBusinessEvent({
            event: "candidate.ad_link.tracked",
            level: result === "success" ? "info" : "error",
            telegramId: from.id,
            actorType: "candidate",
            actorRole: "candidate",
            result,
            reasonCode,
            module: "ad-sources",
            operation: "start",
            updateId: ctx.update.update_id,
            safeContext: { placementCode },
        });

    const saved = enqueueTouch({
        // Повтор того же апдейта несёт тот же номер сообщения.
        key: `bot:${from.id}:${message.message_id}`,
        telegramId: String(from.id),
        username: from.username ?? null,
        name: [from.first_name, from.last_name].filter(Boolean).join(" "),
        channel: "BOT",
        at: new Date(message.date * 1000).toISOString(),
        placementCode,
    }).then(
        () => log("success"),
        (error: unknown) => log("failed", describeError(error)),
    );

    let timer: NodeJS.Timeout | undefined;
    await Promise.race([saved, new Promise((resolve) => { timer = setTimeout(resolve, ENQUEUE_WAIT_MS); })]);
    clearTimeout(timer);
}
