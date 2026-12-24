/**
 * Цикл опитування з прапорцем «в польоті» (опитування не перекриваються в одному процесі) і
 * `stop`, що чекає опитування в польоті: інакше зупинка закрила б Redis чи базу між
 * відправкою і записом про неї — і після рестарту відправка пішла б удруге.
 */
export function startPolling(
    runOnce: () => Promise<void>,
    intervalMs: number,
    onError: (error: unknown) => void,
): { timer: NodeJS.Timeout; stop(timeoutMs: number): Promise<boolean> } {
    let inFlight: Promise<void> | null = null;
    const timer = setInterval(() => {
        if (inFlight !== null) return;
        inFlight = runOnce()
            .catch(onError)
            .finally(() => {
                inFlight = null;
            });
    }, intervalMs);
    return {
        timer,
        async stop(timeoutMs) {
            clearInterval(timer);
            if (inFlight === null) return true;
            let timeout: NodeJS.Timeout | undefined;
            const expired = new Promise<boolean>((resolve) => {
                timeout = setTimeout(() => resolve(false), timeoutMs);
            });
            try {
                return await Promise.race([inFlight.then(() => true), expired]);
            } finally {
                clearTimeout(timeout);
            }
        },
    };
}
