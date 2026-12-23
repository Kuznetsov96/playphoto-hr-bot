import fs from "node:fs";
import path from "node:path";
import { connection, FROM_AD, incoming, MARKERS, outgoing } from "../../../ad-sources/__tests__/helpers/hr-chat.js";

/**
 * Окремий процес для hr-business-canary.test.ts: справжній core/bot.ts у режимі production з усіма
 * журналами, базою і Redis. Замінені лише Telegram і тека /app/logs. У мережу не ходить.
 */
const { CANARY = "", CONTROL = "", CANARY_LOG_DIR = "", CANARY_RESULT = "" } = process.env;

const redirect = (file: unknown) =>
    typeof file === "string" && file.startsWith("/app/logs") ? path.join(CANARY_LOG_DIR, file.slice("/app/logs".length)) : file;
for (const method of ["existsSync", "mkdirSync", "open", "openSync"] as const) {
    const original = fs[method] as (...args: unknown[]) => unknown;
    (fs as any)[method] = (file: unknown, ...rest: unknown[]) => original.call(fs, redirect(file), ...rest);
}

const { bot } = await import("../../../core/bot.js");
const { configureContainer } = await import("../../../core/container.js");
const { default: logger, productDestination } = await import("../../../core/logger.js");
const { audit, auditDestination, securityAudit, securityDestination } = await import("../../../core/audit-logger.js");
const { cryptoUtility } = await import("../../../core/crypto.js");
const { redis } = await import("../../../core/redis.js");
const { refreshMarkers } = await import("../../../ad-sources/marker-cache.js");
const { deliverDueTouches } = await import("../../../ad-sources/outbox.js");
const { awsBusinessClient } = await import("../../../services/aws-business-client.js");

// Шифрування ChatLog сховало б витік від пошуку по базі.
cryptoUtility.encrypt = (text) => text;
configureContainer();
await redis.connect();
await refreshMarkers({ getAdMarkers: async () => MARKERS });

const methods: string[] = [];
bot.botInfo = { id: 1, is_bot: true, first_name: "Бот", username: "test_bot" } as any;
bot.api.config.use(async (_prev, method, payload: any) => {
    methods.push(method);
    if (payload.business_connection_id === "conn-broken") throw new Error(CANARY);
    const stranger = { user: { id: 555, is_bot: false, first_name: CANARY, username: CANARY } };
    return { ok: true, result: connection(payload.business_connection_id === "conn-x" ? { id: "conn-x", ...stranger } : {}) } as any;
});

let updateId = 0;
/** Як runner: помилку гейта отримав би bot.catch, а він відповідає людині. */
const send = async (update: object) => {
    try {
        await bot.handleUpdate({ update_id: ++updateId, ...update } as any);
    } catch (error) {
        await bot.errorHandler(error as any);
    }
};

// Контроль: ті самі журнали й база звичайне повідомлення та звичайний запис бачать.
await send({ message: { message_id: 1, date: 1, text: CONTROL, chat: { id: 333, type: "private" }, from: { id: 333, is_bot: false, first_name: "К" } } });
logger.info({ note: CONTROL }, "control");
audit({ event: CONTROL, result: "success", actorType: "system" });
securityAudit({ event: CONTROL, result: "failed", actorType: "system" });

const everywhere = {
    text: CANARY, caption: CANARY, contact: { phone_number: CANARY, first_name: CANARY },
    document: { file_id: CANARY, file_name: CANARY }, poll: { question: CANARY }, quote: { text: CANARY },
    reply_to_message: { text: CANARY }, forward_origin: { type: "hidden_user", sender_user_name: CANARY },
    entities: [{ type: "text_link", offset: 0, length: 1, url: CANARY }], location: { title: CANARY },
};
const at = (minute: number) => `2026-12-23T10:0${minute}:00Z`;
await send({ business_message: incoming(71, at(0), everywhere) });
await send({ business_connection: connection() });
await send({ business_message: incoming(72, at(1), { ...everywhere, text: `${FROM_AD} ${CANARY}` }) });
await send({ business_message: outgoing(73, at(2), everywhere) });
await send({ edited_business_message: incoming(72, at(1), everywhere) });
await send({ deleted_business_messages: { business_connection_id: "conn-hr", chat: { id: 111, type: "private", first_name: CANARY }, message_ids: [72] } });
await send({ business_message: { ...incoming(74, at(3), everywhere), business_connection_id: "conn-x" } });
await send({ business_message: { ...incoming(75, at(3), everywhere), business_connection_id: "conn-broken" } });
await send({ business_message: { business_connection_id: "conn-hr", ...everywhere } });
await deliverDueTouches(awsBusinessClient);

// На цьому рядку база відмовляє помилкою з маячком усередині (тригер ставить батьківський тест).
await send({ business_message: incoming(76, at(4), everywhere, { id: 222 }) });

// ChatLog і звіт про підключення пишуться у фоні.
await new Promise((resolve) => setTimeout(resolve, 500));
const inRedis: string[] = [];
for (const key of await redis.keys("*")) {
    if (key.includes(CANARY) || (await redis.dumpBuffer(key))?.includes(CANARY)) inRedis.push(key);
}
fs.writeFileSync(CANARY_RESULT, JSON.stringify({ methods, inRedis }));
for (const destination of [productDestination, auditDestination, securityDestination]) (destination as any)?.flushSync();
process.exit(0);
