import * as dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

// 1. Define Zod Schema for Environment Variables
/** Пустая строка из DOCKER_ENV (`KEY=`) означает «не задано». */
export const emptyToUndefined = (value: unknown): unknown => (value === "" ? undefined : value);

const envSchema = z.object({
    // Core
    BOT_TOKEN: z.string().min(1, "BOT_TOKEN is missing"),
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
    BUSINESS_DATA_SOURCE: z.enum(["google", "aws"]).default("google"),
    AWS_BUSINESS_API_URL: z.string().url().optional(),
    AWS_BUSINESS_API_TOKEN: z.string().min(32).optional(),
    AWS_BUSINESS_SYNC_INTERVAL_MS: z.coerce.number().int().min(60_000).default(300_000),
    AWS_SCHEDULE_SHADOW_READ_ENABLED: z.enum(["true", "false"]).default("false"),
    AWS_SCHEDULE_CANONICAL_READ_ENABLED: z.enum(["true", "false"]).default("false"),
    AWS_PARCELS_CANONICAL_READ_ENABLED: z.enum(["true", "false"]).default("false"),
    // Одна постійна тема на співробітницю в чаті підтримки замість тікетів (spec 2026-10-08).
    SUPPORT_THREADS_ENABLED: z.enum(["true", "false"]).default("false"),
    AWS_SCHEDULE_NOTIFICATIONS_ENABLED: z.enum(["true", "false"]).default("false"),
    AWS_REPLACEMENTS_SHADOW_ENABLED: z.enum(["true", "false"]).default("false"),
    AWS_REPLACEMENTS_CANONICAL_ENABLED: z.enum(["true", "false"]).default("false"),
    AWS_REMINDERS_CANONICAL_READ_ENABLED: z.enum(["true", "false"]).default("false"),
    AWS_REPLACEMENT_AUTO_CONFIRM_ENABLED: z.enum(["true", "false"]).default("false"),
    // Диспетчер очереди отзыва/восстановления доступа (Task 6). Флаг, а не
    // мгновенное подключение: новый фоновый цикл должен выключаться переменной
    // окружения, а не откатом деплоя.
    AWS_ACCESS_REVOCATIONS_ENABLED: z.enum(["true", "false"]).default("false"),
    // Проводит ли бот выручку в ДДС вебаппа. Булев, потому что таким его несёт
    // форма деплоя: контракт `scripts/aws/check-production-deploy-contract.mjs`
    // выводит список флагов из `printf 'AWS_..._ENABLED=%q'` в воркфлоу и
    // требует для каждого все четыре звена. Переменная другой формы прошла бы
    // мимо этой проверки — ровно так флаг и теряет одно звено незаметно.
    AWS_DDS_API_WRITE_ENABLED: z.enum(["true", "false"]).default("false"),
    // Зеркало кандидатов: пуш снимков в вебапп при каждой записи кандидата.
    // Та же форма "true"/"false", что и у остальных AWS_*_ENABLED — форма
    // деплоя несёт только галочки, и она ПЕРЕПИСЫВАЕТ окружение целиком:
    // включённый флаг обязан быть добавлен в форму, иначе слетит на деплое.
    AWS_RECRUITING_MIRROR_ENABLED: z.enum(["true", "false"]).default("false"),
    // История рассылок: после каждого изменения рассылки бот шлёт в вебапп её
    // полный снимок (PUT /internal/bot/announcements/{publicId}).
    ANNOUNCEMENTS_SYNC_ENABLED: z.enum(["true", "false"]).default("false"),
    ANNOUNCEMENTS_COMMANDS_ENABLED: z.enum(["true", "false"]).default("false"),
    // Канонические слоты интервью (фаза 2b): кандидатский флоу записи на
    // собеседование читает свободные слоты и бронирует их в вебаппе, а не в
    // локальных таблицах InterviewSlot. Слоты знакомств/навчання остаются
    // локальными. Выключенный флаг — поведение байт-в-байт прежнее.
    AWS_RECRUITING_SLOTS_ENABLED: z.enum(["true", "false"]).default("false"),
    // Команды рекрутёра (фаза 3a): бот опрашивает outbox вебаппа и применяет
    // решения рекрутёра СВОЕЙ воронкой — те же вызовы hr-service, что и кнопки
    // HR-меню, со всеми их сообщениями и проверками. Выключенный флаг — цикл
    // опроса не стартует вовсе, поведение байт-в-байт прежнее.
    AWS_RECRUITING_COMMANDS_ENABLED: z.enum(["true", "false"]).default("false"),

    // Приём новых людей из личных чатов HR (Ad sources). Флаг — из формы деплоя, id рабочего
    // аккаунта HR — секрет DOCKER_ENV. Строка: неверное значение выключает приём, а не роняет бота.
    AWS_HR_INTAKE_ENABLED: z.preprocess(emptyToUndefined, z.enum(["true", "false"]).default("false")),
    HR_BUSINESS_TELEGRAM_ID: z.string().default(""),

    // Talent Radar (пошук людей у міських чатах). Флаг — з форми деплою; решта —
    // секрети DOCKER_ENV. Відсутні секрети не валять завантаження config: бот не має
    // падати через читача, перевірка — у seeker-main при читанні SEEKER_CONFIG.
    AWS_SEEKER_ENABLED: z.preprocess(emptyToUndefined, z.enum(["true", "false"]).default("false")),
    SEEKER_CHAT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
    // Рядок: число перевіряє seeker-main (parseApiId), хибне значення не валить основного бота.
    SEEKER_TG_API_ID: z.preprocess(emptyToUndefined, z.string().optional()),
    SEEKER_TG_API_HASH: z.preprocess(emptyToUndefined, z.string().optional()),
    SEEKER_TG_SESSION: z.preprocess(emptyToUndefined, z.string().optional()),
    // Ліміт вступів на добу: рядок, число й межі перевіряє seeker-main (parseMaxJoinsPerDay).
    SEEKER_MAX_JOINS_PER_DAY: z.preprocess(emptyToUndefined, z.string().optional()),
    // Межа messages.GetHistory на годину (опитування й догін): рядок, число й межі перевіряє seeker-main (parsePollPerHour).
    SEEKER_POLL_PER_HOUR: z.preprocess(emptyToUndefined, z.string().optional()),
    SEEKER_BEDROCK_REGION: z.preprocess(emptyToUndefined, z.string().default("eu-north-1")),
    SEEKER_BEDROCK_MODEL: z.preprocess(emptyToUndefined, z.string().default("eu.anthropic.claude-haiku-4-5-20251001-v1:0")),

    // Staff Ids (Comma-separated integers)
    ADMIN_IDS: z.string().default(""),
    CO_FOUNDER_IDS: z.string().default(""),
    SUPPORT_IDS: z.string().default(""),
    HR_IDS: z.string().default(""),
    HR_NAME: z.string().default("HR"),
    FINANCE_IDS: z.string().default(""),

    // Google / Sheets
    GOOGLE_CALENDAR_ID: z.string().optional(),
    TRAINING_CALENDAR_ID: z.string().optional(),
    MEET_LINK_HIRING: z.string().optional(),
    MEET_LINK_TRAINING: z.string().optional(),

    // Important Links
    NDA_LINK: z.string().optional(),
    KNOWLEDGE_BASE_LINK: z.string().optional(),
    PHOTOGRAPHER_GUIDE_LINK: z.string().optional(),

    // Spreadsheets (Required for full functionality)
    SPREADSHEET_ID_TECH_CASH: z.string().min(1, "TECH_CASH spreadsheet ID is missing"),
    SPREADSHEET_ID_DDS: z.string().min(1, "DDS spreadsheet ID is missing"),
    // Куда бот проводит выручку: в лист Google Sheets или в ДДС вебаппа.
    // Задаётся напрямую только вне прода (локально, в тестах) — на проде
    // выводится из `AWS_DDS_API_WRITE_ENABLED`, см. экспорт с обоснованием ниже.
    FINANCE_DDS_TARGET: z.enum(["sheets", "api", "both"]).optional(),
    SPREADSHEET_ID_SCHEDULE: z.string().min(1, "SCHEDULE spreadsheet ID is missing"),
    SPREADSHEET_ID_TEAM: z.string().min(1, "TEAM spreadsheet ID is missing"),

    // Monobank
    MONO_TOKEN_KUZNETSOV: z.string().optional(),
    MONO_TOKEN_POSREDNIKOVA: z.string().optional(),
    MONO_TOKEN_KARPUK: z.string().optional(),
    MONO_TOKEN_GUPALOVA: z.string().optional(),

    // Nova Poshta
    NOVA_POSHTA_API_KEY: z.string().optional(),
    NP_RECIPIENT_PHONE: z.string().optional(),

    // OLX API
    OLX_CLIENT_ID: z.string().optional(),
    OLX_CLIENT_SECRET: z.string().optional(),
    OLX_REDIRECT_URI: z.string().default("https://playphoto-bot.com/olx/callback"),

    // Instagram Webhooks
    INSTAGRAM_VERIFY_TOKEN: z.string().default("playphoto_secret_v1"),

    // Security
    APP_ENCRYPTION_KEY: z.string().min(32, "APP_ENCRYPTION_KEY must be at least 32 characters for AES-256").optional(),
    BACKUP_PASSPHRASE: z.string().optional(),
    ALLOW_DEV_COMMANDS: z.enum(["true", "false"]).default("false"),
    OPENAI_API_KEY: z.string().optional(),
    OPENAI_VISION_MODEL: z.string().optional(),

    // Chats
    SUPPORT_CHAT_ID: z.string().min(1, "SUPPORT_CHAT_ID is missing"),
    LEADS_CHAT_ID: z.string().optional(),
    TEAM_HUB_CHAT_ID: z.string().min(1, "TEAM_HUB_CHAT_ID is missing"),
    TEAM_CHANNEL_ID: z.string().min(1, "TEAM_CHANNEL_ID is missing"),
    LOGISTICS_TOPIC_ID: z.string().optional(),

    // Адрес вебаппа, на котором живёт Mini App обучения (`/learn`). Не флаг формы выката —
    // кладётся в секрет DOCKER_ENV. Пусто → команды с trainingMode MINIAPP падают громко.
    TRAINING_MINIAPP_BASE_URL: z.preprocess(
        emptyToUndefined,
        z.string().url().refine((v) => v.startsWith("https://"), "TRAINING_MINIAPP_BASE_URL must be https").optional(),
    ),

    // IBANs (Comma-separated)
    IBAN_KUZNETSOV: z.string().optional(),
    IBAN_KARPUK: z.string().optional(),
    IBAN_GUPALOVA: z.string().optional(),
    IBAN_POSREDNIKOVA: z.string().optional(),
    IBAN_EXCLUDED: z.string().optional()
});

// 2. Parse and Validate
const result = envSchema.safeParse(process.env);

if (!result.success) {
    console.error("❌ [CONFIG] Invalid Environment Variables:");
    console.error(JSON.stringify(result.error.format(), null, 4));
    process.exit(1);
}

const env = result.data;

if (env.BUSINESS_DATA_SOURCE === "aws" && (!env.AWS_BUSINESS_API_URL || !env.AWS_BUSINESS_API_TOKEN)) {
    console.error("❌ [CONFIG] AWS_BUSINESS_API_URL and AWS_BUSINESS_API_TOKEN are required in AWS business mode");
    process.exit(1);
}

// 3. Export Constants (Transformation Logic)
export const BOT_TOKEN = env.BOT_TOKEN;
export const BUSINESS_DATA_SOURCE = env.BUSINESS_DATA_SOURCE;
export const AWS_BUSINESS_API_URL = env.AWS_BUSINESS_API_URL || "";
export const AWS_BUSINESS_API_TOKEN = env.AWS_BUSINESS_API_TOKEN || "";
export const AWS_BUSINESS_SYNC_INTERVAL_MS = env.AWS_BUSINESS_SYNC_INTERVAL_MS;
export const AWS_SCHEDULE_SHADOW_READ_ENABLED = env.AWS_SCHEDULE_SHADOW_READ_ENABLED === "true";
export const AWS_SCHEDULE_CANONICAL_READ_ENABLED = env.AWS_SCHEDULE_CANONICAL_READ_ENABLED === "true";
export const AWS_PARCELS_CANONICAL_READ_ENABLED = env.AWS_PARCELS_CANONICAL_READ_ENABLED === "true";
export const SUPPORT_THREADS_ENABLED = env.SUPPORT_THREADS_ENABLED === "true";
export const AWS_SCHEDULE_NOTIFICATIONS_ENABLED = env.AWS_SCHEDULE_NOTIFICATIONS_ENABLED === "true";
export const AWS_REPLACEMENTS_SHADOW_ENABLED = env.AWS_REPLACEMENTS_SHADOW_ENABLED === "true";
export const AWS_REPLACEMENTS_CANONICAL_ENABLED = env.AWS_REPLACEMENTS_CANONICAL_ENABLED === "true";
export const AWS_REMINDERS_CANONICAL_READ_ENABLED = env.AWS_REMINDERS_CANONICAL_READ_ENABLED === "true";
export const AWS_REPLACEMENT_AUTO_CONFIRM_ENABLED = env.AWS_REPLACEMENT_AUTO_CONFIRM_ENABLED === "true";
export const AWS_ACCESS_REVOCATIONS_ENABLED = env.AWS_ACCESS_REVOCATIONS_ENABLED === "true";
export const AWS_RECRUITING_MIRROR_ENABLED = env.AWS_RECRUITING_MIRROR_ENABLED === "true";
export const ANNOUNCEMENTS_SYNC_ENABLED = env.ANNOUNCEMENTS_SYNC_ENABLED === "true";
export const ANNOUNCEMENTS_COMMANDS_ENABLED = env.ANNOUNCEMENTS_COMMANDS_ENABLED === "true";
export const AWS_RECRUITING_SLOTS_ENABLED = env.AWS_RECRUITING_SLOTS_ENABLED === "true";
export const AWS_RECRUITING_COMMANDS_ENABLED = env.AWS_RECRUITING_COMMANDS_ENABLED === "true";
export const HR_BUSINESS_TELEGRAM_ID = /^[1-9]\d{0,15}$/u.test(env.HR_BUSINESS_TELEGRAM_ID.trim())
    ? Number(env.HR_BUSINESS_TELEGRAM_ID)
    : undefined;
/** Без адреса вебаппа нет ни меток, ни куда отправлять касания. */
export const HR_INTAKE_ENABLED =
    env.AWS_HR_INTAKE_ENABLED === "true" && HR_BUSINESS_TELEGRAM_ID !== undefined && BUSINESS_DATA_SOURCE === "aws";
if (env.AWS_HR_INTAKE_ENABLED === "true" && HR_BUSINESS_TELEGRAM_ID === undefined) {
    console.warn("⚠️  AWS_HR_INTAKE_ENABLED is true but HR_BUSINESS_TELEGRAM_ID is missing or is not a Telegram id — people who write to HR are NOT counted");
}
export const SEEKER_ENABLED = env.AWS_SEEKER_ENABLED === "true";
export const SEEKER_CONFIG = {
    chatId: env.SEEKER_CHAT_ID,
    tgApiId: env.SEEKER_TG_API_ID,
    tgApiHash: env.SEEKER_TG_API_HASH,
    tgSession: env.SEEKER_TG_SESSION,
    maxJoinsPerDay: env.SEEKER_MAX_JOINS_PER_DAY,
    pollPerHour: env.SEEKER_POLL_PER_HOUR,
    bedrockRegion: env.SEEKER_BEDROCK_REGION,
    bedrockModel: env.SEEKER_BEDROCK_MODEL,
};

// Helper to parse number arrays
const parseNumArray = (str: string) => str.split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n));

export const ADMIN_IDS = parseNumArray(env.ADMIN_IDS);
export const CO_FOUNDER_IDS = parseNumArray(env.CO_FOUNDER_IDS);
export const SUPPORT_IDS = parseNumArray(env.SUPPORT_IDS);
export const HR_IDS = parseNumArray(env.HR_IDS);
export const HR_NAME = env.HR_NAME;
export const FINANCE_IDS = parseNumArray(env.FINANCE_IDS);

export const TRAINING_STATUSES = ["ACCEPTED", "TRAINING_SCHEDULED", "TRAINING_COMPLETED", "OFFLINE_STAGING"];

export const GOOGLE_CALENDAR_ID = env.GOOGLE_CALENDAR_ID;
export const TRAINING_CALENDAR_ID = env.TRAINING_CALENDAR_ID;
export const MEET_LINK_HIRING = env.MEET_LINK_HIRING;
export const MEET_LINK_TRAINING = env.MEET_LINK_TRAINING;
export const NDA_LINK = env.NDA_LINK || "";
if (!NDA_LINK) console.warn("⚠️  NDA_LINK is not set — NDA flow will send messages without a document link");
export const KNOWLEDGE_BASE_LINK = env.KNOWLEDGE_BASE_LINK || "https://t.me/+hC9UDoSZb3hiZjFi";
export const TEAM_CHANNEL_LINK = KNOWLEDGE_BASE_LINK; // Alias for knowledge base channel
export const PHOTOGRAPHER_GUIDE_LINK = env.PHOTOGRAPHER_GUIDE_LINK || "";
if (!PHOTOGRAPHER_GUIDE_LINK) console.warn("⚠️  PHOTOGRAPHER_GUIDE_LINK is not set — mentor messages will be sent without a clickable guide link");
// База Mini App обучения кандидаток (адрес вебаппа, путь добавляет buildMiniAppUrl).
// Не флаг: undefined → команда с trainingMode MINIAPP падает OFFER_NOT_SENT:miniapp_url_missing.
export const TRAINING_MINIAPP_BASE_URL = env.TRAINING_MINIAPP_BASE_URL;
export const BACKUP_PASSPHRASE = env.BACKUP_PASSPHRASE;
export const ALLOW_DEV_COMMANDS = env.ALLOW_DEV_COMMANDS === "true";
export const OPENAI_API_KEY = env.OPENAI_API_KEY || "";
export const OPENAI_VISION_MODEL = env.OPENAI_VISION_MODEL || "gpt-5-mini";

export const SUPPORT_CHAT_ID = parseInt(env.SUPPORT_CHAT_ID);

// Spreadsheets
export const SPREADSHEET_ID_TECH_CASH = env.SPREADSHEET_ID_TECH_CASH;
export const SPREADSHEET_ID_DDS = env.SPREADSHEET_ID_DDS;
/**
 * Куда бот проводит выручку.
 *
 * Прод задаёт булев `AWS_DDS_API_WRITE_ENABLED` — форма деплоя умеет только
 * галочки, и контракт деплоя требует именно такой формы, чтобы флаг прошёл все
 * четыре звена (форма → release.env → export в start-хуке → set_env).
 * Преобразование живёт здесь, а не в bash воркфлоу: тут оно типизировано,
 * покрыто тестами и видно из кода, который его читает.
 *
 * Включённый флаг даёт `both`, а не `api`: Google-таблица остаётся рабочей,
 * и расхождение между двумя путями обнаружится на реальных данных.
 *
 * Явный `FINANCE_DDS_TARGET` в окружении имеет приоритет — им пользуются
 * локальный запуск и тесты, где булева флага деплоя нет.
 */
export const FINANCE_DDS_TARGET = env.FINANCE_DDS_TARGET ?? (env.AWS_DDS_API_WRITE_ENABLED === "true" ? "both" : "sheets");
export const SPREADSHEET_ID_SCHEDULE = env.SPREADSHEET_ID_SCHEDULE;
export const SPREADSHEET_ID_TEAM = env.SPREADSHEET_ID_TEAM;

export interface FinanceLocation {
    id: string;
    sheet: string;
    name: string;
    city: string;
    terminalId?: string;
    searchId?: number;
    hasAcquiring?: boolean;
    cashInEnvelope?: boolean;
    fopId?: string;
}

/**
 * ЦЕНТРАЛЬНИЙ КОНФІГ ЛОКАЦІЙ (Актуально на 08.02.2026)
 * @deprecated Використовуйте prisma.location для отримання даних.
 */
export const FINANCE_LOCATIONS: FinanceLocation[] = [];

export const MONO_TOKENS = {
    KUZNETSOV: env.MONO_TOKEN_KUZNETSOV || "",
    POSREDNIKOVA: env.MONO_TOKEN_POSREDNIKOVA || "",
    KARPUK: env.MONO_TOKEN_KARPUK || "",
    GUPALOVA: env.MONO_TOKEN_GUPALOVA || ""
};

export const NOVA_POSHTA_API_KEY = env.NOVA_POSHTA_API_KEY || "";
export const NP_RECIPIENT_PHONE = env.NP_RECIPIENT_PHONE || "";

export const FOP_DISPLAY_NAMES: Record<string, string> = {
    "KUZNETSOV": "Счёт ФОП Кузнецов",
    "POSREDNIKOVA": "Счёт ФОП Посредникова",
    "GUPALOVA": "Счёт ФОП Гупалова",
    "KARPUK": "Счёт ФОП Карпук"
};

/**
 * ФОП бота → `canonicalCode` кошелька в вебаппе.
 *
 * Отдельно от FOP_DISPLAY_NAMES: там имя для человека и для листа, здесь адрес
 * для API. Совпадение по строке названия ломалось бы от лишнего пробела.
 */
export const FOP_WALLET_CODES: Record<string, string> = {
    KUZNETSOV: "fop-kuznetsov",
    POSREDNIKOVA: "fop-posrednikova",
    GUPALOVA: "fop-hupalova",
    KARPUK: "fop-karpuk",
};

export const MONO_FOP_IBANS: Record<string, string[]> = {
    KUZNETSOV: (env.IBAN_KUZNETSOV || "").split(',').map(s => s.trim()).filter(Boolean),
    KARPUK: (env.IBAN_KARPUK || "").split(',').map(s => s.trim()).filter(Boolean),
    GUPALOVA: (env.IBAN_GUPALOVA || "").split(',').map(s => s.trim()).filter(Boolean),
    POSREDNIKOVA: (env.IBAN_POSREDNIKOVA || "").split(',').map(s => s.trim()).filter(Boolean)
};

export const EXCLUDED_IBANS: string[] = [
    "UA143220010000026001300023231", // ФОП Кузнецов (requested for exclusion)
    ...(env.IBAN_EXCLUDED || "").split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
].map(s => s.toUpperCase());

export const DDS_BALANCE_CELLS: Record<string, string> = {
    KUZNETSOV: "'ДДС месяц'!C3",
    POSREDNIKOVA: "'ДДС месяц'!E3",
    KARPUK: "'ДДС месяц'!G1",
    GUPALOVA: "'ДДС месяц'!C2"
};

/**
 * Chat configuration for Broadcasts & Team Management
 */
export const TEAM_CHATS = {
    HUB: parseInt(env.TEAM_HUB_CHAT_ID),
    SUPPORT: parseInt(env.SUPPORT_CHAT_ID),
    CHANNEL: parseInt(env.TEAM_CHANNEL_ID),
    LOGISTICS: env.LOGISTICS_TOPIC_ID ? parseInt(env.LOGISTICS_TOPIC_ID) : undefined,
};

/** Map of Ukrainian city names (from sheet headers) → DB city values (Ukrainian) */
export const CITY_NAME_MAP: Record<string, string> = {
    'київ': 'Київ',
    'львів': 'Львів',
    'харків': 'Харків',
    'рівне': 'Рівне',
    'черкаси': 'Черкаси',
    'запоріжжя': 'Запоріжжя',
    'коломия': 'Коломия',
    'самбір': 'Самбір',
    'шептицький': 'Шептицький',
    'хмельницький': 'Хмельницький',
    'даринок': 'Київ',
    'khmelnytskyi': 'Хмельницький',
};

export const PING_CONFIG = {
    INITIAL_DELAY_MS: 20 * 60 * 60 * 1000, // 20 hours
    REPEAT_DELAY_MS: 6 * 60 * 60 * 1000,   // 6 hours
    CHECK_INTERVAL_MS: 60 * 1000,          // 1 minute
    /**
     * Тихие часы по Киеву: раньше `QUIET_UNTIL_HOUR` и с `QUIET_FROM_HOUR`
     * напоминания не уходят, а переносятся на ближайшее утро.
     *
     * Интервал в 4 часа ровно укладывается в сутки, поэтому сдвига не было:
     * человек получал пинг в 02:00 КАЖДУЮ ночь, пока не ответит. Половина
     * напоминаний приходилась на нерабочее время — а это ровно то, из-за чего
     * уведомления от бота отключают совсем, после чего напоминания перестают
     * работать и для всех остальных.
     *
     * 10:00 — не новое число: в это же время уходит сама рассылка 23-го
     * (`monthly-preferences-trigger.ts`), то есть кодовая база уже считает его
     * приличным часом для контакта.
     */
    QUIET_FROM_HOUR: 22,
    QUIET_UNTIL_HOUR: 10,
    TIME_ZONE: "Europe/Kyiv"
};
