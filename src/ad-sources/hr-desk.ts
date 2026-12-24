import type { Api } from "grammy";
import logger from "../core/logger.js";
import type { AwsBusinessClient } from "../services/aws-business-client.js";
import { startPolling } from "../utils/polling.js";
import { finishUnreachableAlert } from "./admin-alerts.js";
import { createCardSync } from "./card-changes.js";
import { createCardDelivery } from "./card-delivery.js";
import { finishConnectionAlerts, setAlertApi } from "./connection-alerts.js";
import { confirmHrUsername } from "./connection.js";
import { onceApi } from "./once-api.js";
import { describeError, type AdTouchDelivered } from "./outbox.js";
import { remindHr } from "./reminder.js";

const POLL_MS = 60_000;

/** Всё, что бот пишет HR и админам об обращениях. Запускать только при включённом приёме. */
export function startHrDesk(
    botApi: Api,
    client: AwsBusinessClient,
): { onDelivered: AdTouchDelivered; stop: ReturnType<typeof startPolling>["stop"] } {
    const api = onceApi(botApi.token);
    setAlertApi(api, () => confirmHrUsername(api));
    const syncCards = createCardSync(api, client);
    let problem: string | null = null;
    const { stop } = startPolling(
        async () => {
            await syncCards();
            await finishConnectionAlerts();
            await finishUnreachableAlert(api);
            // Пауза между попытками — ещё не успех: та же причина после неё новой строки не даёт.
            if (!(await remindHr(api, client)) || problem === null) return;
            logger.info({ event: "ad_reminder.settled" }, "HR reminder for today is settled after earlier failures");
            problem = null;
        },
        POLL_MS,
        (error) => {
            const reason = describeError(error);
            if (reason !== problem) logger.warn({ event: "ad_reminder.failed", reason }, "HR reminder failed, will retry");
            problem = reason;
        },
    );
    return { onDelivered: createCardDelivery(api, client), stop };
}
