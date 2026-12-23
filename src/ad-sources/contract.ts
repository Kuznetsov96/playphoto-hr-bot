import { z } from "zod";

/**
 * Договор с вебаппом: apps/api/src/recruiting/ad-sources (ad-sources-bot.controller.ts, dto/ad-bot.dto.ts).
 * Ответы не .strict(): новое поле в ответе API не должно ронять бота. Поля для текста сообщения
 * здесь нет намеренно — переписка HR в вебапп не уходит.
 */

/** Предел `variantCodes` в AdTouchDto: длиннее вебапп отвечает 400. */
const MAX_VARIANTS = 26;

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
    /** Словарь идёт от старых вариантов к новым: лишними считаем самые старые. */
    variantCodes: z.array(z.string().max(16)).transform((codes) => codes.slice(-MAX_VARIANTS)).nullish(),
    placementCode: z.string().max(16).nullish(),
});
export type AdTouchPayload = z.input<typeof adTouchSchema>;

const markerSchema = z.object({ code: z.string(), marker: z.string() });
/** По строке на каждую метку, нынешнюю и прежние: код площадки повторяется. */
export const adMarkersSchema = z.object({ platforms: z.array(markerSchema), variants: z.array(markerSchema) });
export type AdMarkers = z.infer<typeof adMarkersSchema>;

const adDecisionSchema = z.enum(["SUITABLE", "NOT_SUITABLE", "NOT_CANDIDATE"]);
export type AdDecision = z.infer<typeof adDecisionSchema>;

export const adCardSchema = z.object({
    publicId: z.string(),
    name: z.string().nullable(),
    username: z.string().nullable(),
    platformName: z.string().nullable(),
    variantLetter: z.string().nullable(),
    /** День обращения по Киеву, `YYYY-MM-DD`. */
    date: z.string(),
    /** Канал самого раннего касания: карточка HR нужна только для `HR`. */
    channel: z.enum(["HR", "BOT", "MANUAL"]),
    decision: adDecisionSchema.nullable(),
    /** Пусто, когда источник известен. */
    platformChoices: z.array(z.object({ code: z.string(), name: z.string() })),
});
export type AdCard = z.infer<typeof adCardSchema>;
export const adCardsSchema = z.object({ items: z.array(adCardSchema) });

export const adTouchResultSchema = z.object({
    enquiry: adCardSchema.nullable(),
    created: z.boolean(),
    skipped: z.enum(["EMPLOYEE", "IN_FUNNEL", "NOT_CANDIDATE"]).nullable(),
});
export type AdTouchResult = z.infer<typeof adTouchResultSchema>;

export const adRemindedSchema = z.object({ updated: z.number() });

export type AdConnection = {
    telegramId: string;
    /** Нет поля — ник прежний, `null` — ника у аккаунта нет. */
    username?: string | null;
    enabled: boolean;
};
