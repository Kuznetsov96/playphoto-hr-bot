import { run } from "@grammyjs/runner";
import type { Bot } from "grammy";
import { confirmStoredConnection, reportIntakeOff } from "../ad-sources/connection.js";
import { startMarkerRefresh } from "../ad-sources/marker-cache.js";
import { BUSINESS_DATA_SOURCE, HR_INTAKE_ENABLED, SUPPORT_THREADS_ENABLED } from "../config.js";
import { finishHrUpdates } from "../middleware/hr-business-gate.js";
import { awsBusinessClient } from "../services/aws-business-client.js";
import { allowedUpdates } from "./allowed-updates.js";
import logger from "./logger.js";

const HR_STOP_TIMEOUT_MS = 5_000;

/** Приём обновлений вместе с тем, что нужно чатам HR до первого из них и после последнего. */
export function startReceiving(bot: Bot<any>): { isRunning(): boolean; stop(): Promise<void> } {
    logger.info({ event: "hr_intake.status", enabled: HR_INTAKE_ENABLED }, "HR chat intake");
    let markers: ReturnType<typeof startMarkerRefresh> | undefined;
    if (HR_INTAKE_ENABLED) {
        // Накопленные за простой сообщения HR придут сразу: метки и подключение запрашиваем раньше.
        markers = startMarkerRefresh(awsBusinessClient);
        void confirmStoredConnection(bot.api);
    } else if (BUSINESS_DATA_SOURCE === "aws") {
        reportIntakeOff();
    }

    const runner = run(bot, {
        runner: {
            fetch: { allowed_updates: allowedUpdates({ supportThreads: SUPPORT_THREADS_ENABLED, hrIntake: HR_INTAKE_ENABLED }) },
        },
    });
    return {
        isRunning: () => runner.isRunning(),
        async stop() {
            if (runner.isRunning()) await runner.stop();
            const lost = await finishHrUpdates(HR_STOP_TIMEOUT_MS);
            if (lost > 0) logger.error({ event: "hr_intake.lost", count: lost }, "HR messages not recorded before shutdown");
            if (markers) clearInterval(markers.timer);
        },
    };
}
