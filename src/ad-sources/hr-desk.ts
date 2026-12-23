import type { Api } from "grammy";
import logger from "../core/logger.js";
import type { AwsBusinessClient } from "../services/aws-business-client.js";
import { startPolling } from "../utils/polling.js";
import { finishDisconnectAlert, setAlertApi } from "./admin-alerts.js";
import { createCardDelivery } from "./card-delivery.js";
import { describeError, type AdTouchDelivered } from "./outbox.js";
import { remindHr } from "./reminder.js";

const POLL_MS = 60_000;

/** Всё, что бот пишет HR и админам об обращениях. Запускать только при включённом приёме. */
export function startHrDesk(
    api: Api,
    client: AwsBusinessClient,
): { onDelivered: AdTouchDelivered; stop: ReturnType<typeof startPolling>["stop"] } {
    setAlertApi(api);
    const { stop } = startPolling(
        async () => {
            await finishDisconnectAlert();
            await remindHr(api, client);
        },
        POLL_MS,
        (error) => logger.warn({ event: "ad_reminder.failed", reason: describeError(error) }, "HR reminder failed, will retry"),
    );
    return { onDelivered: createCardDelivery(api, client), stop };
}
