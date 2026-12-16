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

Перевірка після додавання: короткий `aws bedrock-runtime invoke-model` з інстанса (SSM) на цей ID.

## 2. Порядок випуску (обов'язковий)

1. Вебапп, гілка `feat/bot-support-live-state` (голова `d01a3b8c4`): ендпоінт живого стану + аудит невдалого входу пристрою.
2. Бот (цей PR-less гілка) через deploy-форму з `support_ai_enabled` ЗНЯТОЮ галочкою. Інші прапори за звичайним контрактом.
3. Вичитка знань менеджеркою підтримки і власником: `knowledge/support/{guide,rules,processes,systems,examples}.md`.
   Папка перегляду `~/PlayPhoto/support-ai-review/`: `processes-evidence.md` (звідки взято процеси) і `unconfirmed.md` (що НЕ підтверджено і залишено поза промптом).
4. Увімкнути Copilot: передеплой з поставленою галочкою `support_ai_enabled`.
5. Через 2-3 тижні щотижневих звітів (розділ 4): увімкнути Autopilot у будні кнопкою «Support AI» в адмін-панелі (ролі SUPER_ADMIN, CO_FOUNDER, SUPPORT).

## 3. Міграції (лише додавання)

- `20261216120000_support_ai`
- `20261216130000_support_ai_cache_write`

Застосовуються звичайним `prisma migrate deploy` при викаті.

## 4. Щотижневий звіт у проді

З `apps/api` вебаппу (скрипт бота доставляється в контейнер раннером; розширення `.mjs` береться з файлу;
імпортує `dist/` відносно себе, тому лягає в `/app/dist`):

```bash
cd "/Users/vitaliikuznetsov/PlayPhoto/Webapp PlayPhoto/apps/api"
CONTAINER=playphoto-bot-bot-1 ./scripts/run-delivery-expense-audit.sh \
  /Users/vitaliikuznetsov/PlayPhoto/wt/bot-support-ai/scripts/support-ai-weekly-report.mjs --days 7
```

Скрипт читає лише; вивід до ~18 КБ (ліміт SSM 24 000), повний вивід також у `/tmp/support-ai-weekly-report-*.txt`.
Ціни в скрипті (`PRICE_*`) - заготовки, звірити з прайсом AWS Bedrock перед тим, як вірити рядку вартості.

## 5. Відкат

Зняти галочку `support_ai_enabled` і передеплоїти. Збережені тексти лишаються, таблиця чернеток лишається.

## 6. Відкриті питання до власника

- Список Telegram-каналів компанії: `COMPANY_TELEGRAM_CHANNELS` у `src/services/support-ai/guardrails.ts` порожній, тож КОЖНЕ `t.me`-посилання у відповіді позначається і не проходить. Дайте канали - додамо.
- `SUPPORT_AI_ANNOUNCEMENTS_URL` (необовязково): адреса розсилок для контексту.
- TTL кешу промпту: у коді `cache_control: ephemeral` (5 хв). Перевірити, чи Bedrock підтримує 1-годинний TTL для Sonnet 4.6. При рідкому трафіку більшість запитів платять за запис у кеш (множник 1,25 до input), тобто кеш майже не економить.
