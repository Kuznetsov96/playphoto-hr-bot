import type { HrDialog, Prisma } from "@prisma/client";

/** Правила одного разговора человека с HR: кто начал, что проверять и когда разговор закончен. */

/** Строку пишут приём сообщений и карточка HR: без общей блокировки один затёр бы другого. */
export async function lockDialog(tx: Prisma.TransactionClient, telegramId: bigint | number): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`hr-dialog:${telegramId}`}, 0))`;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const CHECKED_MESSAGES = 3;
const CHECK_WINDOW_MS = DAY_MS;
/** Срок одного обращения в вебаппе (`WINDOW_DAYS`): ровно 90 дней — ещё то же обращение. */
const ENQUIRY_MS = 90 * DAY_MS;
/** Переписка, которая не прерывалась, новым разговором не станет: иначе ответ HR сошёл бы за обращение. */
const QUIET_MS = 7 * DAY_MS;
/** Столько Telegram хранит недоставленные обновления. */
const LATE_UPDATE_MS = DAY_MS;

/** Почему входящее не проверяем. */
export type SkipReason = "hr_first" | "source_known" | "three_checked" | "after_24h";
export type HrMessageFact = { direction: "IN" | "OUT"; at: Date };

/**
 * Порядок доставки не гарантирован, поэтому начавшего определяет время сообщения, а не порядок
 * обработки. В одну секунду первым считается человек: так быстро отвечает только автоответ HR.
 */
export function nextDialog(
    row: HrDialog | null,
    { direction, at }: HrMessageFact,
): {
    state: Omit<HrDialog, "telegramId">;
    /** Искать ли метки в этом сообщении и записывать ли касание. */
    check: boolean;
    /** Почему нет; `null` — проверяем или сообщение от HR и начал не он. */
    skip: SkipReason | null;
    /** Выяснилось, что первым написал HR: прежние касания были ответами ему. */
    hrWasFirst: boolean;
} {
    const over =
        row !== null &&
        at.getTime() > row.startedAt.getTime() + ENQUIRY_MS &&
        at.getTime() > row.lastAt.getTime() + QUIET_MS;
    const state: Omit<HrDialog, "telegramId"> =
        row === null || over
            ? {
                  startedAt: at, startedBy: direction, incomingCount: 0, lastAt: at,
                  resolvedAt: null, enquiryPublicId: null, cardMessageId: null, cardReservedAt: null, cardAttempts: 0, cardTouchKey: null,
              }
            : { ...withoutId(row), lastAt: at > row.lastAt ? at : row.lastAt };

    if (at < state.startedAt || (at.getTime() === state.startedAt.getTime() && direction === "IN")) {
        state.startedAt = at;
        state.startedBy = direction;
    }
    const skip = skipReason(state, direction, at);
    return {
        state,
        check: direction === "IN" && skip === null,
        skip,
        hrWasFirst: !over && row?.startedBy === "IN" && state.startedBy === "OUT",
    };
}

function skipReason(state: Omit<HrDialog, "telegramId">, direction: HrMessageFact["direction"], at: Date): SkipReason | null {
    if (state.startedBy === "OUT") return "hr_first";
    if (direction === "OUT") return null;
    if (state.resolvedAt !== null) return "source_known";
    if (state.incomingCount >= CHECKED_MESSAGES) return "three_checked";
    return at.getTime() > state.startedAt.getTime() + CHECK_WINDOW_MS ? "after_24h" : null;
}

function withoutId({ telegramId: _telegramId, ...state }: HrDialog): Omit<HrDialog, "telegramId"> {
    return state;
}

/** Вебапп стирает имена через полгода без касаний: до тех пор карточку ещё надо будет исправить. */
const CARD_MS = 365 * DAY_MS;

/** Строки, без которых следующее сообщение и так начнёт новый разговор. С карточкой живут дольше. */
export function finishedDialogs(now: Date): Prisma.HrDialogWhereInput {
    const before = (ms: number) => ({ lt: new Date(now.getTime() - ms - LATE_UPDATE_MS) });
    return {
        startedAt: before(ENQUIRY_MS), lastAt: before(QUIET_MS),
        OR: [{ cardMessageId: null }, { lastAt: before(CARD_MS) }],
    };
}
