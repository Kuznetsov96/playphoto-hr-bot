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
    const { stop } = startPolling(
        async () => {
            await syncCards();
            await finishConnectionAlerts();
            await finishUnreachableAlert(api);
            await remindHr(api, client);
        },
        POLL_MS,
        (error) => logger.warn({ event: "ad_reminder.failed", reason: describeError(error) }, "HR reminder failed, will retry"),
    );
    return { onDelivered: createCardDelivery(api, client), stop };
}
