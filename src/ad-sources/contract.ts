import { z } from "zod";
import logger from "../core/logger.js";

/**
 * Договор с вебаппом: apps/api/src/recruiting/ad-sources (ad-sources-bot.controller.ts, dto/ad-bot.dto.ts).
 * Ответы не .strict(): новое поле в ответе API не должно ронять бота. Поля для текста сообщения
 * здесь нет намеренно — переписка HR в вебапп не уходит.
 */

/** Предел `variantCodes` в AdTouchDto: длиннее вебапп отвечает 400. */
export const MAX_VARIANT_CODES = 200;

/** Коды площадок и вариантов: тот же предел, что в AdTouchDto, и знаки, которые не сломают кнопку. */
const codeSchema = z.string().regex(/^[A-Za-z0-9_-]{1,16}$/u);

/** Незнакомые поля zod отбрасывает — текст не попадёт в очередь даже по ошибке вызывающего. */
export const adTouchSchema = z.object({
    key: z.string().regex(/^[A-Za-z0-9:_-]{1,128}$/u),
    telegramId: z.string().regex(/^[1-9]\d{0,17}$/u),
    username: z.string().max(64).nullish(),
    name: z.string().max(200).nullish(),
    channel: z.enum(["HR", "BOT"]),
    /** Момент самого сообщения (`message.date`), ISO с `Z`. */
    at: z.iso.datetime(),
    platformCode: z.string().max(16).nullish(),
    variantCodes: z.array(z.string().max(16)).max(MAX_VARIANT_CODES).nullish(),
    placementCode: z.string().max(16).nullish(),
});
export type AdTouchPayload = z.infer<typeof adTouchSchema>;

const markerSchema = z.object({ code: codeSchema, marker: z.string() });
/** По строке на каждую метку, нынешнюю и прежние: код площадки повторяется. */
export type AdMarkers = Record<"platforms" | "variants", z.infer<typeof markerSchema>[]>;
const markersSchema = z.object({ platforms: z.array(z.unknown()), variants: z.array(z.unknown()) });

/** Плохая метка выпадает одна: без неё бот не узнает одну площадку, без списка — ни одной. */
export function readMarkers(body: unknown): AdMarkers {
    const { platforms, variants } = markersSchema.parse(body);
    return { platforms: keepValid("platform markers", markerSchema, platforms), variants: keepValid("variant markers", markerSchema, variants) };
}

class NoValidItemsError extends Error {
    override name = "NoValidItemsError";
}

const lastDropped = new Map<string, number>();

/** Плохо всё — это сбой, а не пустой список: ошибка. В журнал — только когда число плохих изменилось: метки читаются каждую минуту. */
function keepValid<T>(kind: string, schema: z.ZodType<T>, items: unknown[]): T[] {
    const valid = items.flatMap((item) => {
        const parsed = schema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
    });
    const dropped = items.length - valid.length;
    if (dropped > 0 && lastDropped.get(kind) !== dropped) {
        logger.error({ event: "ad_contract.items_dropped", kind, dropped }, "The web app sent items the bot cannot use");
    }
    lastDropped.set(kind, dropped);
    if (items.length > 0 && valid.length === 0) throw new NoValidItemsError();
    return valid;
}

const adDecisionSchema = z.enum(["SUITABLE", "NOT_SUITABLE", "NOT_CANDIDATE"]);
export type AdDecision = z.infer<typeof adDecisionSchema>;

export const adCardSchema = z.object({
    /** В том виде, в каком его читает кнопка. */
    publicId: z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u),
    name: z.string().nullable(),
    username: z.string().nullable(),
    platformName: z.string().nullable(),
    variantLetter: z.string().nullable(),
    /** День обращения по Киеву, `YYYY-MM-DD`. */
    date: z.iso.date(),
    /** Канал самого раннего касания: карточка HR нужна только для `HR`. */
    channel: z.enum(["HR", "BOT", "MANUAL"]),
    decision: adDecisionSchema.nullable(),
    /** Пусто, когда источник известен. Вебапп присылает до 12. */
    platformChoices: z.array(z.object({ code: codeSchema, name: z.string() })).max(20),
});
export type AdCard = z.infer<typeof adCardSchema>;

/** Плохая карточка не лишает HR напоминания об остальных. */
export const readCards = (body: unknown): { items: AdCard[] } =>
    ({ items: keepValid("overdue cards", adCardSchema, z.object({ items: z.array(z.unknown()) }).parse(body).items) });

const changedCardSchema = z.object({ publicId: z.string(), card: adCardSchema });
const changedCardsSchema = z.object({ cards: z.array(z.unknown()), cursor: z.string().min(1).max(100), more: z.boolean() });
export type ChangedCards = { cards: z.infer<typeof changedCardSchema>[]; cursor: string; more: boolean };

export function readChangedCards(body: unknown): ChangedCards {
    const { cards, cursor, more } = changedCardsSchema.parse(body);
    return { cards: keepValid("changed cards", changedCardSchema, cards), cursor, more };
}

/** Касание вебапп принял, но показать карточку нельзя. Содержимого карточки в ошибке нет. */
export class InvalidAdCardError extends Error {
    override name = "InvalidAdCardError";
}

const adTouchResultSchema = z.object({
    enquiry: z.unknown(),
    created: z.boolean(),
    /** Сейчас `EMPLOYEE`, `IN_FUNNEL` или `NOT_CANDIDATE`; новая причина не должна держать очередь. */
    skipped: z.string().nullable(),
});
export type AdTouchResult = Omit<z.infer<typeof adTouchResultSchema>, "enquiry"> & { enquiry: AdCard | null };

export function readTouchResult(body: unknown): AdTouchResult {
    const { enquiry, ...rest } = adTouchResultSchema.parse(body);
    const card = adCardSchema.nullable().safeParse(enquiry);
    if (!card.success) throw new InvalidAdCardError();
    return { enquiry: card.data, ...rest };
}

export const adRemindedSchema = z.object({ updated: z.number() });

export type AdConnection = {
    telegramId: string;
    /** Нет поля — ник прежний, `null` — ника у аккаунта нет. */
    username?: string | null;
    enabled: boolean;
};
