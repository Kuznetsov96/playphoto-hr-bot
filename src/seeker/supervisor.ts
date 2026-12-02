import logger from "../core/logger.js";
import { FATAL_SESSION_CODES, ReaderFatalError } from "./reader.js";
import type { ReaderPort } from "./reader.js";
import { LOCK_RENEW_MS, acquireLock, haltKey, releaseLock, renewLock } from "./runtime.js";
import type { SeekerRedis } from "./runtime.js";

/**
 * Життєвий цикл читача: замок → підключення → проходи черги / очищення → зупинка.
 * Завжди не більше одного підключення: новий читач створюється лише після stop() попереднього.
 */

export const LOCK_LOST_NOTICE = "Читач зупинився: втрачено блокування, пробую знову";
export const CONNECTION_LOST_NOTICE = "Читач втратив зв'язок, пробую перепідключитись";

/**
 * Лише ці коди означають мертву сесію і ставлять постійний ключ зупинки.
 * Решта (напр. HEALTH_CHECK_FAILED — довгий збій мережі) — перепідключення з паузою.
 */
export const HALT_CODES: ReadonlySet<string> = new Set([...FATAL_SESSION_CODES, "AUTH_KEY_BROKEN"]);
export const fatalNotice = (code: string) => `Читач відключився, пошук зупинено. Причина: ${code}`;

export interface SupervisorTimings {
    lockRetryMs: number;
    lockLostPauseMs: number;
    renewMs: number;
    actionsMs: number;
    purgeMs: number;
    backoffBaseMs: number;
    backoffMaxMs: number;
    /** Сесія, що прожила стільки, вважається здоровою: пауза знову з backoffBaseMs. */
    healthySessionMs: number;
}

const DEFAULT_TIMINGS: SupervisorTimings = {
    lockRetryMs: 15_000,
    lockLostPauseMs: 60_000,
    renewMs: LOCK_RENEW_MS,
    actionsMs: 5_000,
    purgeMs: 24 * 60 * 60_000,
    backoffBaseMs: 60_000,
    backoffMaxMs: 15 * 60_000,
    healthySessionMs: 60 * 60_000,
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

type Outcome = { kind: "stopped" } | { kind: "lost" } | { kind: "retry"; unhealthy: boolean } | { kind: "fatal"; err: ReaderFatalError };

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function superviseSeeker(d: SupervisorDeps): Promise<"halted" | "stopped"> {
    const t = { ...DEFAULT_TIMINGS, ...d.timings };
    let stopped = false;
    void d.stopSignal.then(() => { stopped = true; });
    const pause = (ms: number) =>
        Promise.race([new Promise<void>((resolve) => setTimeout(resolve, ms)), d.stopSignal]);
    const halt = haltKey(d.session);
    let lostNoticeSent = false;
    let connectionNoticeSent = false;
    let backoff = t.backoffBaseMs;
    /** Пауза перед повтором: 60 с, далі вдвічі довше, не більше 15 хв. */
    const backOff = async () => {
        const ms = backoff;
        backoff = Math.min(backoff * 2, t.backoffMaxMs);
        await pause(ms);
    };

    while (!stopped) {
        let halted: boolean;
        let locked: boolean;
        try {
            halted = (await d.redis.exists(halt)) > 0;
            locked = halted ? false : await acquireLock(d.redis, d.holder);
        } catch (err) {
            // Redis недоступний: не падаємо, пробуємо знову після паузи.
            logger.error({ event: "seeker.redis_unavailable", error: errText(err) }, "seeker redis unavailable, retrying");
            await backOff();
            continue;
        }
        if (halted) {
            logger.warn({ event: "seeker.halted" }, "seeker halted for this session, idle until stop");
            return "halted";
        }
        if (!locked) {
            logger.info({ event: "seeker.lock_busy" }, "seeker lock held by another process, waiting");
            await pause(t.lockRetryMs);
            continue;
        }
        logger.info({ event: "seeker.lock_acquired" }, "seeker lock acquired");

        const startedAt = Date.now();
        const outcome = await runSession(d, t);
        if (Date.now() - startedAt >= t.healthySessionMs) backoff = t.backoffBaseMs;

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
            // Не підключились або зв'язок довго не працює: замок віддаємо, новий читач — після паузи.
            await releaseLock(d.redis, d.holder).catch(() => false);
            if (outcome.unhealthy && !connectionNoticeSent) {
                connectionNoticeSent = true;
                await d.notifyGroup(CONNECTION_LOST_NOTICE).catch((e) => logger.error({ event: "seeker.notice_failed", error: errText(e) }, "seeker notice failed"));
            }
            await backOff();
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

    const onFatal = (err: ReaderFatalError) => {
        if (HALT_CODES.has(err.code)) end({ kind: "fatal", err });
        else {
            logger.warn({ event: "seeker.reconnect", code: err.code }, "seeker reader unhealthy, reconnecting");
            end({ kind: "retry", unhealthy: true });
        }
    };
    const started = d.startReader(reader, { onFatal }).then(
        () => true,
        (err) => {
            if (err instanceof ReaderFatalError) onFatal(err);
            else {
                logger.error({ event: "seeker.start_failed", error: errText(err) }, "seeker reader failed to start");
                end({ kind: "retry", unhealthy: false });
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
