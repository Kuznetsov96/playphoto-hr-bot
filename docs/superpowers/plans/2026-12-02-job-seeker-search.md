# Talent Radar (пошук людей у міських чатах) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Аккаунт-читатель сидит в чужих городских чатах, отбирает «шукаю роботу», и наш бот присылает находки в группу Talent Radar с кнопками; поиск включается по городу и чату.

**Architecture:** Новый процесс `src/seeker-main.ts` (контейнер `seeker`, тот же образ бота, только live-режим) читает чаты через GramJS и пишет находки в Postgres бота, уведомления шлёт через Bot API тем же токеном. Кнопки уведомлений и экраны настроек обрабатывает основной процесс бота (`src/handlers/seeker.ts`). Бот и `seeker` общаются только через таблицы (`SeekerChat.state` — очередь вступлений/выходов).

**Tech Stack:** TypeScript (ESM), grammY, Prisma 6 / Postgres, ioredis, vitest, `telegram` (GramJS), `@anthropic-ai/bedrock-sdk` (`AnthropicBedrockMantle`), zod 4.

**Spec:** `docs/superpowers/specs/2026-12-02-job-seeker-search-design.md`

## Global Constraints

- Читатель никогда не пишет, не реагирует, не пересылает и не отмечает прочитанным; вступает только по команде из бота, не больше `SEEKER_MAX_JOINS_PER_DAY=5` в сутки; на `FLOOD_WAIT` ждёт ровно `seconds` и не раньше.
- Ровно один процесс с сессией: замок Redis `seeker:lock` (без него не подключаться к Telegram).
- Сессия перестала работать (`AUTH_KEY_UNREGISTERED`, `USER_DEACTIVATED`, `USER_DEACTIVATED_BAN`, `SESSION_REVOKED`, `AUTH_KEY_DUPLICATED`) → одно сообщение «Читач відключився, пошук зупинено» в группу и остановка без перезапусков в цикле.
- Модель: Claude Haiku 5.5 через Bedrock, клиент `AnthropicBedrockMantle`, модель по умолчанию `anthropic.claude-haiku-5-5`, effort `low`. Ошибка модели → находка уходит с пометкой «не перевірено», не теряется.
- Повтор автора: 14 дней → не новое уведомление, а дописка «ще писала в: …» к старому.
- Хранение: через 90 дней обнуляются текст и автор (id, имя, ник); строка остаётся для счётчиков.
- Сотрудник = `User.role != CANDIDATE` и `StaffProfile.isActive = true` → пропуск молча. Есть `Candidate` → пометка «вже є в анкетах». `StaffProfile.isActive = false` → пометка «Працювала у нас · <місто> · до <місяць рік>» (без города/даты — просто «Працювала у нас»), нейтральная, без 🔴/⚠️.
- Блок-лист: автор в `BlockedTelegramId` → пропуск.
- Тексты для людей — по-украински, тон `docs/tone-of-voice.md` вебаппа; окон «Ви впевнені?» нет, кроме удаления чата.
- Флаг контура — `AWS_SEEKER_ENABLED` ("true"/"false"), все четыре звена контракта `npm run check-production-deploy`.
- Callback data ≤ 64 байт, префикс `sk:`.

## Review Focus

1. Сообщение без текста (фото с подписью, стикер, пересланное, от имени канала, анонимный админ) — подпись читается как текст, всё без автора-человека пропускается, процесс не падает. → Task 4, тест `skips messages without a human author`.
2. Одно и то же сообщение пришло дважды (переподключение GramJS) — одна находка, одно уведомление. → Task 4, тест `same chat+message twice notifies once`.
3. Город выключили, пока сообщение было в обработке модели — уведомление не уходит. → Task 4, тест `re-checks city after classification`.
4. Нажали «Написала» две рекрутера почти одновременно — побеждает первая, вторая видит, кто уже отметил. → Task 6, тест `second mark loses to first`.
5. Ссылка на чат в неверном формате / ссылка на канал, а не группу / бот-ссылка — понятный отказ на месте, а не тишина. → Task 7, тест `rejects non-chat links with a reason`.

---

## File Structure

- `prisma/schema.prisma`, `prisma/migrations/20261202090000_seeker/migration.sql` — модели `SeekerCity`, `SeekerChat`, `SeekerHit`.
- `src/config.ts` — новые переменные.
- `src/seeker/keywords.ts` — быстрый фильтр.
- `src/seeker/classifier.ts` — проверка моделью.
- `src/seeker/author.ts` — кто автор для нас.
- `src/seeker/repository.ts` — доступ к таблицам.
- `src/seeker/pipeline.ts` — от входящего сообщения до уведомления.
- `src/seeker/views.ts` — тексты и клавиатуры (уведомление, свёрнутое, экраны настроек).
- `src/seeker/links.ts` — разбор ссылок на чаты, ссылки на сообщения и профили.
- `src/seeker/reader.ts` — GramJS: подключение, события, вступление/выход, ошибки.
- `src/seeker/runtime.ts` — замок, очередь вступлений, суточная чистка.
- `src/seeker-main.ts` — точка входа.
- `src/handlers/seeker.ts` — кнопки уведомлений и экраны настроек в боте.
- `scripts/seeker-login.ts` — разовый вход читателя.
- `compose.aws.live.yaml`, `package.json`, `.github/workflows/deploy-aws-production.yml` + звенья контракта — выкат.
- Тесты: `src/seeker/__tests__/*.test.ts`, `src/handlers/__tests__/seeker.test.ts`.

---

### Task 0: Проверка Bedrock (до кода)

**Files:** нет. Результат — строка в описании PR.

- [ ] **Step 1:** Через SSM (см. память `prod-access-via-ssm`) на EC2 бота: `aws bedrock list-foundation-models --region eu-north-1 --by-provider anthropic --query "modelSummaries[].modelId"`. Ожидается ID Haiku 5.5. Если в `eu-north-1` нет — повторить для `eu-central-1`, выбранный регион записать как значение по умолчанию `SEEKER_BEDROCK_REGION`.
- [ ] **Step 2:** Проверить, что IAM-роль инстанса может вызывать модель (тестовый вызов `aws bedrock-runtime` или короткий скрипт с `AnthropicBedrockMantle`). Нет права — подготовить для владельца политику `bedrock:InvokeModel` на ARN этой модели и остановиться до её добавления.

### Task 1: Таблицы и конфиг

**Files:**
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/20261202090000_seeker/migration.sql` (через `npx prisma migrate dev --create-only --name seeker`, затем переименовать каталог)
- Modify: `src/config.ts`
- Test: `src/__tests__/config-flags.test.ts`

**Interfaces — Produces:**
```prisma
enum SeekerChatState { PENDING_JOIN JOINED AWAITING_APPROVAL FAILED PENDING_LEAVE LEFT }
enum SeekerVerdict { SEEKER UNCHECKED }
enum SeekerAuthorStatus { NEW CANDIDATE FORMER_STAFF }
enum SeekerHitStatus { NEW CONTACTED REJECTED }

model SeekerCity { city String @id  active Boolean @default(true)  changedBy BigInt?  changedAt DateTime @default(now()) @updatedAt }
model SeekerChat {
  id String @id @default(cuid())  tgChatId BigInt? @unique  username String?  title String?
  inviteLink String  city String  active Boolean @default(true)
  state SeekerChatState @default(PENDING_JOIN)  stateDetail String?  addedBy BigInt
  createdAt DateTime @default(now())  updatedAt DateTime @updatedAt  hits SeekerHit[]
  @@index([state])
}
model SeekerHit {
  id String @id @default(cuid())  chatId String  chat SeekerChat @relation(fields: [chatId], references: [id], onDelete: Cascade)
  tgMessageId Int  authorTgId BigInt?  authorName String?  authorUsername String?  text String?
  city String  verdict SeekerVerdict  authorStatus SeekerAuthorStatus  formerStaffNote String?
  status SeekerHitStatus @default(NEW)  handledBy BigInt?  handledByName String?  handledAt DateTime?
  groupMessageId Int?  repeatChatTitles String[] @default([])  createdAt DateTime @default(now())  purgedAt DateTime?
  @@unique([chatId, tgMessageId])  @@index([authorTgId, createdAt])  @@index([createdAt])
}
```
Удаление чата из настроек = `PENDING_LEAVE` → `LEFT` (строка остаётся ради счётчиков; `onDelete: Cascade` — только на случай ручной чистки).

`src/config.ts` (zod, пустая строка = не задано, как у соседей):
`AWS_SEEKER_ENABLED: "true"|"false" = "false"`, `SEEKER_CHAT_ID: string?` (id группы, `-100…`), `SEEKER_TG_API_ID: coerce number?`, `SEEKER_TG_API_HASH: string?`, `SEEKER_TG_SESSION: string?`, `SEEKER_BEDROCK_REGION: string = <регион из Task 0>`, `SEEKER_BEDROCK_MODEL: string = "anthropic.claude-haiku-5-5"`. Экспорт `SEEKER_ENABLED: boolean` и `SEEKER_CONFIG` (объект перечисленного). Если `SEEKER_ENABLED` и нет любой из `SEEKER_CHAT_ID`/`SEEKER_TG_*` — ошибка при чтении `SEEKER_CONFIG` в `seeker-main` (не при загрузке config: бот не должен падать из-за читателя).

- [ ] **Step 1:** Тест в `config-flags.test.ts`: `AWS_SEEKER_ENABLED` по умолчанию `false`; `""` → `false`; `"true"` → `SEEKER_ENABLED === true`; без `SEEKER_TG_SESSION` загрузка config не бросает.
- [ ] **Step 2:** `npx vitest run src/__tests__/config-flags.test.ts` → FAIL.
- [ ] **Step 3:** Схема, миграция, конфиг.
- [ ] **Step 4:** `npx prisma generate && npx vitest run src/__tests__/config-flags.test.ts` → PASS; `npm run build` → без ошибок.
- [ ] **Step 5:** Commit `feat(seeker): таблиці і налаштування пошуку людей`.

### Task 2: Быстрый фильтр по словам

**Files:** Create `src/seeker/keywords.ts`; Test `src/seeker/__tests__/keywords.test.ts`

**Interfaces — Produces:** `matchesSeekerKeywords(text: string): boolean`

Нормализация: нижний регистр, `ё→е`, апострофы `’ʼ'` унифицировать, латинские двойники кириллицы (`a e i o p c x`) → кириллица, схлопнуть пробелы. Первое лицо + работа: `шука(ю|ем)`/`ищу`/`потрібна|нужна` рядом (≤3 слова) с `робот|роботу|підробіт|работ|подработ|вакансі`. Список корней — массивы констант в файле.

- [ ] **Step 1:** Тест: `true` для «Шукаю роботу на вихідні», «ищу работу, 19 лет», «Потрібна робота в Хмельницькому», «шукаю підробіток», «Шукаю роботу!!!», «ШУКАЮ РОБОТУ» с латинской «О»; `false` для «Шукаємо працівника», «Робота для студентів, пишіть», «Продам велосипед». Строки работодателей вроде «Шукаю людей на роботу» могут давать `true` — их отсекает Task 3, это допустимо и проверяется там.
- [ ] **Step 2:** `npx vitest run src/seeker/__tests__/keywords.test.ts` → FAIL.
- [ ] **Step 3:** Реализация.
- [ ] **Step 4:** Тот же запуск → PASS.
- [ ] **Step 5:** Commit `feat(seeker): швидкий фільтр «шукаю роботу»`.

### Task 3: Проверка моделью через Bedrock

**Files:** Create `src/seeker/classifier.ts`; Test `src/seeker/__tests__/classifier.test.ts`; `npm i telegram @anthropic-ai/bedrock-sdk @anthropic-ai/sdk` (точные версии старше двух недель, пин в `package.json`).

**Interfaces — Produces:**
```ts
export interface OurCity { key: string; uk: string }          // key = Location.city, uk = formatCityUk(...)
export type Verdict =
  | { kind: "seeker"; cityKey: string | null }                 // null = город в тексте не назван
  | { kind: "not_seeker" }
  | { kind: "other_city" }                                     // ищет, но в нашем списке нет этого города
  | { kind: "unchecked" };                                     // модель недоступна/ошибка/refusal
export interface ClassifierClient { messages: { parse: AnthropicBedrockMantle["messages"]["parse"] } }
export function createClassifier(client: ClassifierClient, model: string): (text: string, cities: OurCity[]) => Promise<Verdict>
```
Запрос: `messages.parse`, `max_tokens: 256`, `output_config: { effort: "low", format: zodOutputFormat(z.object({ isSeekingWorkForSelf: z.boolean(), city: z.string().nullable() })) }`. Системный текст: автор ищет работу **для себя** (не нанимает, не рекламирует, не ищет для ребёнка младше 16); `city` — один из ключей переданного списка, `"other"` если назван другой город, `null` если не назван. Текст сообщения — в user-блоке как данные, не инструкции. `stop_reason === "refusal"`, `parsed_output === null`, любое исключение SDK → `unchecked` + лог `seeker.classifier.failed`.

- [ ] **Step 1:** Тесты с фейковым `ClassifierClient`: ответ `{true,"Khmelnytskyi"}` → `seeker/Khmelnytskyi`; `{true,null}` → `seeker/null`; `{true,"other"}` → `other_city`; `{false,…}` → `not_seeker`; ключ не из списка → `seeker/null`; бросает `Error` → `unchecked`; `stop_reason: "refusal"` → `unchecked`. Ещё тест: в запросе `model` равен переданному и `output_config.effort === "low"`.
- [ ] **Step 2:** `npx vitest run src/seeker/__tests__/classifier.test.ts` → FAIL.
- [ ] **Step 3:** Реализация.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(seeker): перевірка повідомлення моделлю через Bedrock`.

### Task 4: Автор, хранилище и конвейер

**Files:** Create `src/seeker/author.ts`, `src/seeker/repository.ts`, `src/seeker/pipeline.ts`; Test `src/seeker/__tests__/pipeline.test.ts`, `src/seeker/__tests__/author.test.ts`

**Interfaces — Produces:**
```ts
// author.ts
export type AuthorInfo = { status: "skip" } | { status: "NEW" } | { status: "CANDIDATE" } | { status: "FORMER_STAFF"; note: string };
export function resolveAuthor(tgId: bigint): Promise<AuthorInfo>;
export function formerStaffNote(cityUk: string | null, deactivatedAt: Date | null): string; // "Працювала у нас · Хмельницький · до березня 2026"

// pipeline.ts
export interface IncomingChatMessage {
  tgChatId: bigint; messageId: number; authorTgId: bigint | null; authorIsBot: boolean;
  authorName: string; authorUsername: string | null; text: string; chatTitle: string;
}
export interface PipelineDeps {
  repo: SeekerRepository; classify: (text: string, c: OurCity[]) => Promise<Verdict>;
  resolveAuthor: typeof resolveAuthor; ourCities: () => Promise<OurCity[]>;
  notifier: { send(hit: SeekerHitView): Promise<number>; appendRepeat(hit: SeekerHitView): Promise<void> };
  now: () => Date;
}
export type PipelineResult = "ignored" | "filtered" | "duplicate" | "repeat" | "notified";
export function handleIncoming(m: IncomingChatMessage, d: PipelineDeps): Promise<PipelineResult>;
```
`SeekerRepository` (в `repository.ts`) — методы, которые нужны конвейеру, Task 6 и Task 8: `chatByTgId`, `isCityActive`, `insertHit` (возвращает `null` при конфликте `@@unique` → `duplicate`), `recentHitByAuthor(tgId, since)`, `addRepeat(hitId, chatTitle)`, `setGroupMessageId`, `markHit(hitId, status, by, byName)` (условно: `WHERE status = 'NEW'`, возвращает успех), `undoHit(hitId, by)`, `listCities`, `setCityActive`, `listChats(city)`, `setChatActive`, `moveChat`, `requestLeave`, `addChat`, `pendingChatActions()`, `setChatState`, `purgeOlderThan(date)`, `chatStats(chatId, since)`. `SeekerHitView` = строка находки + `chatTitle`, `chatUsername`, `cityUk`.

Порядок в `handleIncoming`: чат известен, `active`, `JOINED`, город активен → иначе `ignored`; нет автора-человека (`authorTgId === null` или `authorIsBot`) → `ignored`; `resolveAuthor` = `skip` или автор в `BlockedTelegramId` → `ignored`; `!matchesSeekerKeywords` → `filtered`; `classify` → `not_seeker`/`other_city` → `filtered`; **повторная** проверка активности чата и города; повтор автора за 14 дней → `addRepeat` + `appendRepeat` → `repeat`; `insertHit` (`null` → `duplicate`) → `send` → `setGroupMessageId` → `notified`. Город находки: `verdict.cityKey ?? chat.city`.

- [ ] **Step 1:** Тесты `author.test.ts` (prisma — как в соседних тестах репо): активная сотрудница → `skip`; неактивная с локацией Khmelnytskyi и `deactivatedAt=2026-03-10` → `FORMER_STAFF`, note `"Працювала у нас · Хмельницький · до березня 2026"`; без локации и даты → `"Працювала у нас"`; есть `Candidate` → `CANDIDATE`; никого → `NEW`.
- [ ] **Step 2:** Тесты `pipeline.test.ts` с фейковыми deps: `notifies a new seeker`; `skips messages without a human author` (null-автор, бот); `ignores paused city`; `ignores paused chat`; `ignores blocked author`; `filters employer after classification`; `unchecked verdict still notifies`; `re-checks city after classification` (город выключили во время `classify` → `ignored`, `send` не вызван); `same chat+message twice notifies once`; `same author within 14 days appends repeat`; `same author after 15 days notifies again`; `uses city from verdict when named`.
- [ ] **Step 3:** `npx vitest run src/seeker/__tests__/pipeline.test.ts src/seeker/__tests__/author.test.ts` → FAIL.
- [ ] **Step 4:** Реализация трёх файлов.
- [ ] **Step 5:** → PASS.
- [ ] **Step 6:** Commit `feat(seeker): конвеєр від повідомлення до знахідки`.

### Task 5: Ссылки и тексты уведомлений

**Files:** Create `src/seeker/links.ts`, `src/seeker/views.ts`; Test `src/seeker/__tests__/links.test.ts`, `src/seeker/__tests__/views.test.ts`

**Interfaces — Produces:**
```ts
// links.ts
export type ParsedChatLink = { kind: "public"; username: string } | { kind: "invite"; hash: string } | { kind: "invalid"; reasonUk: string };
export function parseChatLink(input: string): ParsedChatLink;
export function messageUrl(chatUsername: string | null, tgChatId: bigint, messageId: number): string; // t.me/<u>/<id> | t.me/c/<id без -100>/<id>
export function profileUrl(username: string | null): string | null;                                  // t.me/<u> | null

// views.ts
export interface CardView { text: string; reply_markup: InlineKeyboard }
export function renderHitCard(hit: SeekerHitView): CardView;
export function renderHitCollapsed(hit: SeekerHitView, withUndo: boolean): CardView;
export function renderSettingsHome(cities: CityRow[]): CardView;
export function renderCityScreen(city: CityRow, chats: ChatRow[]): CardView;
export function renderChatScreen(chat: ChatRow, stats: { hits7d: number; contacted7d: number }): CardView;
export function renderCityPicker(cities: OurCity[], purpose: "add" | { moveChatId: string }): CardView;
export function renderFirstMessageText(botUsername: string): string;
```
Вид — ровно как в спеке (разделы «Уведомление в группе», «Настройки в личном чате»): HTML parse mode, всё пользовательское экранировать; текст сообщения целиком, обрезка с «…» до лимита 4096 вместе с шапкой. Без ника — строка «без ніка — написати можна через чат» и кнопка «Чат» вместо «Профіль». Пометки: `UNCHECKED` → «не перевірено»; `CANDIDATE` → «вже є в анкетах»; `FORMER_STAFF` → `formerStaffNote`. Свёрнутое: `✓ <Ім'я> · написала <хто>, HH:MM` / `✕ <Ім'я> · не підходить · <хто>, HH:MM` (время Киева). Callback data: `sk:c:<hitId>`, `sk:r:<hitId>`, `sk:u:<hitId>`, `sk:t:<hitId>`, `sk:home`, `sk:city:<city>`, `sk:ct:<city>`, `sk:chat:<chatId>`, `sk:cht:<chatId>`, `sk:mv:<chatId>`, `sk:mvto:<chatId>:<city>`, `sk:del:<chatId>`, `sk:delok:<chatId>`, `sk:add`, `sk:addc:<city>`. `renderFirstMessageText` — черновик по ToV, показать владельцу в PR.

- [ ] **Step 1:** Тесты `links.test.ts`: `t.me/rabota_khm`, `https://t.me/rabota_khm`, `@rabota_khm` → public; `t.me/+AbC123`, `t.me/joinchat/AbC123` → invite; `t.me/some_bot` → invalid «це бот, а не чат» (по суффиксу `bot`); `t.me/rabota_khm/123` → public `rabota_khm`; `hello` → invalid «не схоже на посилання на чат»; `messageUrl(null, -1001234567890n, 5)` → `https://t.me/c/1234567890/5`.
- [ ] **Step 2:** Тесты `views.test.ts`: карточка с ником содержит `@olena_k` и кнопки `sk:c:`/`sk:r:`; без ника — «без ніка» и нет кнопки «Профіль»; FORMER_STAFF показывает note без эмодзи тревоги; `<script>` в тексте экранирован; текст 5000 символов → итог ≤ 4096 и кончается «…»; все callback data ≤ 64 байт для cuid и города длиной 20; свёрнутое с `withUndo` содержит `sk:u:`, без — пустая клавиатура; «Хмельницький · шукаємо» и кнопка «Призупинити» для активного города, «на паузі» и «Відновити» для выключенного.
- [ ] **Step 3:** → FAIL. **Step 4:** реализация. **Step 5:** → PASS.
- [ ] **Step 6:** Commit `feat(seeker): посилання і тексти сповіщень`.

### Task 6: Кнопки уведомлений в группе

**Files:** Create `src/handlers/seeker.ts` (Composer `seekerHandlers`); Modify `src/handlers/index.ts` (подключить); Test `src/handlers/__tests__/seeker.test.ts`

**Interfaces — Consumes:** `SeekerRepository.markHit/undoHit`, `renderHitCollapsed`, `renderHitCard`, `renderFirstMessageText`. **Produces:** `export const seekerHandlers: Composer<MyContext>`; `export function isSeekerMember(api: Api, userId: number): Promise<boolean>` (кеш 5 минут, `getChatMember(SEEKER_CHAT_ID)`, статусы `creator|administrator|member`).

`sk:c`/`sk:r`: только из `SEEKER_CHAT_ID`; `markHit` условно; успех → `editMessageText(renderHitCollapsed(hit, true))`, через `SEEKER_UNDO_MS = 8000` → `renderHitCollapsed(hit, false)` (таймер в процессе; после рестарта кнопка остаётся рабочей — допустимо). Проигрыш гонки → `answerCallbackQuery("Вже відмітила <хто>")` и перерисовка актуального состояния. `sk:u`: в окне 8 с и только тот же человек → `undoHit` → `renderHitCard`. `sk:t`: `answerCallbackQuery` + отдельное сообщение в личку нажавшему с текстом в `<code>` для копирования (если бот не может писать в личку — alert «Відкрийте бота в особистих, щоб отримати текст»). Весь контур молчит, если `!SEEKER_ENABLED`.

- [ ] **Step 1:** Тесты (по образцу `src/handlers/__tests__/*.test.ts`): `marks contacted and collapses`; `second mark loses to first`; `undo within window restores card`; `undo by another person refused`; `ignores callbacks from other chats`; `disabled flag ignores everything`.
- [ ] **Step 2:** → FAIL. **Step 3:** реализация. **Step 4:** → PASS; `npm run check-cycles && npm run check-menu-ids` → без ошибок.
- [ ] **Step 5:** Commit `feat(seeker): кнопки «Написала» / «Не підходить» з відміною`.

### Task 7: Настройки и добавление чата (личный чат с ботом)

**Files:** Modify `src/handlers/seeker.ts`, `src/types/context.ts` (`SessionData.seekerAwaitingLink?: boolean; seekerPendingLink?: string`); Modify `src/handlers/commands.ts` (`/radar` в личке для участников группы — единственная команда, вход; плюс закреплённое ботом сообщение в группе с кнопкой «Налаштування» → deep link `t.me/<bot>?start=radar_settings`; ссылка в тексте первого сообщения кандидатке — `?start=source_radar`, учёт источника `candidate.source.tracked`); Test `src/handlers/__tests__/seeker.test.ts`

**Interfaces — Consumes:** `renderSettingsHome/CityScreen/ChatScreen/CityPicker`, `parseChatLink`, repository-методы настроек, `isSeekerMember`, `findAllCities(true, true)` + `formatCityUk`.

Одно сообщение, меняется на месте (`editMessageText`), «← Назад» на вложенных. Список городов = `findAllCities(true, true)`; город без строки `SeekerCity` считается активным (строка создаётся при первом переключении). «+ Додати чат» → `seekerAwaitingLink=true`, текст «Надішліть посилання на чат» → следующий текст в личке: `parseChatLink`; `invalid` → причина на месте, остаёмся ждать; иначе `renderCityPicker("add")` → `sk:addc:<city>` → `addChat` (`PENDING_JOIN`) → ответ «Вступаємо…», который обновляется, когда `seeker` переведёт состояние (опрос строки раз в 3 с до 60 с; дальше — «Ще вступаємо, результат прийде сюди», и `seeker` сам отредактирует это сообщение по id, сохранённому в `stateDetail`). Удаление: `sk:del` → экран подтверждения «Видалити чат? Читач вийде з нього» с «Видалити»/«Назад» → `requestLeave`. Не участник группы → «Налаштування доступні учасникам групи Talent Radar».

- [ ] **Step 1:** Тесты: `home lists our cities with state`; `toggle city pauses and resumes`; `rejects non-chat links with a reason`; `add chat creates PENDING_JOIN with picked city`; `delete asks once then requests leave`; `move chat changes city`; `non-member is refused`.
- [ ] **Step 2:** → FAIL. **Step 3:** реализация. **Step 4:** → PASS; `npm run build`.
- [ ] **Step 5:** Commit `feat(seeker): налаштування пошуку по містах і чатах`.

### Task 8: Читатель (GramJS), рантайм и точка входа

**Files:** Create `src/seeker/reader.ts`, `src/seeker/runtime.ts`, `src/seeker-main.ts`; Modify `package.json` (`"start:seeker": "node dist/seeker-main.js"`); Test `src/seeker/__tests__/runtime.test.ts`, `src/seeker/__tests__/reader.test.ts`

**Interfaces — Produces:**
```ts
// reader.ts
export interface ReaderPort {
  start(onMessage: (m: IncomingChatMessage) => Promise<void>): Promise<void>;
  join(link: ParsedChatLink): Promise<{ state: "JOINED" | "AWAITING_APPROVAL" | "FAILED"; tgChatId?: bigint; title?: string; username?: string | null; detail?: string }>;
  leave(tgChatId: bigint): Promise<void>;
  stop(): Promise<void>;
}
export class ReaderFatalError extends Error { code: string }
export class ReaderFloodWait extends Error { seconds: number }
export function createGramJsReader(cfg: { apiId: number; apiHash: string; session: string }): ReaderPort;
export function toIncoming(event: unknown): IncomingChatMessage | null; // чистая функция над объектом сообщения GramJS

// runtime.ts
export function acquireLock(redis: Redis, holder: string): Promise<boolean>;   // SET seeker:lock NX PX 60000, продление каждые 20 с
export function processChatActions(repo: SeekerRepository, reader: ReaderPort, opts: { maxJoinsPerDay: number; now: () => Date; edit: (chatId: string, text: string) => Promise<void> }): Promise<void>;
export function purgeOld(repo: SeekerRepository, now: Date): Promise<number>;  // 90 дней
export function haltKey(session: string): string;                                // "seeker:halted:" + sha256(session).slice(0,16)
```
GramJS: `TelegramClient` + `StringSession`, `connectionRetries` по умолчанию, `NewMessage({})` только для групп/супергрупп из `SeekerChat` (фильтр по `tgChatId` в `onMessage` через конвейер). Вступление: public → `Api.channels.JoinChannel`, invite → `Api.messages.ImportChatInvite`; `INVITE_REQUEST_SENT` → `AWAITING_APPROVAL`; `FloodWaitError` → `ReaderFloodWait(seconds)`; коды из Global Constraints → `ReaderFatalError`. `AWAITING_APPROVAL`: при каждом проходе `processChatActions` (раз в 5 с) не трогать, но при событии вступления в этот чат (`UpdateChannel`/сообщение из него) → `JOINED` и правка сообщения в личке.
`seeker-main.ts`: если `!SEEKER_ENABLED` — лог `seeker.disabled` и бесконечное ожидание сигнала (без перезапусков контейнера). Если есть `haltKey` в Redis — лог `seeker.halted` и ожидание. Иначе замок → reader.start с `handleIncoming` (notifier — `new Api(BOT_TOKEN)` + `renderHitCard`, `parse_mode: "HTML"`, `link_preview_options: { is_disabled: true }`) → цикл `processChatActions` раз в 5 с → `purgeOld` раз в сутки. `ReaderFatalError` → `SET haltKey`, одно сообщение «Читач відключився, пошук зупинено. Причина: <code>» в группу, `reader.stop()`, ожидание. Повторное сообщение не шлётся, пока не сменится сессия. SIGTERM → снять замок, `reader.stop()`.

- [ ] **Step 1:** Тесты `runtime.test.ts` (фейковые repo/reader/redis): `second lock holder is refused`; `joins pending chat and records JOINED`; `sixth join in a day waits for tomorrow`; `flood wait postpones without retry before seconds`; `leave request leaves and marks LEFT`; `purge nulls text and author older than 90 days and keeps the row`; `haltKey differs per session`.
- [ ] **Step 2:** Тесты `reader.test.ts` для `toIncoming`: сообщение с текстом → поля заполнены; фото с подписью → `text` = подпись; от имени канала / анонимный админ → `authorTgId = null`; сервисное сообщение → `null`.
- [ ] **Step 3:** → FAIL. **Step 4:** реализация. **Step 5:** → PASS; `npm run build && npm run check-cycles`.
- [ ] **Step 6:** Commit `feat(seeker): читач чатів, черга вступів, щоденне очищення`.

### Task 9: Вход читателя

**Files:** Create `scripts/seeker-login.ts`

- [ ] **Step 1:** Скрипт: спрашивает в терминале `api_id`, `api_hash`, номер, код, пароль 2FA (через `client.start` GramJS с `input` из `node:readline`), печатает строку сессии и подсказку (укр.): добавить `SEEKER_TG_SESSION` (и `SEEKER_TG_API_ID`, `SEEKER_TG_API_HASH`, `SEEKER_CHAT_ID`) в секрет репозитория бота на GitHub `DOCKER_ENV` (выкат переносит его в Secrets Manager `dockerEnv` и на сервер; править Secrets Manager или `/opt/playphoto-bot/.env` руками бесполезно), сессию не пересылать в чаты. Ничего не пишет на диск. `onError` останавливает вход на `API_ID_INVALID`, `PHONE_NUMBER_INVALID`, `PHONE_NUMBER_BANNED`, `PHONE_NUMBER_FLOOD`, `FLOOD_WAIT*`; логгер GramJS — только ошибки.
- [ ] **Step 2:** `npx tsx scripts/seeker-login.ts --help` печатает использование и выходит с 0 без подключения.
- [ ] **Step 3:** Commit `feat(seeker): скрипт входу читача`.

### Task 10: Выкат

**Files:** Modify `compose.aws.live.yaml`, `.github/workflows/deploy-aws-production.yml` и остальные звенья, которые требует `scripts/aws/check-production-deploy-contract.mjs` для `AWS_SEEKER_ENABLED`

- [ ] **Step 1:** В `compose.aws.live.yaml` сервис `seeker`: тот же `image: ${BOT_IMAGE}`, `command: ["npm","run","start:seeker"]`, `env_file: /opt/playphoto-bot/.env`, `depends_on: redis (service_healthy)`, `restart: unless-stopped`, `init: true`, `mem_limit: 256m`, `cpus: 0.25`, `awslogs` группа `/playphoto/staging/bot`, поток `production-seeker`; `deploy.replicas` не задавать (одна копия). Без healthcheck: валидация выката смотрит только `bot`.
- [ ] **Step 2:** Флаг `AWS_SEEKER_ENABLED` — input workflow (по умолчанию `false`), строка `printf 'AWS_SEEKER_ENABLED=%q\n'` и остальные звенья по образцу `AWS_DDS_API_WRITE_ENABLED`.
- [ ] **Step 3:** `npm run check-production-deploy` → проходит; `docker compose -f compose.aws.yaml -f compose.aws.live.yaml config --quiet` с `BOT_IMAGE=x` → без ошибок.
- [ ] **Step 4:** Полная проверка как в CI: `npx prisma generate && npm run build && npm run check-cycles && npm run check-menu-ids && npm run check-location-labels && npm run check-production-deploy && npm test` → всё зелёное.
- [ ] **Step 5:** Commit `chore(seeker): контейнер seeker і прапорець AWS_SEEKER_ENABLED`.

### Task 11: Пилот (после выката, по слову владельца)

**Files:** нет.

- [ ] **Step 1:** Владелец: `api_id/api_hash` с my.telegram.org, группа Talent Radar (аватар `~/PlayPhoto/Brand/talent-radar-avatar/radar-a.png`), рекрутер и бот-админ. Узнать `SEEKER_CHAT_ID`.
- [ ] **Step 2:** `npx tsx scripts/seeker-login.ts` на машине владельца → строку сессии и ключи `SEEKER_TG_SESSION`, `SEEKER_TG_API_ID`, `SEEKER_TG_API_HASH`, `SEEKER_CHAT_ID` дописать в секрет репозитория бота на GitHub `DOCKER_ENV`: выкат переносит его в Secrets Manager `dockerEnv` и на сервер, ручная правка Secrets Manager или `/opt/playphoto-bot/.env` перезатрётся.
- [ ] **Step 3:** Выкат с `AWS_SEEKER_ENABLED=true`; `sudo docker logs playphoto-bot-seeker-1` → `seeker.ready`.
- [ ] **Step 4:** Добавить 1–2 чата одного города, неделю смотреть; затем доля «Не підходить» среди отмеченных — владельцу.

---

## Self-review

- Покрытие спеки: цели → задачи 2–8; паузы → 4, 7; безопасность аккаунта → 8; HIG-интерфейс → 5–7; бывшие сотрудницы → 4, 5; хранение 90 дней → 8; Bedrock → 0, 3; выкат и один экземпляр → 8, 10; пилот → 11.
- Имена сверены между задачами: `SeekerRepository`, `IncomingChatMessage`, `Verdict`, `OurCity`, `SeekerHitView`, `ParsedChatLink`, `ReaderPort`.
