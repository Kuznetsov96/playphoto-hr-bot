import { randomUUID } from "node:crypto";
import type { AnnouncementSnapshot } from "./announcement-snapshot-types.js";
import { z } from "zod";
import {
    AWS_BUSINESS_API_TOKEN,
    AWS_BUSINESS_API_URL,
} from "../config.js";
import {
    adCardSchema,
    adRemindedSchema,
    readCards,
    readChangedCards,
    readMarkers,
    readTouchResult,
    type AdCard,
    type AdConnection,
    type AdDecision,
    type AdMarkers,
    type AdTouchPayload,
    type AdTouchResult,
    type ChangedCards,
} from "../ad-sources/contract.js";

const guideLinkSchema = z.object({ url: z.string().min(1), expiresAt: z.string() });

/**
 * Thrown for a non-2xx response whose body could be parsed as the backend's
 * RFC 9457 problem-details shape, carrying the machine-readable `code` a
 * caller needs to react to a *specific* failure — e.g.
 * REPLACEMENT_REVERT_NEEDS_ACKNOWLEDGEMENT, which must prompt the owner
 * rather than read as a generic failure. Every other caller in this file
 * that only needs "did it work" keeps working unchanged: this still extends
 * Error and every existing `catch` that just logs `error.message` sees a
 * sensible message.
 */
export class AwsBusinessApiError extends Error {
    /**
     * Set only on REPLACEMENT_WAVE_NOT_DUE: when the backend says the next wave
     * actually becomes due. The bot paces its polling by this rather than by a
     * guess of its own.
     */
    public nextWaveAt?: string;

    constructor(
        public readonly status: number,
        public readonly code: string | undefined,
        message: string
    ) {
        super(message);
        this.name = "AwsBusinessApiError";
    }
}

/**
 * One canonical opening-hours row. `dayOfWeek` is ISO-8601 (1 = Monday … 7 = Sunday) and the
 * times are local wall-clock for the location's timezone, so they are never re-converted.
 * `closes` < `opens` means the shift runs past midnight.
 */
const legacyOpeningHoursSchema = z.object({
    dayOfWeek: z.number().int().min(1).max(7),
    opens: z.string().regex(/^\d{2}:\d{2}$/u),
    closes: z.string().regex(/^\d{2}:\d{2}$/u),
}).strict();

/**
 * Той самий день у форматі контракту блоку «Твоя робота» (рішення власника
 * 01.10.2026): `weekday` 1 = понеділок, `opensAt`/`closesAt` — "HH:MM";
 * закритий день у масиві відсутній. Обидві форми приймаються й зводяться до
 * однієї: схема .strict(), і чужа форма елемента зупинила б синк усього
 * знімка — разом із розкладом — незалежно від того, хто викотиться першим.
 */
const contractOpeningHoursSchema = z.object({
    weekday: z.number().int().min(1).max(7),
    opensAt: z.string().regex(/^\d{2}:\d{2}$/u),
    closesAt: z.string().regex(/^\d{2}:\d{2}$/u),
}).strict().transform((day) => ({ dayOfWeek: day.weekday, opens: day.opensAt, closes: day.closesAt }));

const openingHoursSchema = z.union([legacyOpeningHoursSchema, contractOpeningHoursSchema]);

/**
 * Умови оплати точки з картки локації вебаппа (рішення власника 01.10.2026):
 * відсоток від виручки в будні/вихідні, парний відсоток (0 = не задано) і
 * гарантія за зміну в гривнях. Бот лише показує їх у блоці «Твоя робота».
 */
const locationPaySchema = z.object({
    weekdayPercent: z.number(),
    weekendPercent: z.number(),
    weekdayPairPercent: z.number(),
    weekendPairPercent: z.number(),
    weekdayGuarantee: z.number(),
    weekendGuarantee: z.number(),
}).strict();

export type LocationPay = z.infer<typeof locationPaySchema>;

export const locationSchema = z.object({
    publicId: z.string().uuid(),
    canonicalCode: z.string().min(1),
    name: z.string().min(1),
    /**
     * Disambiguates same-named venues, e.g. the three Zaporizhzhia Volklands.
     *
     * Optional so the bot can be deployed before the backend that sends it: an older API
     * omits the field, and requiring it would make the whole snapshot fail validation and
     * stop schedule syncing. Absent simply means "no branch known yet".
     */
    branch: z.string().nullable().optional().default(null),
    city: z.string().min(1),
    /**
     * Optional з 01.10.2026 (контракт блоку «Твоя робота»): відсутнє поле —
     * адресу в боті не чіпаємо, null — адреси немає.
     */
    address: z.string().nullable().optional(),
    /**
     * Optional: бот викочується раніше за вебапп. Відсутнє поле — старий вебапп,
     * збережену назву не чіпаємо; null — міста немає в довіднику.
     */
    cityUk: z.string().nullable().optional(),
    timezone: z.string().min(1),
    /**
     * Empty when the owner has not recorded hours; never defaulted to a guess.
     * Optional for the same deploy-ordering reason as `branch` — an older API omits it,
     * and the display layer already falls back to the legacy text schedule.
     * null (контракт 01.10.2026) означає те саме, що порожній масив: годин не задано.
     */
    openingHours: z.array(openingHoursSchema).nullable().optional()
        .transform((days) => days ?? []),
    /**
     * Скрывает локацию из анкеты кандидатки. Рычаг владельца: он живёт в
     * карточке локации вебаппа, бот только исполняет решение.
     *
     * Отдельно от «сколько людей нужно»: укомплектованную локацию можно
     * продолжать показывать, чтобы копить пул, а недоукомплектованную —
     * скрыть. Optional по той же причине, что branch и openingHours: бот
     * выкатывается раньше бэкенда, а схема снимка .strict(), и обязательное
     * поле уронило бы валидацию всего снимка вместе с синком расписания.
     */
    isHiddenFromCandidates: z.boolean().optional().default(false),
    /**
     * Скільки людей бракує: ціль штату з картки локації мінус ті, хто
     * лишається (той самий розрахунок, що екран потреби найму у вебаппі).
     * Анкета за ним вирішує, кликати на співбесіду чи ставити в чергу.
     *
     * Optional, бо бот викочується раніше за бекенд, а схема .strict().
     * Відсутнє поле — старий бекенд: тоді neededCount не чіпаємо.
     */
    hiringDeficit: z.number().int().min(0).optional(),
    /**
     * Оплата для блоку «Твоя робота» (рішення власника 01.10.2026). Optional,
     * бо бот викочується раніше за бекенд, а схема .strict(): відсутнє поле
     * — старий бекенд, збережене в боті не чіпаємо; null — умов не задано.
     */
    pay: locationPaySchema.nullable().optional(),
    /**
     * Посилання «на мапі» в анкеті кандидатки. Правда — картка точки у вебаппі
     * (те саме поле, що йде на сайт). Optional, бо бот викочується раніше за вебапп,
     * а схема .strict(): відсутнє поле — старий вебапп, збережене не чіпаємо;
     * null — посилання в картці немає.
     */
    mapsUrl: z.string().nullable().optional().transform((url) => (url == null || isMapsUrl(url) ? url : null)),
}).strict();

/**
 * Лише https Google Maps — те саме правило, що в картці вебаппа (public-site-fields.ts).
 * Інше посилання стає null, а не помилкою: схема .strict(), і падіння розбору зупинило б
 * синк усього знімка разом із графіком.
 */
const MAPS_URL_PATTERN =
    /^https:\/\/(maps\.app\.goo\.gl\/[A-Za-z0-9_-]{1,64}(\?[A-Za-z0-9_=&-]{1,64})?|(www\.)?google\.com\/maps\/[^\s"'<>\\\p{Cc}]{1,450})$/u;

function isMapsUrl(url: string): boolean {
    return url.length <= 500 && MAPS_URL_PATTERN.test(url);
}

const assignmentSchema = z.object({
    type: z.enum(["PERMANENT", "TEMPORARY"]),
    startsAt: z.string().datetime(),
    endsAt: z.string().datetime().nullable(),
    locationPublicId: z.string().uuid(),
    locationCode: z.string().min(1),
}).strict();

const employeeSchema = z.object({
    publicId: z.string().uuid(),
    telegramId: z.string().regex(/^\d+$/u),
    fullName: z.string().min(1),
    firstName: z.string().min(1),
    lastName: z.string().min(1),
    patronymic: z.string().nullable(),
    phone: z.string().nullable(),
    telegramUsername: z.string().nullable(),
    birthDate: z.string().date().nullable(),
    hiredAt: z.string().date().nullable(),
    status: z.enum(["ACTIVE", "DEACTIVATED"]),
    assignments: z.array(assignmentSchema),
}).strict();

const shiftSchema = z.object({
    publicId: z.string().uuid(),
    employeePublicId: z.string().uuid(),
    employeeTelegramId: z.string().regex(/^\d+$/u),
    locationPublicId: z.string().uuid(),
    locationCode: z.string().min(1),
    localDate: z.string().date(),
    startsAt: z.string().datetime(),
    endsAt: z.string().datetime(),
}).strict();

const replacementCandidateSchema = z
    .object({
        employeePublicId: z.string().uuid(),
        displayName: z.string().min(1),
        availabilityKind: z.string().min(1),
    })
    .strict();

const replacementWaveSchema = z
    .object({
        wave: z.string().min(1),
        candidates: z.array(replacementCandidateSchema),
    })
    .strict();

const replacementPreviewSchema = z
    .object({
        scheduledShiftPublicId: z.string().uuid(),
        requesterEmployeePublicId: z.string().uuid(),
        locationPublicId: z.string().uuid(),
        shiftStartsAt: z.string().datetime(),
        shiftEndsAt: z.string().datetime(),
        waves: z.array(replacementWaveSchema),
    })
    .strict();

const replacementRequestSchema = z
    .object({
        publicId: z.string().uuid(),
        status: z.string().min(1),
        /**
         * When the backend will run the next wave, or null once it has stopped
         * pacing this request (found, cancelled, expired). The bot schedules
         * its next poll from this instead of keeping a wave clock of its own.
         */
        nextWaveAt: z.string().nullable().optional(),
        /**
         * Who took the shift, once someone has. The bot needs it only to record
         * the outcome on its own copy of the request (FOUND + replacement).
         */
        acceptedEmployee: z.object({ publicId: z.string().min(1) }).passthrough().nullable().optional(),
    })
    .passthrough();

/**
 * Отказ — единственный ответ кандидатки, на который бэкенд не возвращает запрос
 * целиком: отказ ничего в нём не меняет, поэтому приходит только подтверждение
 * `{ status: "DECLINED" }`. Разбор этого ответа схемой полного запроса валил
 * каждое нажатие «Не можу» уже после успешного HTTP 200 — ошибка выходила без
 * `code`, и фотографе показывалось «Спробуй ще раз за хвилину».
 */
const replacementDeclineSchema = z
    .object({ status: z.literal("DECLINED") })
    .passthrough();

/**
 * Поля бэкенда, которые бот пока не использует, объявляются ЗДЕСЬ и
 * необязательными.
 *
 * Схема `.strict()`, поэтому новое поле в ответе роняет `parse`, а этот запрос
 * сидит внутри `saveCanonicalPreference` (читает версию перед записью) — то
 * есть падение означает «фотограф не может сохранить побажання». `worksUntil`
 * добавлялся именно так и по этой причине объявлен, хотя нужен только
 * календарю.
 *
 * `.strict()` тем не менее оставлен намеренно: он ловит опечатки в именах.
 * Цена — объявлять новые поля здесь, и это дешевле, чем молча принимать что
 * угодно. `collectionOpen` говорит, открыт ли ещё сбор на месяц.
 */
const schedulePreferenceReadSchema = z.union([
    z
        .object({
            exists: z.literal(false),
            worksUntil: z.string().nullish(),
            collectionOpen: z.boolean().optional(),
        })
        .strict(),
    z
        .object({
            exists: z.literal(true),
            worksUntil: z.string().nullish(),
            version: z.number().int(),
            status: z.enum(["SUBMITTED", "DECLINED"]),
            days: z.array(z.object({ localDate: z.string(), kind: z.string() }).strict()),
            collectionOpen: z.boolean().optional(),
        })
        .strict(),
]);

const schedulePreferenceWindowSchema = z
    .object({ month: z.string().min(1), open: z.boolean() })
    .strict();

const schedulePreferenceScheduleSchema = z
    .object({
        month: z.string().regex(/^\d{4}-\d{2}$/u),
        open: z.boolean(),
        deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
        deadlineEndsAt: z.string().datetime(),
    });
// Не `.strict()`, в отличие от соседних схем: лишнее поле в будущем ответе
// уронило бы и рассылку, и все напоминания — ровно та ловушка, из-за которой
// этот ответ живёт на отдельном роуте. Неизвестные поля просто отбрасываются.

export type SchedulePreferenceSchedule = z.infer<typeof schedulePreferenceScheduleSchema>;

const missingPreferencesSchema = z
    .object({
        month: z.string().min(1),
        items: z.array(
            z
                .object({
                    employeePublicId: z.string().uuid(),
                    telegramId: z.string().regex(/^\d+$/u),
                })
                .strict()
        ),
    })
    .strict();

const snapshotSchema = z.object({
    schemaVersion: z.literal(1),
    generatedAt: z.string().datetime(),
    completeEmployeeSnapshot: z.literal(true),
    completeLocationSnapshot: z.literal(true),
    scheduleWindow: z.object({ from: z.string().date(), to: z.string().date() }).strict(),
    locations: z.array(locationSchema),
    employees: z.array(employeeSchema),
    shifts: z.array(shiftSchema),
    // Optional: відсутнє поле означає «не чіпати копію списку», а не «список порожній».
    blockedTelegramIds: z.array(z.string().regex(/^\d+$/u)).optional(),
}).strict();

const employeeScheduleSchema = z.object({
    schemaVersion: z.literal(1),
    generatedAt: z.string().datetime(),
    employeePublicId: z.string().uuid(),
    scheduleWindow: z.object({ from: z.string().date(), to: z.string().date() }).strict(),
    shifts: z.array(z.object({
        publicId: z.string().uuid(),
        locationPublicId: z.string().uuid(),
        localDate: z.string().date(),
        startsAt: z.string().datetime(),
        endsAt: z.string().datetime(),
        /**
         * Чи йде на цю зміну пошук підміни (заявка ACTIVE чи PENDING_APPROVAL у
         * вебаппі). Optional: бекенд без цього поля мусить і далі читатися, а
         * `.strict()` інакше відкинув би відповідь цілком.
         */
        replacementSearchActive: z.boolean().optional(),
    }).strict()),
}).strict();

/** Гроші приходять рядком з копійками (`"1250.00"`): інша форма — збій контракту, а не сума. */
const botMoneyAmount = z.string().regex(/^\d+\.\d{2}$/u);

const botMoneySchema = z.object({
    handIn: z.array(z.object({
        amount: botMoneyAmount,
        payUrl: z.string().nullable(),
        requisites: z.object({
            recipientName: z.string(),
            iban: z.string(),
            recipientCode: z.string(),
            purpose: z.string(),
        }).strict(),
    }).strict()),
    unassigned: botMoneyAmount,
    salaryOwed: botMoneyAmount,
    /**
     * Онлайн-доплата за замовлення гостей MAVKA: нарахована й ще не виплачена (окремо від
     * `salaryOwed`, прийде найближчою виплатою). Optional: вебапп до цього поля мусить і далі
     * читатися. `null` — нарахувань немає.
     */
    onlineTopUp: z.object({
        amount: botMoneyAmount,
        orders: z.number().int().positive(),
    }).strict().nullable().optional(),
}).strict();
export type BotMoney = z.infer<typeof botMoneySchema>;

const parcelsSchema = z.object({
    schemaVersion: z.literal(1),
    generatedAt: z.string(),
    parcels: z.array(
        z.object({
            ttn: z.string(),
            status: z.string(),
            locationPublicId: z.string().nullable(),
            npAddress: z.string().nullable(),
            npCity: z.string().nullable(),
            scheduledDate: z.string().nullable(),
            arrivedAt: z.string().nullable(),
            // 'Warehouse' | 'Address'. Вебапп виходить першим, але бот не має
            // падати на старішій версії без цього поля.
            deliveryType: z.string().nullable().optional(),
        }),
    ),
});
export type AwsParcels = z.infer<typeof parcelsSchema>;

/**
 * Mirrors the backend's exported `ScheduleNotificationShiftSnapshot`.
 *
 * `startsAtLocal` / `endsAtLocal` are already local wall-clock strings for the
 * location's timezone — they must never be re-converted. `locationPublicId` is
 * for correlation only and must never be shown to a photographer. The contract
 * deliberately carries no employee name, phone, or Telegram id.
 *
 * Not `.strict()`: unknown extra keys must not throw, so the backend can add
 * fields without breaking delivery.
 */
const scheduleNotificationSnapshotSchema = z.object({
    startsAtLocal: z.string().min(1),
    endsAtLocal: z.string().min(1),
    timezone: z.string().min(1),
    locationPublicId: z.string().min(1),
    locationName: z.string().min(1),
    /** Present only when the catalogue records one; the sole thing telling same-named venues apart. */
    locationBranch: z.string().min(1).optional(),
    locationCity: z.string().min(1),
});

/** Mirrors the backend's exported `ScheduleNotificationPayload`. */
const scheduleNotificationPayloadSchema = z.object({
    before: scheduleNotificationSnapshotSchema.optional(),
    after: scheduleNotificationSnapshotSchema.optional(),
    // Ще може прийти зі старих рядків; бот її не показує — це внутрішня
    // помітка власника (рішення 29.08.2026).
    reason: z.string().optional(),
    replacementPublicId: z.string().optional(),
    role: z.enum(["accepted", "requester"]).optional(),
    // Only present when role is "accepted": what the undo button on this
    // message calls POST /offers/:offerPublicId/undo with.
    offerPublicId: z.string().optional(),
    // Only present when role is "requester": "Ім'я Прізвище" of the colleague
    // who took the shift. Optional — older rows and older backends lack it.
    counterpartDisplayName: z.string().min(1).optional(),
});

const scheduleNotificationSchema = z.object({
    publicId: z.string().min(1),
    employeePublicId: z.string().min(1),
    telegramId: z.string().regex(/^\d+$/u).nullable(),
    changeKind: z.enum(["SHIFT_ADDED", "SHIFT_REMOVED", "SHIFT_MOVED", "SHIFT_REASSIGNED"]),
    urgency: z.enum(["NORMAL", "URGENT"]),
    batchId: z.string().min(1).nullable(),
    payload: scheduleNotificationPayloadSchema,
});

/**
 * The envelope is parsed separately from its rows.
 *
 * Parsing `items` as `z.array(scheduleNotificationSchema)` made one malformed
 * row throw for the whole response, which abandoned the entire delivery pass —
 * every other photographer's notification included. Rows are validated one by
 * one instead, so a bad row is isolated rather than contagious.
 */
const pendingScheduleNotificationsEnvelopeSchema = z.object({
    items: z.array(z.unknown()),
});

/**
 * Just enough of a row to report it back to the backend when the full schema
 * rejects it. Without a usable `publicId` a bad row cannot be marked failed and
 * would be re-offered forever, so that case is counted separately.
 */
const scheduleNotificationIdentitySchema = z.object({
    publicId: z.string().min(1),
});

/** Valid rows plus the ids of rows that failed validation and must be reported. */
export interface AwsPendingScheduleNotifications {
    items: AwsScheduleNotification[];
    invalidPublicIds: string[];
    unidentifiableCount: number;
}

/**
 * Mirrors the backend's `buildReplacementNotificationPayload`
 * (`apps/api/src/replacements/replacement-notifications.service.ts`) — derived
 * from that function's actual output, not from a written description of it.
 *
 * Not `.strict()`: the backend may add fields (it already documents the shape
 * as "flat and additive"), and unknown extra keys must not throw here.
 */
const replacementNotificationPayloadSchema = z.object({
    startsAtLocal: z.string().min(1),
    endsAtLocal: z.string().min(1),
    timezone: z.string().min(1),
    locationPublicId: z.string().min(1),
    locationName: z.string().min(1),
    /** Present only when the catalogue records one; the sole thing telling same-named venues apart. */
    locationBranch: z.string().min(1).optional(),
    locationCity: z.string().min(1),
    replacementPublicId: z.string().min(1),
    candidatePublicId: z.string().optional(),
    /**
     * OFFER only: what the accept and decline buttons on this message call
     * `POST /offers/:offerPublicId/{accept,decline}` with.
     *
     * Optional so a backend that has not shipped it yet still validates — the
     * whole notification would otherwise fail to parse and nobody would be told
     * about the shift at all. Absent means the message goes out without buttons.
     */
    offerPublicId: z.string().optional(),
    /**
     * OFFER only: whether this candidate had marked the day unavailable when she
     * was selected. Decides the wording — acknowledging a preference she never
     * stated claims something untrue about her.
     *
     * Optional, and unknown values are tolerated rather than rejected: a new
     * availability kind added upstream must not make the notification fail to
     * parse and leave her unaware of the shift entirely.
     */
    availabilityKind: z.string().optional(),
    requesterDisplayName: z.string().optional(),
    candidateDisplayName: z.string().optional(),
    outcome: z.enum(["confirmed", "needs_review"]).optional(),
    // ACCEPTANCE_REVERTED only: who undid the acceptance. Same problem
    // `outcome` solves for ACCEPTED_OWNER_REVIEW — without this the bot
    // cannot tell a candidate's own mis-tap undo apart from an owner revert
    // and would blame "an administrator" for something nobody but the
    // candidate herself did.
    revertedBy: z.enum(["candidate", "owner"]).optional(),
});

const replacementNotificationSchema = z.object({
    publicId: z.string().min(1),
    kind: z.enum([
        "OFFER",
        "OFFER_CLOSED",
        "OFFER_REOPENED",
        "ACCEPTED_OWNER_REVIEW",
        "ACCEPTANCE_REVERTED",
        "OPEN_SHIFT_OFFER",
        // Підтвердження взятої вакансії — єдине повідомлення про вакансію, що
        // несе offerPublicId, тобто єдине, до чого можна причепити кнопку
        // скасування. Вид, відсутній у цьому переліку, не просто не показується:
        // рядок не проходить parse і потрапляє до invalidPublicIds, тобто зникає
        // мовчки.
        "OPEN_SHIFT_TAKEN",
        // Та, що взяла, скасувала згоду: розбудженим наново треба сказати, що
        // зміна знову вільна, інакше повторний виклик має вигляд збою.
        "OPEN_SHIFT_RELEASED",
        "SEARCH_STARTED",
    ]),
    telegramId: z.string().regex(/^\d+$/u).nullable(),
    payload: replacementNotificationPayloadSchema,
});

/**
 * Same shape as `pendingScheduleNotificationsEnvelopeSchema`: rows are parsed
 * one at a time so a single malformed row cannot abort the whole batch.
 */
const pendingReplacementNotificationsEnvelopeSchema = z.object({
    items: z.array(z.unknown()),
});

const replacementNotificationIdentitySchema = z.object({
    publicId: z.string().min(1),
});

/** Valid rows plus the ids of rows that failed validation and must be reported. */
export interface AwsPendingReplacementNotifications {
    items: AwsReplacementNotification[];
    invalidPublicIds: string[];
    unidentifiableCount: number;
}

const shootAlertItemSchema = z.object({
    shootPublicId: z.string().uuid(),
    locationName: z.string(),
    shootOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
    startsAtLocalTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/u).nullable(),
    childName: z.string().nullable(),
});
export const shootAlertSchema = z.object({
    publicId: z.string().uuid(),
    kind: z.enum(["DAILY_DIGEST", "EVE_OF_SHOOT", "LATE_CREATED"]),
    payload: z.object({ openUrl: z.string().url().refine((v) => new URL(v).protocol === "https:"), items: z.array(shootAlertItemSchema).min(1) }),
});
export type AwsShootAlert = z.infer<typeof shootAlertSchema>;

/** Valid rows plus the ids of rows that failed validation and must be reported. */
export interface AwsPendingShootAlerts {
    items: AwsShootAlert[];
    invalidPublicIds: string[];
    unidentifiableCount: number;
}

/** Сообщение о новой задаче кабинета её исполнителю (контракт `BotTaskNotice` вебаппа). */
export const taskNoticeSchema = z.object({
    publicId: z.string().uuid(),
    telegramId: z.string().regex(/^[1-9]\d{0,15}$/u),
    title: z.string().min(1),
    urgent: z.boolean(),
    due: z.string().min(1),
    from: z.string(),
    silent: z.boolean(),
    openUrl: z.string().url().refine((v) => new URL(v).protocol === "https:"),
});
export type AwsTaskNotice = z.infer<typeof taskNoticeSchema>;

/** Valid rows plus the ids of rows that failed validation and must be reported. */
export interface AwsPendingTaskNotices {
    items: AwsTaskNotice[];
    invalidPublicIds: string[];
    unidentifiableCount: number;
}

const SHOOT_DATE = /^\d{4}-\d{2}-\d{2}$/u;
const SHOOT_TIME = /^([01]\d|2[0-3]):[0-5]\d$/u;

/**
 * Повідомлення фотографу про зйомку (план 4), контракт `BotShootTaskView` вебаппа. Схема
 * сувора: невідоме поле або вид — рядок іде в invalidPublicIds і стає failed, а не
 * вгадується. Телефон — лише E.164 і лише в ASSIGNED / OFFER_TAKEN (вебапп його більше нікуди
 * не кладе); клієнт його не логує й не кладе в текст помилок.
 */
const SHOOT_REF = /^[a-z2-7]{12}$/u;

const shootTaskShootSchema = z
    .object({
        clientName: z.string().nullable(),
        childName: z.string().nullable(),
        phone: z.string().regex(/^\+380\d{9}$/u).nullable(),
        notes: z.string().nullable(),
        location: z.object({ name: z.string().min(1), city: z.string(), branch: z.string().nullable() }).strict(),
        shootOn: z.string().regex(SHOOT_DATE),
        intervals: z.array(
            z.object({ start: z.string().regex(SHOOT_TIME), end: z.string().regex(SHOOT_TIME).nullable() }).strict(),
        ),
        durationMinutes: z.number().int().positive().nullable(),
    })
    .strict();

/** Пропозиція йде багатьом: телефону в ній бути не може — рядок з ним відкидається. */
const shootOfferShootSchema = shootTaskShootSchema.extend({ phone: z.null() }).strict();

const shootTaskCommon = {
    publicId: z.string().uuid(),
    ref: z.string().regex(SHOOT_REF),
    telegramId: z.string().regex(/^\d{1,20}$/u),
    shoot: shootTaskShootSchema,
    dueOn: z.string().regex(SHOOT_DATE),
    canMoveDue: z.boolean(),
    overdueDays: z.number().int().positive().nullable(),
    returnComment: z.string().nullable(),
    pathB: z.boolean(),
    targetMessageId: z.number().int().positive().nullable(),
};

/**
 * Частина C: ключ `payload` є лише у видів OFFER* і в кожного свій (контракт
 * `BotShootOfferPayload` вебаппа). У видів плану 4 його немає зовсім — і бути не може.
 * OFFER / OFFER_REOPENED — `ref` пропозиції для кнопок і ставка (null — тарифу немає);
 * OFFER_TAKEN — `ref` для «Скасувати»; OFFER_CLOSED — яке повідомлення правити і чим.
 */
export const shootTaskSchema = z.discriminatedUnion("kind", [
    z
        .object({
            ...shootTaskCommon,
            kind: z.enum([
                "ASSIGNED",
                "PHOTOS_DUE",
                "DUE_TODAY",
                "OVERDUE",
                "RETURNED",
                "DUE_CHANGED",
                "UNASSIGNED",
                "CANCELLED",
            ]),
        })
        .strict(),
    /**
     * REDACT ховає телефон. Після її власного «Скасувати» вебапп додає `reason: UNDONE` —
     * тоді повідомлення стає «Скасовано», а не «Тобі призначено». Без payload — як і раніше.
     */
    z
        .object({
            ...shootTaskCommon,
            kind: z.literal("REDACT"),
            payload: z.object({ reason: z.literal("UNDONE") }).strict().optional(),
        })
        .strict(),
    z
        .object({
            ...shootTaskCommon,
            kind: z.enum(["OFFER", "OFFER_REOPENED"]),
            shoot: shootOfferShootSchema,
            payload: z
                .object({ offerRef: z.string().regex(SHOOT_REF), feeAmount: z.number().nonnegative().nullable() })
                .strict(),
        })
        .strict(),
    z
        .object({
            ...shootTaskCommon,
            kind: z.literal("OFFER_TAKEN"),
            payload: z.object({ offerRef: z.string().regex(SHOOT_REF) }).strict(),
        })
        .strict(),
    z
        .object({
            ...shootTaskCommon,
            kind: z.literal("OFFER_CLOSED"),
            shoot: shootOfferShootSchema,
            payload: z
                .object({ variant: z.enum(["TAKEN", "CLOSED"]), targetMessageId: z.number().int().positive() })
                .strict(),
        })
        .strict(),
]);
export type AwsShootTask = z.infer<typeof shootTaskSchema>;
export type AwsShootTaskKind = AwsShootTask["kind"];

/**
 * Сьогоднішня зйомка фотографа для ранкового повідомлення, контракт `BotShootTodayView` вебаппа:
 * лише інтервали й точка — ні клієнта, ні телефону. `location.publicId` звіряється з точкою
 * зміни (`Location.awsPublicId`), щоб не повторювати точку, де фотограф і так працює.
 */
export const shootTodaySchema = z
    .object({
        telegramId: z.string().regex(/^\d{1,20}$/u),
        firstName: z.string(),
        intervals: z.array(
            z.object({ start: z.string().regex(SHOOT_TIME), end: z.string().regex(SHOOT_TIME).nullable() }).strict(),
        ),
        location: z
            .object({ publicId: z.string().uuid(), name: z.string().min(1), city: z.string(), branch: z.string().nullable() })
            .strict(),
    })
    .strict();
export type AwsShootToday = z.infer<typeof shootTodaySchema>;

const shootsTodayEnvelopeSchema = z.object({ date: z.string().regex(SHOOT_DATE), items: z.array(z.unknown()) }).strict();

export interface AwsShootsToday {
    date: string;
    items: AwsShootToday[];
    invalidCount: number;
}

export interface AwsPendingShootTasks {
    items: AwsShootTask[];
    invalidPublicIds: string[];
    unidentifiableCount: number;
}

/**
 * Причини `failed`, про які домовлено з вебаппом: TG_403 — фотограф заблокувала бота, рядок
 * одразу FAILED; TG_MESSAGE_GONE / TG_NOT_MODIFIED закривають REDACT і OFFER_CLOSED
 * (повідомлення немає або воно вже таке). PAYLOAD_INVALID — рядок не пройшов строгу схему.
 */
export const SHOOT_TASK_FAILURE_REASONS = {
    BLOCKED: "TG_403",
    MESSAGE_GONE: "TG_MESSAGE_GONE",
    NOT_MODIFIED: "TG_NOT_MODIFIED",
    PAYLOAD_INVALID: "SHOOT_TASK_PAYLOAD_INVALID",
} as const;

/**
 * Відмови кнопок за ref, які бот показує спливашкою: 409 переносу (однакові для
 * `due-options` і `due`) і 404 «не твоє / немає / контур вимкнено».
 */
export const SHOOT_TASK_REFUSAL_CODES = [
    "SHOOT_CANCELLED",
    "SHOOT_PHOTOS_RECEIVED",
    "SHOOT_DUE_ALREADY_MOVED",
    "SHOOT_DUE_OUT_OF_RANGE",
    "SHOOT_TASK_NOT_FOUND",
] as const;
export type ShootTaskRefusalCode = (typeof SHOOT_TASK_REFUSAL_CODES)[number];
export type ShootTaskButtonResult<T> = ({ ok: true } & T) | { ok: false; code: ShootTaskRefusalCode };

const SHOOT_TASK_REFUSAL_STATUS: Record<ShootTaskRefusalCode, number> = {
    SHOOT_CANCELLED: 409,
    SHOOT_PHOTOS_RECEIVED: 409,
    SHOOT_DUE_ALREADY_MOVED: 409,
    SHOOT_DUE_OUT_OF_RANGE: 409,
    SHOOT_TASK_NOT_FOUND: 404,
};

function shootTaskRefusal(error: unknown): ShootTaskRefusalCode | null {
    if (!(error instanceof AwsBusinessApiError) || error.code === undefined) return null;
    const code = error.code as ShootTaskRefusalCode;
    return SHOOT_TASK_REFUSAL_STATUS[code] === error.status ? code : null;
}

/** Рядок без UUID у publicId звітувати нікуди: failed приймає лише UUID. */
const shootTaskIdentitySchema = z.object({ publicId: z.string().uuid() });

const shootTaskOptionsSchema = z
    .object({
        currentDueOn: z.string().regex(SHOOT_DATE),
        options: z.array(z.string().regex(SHOOT_DATE)),
        item: shootTaskSchema,
    })
    .strict();
const shootTaskMovedSchema = z.object({ dueOn: z.string().regex(SHOOT_DATE), item: shootTaskSchema }).strict();
const shootTaskLineSchema = z.object({ line: z.string().min(1) }).strict();

/** telegramId — завжди `from.id` натискання; до мережі не йде нічого, що не є Telegram id. */
function shootTaskActor(telegramId: number): string {
    if (!Number.isSafeInteger(telegramId) || telegramId <= 0) {
        throw new RangeError("telegramId must be a positive integer");
    }
    return String(telegramId);
}

/**
 * Кнопки пропозиції зйомки (частина C): `POST shoot-offers/by-ref/:ref/{accept,decline,undo}`.
 * Відомі відмови — типізований результат для спливашки; SHOOT_OFFER_CONCURRENT_CHANGE, 5xx,
 * мережа й схема — виняток («Спробуй ще раз», кнопки лишаються).
 */
export const SHOOT_OFFER_REFUSAL_CODES = [
    "SHOOT_OFFER_NOT_FOUND",
    "SHOOT_OFFER_ALREADY_ANSWERED",
    "SHOOT_STARTED",
    "SHOOT_OFFER_INELIGIBLE",
    "SHOOT_OFFER_UNDO_WINDOW_CLOSED",
] as const;
export type ShootOfferRefusalCode = (typeof SHOOT_OFFER_REFUSAL_CODES)[number];

const SHOOT_OFFER_REFUSAL_STATUS: Record<ShootOfferRefusalCode, number> = {
    SHOOT_OFFER_NOT_FOUND: 404,
    SHOOT_OFFER_ALREADY_ANSWERED: 409,
    SHOOT_STARTED: 409,
    SHOOT_OFFER_INELIGIBLE: 409,
    SHOOT_OFFER_UNDO_WINDOW_CLOSED: 409,
};

function shootOfferRefusal(error: unknown): ShootOfferRefusalCode | null {
    if (!(error instanceof AwsBusinessApiError) || error.code === undefined) return null;
    if (!Object.hasOwn(SHOOT_OFFER_REFUSAL_STATUS, error.code)) return null;
    const code = error.code as ShootOfferRefusalCode;
    return SHOOT_OFFER_REFUSAL_STATUS[code] === error.status ? code : null;
}

const shootOfferAnswerSchema = z.object({ result: z.enum(["TAKEN", "ALREADY_TAKEN", "DECLINED", "UNDONE"]) }).strict();
export type ShootOfferAnswer = z.infer<typeof shootOfferAnswerSchema>["result"];
export type ShootOfferButtonResult = { ok: true; result: ShootOfferAnswer } | { ok: false; code: ShootOfferRefusalCode };

export type AwsBusinessSnapshot = z.infer<typeof snapshotSchema>;
export type AwsEmployeeSchedule = z.infer<typeof employeeScheduleSchema>;
export type AwsScheduleNotification = z.infer<typeof scheduleNotificationSchema>;
export type AwsScheduleChangeKind = AwsScheduleNotification["changeKind"];
export type AwsScheduleNotificationUrgency = AwsScheduleNotification["urgency"];
export type AwsScheduleNotificationPayload = z.infer<typeof scheduleNotificationPayloadSchema>;
export type AwsScheduleNotificationShiftSnapshot = z.infer<typeof scheduleNotificationSnapshotSchema>;
export type ReplacementPreview = z.infer<typeof replacementPreviewSchema>;
/**
 * Derived from the schema rather than restated, so a field added to the parse
 * (like `nextWaveAt`) is visible to callers instead of silently dropping out of
 * the type while still arriving at runtime.
 */
export type ReplacementRequestView = z.infer<typeof replacementRequestSchema>;
export type ReplacementDeclineAck = z.infer<typeof replacementDeclineSchema>;
export type SchedulePreferenceRead = z.infer<typeof schedulePreferenceReadSchema>;
export type MissingSchedulePreferences = z.infer<typeof missingPreferencesSchema>;
export type AwsReplacementNotification = z.infer<typeof replacementNotificationSchema>;
export type AwsReplacementNotificationKind = AwsReplacementNotification["kind"];
export type AwsReplacementNotificationPayload = z.infer<typeof replacementNotificationPayloadSchema>;

/**
 * One queued row from Task 5's access-revocation queue. `.strict()` like its
 * neighbours: every field the API sends must be listed here, or `parse` throws
 * on the whole response and the feature breaks silently.
 */
const accessRevocationsSchema = z
    .object({
        items: z.array(
            z
                .object({
                    publicId: z.string().uuid(),
                    telegramId: z.string().regex(/^\d+$/u),
                    kind: z.enum(["REVOKE", "RESTORE"]),
                    reason: z.string(),
                })
                .strict(),
        ),
    })
    .strict();

export type AwsAccessRevocationRow = z.infer<typeof accessRevocationsSchema>["items"][number];
export type AwsAccessRevocationKind = AwsAccessRevocationRow["kind"];

export interface AwsEmployeeUpsert {
    telegramId: string;
    firstName: string;
    lastName: string;
    patronymic?: string;
    phone?: string;
    telegramUsername?: string;
    birthDate?: string;
    hiredAt?: string;
    locationCode: string;
}

/**
 * Полный снимок кандидата для зеркала рекрутинга в вебаппе. Бот шлёт ВЕСЬ
 * профиль на каждом пуше: отсутствующее в боте поле уходит как null и
 * перезаписывает колонку зеркала — так пропущенный пуш самоизлечивается
 * следующим. Каждая дата — строгая ISO-строка или null; `telegramId` —
 * строка из цифр (BigInt не переживает JSON.stringify).
 *
 * Контракт приёмной стороны: вебапп,
 * `apps/api/src/recruiting/dto/bot-candidate-upsert.dto.ts`.
 */
export interface RecruitingCandidateSnapshot {
    telegramId: string;
    botCandidateId: string;
    telegramUsername: string | null;
    fullName: string | null;
    phone: string | null;
    gender: "female" | "male" | null;
    birthDate: string | null;
    city: string | null;
    locationCode: string | null;
    source: string | null;
    botStatus: string;
    hrDecision: string | null;
    lossStage: string | null;
    lossReason: string | null;
    interviewAt: string | null;
    statusChangedAt: string | null;
    lastActivityAt: string | null;
    botCreatedAt: string | null;
    tattooPhotoFileId: string | null;
    /**
     * Момент, когда кандидатка нажала «Обрати час», а активных слотов
     * интервью не нашлось вообще. Заполняется в handlers/booking.ts,
     * очищается при успешной броне слота — веб показывает это в инбоксе
     * вместо телеграм-уведомления HR.
     */
    noSlotsAt: string | null;
}

/**
 * Подтверждение зеркала. НЕ `.strict()` — сознательно: разбор ответа строгой
 * схемой уже ронял сохранение побажань, когда API добавил новое поле, а этот
 * пуш сидит в хвосте каждой записи кандидата. Новое поле в ответе не должно
 * превращаться в вечно падающий джоб.
 */
const recruitingCandidateAckSchema = z.object({
    publicId: z.string(),
    stage: z.string(),
});

export type RecruitingCandidateAck = z.infer<typeof recruitingCandidateAckSchema>;

/**
 * Один канонический слот интервью из вебаппа (фаза 2b). НЕ `.strict()` —
 * той же причиной, что и ack зеркала: новое поле в ответе API не должно
 * ронять кандидатке весь флоу записи на собеседование.
 */
const recruitingInterviewSlotSchema = z.object({
    publicId: z.string().uuid(),
    startsAt: z.string().datetime(),
    endsAt: z.string().datetime(),
});

const recruitingInterviewSlotsSchema = z.object({
    items: z.array(recruitingInterviewSlotSchema),
});

const recruitingSlotReleaseAckSchema = z.object({
    released: z.boolean(),
});

export type RecruitingInterviewSlot = z.infer<typeof recruitingInterviewSlotSchema>;

/**
 * 409 с этим кодом означает «слот только что заняли» — единственная ожидаемая
 * гонка кнопок: кандидатке предлагают выбрать другой, это не сбой.
 */
export const RECRUITING_SLOT_TAKEN_CODE = "RECRUITING_SLOT_TAKEN";

/**
 * Одна команда рекрутёра из outbox вебаппа (фаза 3a). НЕ `.strict()` — той же
 * причиной, что и слоты. `kind` — сознательно `z.string()`, а не enum: более
 * свежий вебапп может добавить новый вид команды, и он не должен ронять разбор
 * всей очереди — неизвестный kind диспетчер отбивает поштучно громким failed.
 */
const recruitingCommandSchema = z.object({
    publicId: z.string().uuid(),
    kind: z.string(),
    reasonCode: z.string().nullable().optional().default(null),
    reasonText: z.string().nullable().optional().default(null),
    /**
     * CHANGE_LOCATION: канонічний код цільової локації (Location.canonicalCode,
     * той самий `locationCode`, що бот шле в дзеркало). Старий вебапп поля не
     * шле — default(null) тримає розбір черги сумісним.
     */
    locationCode: z.string().nullable().optional().default(null),
    /**
     * Данные вида команды (обучение кандидаток: trainingMode, candidateMessage, данные
     * проверки питча). Старый вебапп поля не шлёт — default(null). Битый payload одной
     * команды — catch(null), а не ошибка разбора всей очереди: читатели payload трактуют
     * null как старое поведение, REQUEST_PITCH_REVIEW без данных падает поштучно.
     */
    payload: z.record(z.string(), z.unknown()).nullable().optional().default(null).catch(null),
    attempts: z.number().int(),
    candidate: z.object({
        telegramId: z.string(),
        botCandidateId: z.string().nullable().optional().default(null),
        publicId: z.string().uuid(),
    }),
});

const announcementReplyModeSchema = z.enum(["CONFIRM", "NONE"]);

/** Вложение команды: сначала медиа по порядку, затем файлы. Старый вебапп полей не шлёт. */
const announcementAttachmentSchema = z.object({
    publicId: z.string().uuid(),
    kind: z.enum(["photo", "video", "document"]),
    fileName: z.string(),
    mimeType: z.string(),
    sizeBytes: z.number(),
    width: z.number().nullable().default(null),
    height: z.number().nullable().default(null),
    durationSec: z.number().nullable().default(null),
});
export type AnnouncementAttachment = z.infer<typeof announcementAttachmentSchema>;

/**
 * Команда рассылки из вебаппа. Неизвестный kind не должен ронять всю очередь
 * (более свежий вебапп), поэтому разбор поштучный: битая запись становится
 * `{ kind: "UNKNOWN" }` и отбивается failed-ack'ом.
 */
const announcementCommandSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("SEND"),
        publicId: z.string().uuid(),
        messageHtml: z.string(),
        replyMode: announcementReplyModeSchema,
        recipients: z.array(z.string()),
        reminders: z.object({
            firstAfterMs: z.number(),
            everyMs: z.number(),
            untilIso: z.string(),
        }).nullable(),
        authorName: z.string().nullable(),
        attachments: z.array(announcementAttachmentSchema).default([]),
        textAsCaption: z.boolean().default(false),
    }),
    z.object({
        kind: z.literal("TEST"),
        publicId: z.string().uuid(),
        telegramId: z.string(),
        messageHtml: z.string(),
        replyMode: announcementReplyModeSchema,
        attachments: z.array(announcementAttachmentSchema).default([]),
        textAsCaption: z.boolean().default(false),
    }),
    // Действия над отправленной рассылкой (фаза 3). `publicId` — действия, не рассылки.
    z.object({
        kind: z.literal("REMIND"),
        publicId: z.string().uuid(),
        announcementPublicId: z.string().uuid(),
        notBefore: z.string().nullable().default(null),
        /** Кто нажал «Remind» в вебаппе: попадает в историю напоминаний. */
        actorName: z.string().nullable().default(null),
    }),
    z.object({
        kind: z.literal("STOP"),
        publicId: z.string().uuid(),
        announcementPublicId: z.string().uuid(),
        actorName: z.string(),
    }),
    z.object({
        kind: z.literal("WITHDRAW"),
        publicId: z.string().uuid(),
        announcementPublicId: z.string().uuid(),
        actorName: z.string(),
    }),
    z.object({
        kind: z.literal("EDIT"),
        publicId: z.string().uuid(),
        announcementPublicId: z.string().uuid(),
        messageHtml: z.string(),
        reconfirm: z.boolean().default(false),
        textAsCaption: z.boolean().default(false),
        replacements: z.array(z.object({
            position: z.number().int().min(0),
            attachment: announcementAttachmentSchema,
        })).default([]),
        actorName: z.string(),
    }),
]);

const announcementUnknownCommandSchema = z.object({
    publicId: z.string().uuid(),
    kind: z.string(),
}).passthrough().transform(raw => ({ kind: "UNKNOWN" as const, publicId: raw.publicId, receivedKind: raw.kind }));

const announcementCommandsSchema = z.object({
    items: z.array(z.union([announcementCommandSchema, announcementUnknownCommandSchema])),
});

const announcementRecipientCatalogueSchema = z.object({
    cities: z.array(z.object({
        name: z.string(),
        peopleCount: z.number().int().nonnegative(),
        locations: z.array(z.object({
            publicId: z.string(),
            name: z.string(),
            peopleCount: z.number().int().nonnegative(),
        })),
    })),
    everyoneCount: z.number().int().nonnegative(),
});

export type AnnouncementRecipientCatalogue = z.infer<typeof announcementRecipientCatalogueSchema>;

const announcementResolvedRecipientsSchema = z.object({
    count: z.number().int().nonnegative(),
    telegramIds: z.array(z.string()),
});

export interface AnnouncementRecipientSelection {
    everyone: boolean;
    cityNames: string[];
    locationPublicIds: string[];
}

export type AnnouncementCommand = z.infer<typeof announcementCommandsSchema>["items"][number];

const recruitingCommandsSchema = z.object({
    items: z.array(recruitingCommandSchema),
});

/**
 * Ack идемпотентен: повторный applied по уже закрытой команде отвечает тем же
 * статусом, а failed по не-PENDING возвращает текущий статус без изменений.
 */
const recruitingCommandAckSchema = z.object({
    publicId: z.string().uuid(),
    status: z.string(),
});

export type RecruitingCommand = z.infer<typeof recruitingCommandSchema>;
export type RecruitingCommandAck = z.infer<typeof recruitingCommandAckSchema>;

/**
 * Исходящее сообщение рекрутёра из outbox вебаппа (фаза 3b, полный цикл
 * найма). НЕ `.strict()` — по той же причине, что и команды: новое поле в
 * ответе API не должно ронять доставку всей очереди.
 */
/** Метка битой webAppButton в разобранном сообщении outbox. */
export const INVALID_WEB_APP_BUTTON = "INVALID_WEB_APP_BUTTON" as const;

const recruitingOutgoingMessageSchema = z.object({
    publicId: z.string().uuid(),
    body: z.string(),
    telegramId: z.string(),
    /**
     * Кнопка Mini App под сообщением (path относительно TRAINING_MINIAPP_BASE_URL).
     * Битая кнопка не роняет разбор очереди: catch ставит метку, и доставка отвечает
     * failed только этому сообщению (без кнопки слать нельзя — текст зовёт её нажать).
     */
    webAppButton: z
        .union([
            z.object({ text: z.string().min(1).max(64), path: z.string().startsWith("/") }),
            z.null(),
            z.literal(INVALID_WEB_APP_BUTTON),
        ])
        .optional()
        .default(null)
        .catch(INVALID_WEB_APP_BUTTON),
});

const recruitingOutgoingMessagesSchema = z.object({
    items: z.array(recruitingOutgoingMessageSchema),
});

const recruitingMessageAckSchema = z.object({
    publicId: z.string(),
    status: z.string(),
});

export type RecruitingOutgoingMessage = z.infer<typeof recruitingOutgoingMessageSchema>;

const trainingReviewDecisionResultSchema = z.object({
    decision: z.enum(["PASSED", "RETRY", "REJECTED"]),
    candidateTelegramId: z.string(),
    candidateName: z.string(),
});
export type TrainingReviewDecisionResult = z.infer<typeof trainingReviewDecisionResultSchema>;
export type TrainingReviewDecisionBody = {
    decision: "PASSED" | "RETRY" | "REJECTED";
    failedItems: number[];
    reasonCode: string | null;
    reviewerTelegramId: string;
};
export type TrainingReviewFeedbackBody = {
    reviewerTelegramId: string;
    telegramMessageId: string;
    body: string;
    attachment: { fileId: string; kind: "VOICE" | "VIDEO_NOTE" } | null;
};

/**
 * Сводка за день для вечернего отчёта.
 *
 * Без `.strict()` намеренно: вебапп волен добавить в ответ поле раньше, чем
 * бот научится его читать, и такой релиз не должен ронять разбор здесь — иначе
 * отчёт молча перестанет уходить в тот вечер, когда выкатили API.
 */
const dailySummarySchema = z.object({
    totals: z.object({
        salesTotal: z.number(),
        cashTotal: z.number(),
        terminalTotal: z.number(),
    }),
    locations: z.array(
        z.object({
            publicId: z.string(),
            label: z.string(),
            salesTotal: z.number(),
            cashTotal: z.number(),
            terminalTotal: z.number(),
        })
    ),
    overdue: z.array(
        z.object({
            publicId: z.string(),
            label: z.string(),
            openedAt: z.string().nullable(),
        })
    ),
    neverOpened: z.array(
        z.object({
            publicId: z.string(),
            label: z.string(),
        })
    ),
    localDates: z.array(z.string()).optional(),
    generatedAt: z.string().optional(),
});

export type DailySummary = z.infer<typeof dailySummarySchema>;

export class AwsBusinessClient {
    async snapshot(from: string, to: string): Promise<AwsBusinessSnapshot> {
        const query = new URLSearchParams({ from, to });
        const value = await this.request(`/business-snapshot?${query.toString()}`, { method: "GET" });
        return snapshotSchema.parse(value);
    }

    /**
     * Выручка за сегодня по всем локациям и то, что осталось незакрытым.
     *
     * Считает вебапп, а не бот: там лежат и кассы, и часы работы локаций, по
     * которым открытая смена отличается от просроченной.
     */
    async dailySummary(): Promise<DailySummary> {
        const value = await this.request("/daily-summary", { method: "GET" });
        return dailySummarySchema.parse(value);
    }

    /**
     * Зеркалит один снимок кандидата в вебапп. Идемпотентно на стороне API:
     * upsert по `telegramId`, повторный пуш того же состояния безвреден —
     * поэтому BullMQ-ретраи и бэкфилл могут накладываться без последствий.
     */
    async pushRecruitingCandidate(snapshot: RecruitingCandidateSnapshot): Promise<RecruitingCandidateAck> {
        const body = await this.request("/recruiting/candidates", {
            method: "POST",
            body: JSON.stringify(snapshot),
        });
        return recruitingCandidateAckSchema.parse(body);
    }

    /** Свободные будущие слоты интервью — то, что кандидатка видит кнопками. */
    async listRecruitingInterviewSlots(): Promise<{ items: RecruitingInterviewSlot[] }> {
        const body = await this.request("/recruiting/interview-slots", { method: "GET" });
        return recruitingInterviewSlotsSchema.parse(body);
    }

    /**
     * Бронирует слот за кандидаткой. «Умный перенос» реализован приёмной
     * стороной: новая бронь сама освобождает предыдущий слот кандидатки.
     * Проигрыш гонки за слот — AwsBusinessApiError с кодом
     * RECRUITING_SLOT_TAKEN (409); флоу ловит его и предлагает другой слот.
     */
    async bookRecruitingInterviewSlot(
        slotPublicId: string,
        telegramId: string,
    ): Promise<RecruitingInterviewSlot> {
        const body = await this.request(
            `/recruiting/interview-slots/${encodeURIComponent(slotPublicId)}/book`,
            { method: "POST", body: JSON.stringify({ telegramId }) },
        );
        return recruitingInterviewSlotSchema.parse(body);
    }

    /**
     * Освобождает забронированный слот кандидатки. Причина обязательна
     * контрактом (≤120 символов): отмена без причины была осознанным
     * дефектом аудита в боте, приёмная сторона его не воспроизводит.
     * `released: false` — у кандидатки не было брони; это не ошибка.
     */
    async releaseRecruitingInterviewSlot(
        telegramId: string,
        reason: string,
    ): Promise<{ released: boolean }> {
        const body = await this.request("/recruiting/interview-slots/release", {
            method: "POST",
            body: JSON.stringify({ telegramId, reason: reason.slice(0, 120) }),
        });
        return recruitingSlotReleaseAckSchema.parse(body);
    }

    /** Команды рассылок из вебаппа: захват с лизом, at-least-once (publicId = ключ идемпотентности). */
    async listPendingAnnouncementCommands(limit: number): Promise<{ items: AnnouncementCommand[] }> {
        const body = await this.request(
            `/announcements/commands/pending?limit=${encodeURIComponent(String(limit))}`,
            { method: "GET" },
        );
        return announcementCommandsSchema.parse(body);
    }

    /**
     * Завершує привʼязку Telegram до акаунта вебаппа за одноразовим кодом.
     * Відмови вебаппа (404/410/409) приходять як AwsBusinessApiError зі статусом.
     */
    async completeTelegramLink(
        code: string,
        telegramId: string,
        username?: string,
        firstName?: string,
        lastName?: string,
    ): Promise<void> {
        await this.request(
            "/telegram-links/complete",
            {
                method: "POST",
                body: JSON.stringify({
                    code,
                    telegramId,
                    ...(username ? { username } : {}),
                    ...(firstName ? { firstName } : {}),
                    ...(lastName ? { lastName } : {}),
                }),
            },
            5_000,
            { expectsBody: false },
        );
    }

    /**
     * Файл вложения рассылки: поток, без буферизации. Ответ не ok (404 — файл
     * убран) бросает AwsBusinessApiError; отменить поток вызывающий может сам.
     */
    async openAnnouncementAttachment(publicId: string): Promise<{ stream: ReadableStream<Uint8Array>; contentType: string; sizeBytes: number | null }> {
        const base = AWS_BUSINESS_API_URL.replace(/\/$/u, "");
        const response = await fetch(`${base}/announcements/attachments/${encodeURIComponent(publicId)}/content`, {
            method: "GET",
            headers: {
                authorization: `Bearer ${AWS_BUSINESS_API_TOKEN}`,
                "x-request-id": `telegram-bot:${randomUUID()}`,
            },
            // Таймаут охватывает и тело: файл до 50 МБ уходит в Telegram, пока идёт чтение.
            signal: AbortSignal.timeout(600_000),
        });
        if (!response.ok || !response.body) {
            await response.body?.cancel().catch(() => undefined);
            throw new AwsBusinessApiError(
                response.status,
                undefined,
                `AWS business API attachment request failed with HTTP ${response.status}`,
            );
        }
        const length = Number(response.headers.get("content-length"));
        return {
            stream: response.body,
            contentType: response.headers.get("content-type") ?? "application/octet-stream",
            sizeBytes: Number.isFinite(length) && length > 0 ? length : null,
        };
    }

    /** `result`: у WITHDRAW — сколько чатов очищено и у кого сообщение осталось; у EDIT — в скольких чатах обновлено и в скольких нет. */
    async ackAnnouncementCommandAccepted(
        publicId: string,
        result?: { deletedChats: number; stayed: string[] } | { edited: number; failed: number },
    ): Promise<void> {
        await this.request(
            `/announcements/commands/${encodeURIComponent(publicId)}/accepted`,
            { method: "POST", ...(result ? { body: JSON.stringify({ result }) } : {}) },
            undefined,
            { expectsBody: false },
        );
    }

    async ackAnnouncementCommandFailed(publicId: string, error: string): Promise<void> {
        await this.request(
            `/announcements/commands/${encodeURIComponent(publicId)}/failed`,
            { method: "POST", body: JSON.stringify({ error: error.slice(0, 1000) }) },
            undefined,
            { expectsBody: false },
        );
    }

    /**
     * Персональная ссылка на гид фотографа. API сам отдаёт ту же ссылку, пока до
     * конца срока больше двух суток, иначе выпускает новую — кэшировать в боте
     * не нужно. 404 (не активна / неизвестна) — не ошибка, а «ссылки нет».
     */
    async getGuideLink(employeePublicId: string): Promise<{ url: string; expiresAt: string } | null> {
        try {
            const body = await this.request(
                "/guide/links",
                { method: "POST", body: JSON.stringify({ employeePublicId }) },
                10_000,
            );
            return guideLinkSchema.parse(body);
        } catch (error) {
            if (error instanceof AwsBusinessApiError && error.status === 404) return null;
            throw error;
        }
    }

    /** Очередь команд рекрутёра: старые вперёд, с Telegram-идентичностью кандидата. */
    async listPendingRecruitingCommands(limit: number): Promise<{ items: RecruitingCommand[] }> {
        const body = await this.request(
            `/recruiting/commands/pending?limit=${encodeURIComponent(String(limit))}`,
            { method: "GET" },
        );
        return recruitingCommandsSchema.parse(body);
    }

    /** Бот применил команду своей воронкой. Идемпотентен на стороне вебаппа. */
    async ackRecruitingCommandApplied(publicId: string): Promise<RecruitingCommandAck> {
        const body = await this.request(
            `/recruiting/commands/${encodeURIComponent(publicId)}/applied`,
            { method: "POST" },
        );
        return recruitingCommandAckSchema.parse(body);
    }

    /**
     * Команда не применилась. Вебапп считает попытки и на пятой хоронит команду
     * в FAILED — вечного тихого ретрая нет, рекрутёр видит ошибку в карточке.
     * Текст обрезается до контрактных 500 символов.
     */
    async ackRecruitingCommandFailed(publicId: string, error: string): Promise<RecruitingCommandAck> {
        const body = await this.request(
            `/recruiting/commands/${encodeURIComponent(publicId)}/failed`,
            { method: "POST", body: JSON.stringify({ error: error.slice(0, 500) }) },
        );
        return recruitingCommandAckSchema.parse(body);
    }

    /** Решение владельца по питчу кандидатки. */
    async postTrainingReviewDecision(
        reviewPublicId: string,
        body: TrainingReviewDecisionBody,
    ): Promise<TrainingReviewDecisionResult> {
        const response = await this.request(
            `/recruiting/training/reviews/${encodeURIComponent(reviewPublicId)}/decision`,
            { method: "POST", body: JSON.stringify(body) },
        );
        return trainingReviewDecisionResultSchema.parse(response);
    }

    /** Голосовой/видео-отзыв владельца по питчу. */
    async postTrainingReviewFeedback(reviewPublicId: string, body: TrainingReviewFeedbackBody): Promise<void> {
        await this.request(
            `/recruiting/training/reviews/${encodeURIComponent(reviewPublicId)}/feedback`,
            { method: "POST", body: JSON.stringify(body) },
            20_000,
            { expectsBody: false },
        );
    }

    /** Очередь исходящих сообщений рекрутёра: старые вперёд, обычный текст без клавиатуры. */
    async listPendingRecruitingMessages(limit: number): Promise<{ items: RecruitingOutgoingMessage[] }> {
        const body = await this.request(
            `/recruiting/messages/pending?limit=${encodeURIComponent(String(limit))}`,
            { method: "GET" },
        );
        return recruitingOutgoingMessagesSchema.parse(body);
    }

    /** Бот доставил сообщение. Идемпотентен на стороне вебаппа. */
    async ackRecruitingMessageSent(publicId: string, telegramMessageId?: string) {
        const body = await this.request(
            `/recruiting/messages/${encodeURIComponent(publicId)}/sent`,
            { method: "POST", body: JSON.stringify({ telegramMessageId }) },
        );
        return recruitingMessageAckSchema.parse(body);
    }

    /**
     * Сообщение не доставлено (в т.ч. кандидатка заблокировала бота). Статус
     * и причина видны рекрутёру в треде — недоставка не прячется.
     */
    async ackRecruitingMessageFailed(publicId: string, error: string) {
        const body = await this.request(
            `/recruiting/messages/${encodeURIComponent(publicId)}/failed`,
            { method: "POST", body: JSON.stringify({ error: error.slice(0, 500) }) },
        );
        return recruitingMessageAckSchema.parse(body);
    }

    /**
     * Входящее сообщение кандидатки → тред вебаппа. 404 с кодом
     * RECRUITING_CANDIDATE_NOT_FOUND — ожидаемый ответ для чатов, которых нет
     * в зеркале; вызывающая сторона глотает его молча.
     */
    async pushIncomingRecruitingMessage(input: {
        telegramId: string;
        body: string;
        telegramMessageId?: string;
        sentAt?: string;
        attachment?: { fileId: string; kind: "PHOTO" | "VOICE" | "VIDEO" | "VIDEO_NOTE" };
    }): Promise<void> {
        await this.request("/recruiting/messages/incoming", {
            method: "POST",
            body: JSON.stringify(input),
        });
    }

    async upsertEmployee(employee: AwsEmployeeUpsert) {
        return this.request("/employees", {
            method: "POST",
            body: JSON.stringify(employee),
        });
    }

    async employeeSchedule(
        employeePublicId: string,
        from: string,
        to: string,
        options: { timeoutMs?: number } = {}
    ): Promise<AwsEmployeeSchedule> {
        const query = new URLSearchParams({ from, to });
        const value = await this.request(
            `/employees/${encodeURIComponent(employeePublicId)}/schedule?${query.toString()}`,
            { method: "GET" },
            options.timeoutMs,
        );
        const schedule = employeeScheduleSchema.parse(value);
        if (schedule.employeePublicId !== employeePublicId) {
            throw new Error("AWS business API returned a schedule for another employee");
        }
        return schedule;
    }

    /** «Готівка і зарплата»: що фотограф має здати і що йому винні. 403 BOT_MONEY_FORBIDDEN — не той/неактивний співробітник. */
    async employeeMoney(
        employeePublicId: string,
        telegramId: bigint,
        options: { timeoutMs?: number } = {}
    ): Promise<BotMoney> {
        const value = await this.request(
            "/money",
            { method: "POST", body: JSON.stringify({ employeePublicId, telegramId: telegramId.toString() }) },
            options.timeoutMs,
        );
        return botMoneySchema.parse(value);
    }

    async parcels(options: { timeoutMs?: number } = {}): Promise<AwsParcels> {
        const value = await this.request("/parcels", { method: "GET" }, options.timeoutMs);
        return parcelsSchema.parse(value);
    }

    /**
     * Fetches the pending rows, validating each one on its own.
     *
     * A row the strict schema rejects is separated out rather than thrown, so a
     * single malformed payload cannot abort delivery for everyone else in the
     * same pass. The caller reports the rejected ids so the backend can retire
     * them instead of re-offering them indefinitely.
     */
    async pendingScheduleNotifications(limit: number): Promise<AwsPendingScheduleNotifications> {
        const query = new URLSearchParams({ limit: String(limit) });
        const value = await this.request(
            `/schedule-notifications/pending?${query.toString()}`,
            { method: "GET" },
        );
        const envelope = pendingScheduleNotificationsEnvelopeSchema.parse(value);

        const items: AwsScheduleNotification[] = [];
        const invalidPublicIds: string[] = [];
        let unidentifiableCount = 0;

        for (const row of envelope.items) {
            const parsed = scheduleNotificationSchema.safeParse(row);
            if (parsed.success) {
                items.push(parsed.data);
                continue;
            }
            const identity = scheduleNotificationIdentitySchema.safeParse(row);
            if (identity.success) invalidPublicIds.push(identity.data.publicId);
            else unidentifiableCount += 1;
        }

        return { items, invalidPublicIds, unidentifiableCount };
    }

    async markScheduleNotificationDelivered(publicId: string): Promise<void> {
        await this.request(
            `/schedule-notifications/${encodeURIComponent(publicId)}/delivered`,
            { method: "POST", body: JSON.stringify({}) },
            undefined,
            { expectsBody: false },
        );
    }

    async markScheduleNotificationFailed(publicId: string, reason: string): Promise<void> {
        await this.request(
            `/schedule-notifications/${encodeURIComponent(publicId)}/failed`,
            { method: "POST", body: JSON.stringify({ reason: reason.slice(0, 500) }) },
            undefined,
            { expectsBody: false },
        );
    }

    /**
     * Records the photographer's answer to an urgent schedule change. The backend
     * verifies the employee against the notification's own recipient and never
     * changes a shift in response — a refusal surfaces to the owner, who decides.
     */
    async acknowledgeScheduleNotification(
        publicId: string,
        employeePublicId: string,
        acknowledgement: "ACCEPTED" | "REFUSED"
    ): Promise<void> {
        await this.request(
            `/schedule-notifications/${encodeURIComponent(publicId)}/acknowledge`,
            { method: "POST", body: JSON.stringify({ employeePublicId, acknowledgement }) },
            undefined,
            { expectsBody: false },
        );
    }

    /**
     * Reports which telegram ids the bot recognises (a row exists in its own
     * `User` table). This is advisory only — it drives the backend's onboarding
     * verification badge and never affects scheduling — so callers must swallow
     * failures rather than let them interrupt a sync.
     */
    async reportTelegramLinks(
        links: Array<{ telegramId: string; found: boolean; username?: string; supportTopicUrl?: string | null }>
    ): Promise<{ updated: number }> {
        return this.request("/telegram-links", {
            method: "POST",
            body: JSON.stringify({ links }),
        }) as Promise<{ updated: number }>;
    }

    async previewReplacement(input: {
        scheduledShiftPublicId: string;
        requesterEmployeePublicId: string;
        requesterTelegramId: string;
    }): Promise<ReplacementPreview> {
        const body = await this.request("/replacements/preview", {
            method: "POST",
            body: JSON.stringify(input),
        });
        return replacementPreviewSchema.parse(body);
    }

    async createReplacement(input: {
        scheduledShiftPublicId: string;
        requesterEmployeePublicId: string;
        requesterTelegramId: string;
    }): Promise<ReplacementRequestView> {
        const body = await this.request("/replacements", {
            method: "POST",
            body: JSON.stringify(input),
        });
        return replacementRequestSchema.parse(body);
    }

    async dispatchReplacementWave(publicId: string): Promise<ReplacementRequestView> {
        const body = await this.request(
            `/replacements/${encodeURIComponent(publicId)}/dispatch-next-wave`,
            { method: "POST", body: JSON.stringify({}) },
        );
        return replacementRequestSchema.parse(body);
    }

    async acceptReplacementOffer(
        offerPublicId: string,
        input: { employeePublicId: string; telegramId: string },
    ): Promise<ReplacementRequestView> {
        const body = await this.request(
            `/replacements/offers/${encodeURIComponent(offerPublicId)}/accept`,
            { method: "POST", body: JSON.stringify(input) },
        );
        return replacementRequestSchema.parse(body);
    }

    /**
     * Вакансія: на зміні ще нікого немає. Бекенд перевіряє, що предложення
     * належить саме цій людині і що зміну ще не взяли, тож повторної
     * перевірки тут немає — той самий поділ, що й у замін.
     */
    async acceptOpenShiftOffer(
        offerPublicId: string,
        input: { employeePublicId: string; telegramId: string },
    ): Promise<void> {
        await this.request(
            `/open-shifts/offers/${encodeURIComponent(offerPublicId)}/accept`,
            { method: "POST", body: JSON.stringify(input) },
        );
    }

    /**
     * Скасування власної згоди на вакансію в межах короткого вікна.
     *
     * Захист від промаху пальцем, а не спосіб передумати. Бекенд сам звіряє
     * предложення з (employeePublicId, telegramId) і сам стежить за вікном —
     * той самий поділ, що й у accept/decline: дублювати перевірки тут означало б
     * лише мати другий шанс помилитися.
     *
     * Відповідь (оновлена вакансія) не розбирається: боту з неї нічого не
     * потрібно, а зайва схема ламала б доставку щоразу, коли бекенд додасть полe.
     */
    async undoOpenShiftAcceptance(
        offerPublicId: string,
        input: { employeePublicId: string; telegramId: string },
    ): Promise<void> {
        await this.request(
            `/open-shifts/offers/${encodeURIComponent(offerPublicId)}/undo`,
            { method: "POST", body: JSON.stringify(input) },
        );
    }

    async declineOpenShiftOffer(
        offerPublicId: string,
        input: { employeePublicId: string; telegramId: string },
    ): Promise<void> {
        await this.request(
            `/open-shifts/offers/${encodeURIComponent(offerPublicId)}/decline`,
            { method: "POST", body: JSON.stringify(input) },
            undefined,
            { expectsBody: false },
        );
    }

    async declineReplacementOffer(
        offerPublicId: string,
        input: { employeePublicId: string; telegramId: string },
    ): Promise<ReplacementDeclineAck> {
        const body = await this.request(
            `/replacements/offers/${encodeURIComponent(offerPublicId)}/decline`,
            { method: "POST", body: JSON.stringify(input) },
        );
        return replacementDeclineSchema.parse(body);
    }

    async cancelReplacement(
        publicId: string,
        input: { employeePublicId: string; telegramId: string },
    ): Promise<ReplacementRequestView> {
        const body = await this.request(
            `/replacements/${encodeURIComponent(publicId)}/cancel`,
            { method: "POST", body: JSON.stringify(input) },
        );
        return replacementRequestSchema.parse(body);
    }

    /**
     * Undoes an acceptance made by mistake, within the backend's short undo
     * window. The backend re-verifies the candidate against the offer itself,
     * same as accept/decline — this call cannot undo someone else's offer.
     */
    async undoReplacementAcceptance(
        offerPublicId: string,
        employeePublicId: string,
        telegramId: string,
    ): Promise<ReplacementRequestView> {
        const body = await this.request(
            `/replacements/offers/${encodeURIComponent(offerPublicId)}/undo`,
            { method: "POST", body: JSON.stringify({ employeePublicId, telegramId }) },
        );
        return replacementRequestSchema.parse(body);
    }

    /**
     * Reverts an auto-confirmed replacement on the owner's behalf. No telegram
     * id travels in the body: the backend has no telegram id on the owner
     * model to verify against, so it records this action as SYSTEM rather than
     * as a specific person. The caller (Task 12's handler) is responsible for
     * checking the requester is in ADMIN_IDS before ever reaching this method.
     */
    async revertReplacementAsOwner(
        requestPublicId: string,
        acknowledgeLateRevert: boolean,
    ): Promise<ReplacementRequestView> {
        const body = await this.request(
            `/replacements/${encodeURIComponent(requestPublicId)}/revert`,
            { method: "POST", body: JSON.stringify({ acknowledgeLateRevert }) },
        );
        return replacementRequestSchema.parse(body);
    }

    /**
     * Fetches replacement notifications awaiting Telegram delivery, validating
     * each row on its own — same shape as `pendingScheduleNotifications`, so a
     * single malformed row cannot abort delivery for everyone else in the pass.
     */
    async pendingReplacementNotifications(limit: number): Promise<AwsPendingReplacementNotifications> {
        const query = new URLSearchParams({ limit: String(limit) });
        const value = await this.request(
            `/replacement-notifications/pending?${query.toString()}`,
            { method: "GET" },
        );
        const envelope = pendingReplacementNotificationsEnvelopeSchema.parse(value);

        const items: AwsReplacementNotification[] = [];
        const invalidPublicIds: string[] = [];
        let unidentifiableCount = 0;

        for (const row of envelope.items) {
            const parsed = replacementNotificationSchema.safeParse(row);
            if (parsed.success) {
                items.push(parsed.data);
                continue;
            }
            const identity = replacementNotificationIdentitySchema.safeParse(row);
            if (identity.success) invalidPublicIds.push(identity.data.publicId);
            else unidentifiableCount += 1;
        }

        return { items, invalidPublicIds, unidentifiableCount };
    }

    async markReplacementNotificationDelivered(publicId: string): Promise<void> {
        await this.request(
            `/replacement-notifications/${encodeURIComponent(publicId)}/delivered`,
            { method: "POST", body: JSON.stringify({}) },
            undefined,
            { expectsBody: false },
        );
    }

    /** Shoot alerts awaiting delivery to the main admin; rows validated one by one. */
    async pendingShootAlerts(limit: number): Promise<AwsPendingShootAlerts> {
        const query = new URLSearchParams({ limit: String(limit) });
        const value = await this.request(`/shoot-alerts/pending?${query.toString()}`, { method: "GET" });
        const envelope = pendingReplacementNotificationsEnvelopeSchema.parse(value);

        const items: AwsShootAlert[] = [];
        const invalidPublicIds: string[] = [];
        let unidentifiableCount = 0;

        for (const row of envelope.items) {
            const parsed = shootAlertSchema.safeParse(row);
            if (parsed.success) {
                items.push(parsed.data);
                continue;
            }
            const identity = replacementNotificationIdentitySchema.safeParse(row);
            if (identity.success) invalidPublicIds.push(identity.data.publicId);
            else unidentifiableCount += 1;
        }

        return { items, invalidPublicIds, unidentifiableCount };
    }

    /** New-task messages for cabinet users; rows validated one by one. */
    async pendingTaskNotices(limit: number): Promise<AwsPendingTaskNotices> {
        const query = new URLSearchParams({ limit: String(limit) });
        const value = await this.request(`/task-notices/pending?${query.toString()}`, { method: "GET" });
        const envelope = pendingReplacementNotificationsEnvelopeSchema.parse(value);

        const items: AwsTaskNotice[] = [];
        const invalidPublicIds: string[] = [];
        let unidentifiableCount = 0;
        for (const row of envelope.items) {
            const parsed = taskNoticeSchema.safeParse(row);
            if (parsed.success) {
                items.push(parsed.data);
                continue;
            }
            const identity = replacementNotificationIdentitySchema.safeParse(row);
            if (identity.success) invalidPublicIds.push(identity.data.publicId);
            else unidentifiableCount += 1;
        }
        return { items, invalidPublicIds, unidentifiableCount };
    }

    async markTaskNoticeDelivered(publicId: string): Promise<void> {
        await this.request(
            `/task-notices/${encodeURIComponent(publicId)}/delivered`,
            { method: "POST", body: JSON.stringify({}) },
            undefined,
            { expectsBody: false },
        );
    }

    async markTaskNoticeFailed(publicId: string, reason: string): Promise<void> {
        await this.request(
            `/task-notices/${encodeURIComponent(publicId)}/failed`,
            { method: "POST", body: JSON.stringify({ reason: reason.slice(0, 500) }) },
            undefined,
            { expectsBody: false },
        );
    }

    async markShootAlertDelivered(publicId: string): Promise<void> {
        await this.request(
            `/shoot-alerts/${encodeURIComponent(publicId)}/delivered`,
            { method: "POST", body: JSON.stringify({}) },
            undefined,
            { expectsBody: false },
        );
    }

    async markShootAlertFailed(publicId: string, reason: string): Promise<void> {
        await this.request(
            `/shoot-alerts/${encodeURIComponent(publicId)}/failed`,
            { method: "POST", body: JSON.stringify({ reason: reason.slice(0, 500) }) },
            undefined,
            { expectsBody: false },
        );
    }

    /**
     * Повідомлення фотографам про зйомки; рядки перевіряються поштучно, як у pendingShootAlerts:
     * зламаний рядок не валить пачку й не зникає мовчки — його publicId іде в invalidPublicIds,
     * диспетчер звітує його як failed з SHOOT_TASK_FAILURE_REASONS.PAYLOAD_INVALID.
     */
    async pendingShootTasks(limit: number): Promise<AwsPendingShootTasks> {
        const query = new URLSearchParams({ limit: String(limit) });
        const value = await this.request(`/shoot-tasks/pending?${query.toString()}`, { method: "GET" });
        const envelope = pendingReplacementNotificationsEnvelopeSchema.parse(value);

        const items: AwsShootTask[] = [];
        const invalidPublicIds: string[] = [];
        let unidentifiableCount = 0;

        for (const row of envelope.items) {
            const parsed = shootTaskSchema.safeParse(row);
            if (parsed.success) {
                items.push(parsed.data);
                continue;
            }
            const identity = shootTaskIdentitySchema.safeParse(row);
            if (identity.success) invalidPublicIds.push(identity.data.publicId);
            else unidentifiableCount += 1;
        }

        return { items, invalidPublicIds, unidentifiableCount };
    }

    /**
     * Зйомки на сьогодні за Києвом — один запит на весь ранок. Зламаний рядок не валить решту:
     * його пропущено й пораховано в invalidCount — гірше втратити рядок усім, ніж одному.
     */
    async shootsToday(): Promise<AwsShootsToday> {
        const value = await this.request("/shoot-tasks/today", { method: "GET" }, 10_000);
        const envelope = shootsTodayEnvelopeSchema.parse(value);
        const items: AwsShootToday[] = [];
        let invalidCount = 0;
        for (const row of envelope.items) {
            const parsed = shootTodaySchema.safeParse(row);
            if (parsed.success) items.push(parsed.data);
            else invalidCount += 1;
        }
        return { date: envelope.date, items, invalidCount };
    }

    /** messageId потрібен вебаппу, щоб REDACT потім знайшов повідомлення з телефоном. */
    async markShootTaskDelivered(publicId: string, messageId?: number): Promise<void> {
        await this.request(
            `/shoot-tasks/${encodeURIComponent(publicId)}/delivered`,
            { method: "POST", body: JSON.stringify(messageId === undefined ? {} : { messageId }) },
            undefined,
            { expectsBody: false },
        );
    }

    async markShootTaskFailed(publicId: string, reason: string): Promise<void> {
        await this.request(
            `/shoot-tasks/${encodeURIComponent(publicId)}/failed`,
            { method: "POST", body: JSON.stringify({ reason: reason.slice(0, 500) }) },
            undefined,
            { expectsBody: false },
        );
    }

    /**
     * Екран «Обрати інший термін». telegramId — `from.id` натискання, у тілі: адреси потрапляють
     * у журнали. Бекенд звіряє його з фотографом зйомки; відмова — типізований результат.
     */
    async shootTaskDueOptions(
        ref: string,
        telegramId: number,
    ): Promise<ShootTaskButtonResult<{ currentDueOn: string; options: string[]; item: AwsShootTask }>> {
        const actor = shootTaskActor(telegramId);
        return this.shootTaskButton(async () => {
            const value = await this.request(`/shoot-tasks/by-ref/${encodeURIComponent(ref)}/due-options`, {
                method: "POST",
                body: JSON.stringify({ telegramId: actor }),
            });
            return shootTaskOptionsSchema.parse(value);
        });
    }

    async moveShootTaskDue(
        ref: string,
        telegramId: number,
        dueOn: string,
    ): Promise<ShootTaskButtonResult<{ dueOn: string; item: AwsShootTask }>> {
        const actor = shootTaskActor(telegramId);
        return this.shootTaskButton(async () => {
            const value = await this.request(`/shoot-tasks/by-ref/${encodeURIComponent(ref)}/due`, {
                method: "POST",
                body: JSON.stringify({ telegramId: actor, dueOn }),
            });
            return shootTaskMovedSchema.parse(value);
        });
    }

    async shootTaskSupportLine(ref: string, telegramId: number): Promise<ShootTaskButtonResult<{ line: string }>> {
        const actor = shootTaskActor(telegramId);
        return this.shootTaskButton(async () => {
            const value = await this.request(`/shoot-tasks/by-ref/${encodeURIComponent(ref)}/support-line`, {
                method: "POST",
                body: JSON.stringify({ telegramId: actor }),
            });
            return shootTaskLineSchema.parse(value);
        });
    }

    /** «✅ Беру»: перша виграє; повтор взявшої — знову TAKEN. */
    async acceptShootOffer(ref: string, telegramId: number): Promise<ShootOfferButtonResult> {
        return this.shootOfferButton(ref, "accept", telegramId);
    }

    /** «🚫 Не можу». Зйомку вже взяли — ALREADY_TAKEN, а не відмова. */
    async declineShootOffer(ref: string, telegramId: number): Promise<ShootOfferButtonResult> {
        return this.shootOfferButton(ref, "decline", telegramId);
    }

    /** «Скасувати» під «Зйомка твоя» — 15 хвилин від згоди і до початку зйомки. */
    async undoShootOffer(ref: string, telegramId: number): Promise<ShootOfferButtonResult> {
        return this.shootOfferButton(ref, "undo", telegramId);
    }

    private async shootOfferButton(
        ref: string,
        action: "accept" | "decline" | "undo",
        telegramId: number,
    ): Promise<ShootOfferButtonResult> {
        const actor = shootTaskActor(telegramId);
        try {
            const value = await this.request(`/shoot-offers/by-ref/${encodeURIComponent(ref)}/${action}`, {
                method: "POST",
                body: JSON.stringify({ telegramId: actor }),
            });
            return { ok: true, result: shootOfferAnswerSchema.parse(value).result };
        } catch (error) {
            const code = shootOfferRefusal(error);
            if (code === null) throw error;
            return { ok: false, code };
        }
    }

    /** Відомі відмови — результат для спливашки; решта (5xx, 400, мережа, схема) — виняток. */
    private async shootTaskButton<T extends object>(call: () => Promise<T>): Promise<ShootTaskButtonResult<T>> {
        try {
            return { ok: true, ...(await call()) };
        } catch (error) {
            const code = shootTaskRefusal(error);
            if (code === null) throw error;
            return { ok: false, code };
        }
    }

    async markReplacementNotificationFailed(publicId: string, reason: string): Promise<void> {
        await this.request(
            `/replacement-notifications/${encodeURIComponent(publicId)}/failed`,
            { method: "POST", body: JSON.stringify({ reason: reason.slice(0, 500) }) },
            undefined,
            { expectsBody: false },
        );
    }

    /**
     * Reads the current monthly preference submission, if any, so the caller
     * can echo its `version` back on write. `telegramId` is required by the
     * backend and validated against the employee's stored id — a mismatch is
     * a 404, deliberately, so the bot cannot read a version it would then
     * fail to write with.
     */
    /**
     * Открыт ли сбор пожеланий на месяц. Меню спрашивает это, чтобы решить,
     * показывать ли кнопку «Побажання»: раньше признак брался из ключа в Redis,
     * который писала только ветка синхронизации с Google Sheets, а прод её не
     * выполняет — из-за чего кнопка висела в меню и после публикации графика.
     */
    async schedulePreferenceWindow(month: string): Promise<{ month: string; open: boolean }> {
        const query = new URLSearchParams({ month });
        const body = await this.request(
            `/schedule-preferences/collection-window?${query.toString()}`,
            { method: "GET" },
        );
        return schedulePreferenceWindowSchema.parse(body);
    }

    /**
     * Открыт ли сбор и до какого дня — срок хранит вебапп, владелец может его
     * перенести. Бот читает это в рассылке 23-го и перед каждым напоминанием;
     * своего числа 26 у бота больше нет.
     */
    async schedulePreferenceSchedule(month: string, employeePublicId?: string): Promise<SchedulePreferenceSchedule> {
        // С сотрудником `open` учитывает и личное окно («Reopen for …» у
        // владельца): без него переоткрытого человека форма не пускала бы.
        const query = new URLSearchParams({ month, ...(employeePublicId ? { employeePublicId } : {}) });
        const body = await this.request(
            `/schedule-preferences/collection-schedule?${query.toString()}`,
            { method: "GET" },
        );
        return schedulePreferenceScheduleSchema.parse(body);
    }

    async getSchedulePreference(
        employeePublicId: string,
        month: string,
        telegramId: string,
    ): Promise<SchedulePreferenceRead> {
        const query = new URLSearchParams({ telegramId });
        const body = await this.request(
            `/schedule-preferences/${encodeURIComponent(employeePublicId)}/${encodeURIComponent(month)}?${query.toString()}`,
            { method: "GET" },
        );
        return schedulePreferenceReadSchema.parse(body);
    }

    async upsertSchedulePreference(
        employeePublicId: string,
        month: string,
        body: {
            status: "SUBMITTED" | "DECLINED";
            days: Array<{ localDate: string; kind: "UNAVAILABLE" }>;
            comment?: string;
            telegramId: string;
            version?: number;
        },
    ): Promise<void> {
        await this.request(
            `/schedule-preferences/${encodeURIComponent(employeePublicId)}/${encodeURIComponent(month)}`,
            { method: "PUT", body: JSON.stringify(body) },
            undefined,
            { expectsBody: false },
        );
    }

    /**
     * Lists employees who have not yet submitted a schedule preference for
     * `month`, replacing the Redis `pref_filled:*` TTL-key lookup the bot
     * previously used to decide who to remind.
     */
    async missingSchedulePreferences(month: string): Promise<MissingSchedulePreferences> {
        const body = await this.request(
            `/schedule-preferences/missing?month=${encodeURIComponent(month)}`,
            { method: "GET" }
        );
        return missingPreferencesSchema.parse(body);
    }

    /**
     * Fetches queued access-revocation rows Task 5's API has decided on: who
     * loses access (REVOKE) and who gets it back (RESTORE). Unlike the
     * schedule/replacement notification feeds this is parsed as a single
     * strict batch rather than row-by-row — a contract drift here must fail
     * loudly rather than silently drop rows, since a dropped REVOKE row means
     * someone keeps channel access they should have lost.
     */
    async pendingAccessRevocations(limit: number): Promise<{ items: AwsAccessRevocationRow[] }> {
        const query = new URLSearchParams({ limit: String(limit) });
        const value = await this.request(
            `/access-revocations/pending?${query.toString()}`,
            { method: "GET" },
        );
        return accessRevocationsSchema.parse(value);
    }

    async markAccessRevocationProcessed(publicId: string): Promise<void> {
        await this.request(
            `/access-revocations/${encodeURIComponent(publicId)}/processed`,
            { method: "POST", body: JSON.stringify({}) },
            undefined,
            { expectsBody: false },
        );
    }

    async markAccessRevocationFailed(publicId: string, reason: string): Promise<void> {
        await this.request(
            `/access-revocations/${encodeURIComponent(publicId)}/failed`,
            { method: "POST", body: JSON.stringify({ reason: reason.slice(0, 500) }) },
            undefined,
            { expectsBody: false },
        );
    }

    /** Города и точки с числом людей для выбора адресатов в боте (тот же расчёт, что в вебаппе). */
    async getAnnouncementRecipientCatalogue(): Promise<AnnouncementRecipientCatalogue> {
        const body = await this.request("/announcements/recipients/catalogue", { method: "GET" });
        return announcementRecipientCatalogueSchema.parse(body);
    }

    /** Telegram id людей выбора, каждый один раз; число — то же «N people», что у вебаппа. */
    async resolveAnnouncementRecipients(
        selection: AnnouncementRecipientSelection,
    ): Promise<{ count: number; telegramIds: string[] }> {
        const body = await this.request("/announcements/recipients/resolve", {
            method: "POST",
            body: JSON.stringify({
                everyone: selection.everyone,
                cityNames: selection.cityNames,
                locationPublicIds: selection.locationPublicIds,
            }),
        });
        return announcementResolvedRecipientsSchema.parse(body);
    }

    /** Полный снимок рассылки для истории в вебаппе (идемпотентный PUT). */
    async putAnnouncementSnapshot(publicId: string, snapshot: AnnouncementSnapshot): Promise<void> {
        await this.request(
            `/announcements/${encodeURIComponent(publicId)}`,
            { method: "PUT", body: JSON.stringify(snapshot) },
            5_000,
            { expectsBody: false },
        );
    }

    /** Метки площадок и вариантов, которые бот ищет в сообщениях HR. */
    async getAdMarkers(): Promise<AdMarkers> {
        const body = await this.request("/recruiting/ad-markers", { method: "GET" });
        return readMarkers(body);
    }

    /** Идемпотентно по `key`. Напрямую не звать — только через очередь `ad-sources/outbox.ts`. */
    async pushAdTouch(touch: AdTouchPayload, timeoutMs?: number): Promise<AdTouchResult> {
        const body = await this.request(
            "/recruiting/ad-touches",
            { method: "POST", body: JSON.stringify(touch) },
            timeoutMs,
        );
        return readTouchResult(body);
    }

    /** 409 AD_ENQUIRY_NOT_CANDIDATE — человека уже взяли, «не кандидат» невозможно. */
    async setAdDecision(enquiryPublicId: string, decision: AdDecision, timeoutMs?: number): Promise<AdCard> {
        const body = await this.request(
            `/recruiting/ad-enquiries/${encodeURIComponent(enquiryPublicId)}/decision`,
            { method: "POST", body: JSON.stringify({ decision }) },
            timeoutMs,
        );
        return adCardSchema.parse(body);
    }

    /** 409 AD_ENQUIRY_SOURCE_KNOWN — источник уже известен по ссылке. */
    async setAdPlatform(enquiryPublicId: string, platformCode: string, timeoutMs?: number): Promise<AdCard> {
        const body = await this.request(
            `/recruiting/ad-enquiries/${encodeURIComponent(enquiryPublicId)}/platform`,
            { method: "POST", body: JSON.stringify({ platformCode }) },
            timeoutMs,
        );
        return adCardSchema.parse(body);
    }

    /** Написавшие HR, по которым три дня нет решения и ещё не напоминали; не больше 100. */
    async overdueAdEnquiries(): Promise<{ items: AdCard[] }> {
        const body = await this.request("/recruiting/ad-enquiries/overdue", { method: "GET" });
        return readCards(body);
    }

    /** Карточки, изменённые после курсора. Без курсора — только нынешний курсор. 400 AD_CURSOR_INVALID — курсор не прочитан. */
    async changedAdCards(after: string | null, limit: number): Promise<ChangedCards> {
        const query = new URLSearchParams({ limit: String(limit), ...(after === null ? {} : { after }) });
        return readChangedCards(await this.request(`/recruiting/cards/changed?${query}`, { method: "GET" }));
    }

    async markAdReminded(publicIds: string[]): Promise<{ updated: number }> {
        const body = await this.request("/recruiting/ad-enquiries/reminded", {
            method: "POST",
            body: JSON.stringify({ publicIds }),
        });
        return adRemindedSchema.parse(body);
    }

    async putAdConnection(connection: AdConnection): Promise<void> {
        await this.request(
            "/recruiting/ad-connection",
            { method: "PUT", body: JSON.stringify(connection) },
            undefined,
            { expectsBody: false },
        );
    }

    private async request(
        path: string,
        init: RequestInit,
        timeoutMs: number = 20_000,
        options: { expectsBody?: boolean } = {},
    ): Promise<unknown> {
        const base = AWS_BUSINESS_API_URL.replace(/\/$/u, "");
        const response = await fetch(`${base}${path}`, {
            ...init,
            headers: {
                authorization: `Bearer ${AWS_BUSINESS_API_TOKEN}`,
                "content-type": "application/json",
                "x-request-id": `telegram-bot:${randomUUID()}`,
                ...init.headers,
            },
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
            // Best-effort: a body that isn't the expected problem-details JSON
            // (a proxy error page, an empty body) must still produce *some*
            // error rather than throw a secondary parse failure that hides
            // the original HTTP status. `.clone()` is unneeded — this is the
            // only place on the non-ok branch that reads the body.
            const problem = await response
                .json()
                .then((body: unknown) =>
                    typeof body === "object" && body !== null
                        ? (body as { code?: unknown; nextWaveAt?: unknown })
                        : {}
                )
                .catch(() => ({}) as { code?: unknown; nextWaveAt?: unknown });
            const error = new AwsBusinessApiError(
                response.status,
                problem.code === undefined ? undefined : String(problem.code),
                `AWS business API request failed with HTTP ${response.status}`
            );
            // REPLACEMENT_WAVE_NOT_DUE carries when the wave actually becomes
            // due. Without it a caller polling too early has nothing to
            // reschedule against and would either drop the request or spin.
            if (typeof problem.nextWaveAt === "string") error.nextWaveAt = problem.nextWaveAt;
            throw error;
        }
        if (options.expectsBody === false) {
            return undefined;
        }
        return response.json();
    }
}

export const awsBusinessClient = new AwsBusinessClient();
