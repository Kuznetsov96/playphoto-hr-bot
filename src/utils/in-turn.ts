const tails = new Map<string, Promise<unknown>>();

/** Работы с одним ключом идут строго по очереди; сбой одной следующую не останавливает. */
export function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (tails.get(key) ?? Promise.resolve()).then(work);
    const tail = run.catch(() => undefined).then(() => {
        if (tails.get(key) === tail) tails.delete(key);
    });
    tails.set(key, tail);
    return run;
}
