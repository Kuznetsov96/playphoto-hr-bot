import logger from "../core/logger.js";
import type { AwsBusinessClient } from "../services/aws-business-client.js";
import { startPolling } from "../utils/polling.js";
import { within } from "../utils/within.js";
import type { AdMarkers } from "./contract.js";
import { describeError } from "./outbox.js";

/** Последняя удачная копия меток. Обновляется по таймеру, а не сообщением: метка нового поста нужна уже первому написавшему. */

const REFRESH_MS = 60_000;
const FIRST_LOAD_WAIT_MS = 3_000;

type MarkerClient = Pick<AwsBusinessClient, "getAdMarkers">;

let copy: AdMarkers | null = null;
let loading: Promise<void> | null = null;

/** Не бросает: при сбое остаётся прежняя копия. */
export function refreshMarkers(client: MarkerClient): Promise<void> {
    loading ??= client
        .getAdMarkers()
        .then(
            (markers) => { copy = markers; },
            (error: unknown) => logger.warn({ reason: describeError(error) }, "Ad markers not refreshed, keeping the last copy"),
        )
        .finally(() => { loading = null; });
    return loading;
}

export function startMarkerRefresh(client: MarkerClient): ReturnType<typeof startPolling> {
    void refreshMarkers(client);
    return startPolling(() => refreshMarkers(client), REFRESH_MS, () => undefined);
}

/** `null` — меток ещё ни разу не было. Ждёт только самую первую загрузку, и то недолго. */
export async function currentMarkers(): Promise<AdMarkers | null> {
    if (copy === null && loading !== null) await within(loading, FIRST_LOAD_WAIT_MS);
    return copy;
}
