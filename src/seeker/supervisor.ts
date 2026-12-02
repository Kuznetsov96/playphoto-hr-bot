import logger from "../core/logger.js";
import { ReaderFatalError } from "./reader.js";
import type { ReaderPort } from "./reader.js";
import { LOCK_RENEW_MS, acquireLock, haltKey, releaseLock, renewLock } from "./runtime.js";
import type { SeekerRedis } from "./runtime.js";

/**
 * Життєвий цикл читача: замок → підключення → проходи черги / очищення → зупинка.
 * Завжди не більше одного підключення: новий читач створюється лише після stop() попереднього.
 */

export const LOCK_LOST_NOTICE = "Читач зупинився: втрачено блокування, пробую знову";
export const fatalNotice = (code: string) => `Читач відключився, пошук зупинено. Причина: ${code}`;

export interface SupervisorTimings {
    lockRetryMs: number;
    lockLostPauseMs: number;
    renewMs: number;
    actionsMs: number;
    purgeMs: number;
}

const DEFAULT_TIMINGS: SupervisorTimings = {
    lockRetryMs: 15_000,
    lockLostPauseMs: 60_000,
    renewMs: LOCK_RENEW_MS,
    actionsMs: 5_000,
    purgeMs: 24 * 60 * 60_000,
};

export interface SupervisorDeps {
    redis: SeekerRedis;
    holder: string;
    session: string;
    stopSignal: Promise<void>;
    createReader(): ReaderPort;
    /** Підключає читача і вішає обробники; hooks.onFatal — мертва сесія поза запитами. */
    startReader(reader: ReaderPort, hooks: { onFatal: (err: ReaderFatalError) => void }): Promise<void>;
    /** Один прохід черги вступів/виходів. */
    actionsPass(reader: ReaderPort): Promise<void>;
    purge(): Promise<void>;
    /** Повідомлення в групу через Bot API. */
    notifyGroup(text: string): Promise<void>;
    timings?: Partial<SupervisorTimings>;
}

type Outcome = { kind: "stopped" } | { kind: "lost" } | { kind: "retry" } | { kind: "fatal"; err: ReaderFatalError };

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function superviseSeeker(d: SupervisorDeps): Promise<"halted" | "stopped"> {
    const t = { ...DEFAULT_TIMINGS, ...d.timings };
    let stopped = false;
    void d.stopSignal.then(() => { stopped = true; });
    const pause = (ms: number) =>
        Promise.race([new Promise<void>((resolve) => setTimeout(resolve, ms)), d.stopSignal]);
    const halt = haltKey(d.session);
    let lostNoticeSent = false;

    while (!stopped) {
        if (await d.redis.exists(halt)) {
            logger.warn({ event: "seeker.halted" }, "seeker halted for this session, idle until stop");
            return "halted";
        }
        if (!(await acquireLock(d.redis, d.holder))) {
            logger.info({ event: "seeker.lock_busy" }, "seeker lock held by another process, waiting");
            await pause(t.lockRetryMs);
            continue;
        }
        logger.info({ event: "seeker.lock_acquired" }, "seeker lock acquired");

        const outcome = await runSession(d, t);

        if (outcome.kind === "fatal") {
            logger.error({ event: "seeker.fatal", code: outcome.err.code }, "seeker session unusable, halting");
            // NX і без TTL: повідомлення в групу — один раз на сесію, навіть після перезапусків.
            const first = (await d.redis.set(halt, JSON.stringify({ code: outcome.err.code, at: new Date().toISOString() }), "NX").catch(() => null)) === "OK";
            if (first) await d.notifyGroup(fatalNotice(outcome.err.code)).catch((e) => logger.error({ event: "seeker.notice_failed", error: errText(e) }, "seeker notice failed"));
            await releaseLock(d.redis, d.holder).catch(() => false);
            return "halted";
        }
        if (outcome.kind === "stopped") {
            await releaseLock(d.redis, d.holder).catch((e) => logger.warn({ event: "seeker.lock_release_failed", error: errText(e) }, "seeker lock release failed"));
            return "stopped";
        }
        if (outcome.kind === "retry") {
            // Не підключились (мережа тощо): замок віддаємо, пробуємо після паузи.
            await releaseLock(d.redis, d.holder).catch(() => false);
            await pause(t.lockLostPauseMs);
            continue;
        }
        // Замок втрачено: читача вже зупинено; повідомляємо групу один раз за процес і пробуємо знову.
        if (!lostNoticeSent) {
            lostNoticeSent = true;
            await d.notifyGroup(LOCK_LOST_NOTICE).catch((e) => logger.error({ event: "seeker.notice_failed", error: errText(e) }, "seeker notice failed"));
        }
        await pause(t.lockLostPauseMs);
    }
    return "stopped";
}

async function runSession(d: SupervisorDeps, t: SupervisorTimings): Promise<Outcome> {
    const reader = d.createReader();
    let done = false;
    let resolveEnd!: (o: Outcome) => void;
    const ended = new Promise<Outcome>((resolve) => { resolveEnd = resolve; });
    const end = (o: Outcome) => {
        if (done) return;
        done = true;
        resolveEnd(o);
    };
    void d.stopSignal.then(() => end({ kind: "stopped" }));
    const timers: NodeJS.Timeout[] = [];

    // Продовження замка: не вдалося (чужий або Redis недоступний) — читач зупиняється негайно.
    timers.push(setInterval(() => {
        renewLock(d.redis, d.holder).then(
            (ok) => {
                if (!ok) {
                    logger.error({ event: "seeker.lock_lost" }, "seeker lock is not ours, stopping reader");
                    end({ kind: "lost" });
                }
            },
            (err) => {
                logger.error({ event: "seeker.lock_lost", error: errText(err) }, "seeker lock renewal failed, stopping reader");
                end({ kind: "lost" });
            },
        );
    }, t.renewMs));

    const onFatal = (err: ReaderFatalError) => end({ kind: "fatal", err });
    const started = d.startReader(reader, { onFatal }).then(
        () => true,
        (err) => {
            if (err instanceof ReaderFatalError) onFatal(err);
            else {
                logger.error({ event: "seeker.start_failed", error: errText(err) }, "seeker reader failed to start");
                end({ kind: "retry" });
            }
            return false;
        },
    );

    if ((await Promise.race([started, ended.then(() => false)])) && !done) {
        logger.info({ event: "seeker.ready" }, "seeker connected and listening");
        let running = false;
        const pass = async () => {
            if (running || done) return;
            running = true;
            try {
                await d.actionsPass(reader);
            } catch (err) {
                if (err instanceof ReaderFatalError) onFatal(err);
                else logger.error({ event: "seeker.actions_failed", error: errText(err) }, "seeker chat actions failed");
            } finally {
                running = false;
            }
        };
        const purge = () => d.purge().catch((err) => logger.error({ event: "seeker.purge_failed", error: errText(err) }, "seeker purge failed"));
        timers.push(setInterval(() => void pass(), t.actionsMs));
        timers.push(setInterval(() => void purge(), t.purgeMs));
        void purge();
    }

    const outcome = await ended;
    for (const timer of timers) clearInterval(timer);
    await reader.stop();
    logger.info({ event: "seeker.stopped", reason: outcome.kind }, "seeker reader stopped");
    return outcome;
}
