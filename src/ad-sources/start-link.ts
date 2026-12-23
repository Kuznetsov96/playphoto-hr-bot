import type { MyContext } from "../types/context.js";
import { ADMIN_IDS, HR_BUSINESS_TELEGRAM_ID } from "../config.js";
import { logBusinessEvent } from "../core/log-events.js";
import type { AdTouchPayload } from "./contract.js";
import { describeError, enqueueTouch } from "./outbox.js";

/** Код размещения из ссылки `?start=p_<код>`; выдаёт его вебапп — 8 знаков. */
const PLACEMENT_PAYLOAD = /^p_([a-z0-9]{8})$/u;
/** Дольше меню кандидата очередь не ждёт; запись при этом продолжается. */
const ENQUEUE_WAIT_MS = 2_000;
const ENQUEUE_RETRY_MS = 5_000;

/** Записывает вход по ссылке размещения. Никогда не бросает: `/start` важнее учёта. */
export async function recordAdLinkStart(ctx: MyContext, payload: unknown): Promise<void> {
    const placementCode = typeof payload === "string" ? PLACEMENT_PAYLOAD.exec(payload)?.[1] : undefined;
    const { from, message } = ctx;
    if (!placementCode || !from || !message) return;
    // Администратор и HR проверяют свою ссылку: в отчёте они выглядели бы кандидатами.
    if (ADMIN_IDS.includes(from.id) || from.id === HR_BUSINESS_TELEGRAM_ID) return;

    const log = (result: "success" | "retrying" | "failed", reasonCode?: string) =>
        logBusinessEvent({
            event: "candidate.ad_link.tracked",
            level: ({ success: "info", retrying: "warn", failed: "error" } as const)[result],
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

    const touch: AdTouchPayload = {
        // Повтор того же апдейта несёт тот же номер сообщения.
        key: `bot:${from.id}:${message.message_id}`,
        telegramId: String(from.id),
        username: from.username ?? null,
        name: [from.first_name, from.last_name].filter(Boolean).join(" "),
        channel: "BOT",
        at: new Date(message.date * 1000).toISOString(),
        placementCode,
    };
    const saved = enqueueTouch(touch).then(
        () => log("success"),
        (error: unknown) => {
            log("retrying", describeError(error));
            // Один повтор в фоне: меню его не ждёт.
            setTimeout(() => {
                enqueueTouch(touch).then(
                    () => log("success"),
                    (again: unknown) => log("failed", describeError(again)),
                );
            }, ENQUEUE_RETRY_MS);
        },
    );

    let timer: NodeJS.Timeout | undefined;
    await Promise.race([saved, new Promise((resolve) => { timer = setTimeout(resolve, ENQUEUE_WAIT_MS); })]);
    clearTimeout(timer);
}
