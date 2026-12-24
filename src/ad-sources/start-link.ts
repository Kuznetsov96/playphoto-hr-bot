import type { MyContext } from "../types/context.js";
import { ADMIN_IDS, HR_BUSINESS_TELEGRAM_ID } from "../config.js";
import { logBusinessEvent } from "../core/log-events.js";
import logger from "../core/logger.js";
import prisma from "../db/core.js";
import { kyivClock } from "../utils/kyiv-clock.js";
import type { AdTouchPayload } from "./contract.js";
import { lockDialog } from "./dialog.js";
import { describeError, enqueueTouch } from "./outbox.js";

/** Код размещения из ссылки `?start=p_<код>`; выдаёт его вебапп — 8 знаков. */
const PLACEMENT_PAYLOAD = /^p_([a-z0-9]{8})$/u;
/** Дольше меню кандидата очередь не ждёт; запись при этом продолжается. */
const ENQUEUE_WAIT_MS = 2_000;
const ENQUEUE_RETRY_MS = 5_000;
/** Разных ссылок от одного человека за день: ссылка открыта всем, и код в ней можно выдумать. */
const MAX_LINKS_PER_DAY = 10;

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

    const at = new Date(message.date * 1000);
    const touch: AdTouchPayload = {
        // Одно касание на ссылку в день; у повтора того же апдейта день тот же.
        key: `bot:${from.id}:${placementCode}:${kyivClock(at).day}`,
        telegramId: String(from.id),
        username: from.username ?? null,
        name: [from.first_name, from.last_name].filter(Boolean).join(" "),
        channel: "BOT",
        at: at.toISOString(),
        placementCode,
    };
    const done = (outcome: StartOutcome) => {
        if (outcome === "new") log("success");
        if (outcome === "capped") logger.warn({ event: "candidate.ad_link.capped", limit: MAX_LINKS_PER_DAY }, "Too many ad links from one person today, not counted");
    };
    const saved = saveStart(touch, from.id).then(
        done,
        (error: unknown) => {
            log("retrying", describeError(error));
            // Один повтор в фоне: меню его не ждёт.
            setTimeout(() => {
                saveStart(touch, from.id).then(
                    done,
                    (again: unknown) => log("failed", describeError(again)),
                );
            }, ENQUEUE_RETRY_MS);
        },
    );

    let timer: NodeJS.Timeout | undefined;
    await Promise.race([saved, new Promise((resolve) => { timer = setTimeout(resolve, ENQUEUE_WAIT_MS); })]);
    clearTimeout(timer);
}

/** `known` — эта ссылка сегодня уже записана, `capped` — за день слишком много разных. */
type StartOutcome = "new" | "known" | "capped";

function saveStart(touch: AdTouchPayload, telegramId: number): Promise<StartOutcome> {
    return prisma.$transaction(async (tx) => {
        // Иначе одновременные нажатия насчитали бы одно и то же и все прошли.
        await lockDialog(tx, telegramId);
        if (await tx.adTouchOutbox.findUnique({ where: { key: touch.key }, select: { id: true } })) return "known";
        const today = await tx.adTouchOutbox.count({
            where: { key: { startsWith: `bot:${telegramId}:`, endsWith: `:${kyivClock(new Date(touch.at)).day}` } },
        });
        if (today >= MAX_LINKS_PER_DAY) return "capped";
        await enqueueTouch(touch, tx);
        return "new";
    });
}
