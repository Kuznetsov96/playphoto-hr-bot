# Support AI: випуск (Copilot, потім Autopilot)

PR не відкривається. Ця інструкція лежить у гілці `feat/support-ai-assistant`.

## 1. IAM (робить власник, ДО ввімкнення прапора)

Роль інстанса: `playphoto-staging-ec2` (`aws_iam_role.app`, `infra/modules/compute/main.tf` у вебаппі).
Право `bedrock:InvokeModel` для Haiku 4.5 (Talent Radar, `SEEKER_BEDROCK_MODEL=eu.anthropic.claude-haiku-4-5-20251001-v1:0`,
регіон `eu-north-1`) у Terraform вебаппу НЕ описане (у `infra/` немає жодного `bedrock`), тож існуюче
твердження треба знайти в консолі IAM (роль -> Permissions) і розширити його. Якщо знайдене
твердження є, додайте до його `Resource` два рядки нижче; якщо права виявилось в managed-політиці з
`Resource: "*"`, нічого міняти не треба. Інакше додайте нове inline-твердження:

```json
{
  "Effect": "Allow",
  "Action": ["bedrock:InvokeModel"],
  "Resource": [
    "arn:aws:bedrock:eu-north-1:<ACCOUNT_ID>:inference-profile/eu.anthropic.claude-sonnet-4-6",
    "arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-4-6*"
  ]
}
```

Diff до існуючого твердження для Haiku (приклад форми, ARN Haiku залишити як є):

```diff
   "Resource": [
     "arn:aws:bedrock:eu-north-1:<ACCOUNT_ID>:inference-profile/eu.anthropic.claude-haiku-4-5-20251001-v1:0",
-    "arn:aws:bedrock:*::foundation-model/anthropic.claude-haiku-4-5-20251001-v1:0"
+    "arn:aws:bedrock:*::foundation-model/anthropic.claude-haiku-4-5-20251001-v1:0",
+    "arn:aws:bedrock:eu-north-1:<ACCOUNT_ID>:inference-profile/eu.anthropic.claude-sonnet-4-6",
+    "arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-4-6*"
   ]
```

Перевірити в консолі Bedrock (не підтверджено з коду): які регіони входять у EU-профіль
`eu.anthropic.claude-sonnet-4-6` (foundation-model ARN з `*` у регіоні покриває всі; якщо хочете
звузити, перелічіть регіони профілю), і що модель увімкнена (model access) в акаунті.
Модель: `SUPPORT_AI_MODEL` (типово `eu.anthropic.claude-sonnet-4-6`), регіон `SUPPORT_AI_BEDROCK_REGION` (типово `eu-north-1`).

Перевірка після додавання: короткий виклик з інстанса (SSM, AWS CLI v2) на цей ID. Тіло повне:
без `anthropic_version` Bedrock відхиляє запит до моделей Anthropic.

```bash
aws bedrock-runtime invoke-model \
  --region eu-north-1 \
  --model-id eu.anthropic.claude-sonnet-4-6 \
  --content-type application/json \
  --accept application/json \
  --cli-binary-format raw-in-base64-out \
  --body '{"anthropic_version":"bedrock-2023-05-31","max_tokens":16,"messages":[{"role":"user","content":[{"type":"text","text":"ping"}]}]}' \
  /tmp/bedrock-ping.json && cat /tmp/bedrock-ping.json; rm -f /tmp/bedrock-ping.json
```

Очікувано: JSON з `"type":"message"` і `content`. `AccessDeniedException` — право ще не те; `ValidationException` про модель — модель не ввімкнена в акаунті.

## 2. Порядок випуску (обов'язковий)

1. Вебапп, гілка `feat/bot-support-live-state` (голова `d01a3b8c4`): ендпоінт живого стану + аудит невдалого входу пристрою.
2. Бот (цей PR-less гілка) через deploy-форму з `support_ai_enabled` ЗНЯТОЮ галочкою. Інші прапори за звичайним контрактом.

   **Кожен викат бота, поки вичитка знань (крок 3) не пройдена, — з ЗНЯТОЮ галочкою `support_ai_enabled`.**
   У формі вона типово поставлена (`default: true`), тож знімати її треба руками щоразу, зокрема на викатах
   інших змін бота. Забута галочка = помічник увімкнеться на непрочитаних знаннях.
3. Вичитка знань менеджеркою підтримки і власником: `knowledge/support/{guide,rules,processes,systems,examples}.md`.
   Папка перегляду `~/PlayPhoto/support-ai-review/`: `processes-evidence.md` (звідки взято процеси) і `unconfirmed.md` (що НЕ підтверджено і залишено поза промптом).
4. Увімкнути Copilot: передеплой з поставленою галочкою `support_ai_enabled`.
5. Спершу лише Copilot: типово днів автопілота немає (екран «Support AI» показує `Autopilot days: none — Copilot every day`).
   Через 2-3 тижні щотижневих звітів (розділ 4) власник у «Support AI» в адмін-панелі (ролі SUPER_ADMIN, CO_FOUNDER, SUPPORT)
   відмічає дні Autopilot: пт (Fri, 5) і сб (Sat, 6).

## 3. Міграції (лише додавання)

- `20261216120000_support_ai`
- `20261216130000_support_ai_cache_write`
- `20261217120000_support_ai_flags` (колонка `flags`: причини жорстких правил без тексту)

Застосовуються звичайним `prisma migrate deploy` при викаті.

## 4. Щотижневий звіт у проді

З `apps/api` вебаппу (скрипт бота доставляється в контейнер раннером; розширення `.mjs` береться з файлу;
імпортує `dist/` відносно себе, тому лягає в `/app/dist`):

```bash
cd "$HOME/PlayPhoto/Webapp PlayPhoto/apps/api"
(
  # Раннер зберігає повний вивід у файл; тексту повідомлень у звіті немає, файл однаково видаляється на виході.
  export OUT_FILE="$(mktemp -t support-ai-weekly-report)"
  trap 'rm -f "$OUT_FILE"' EXIT
  CONTAINER=playphoto-bot-bot-1 ./scripts/run-delivery-expense-audit.sh \
    "$HOME/PlayPhoto/wt/bot-support-ai/scripts/support-ai-weekly-report.mjs" --days 7 >/dev/null
  cat "$OUT_FILE"
)
```

Скрипт читає лише й нічого не пише ні в контейнері, ні на диск; вивід до ~18 КБ (ліміт SSM 24 000).
**Текстів повідомлень у звіті немає** — ні чернеток, ні відповідей людей: вивід лишається в AWS
(SSM `StandardOutputContent`). Зразок — категорія, дата й час за Києвом, підсумок (`SUPERSEDED`, `HELD`),
id чернетки і посилання `https://t.me/c/<чат без -100>/<topicMessageId>` на картку чернетки в темі
підтримки (немає картки — `no card in the topic`). Тексти читаються в Telegram за цим посиланням:
згорнута картка (`✖ Draft superseded` / `✔ Answered` / `✖ Draft outdated` / `✖ Draft dismissed by …` /
`✅ Sent by …`) лишає рядок стану і чернетку AI цитатою, що розгортається (довга обрізана «…» під
ліміт 4096 знаків), а відповідь людини — повідомлення в темі одразу після картки.
Обгортку з `trap … EXIT` лишаємо: копія виводу, яку раннер кладе у файл, видаляється на виході.
Ціни в скрипті (`PRICE_*`) - заготовки, звірити з прайсом AWS Bedrock перед тим, як вірити рядку вартості.

## 5. Відкат

Зняти галочку `support_ai_enabled` і передеплоїти. Збережені тексти лишаються, таблиця чернеток лишається.

## 5a. З вимкненим прапорцем (With the flag off)

`support_ai_enabled` знятий — помічник не ставить job і не пише фотографиням. Але ця гілка вже змінює поведінку й без нього:

- Кнопка «Support AI» в адмін-панелі і її екран видимі (ролі SUPER_ADMIN, CO_FOUNDER, SUPPORT); екран каже
  `Assistant is off (deploy flag)`, налаштування можна міняти.
- Пари повідомлень (`support_message_links`) живуть 180 днів замість 90.
- Згорнуті картки чернеток у темах підтримки лишають текст чернетки (цитатою, що розгортається) у
  Telegram назавжди — довше за 180 днів зберігання в базі: retention обнуляє лише базу, повідомлень
  у темах не чіпає. Прибрати їх — лише видаленням повідомлень у Telegram.
- Щоденна job `support-ai-retention` (03:30 Київ) зареєстрована й працює: обнуляє тексти старші за 180 днів.
- Тексти й підписи нових повідомлень у темах зберігаються в парах (зашифровано, без карток і кодів).
- Send під уже показаними чернетками працює: чернетка, показана до відкату, надсилається фотографині.
- На старті бота черга `support-ai` очищується (`obliterate`): після повторного ввімкнення не прийдуть
  відповіді на старі повідомлення. Розклад неділі `support-ai-sunday` знімається.

## 5b. Перед увімкненням Autopilot

Закрито 17.12 (у коді й тестах):

- «Не допомогло» після автовідповіді в день Copilot (сб автовідповідь → нд 00:10 питання): job ставиться
  як Autopilot з позначкою follow-up, 6-годинне «Передали в підтримку» не йде, фотографиня отримує
  «Передали черговому, відповімо якнайшвидше 💛», черговий — сповіщення; автовідповіді не буде.
  Чернетка моделі для команди лишається в темі карткою утримання (Copy і ✖, без Send).
- Follow-up лише поки людина не відповіла після автовідповіді; відповіла — нове питання йде звичайно.
- Звичайне утримання називає найближчий день без автопілота («в неділю зранку» для пт+сб, «в суботу
  зранку» для лише пт, «у вівторок» — «у» перед в/ф); утримання вже в день людей — «Відповімо найближчим часом 💛».
- Імена всіх співробітниць (не лише команди) не проходять в автовідповідь: для команди — Telegram-імена
  й ПІБ профілю, для решти — лише ПІБ профілю (`staffProfile.fullName`); список кешується на 10 хв.
- Причини жорстких правил зберігаються в чернетці (`flags`, без тексту); Send відмовляє на сервері,
  якщо чернетка чутлива чи має причини, навіть зі старої картки.
- Тижневий звіт без текстів повідомлень (розділ 4); згорнуті картки чернеток лишають текст чернетки
  цитатою, що розгортається, тож порівняння «чернетка — відповідь людини» читається в темі.
- «Не допомогло» після автовідповіді минає ліміт 6 чернеток на годину раз на автовідповідь (поки після
  неї немає жодної чернетки); наступні повідомлення — під звичайним лімітом, але так само з терміновим
  утриманням і без автовідповіді.

Відкрито:

- Після першого тижня Copilot порахувати прапорці person_name: рядок `Flags (drafts with each guardrail
  reason)` тижневого звіту (розділ 4). Хибні прапорці перевіряються за блоком `person_name samples`
  того ж звіту: посилання на картки (без тексту), у картці видно, чи справжнє це ім'я. Звичайні слова, що є іменами чи прізвищами співробітниць
  (`NOT_NAMES` у `guardrails.ts`), підібрані без живого списку — доповнити за підсумком.

## 6. Відкриті питання до власника

- Список Telegram-каналів компанії: `COMPANY_TELEGRAM_CHANNELS` у `src/services/support-ai/guardrails.ts` порожній, тож КОЖНЕ `t.me`-посилання у відповіді позначається і не проходить. Дайте канали - додамо.
- `SUPPORT_AI_ANNOUNCEMENTS_URL` (необовязково): адреса розсилок для контексту.
- TTL кешу промпту: у коді `cache_control: ephemeral` (5 хв). Перевірити, чи Bedrock підтримує 1-годинний TTL для Sonnet 4.6. При рідкому трафіку більшість запитів платять за запис у кеш (множник 1,25 до input), тобто кеш майже не економить.
