# Support AI Assistant (bot) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In the support group, every photographer message that awaits an answer gets an AI draft (Ukrainian) + a hint (English) with Send/Copy/✖; on autopilot days (Fri/Sat by default) the bot answers allowed topics itself and holds the rest for Sunday, paging the on-call only for urgent/sensitive.

**Architecture:** A `src/services/support-ai/` module inside the bot. Relay hooks enqueue one debounced bullmq job per thread; the job builds context (stored thread texts, photos, person, schedule, webapp live state, knowledge files), calls Sonnet 4.6 on Bedrock with structured output, re-checks freshness, then renders a Copilot draft or applies Autopilot rules. Everything is recorded in `SupportAiDraft`.

**Tech Stack:** TypeScript (ESM), grammY 1.45, Prisma, bullmq + ioredis, `@anthropic-ai/bedrock-sdk` 1.1.2 / `@anthropic-ai/sdk` 1.10 (`messages.parse` + `zodOutputFormat`, as in `src/seeker/classifier.ts`), zod, vitest.

**Spec:** `docs/superpowers/specs/2026-12-16-support-ai-assistant-design.md` (approved 16.12, commit 4fc3b226). Webapp counterpart: plan `docs/superpowers/plans/2026-12-16-bot-support-live-state.md` in the webapp repo (branch `feat/bot-support-live-state`) — ships first.

## Global Constraints

- Model `SUPPORT_AI_MODEL` default `eu.anthropic.claude-sonnet-4-6`, region `SUPPORT_AI_BEDROCK_REGION` default `eu-north-1`. Bedrock limit 10 req/min → bullmq limiter `{ max: 8, duration: 60_000 }`, 1 retry.
- `SUPPORT_AI_ENABLED` ("true"/"false", default "false" in `config.ts`); deploy form input `support_ai_enabled` (boolean, default `true` per the deploy contract; first release with the box **unchecked**).
- Replies to photographers: Ukrainian only, «ти», `docs/support-tone.md`. Team-facing text: English.
- **No person names** in reply, hint, or knowledge files — roles only: «підтримка», «черговий», «менеджерка підтримки», «власник», «віддалене підключення».
- Never in a reply: money amounts, PIN/codes, card numbers, payout dates, yes/no on permissions, «заміну знайдено», links outside `playphoto.com.ua` and the company's `t.me/` channels.
- Debounce 20 s; max 6 drafts/thread/hour; job older than 2 min from last IN → Autopilot hold without model / Copilot drop; total timeout 30 s from trigger; live-state timeout 3 s.
- Context: last 20 messages within 72 h; up to 3 IN photos from the last 30 min, ≤ 5 MB each.
- Autopilot: Fri+Sat Kyiv 00:00–23:59 by default; silent in a thread with a human reply in the last 30 min; hold message at most once per 2 h per thread.
- Texts stored encrypted (`encryptFields`), redacted before storage and before the model; purged after 180 days.
- Exact Ukrainian copy (into `STAFF_TEXTS`):
  - auto-reply footer: `🤖 Автовідповідь. Якщо не допомогло — напиши, передамо черговому.`
  - hold urgent: `Передали черговому, відповімо якнайшвидше 💛`
  - hold normal (autopilot days): `Передали в підтримку. Відповімо в неділю зранку 💛`
- No push of PR / CI runs without the owner's explicit «да»; push the branch after each task.

## Review Focus

1. Rina replies by hand while the model is still thinking → no draft appears afterwards (Task 6 test `drops the draft when a support reply landed after the trigger`).
2. Photographer sends 3 messages within 15 s, then a photo album → exactly one job, one draft covering all (Task 6 test `one job per burst incl. album`).
3. Send pressed on a draft after she wrote again → not sent, «⚠ Outdated» (Task 7 test `refuses outdated draft`).
4. Autopilot on Saturday, Bedrock throws 403 → photographer still gets the normal hold text, draft row `FAILED` (Task 8 test `falls back to hold on model failure`).
5. Message mentions a colleague or contains a card number → stored text and model input are redacted; a reply containing a team member's name is downgraded to `⚠ check` (Task 2 and Task 5 tests).

---

### Task 1: Settings, flags, Bedrock client

**Files:**
- Modify: `src/config.ts` (env `SUPPORT_AI_ENABLED`, `SUPPORT_AI_MODEL`, `SUPPORT_AI_BEDROCK_REGION`; export `SUPPORT_AI`)
- Modify: `.github/workflows/deploy-aws-production.yml` (input `support_ai_enabled` next to `support_threads_enabled`, `printf 'SUPPORT_AI_ENABLED=%q\n'`, summary line); `npm run check-production-deploy` must pass
- Create: `src/services/support-ai/settings.ts`, `src/services/support-ai/bedrock.ts`
- Test: `src/services/support-ai/__tests__/settings.test.ts`

**Interfaces:**
- Produces:
```ts
export type SupportAiCategory = 'camera'|'printer'|'laptop_till'|'card_reader_import'|'power_outage'|'air_alert'|'schedule_replacement'|'late_absent_sick'|'permission'|'money_salary'|'materials_parcels'|'digital_photos'|'resignation_terms'|'complaint_conflict'|'other';
export type SupportAiSettings = { autopilotWeekdays: number[] /* 0=Sun…6=Sat, Kyiv */; autopilotToday: { day: string; on: boolean } | null; allowedCategories: SupportAiCategory[]; onCallTelegramId: number | null };
export const DEFAULT_SETTINGS: SupportAiSettings; // weekdays [5,6]; allowed camera, printer, card_reader_import, digital_photos, materials_parcels, late_absent_sick; onCall = ADMIN_IDS[0]
export function loadSettings(): Promise<SupportAiSettings>;       // SystemState key 'support_ai_settings', JSON, invalid → defaults
export function saveSettings(s: SupportAiSettings): Promise<void>;
export function resolveMode(now: Date, s: SupportAiSettings): 'COPILOT' | 'AUTOPILOT'; // manual override for that Kyiv day wins
export function supportAiClient(): { messages: { parse: AnthropicBedrock['messages']['parse'] } };
```
- [ ] Step 1: failing tests `resolveMode`: Friday 00:05 Kyiv → AUTOPILOT; Thursday 23:59 → COPILOT; override `{day: today, on:false}` on Saturday → COPILOT; override from yesterday ignored; invalid JSON in SystemState → defaults.
- [ ] Step 2: `npx vitest run src/services/support-ai/__tests__/settings.test.ts` — FAIL.
- [ ] Step 3: implement.
- [ ] Step 4: tests PASS; `npm run build && npm run check-production-deploy` PASS.
- [ ] Step 5: commit `feat(support-ai): налаштування, прапорці, клієнт Bedrock`.

### Task 2: Stored texts, drafts table, redaction, retention

**Files:**
- Modify: `prisma/schema.prisma` — `SupportMessageLink` + `text String?`, `mediaKind String?`, `mediaFileId String?`; new model `SupportAiDraft` (fields per spec «Замір»: `id cuid`, `threadId`, `mode`, `triggerTopicMessageIds Int[]`, `category String?`, `urgency String?`, `sensitive Boolean @default(false)`, `confidence String?`, `needsHuman Boolean @default(true)`, `reply String?`, `hint String?`, `topicMessageId Int?`, `outcome String`, `humanReplyText String?`, `model String`, `inputTokens Int?`, `outputTokens Int?`, `cacheReadTokens Int?`, `latencyMs Int?`, `createdAt`, `resolvedAt DateTime?`; `@@index([threadId, createdAt])`, `@@index([outcome, createdAt])`)
- Create: `prisma/migrations/20261216120000_support_ai/migration.sql`
- Modify: `src/db/core.ts` `encryptFields`: `SupportMessageLink: ['text']`, `SupportAiDraft: ['reply', 'humanReplyText']`
- Create: `src/services/support-ai/redact.ts`
- Modify: `src/services/support-relay-service.ts` — every `addLink` IN/OUT passes `text` (redacted text/caption), `mediaKind`, `mediaFileId` (largest photo)
- Modify: `src/repositories/support-thread-repository.ts` (`addLink` input type; `listConversation(threadId, since, limit)` returning links with text ordered by `createdAt`)
- Create: retention job `support-ai-retention` (daily 03:30 Kyiv repeatable on `QUEUES.DEFAULT`): null `text`/`reply`/`humanReplyText` older than 180 days
- Test: `src/services/support-ai/__tests__/redact.test.ts`, extend `src/services/__tests__/support-relay-staff.test.ts` and `support-relay-support.test.ts`

**Interfaces:**
- Produces: `redactForAi(text: string): string` — card 13–19 digits (spaces/dashes allowed) → `[картка]`, phones (`maskPhones`) → `[телефон]`, `пін|pin|код` followed by 4–8 digits → `[пін]`, IBAN `UA\d{27}` → `[iban]`; `SupportThreadRepository.listConversation`.
- [ ] Step 1: failing tests: `redacts 5457 0825 4023 3231`, `redacts "ПІН для неї 634322"`, `keeps "ISO 800, 1/160"`, `keeps "155 великих"`; relay tests assert `addLink` called with `text: '[картка] дякую'` for IN and OUT text for a support reply.
- [ ] Step 2: run — FAIL.
- [ ] Step 3: implement schema, migration (columns + table only, no data), encryption registry, relay writes, retention job.
- [ ] Step 4: `npx prisma validate && npx vitest run src/services` PASS.
- [ ] Step 5: commit `feat(support-ai): тексти розмови, таблиця чернеток, вичистка, 180 днів`.

### Task 3: Webapp live state client

**Files:**
- Modify: `src/services/aws-business-client.ts` (schema + method)
- Test: `src/services/__tests__/aws-business-client-support-live-state.test.ts`

**Interfaces:**
- Consumes: webapp `GET /support/live-state` (relative to `AWS_BUSINESS_API_URL`, same `request()` helper), response `BotSupportLiveState` from the webapp plan Task 2.
- Produces: `awsBusinessClient.supportLiveState(employeePublicId: string, telegramId: number, options?: { timeoutMs?: number }): Promise<SupportLiveState>`; `SupportLiveState = z.infer<typeof supportLiveStateSchema>` (`.passthrough()` off; unknown fields dropped).
- [ ] Steps: failing test (fetch double → parsed object; 403 → `AwsBusinessApiError`; malformed → throws) → implement → PASS → commit `feat(support-ai): клієнт живого стану точки`.

### Task 4: Knowledge files and loader (content track starts here)

**Files:**
- Create: `knowledge/support/{processes,examples,rules,systems,guide}.md` — **stubs** with headings only in this task; content arrives in Task 12.
- Create: `scripts/support-ai/build-guide-md.mjs` (reads `~/PlayPhoto/Guides/photographer/index.html` path from argv, writes `knowledge/support/guide.md`: text only, headings kept, no images/scripts)
- Create: `src/services/support-ai/knowledge.ts`
- Modify: `Dockerfile` so `knowledge/` is in the image (check how `docs/` or other assets are copied)
- Test: `src/services/support-ai/__tests__/knowledge.test.ts`

**Interfaces:**
- Produces: `loadKnowledge(): Promise<{ system: string; version: string }>` — concatenation order: rules → processes → systems → examples → guide, plus `docs/support-tone.md`; `version` = sha1 of the text (logged with each draft); cached in memory.
- [ ] Steps: failing test (`order is rules, processes, systems, examples, guide`, `processes wins note present`, `missing file throws at startup when SUPPORT_AI_ENABLED`) → implement → PASS → commit `feat(support-ai): файли знань і завантажувач`.

### Task 5: Context builder and drafter

**Files:**
- Create: `src/services/support-ai/context.ts`, `src/services/support-ai/drafter.ts`, `src/services/support-ai/guardrails.ts`
- Test: `__tests__/context.test.ts`, `__tests__/drafter.test.ts`, `__tests__/guardrails.test.ts`

**Interfaces:**
- Consumes: `listConversation` (Task 2), `threadPeople.getPerson/todayShift` (`support-thread-runtime.ts`), shifts 7 days ahead and open `ReplacementRequest` from bot Prisma, `supportLiveState` (Task 3), `loadKnowledge` (Task 4), `supportAiClient` (Task 1).
- Produces:
```ts
export type DraftContext = { threadId: string; mode: 'COPILOT'|'AUTOPILOT'; nowKyiv: string; person: {...}; schedule: {...}; liveState: SupportLiveState | null; conversation: { role: 'photographer'|'support'|'bot'; at: string; text: string; media?: string }[]; images: { mediaType: string; base64: string }[] };
export function buildContext(threadId: string, mode: 'COPILOT'|'AUTOPILOT', api: Api, now: Date): Promise<DraftContext>;
export const draftSchema: z.ZodType<DraftResult>; // fields exactly as spec «Відповідь моделі»
export function draft(ctx: DraftContext, deps: { client; model: string; knowledge: { system: string } }): Promise<{ result: DraftResult; usage: {...}; latencyMs: number }>;
export function enforceGuardrails(r: DraftResult, teamNames: string[]): DraftResult & { flagged: string[] }; // violation → needsHuman=true, flagged non-empty
```
- Prompt: `system` = static knowledge block with `cache_control: { type: 'ephemeral' }` + rules; user content = context JSON inside `<conversation>` tags marked as untrusted data (same wording style as `seeker/classifier.ts`) + images. `max_tokens` 800. Refusal / no parsed output → throw `DraftFailed`.
- `teamNames`: first/last names of users with ADMIN/CO_FOUNDER/SUPPORT/HR/MENTOR roles from config IDs (`User.firstName`, `lastName`), lower-cased, ≥3 letters.
- [ ] Step 1: failing tests: guardrails — `flags "500 грн"`, `flags 4–8 digit code after пін`, `flags a team first name`, `flags http://example.com`, `allows https://guide.playphoto.com.ua/…`, `permission category forces needsHuman`; context — `takes only last 20 within 72h`, `images only from last 30 min, max 3`, `liveState null when client rejects or exceeds 3 s`; drafter — client double returns parsed output → result + usage; refusal → `DraftFailed`.
- [ ] Step 2–4: run FAIL → implement → PASS.
- [ ] Step 5: commit `feat(support-ai): контекст, виклик моделі, жорсткі правила`.

### Task 6: Queue, trigger, debounce, supersede

**Files:**
- Modify: `src/core/queue.ts` (`QUEUES.SUPPORT_AI = 'support-ai'`, `supportAiQueue`)
- Create: `src/services/support-ai/scheduler.ts`, `src/services/support-ai/worker.ts`
- Modify: `src/workers/index.ts` (start worker with limiter only when `SUPPORT_AI.enabled`)
- Modify: `src/services/support-relay-service.ts`: after `afterStaffDelivery` (non-ack) and `recordStaffAlbum` → `onStaffQuestion(threadId, topicMessageIds)`; after `afterSupportDelivery` from a human (deliverSupportMessage, flushSupportAlbum, sendFromAdminPanel) → `onHumanReply(threadId, humanText)`; in `relayEdit` for staff side → `onStaffEdited(threadId)`
- Test: `__tests__/scheduler.test.ts`, `__tests__/worker.test.ts`

**Interfaces:**
- Produces:
```ts
export function onStaffQuestion(threadId: string, topicMessageIds: number[], at: Date): Promise<void>; // jobId `support-ai:${threadId}`, delay 20 s, re-add replaces; skips ARCHIVED/inactive/flag off/6-per-hour cap
export function onHumanReply(threadId: string, text: string | null): Promise<void>;   // remove job; collapse SHOWN draft → SUPERSEDED, store humanReplyText
export function onStaffEdited(threadId: string): Promise<void>;                       // SHOWN draft → OUTDATED + reschedule
export function processSupportAiJob(job: { threadId: string; triggeredAt: string; topicMessageIds: number[] }, deps): Promise<void>;
```
- Worker flow: age > 2 min → stale path; build context; draft; **re-read thread**: if `lastSupportAt > triggeredAt` or a newer IN exists → record `OUTDATED`, stop; else hand to Copilot (Task 7) or Autopilot (Task 8) by `resolveMode`. Voice/video_note-only trigger → no model, `ℹ️ Voice message — listen in the topic` (Copilot) / hold (Autopilot).
- [ ] Step 1: failing tests (fake timers, queue double): `one job per burst incl. album`, `drops the draft when a support reply landed after the trigger`, `6 drafts per hour cap`, `archived thread never enqueues`, `stale job >2 min goes to hold in autopilot and is dropped in copilot`, `human reply collapses shown draft and stores humanReplyText`.
- [ ] Step 2–4: FAIL → implement → PASS (`npx vitest run src/services`).
- [ ] Step 5: commit `feat(support-ai): черга, дебаунс, згортання чернетки`.

### Task 7: Copilot draft message and buttons

**Files:**
- Create: `src/services/support-ai/copilot.ts`, `src/handlers/support-ai-callbacks.ts`
- Modify: `src/handlers/index.ts` (register callbacks `sai:s:<draftId>`, `sai:x:<draftId>`), `src/constants/admin-texts.ts`
- Modify: `src/services/support-relay-service.ts` — new `sendDraftToStaff(api, draftId, actor)` reusing `sendToStaff`-style quoting of the last IN, `addLink` OUT on the draft's topic message, `afterSupportDelivery(actor)`
- Test: `__tests__/copilot.test.ts`, `src/handlers/__tests__/support-ai-callbacks.test.ts`

**Interfaces:**
- Consumes: `DraftResult` (Task 5), `onHumanReply` semantics (Task 6).
- Produces: `renderDraft(r: DraftResult & {flagged: string[]}, draftId: string): { html: string; reply_markup }` — header `🤖 Draft · <category> · <urgency>`, reply in `<blockquote>`, `ℹ️ <hint>`, badges `💛 sensitive` (no Send), `⚠ check` (flagged, no Send); buttons `✅ Send`, `📋 Copy` (`copy_text` only if reply ≤ 256 chars, else reply wrapped in `<code>`), `✖`; no reply → hint line only, no buttons. `postDraft(api, thread, rendered, replyToTopicMessageId): Promise<number>`.
- Callback rules: only `SUPPORT_CHAT` role; Redis `SET support-ai:send:<draftId> NX PX 30000`; refuse if outcome ≠ SHOWN or newer IN/human reply since draft → answer `⚠ Outdated, not sent`; on success edit message to `✅ Sent by <first name>` + text, outcome `SENT_AS_IS`; `✖` → `DISMISSED`, message collapsed to one line.
- [ ] Step 1: failing tests: `refuses outdated draft`, `second Send gets Already sent`, `non-support member gets team-only alert`, `sensitive draft has no Send`, `long reply has no copy_text button`, `Send records OUT link and ANSWERED status with the presser`.
- [ ] Step 2–4: FAIL → implement → PASS.
- [ ] Step 5: commit `feat(support-ai): чернетка в темі, Send/Copy/✖`.

### Task 8: Autopilot

**Files:**
- Create: `src/services/support-ai/autopilot.ts`
- Modify: `src/services/support-escalation-service.ts` (`call` accepts `{ telegramId: number; label: string }` besides named targets; existing callers unchanged)
- Modify: `src/services/support-relay-service.ts` `afterStaffDelivery`: skip the 6 h `support-thread-ack` when `resolveMode(now)==='AUTOPILOT' && SUPPORT_AI.enabled`
- Modify: `src/constants/staff-texts.ts` (three Ukrainian texts from Global Constraints), `admin-texts.ts` (`🤖 Auto-reply sent`, `↩ Not right — I'll answer`)
- Test: `__tests__/autopilot.test.ts`

**Interfaces:**
- Produces: `applyAutopilot(api, thread, r: DraftResult & {flagged}, draftId, now): Promise<'AUTO_SENT'|'HELD'>`.
- Rules (in order): human reply in this thread < 30 min ago → Copilot path only; allowed category ∧ confidence high ∧ ¬needsHuman ∧ ¬sensitive ∧ flagged empty → send reply + footer to photographer (no `applyStatus`, no `lastSupportAt`), mirror to topic with `🤖 Auto-reply sent` and `↩` button (`sai:r:<draftId>` → outcome `AUTO_REVERTED`, page on-call); else hold text (urgent/normal) at most once per 2 h per thread (Redis key `support-ai:hold:<threadId>` PX 7_200_000), page on-call via escalation only if urgent or sensitive or voice; draft still posted to topic for the on-call. Model failure → hold normal + outcome `FAILED`. Timeline author for bot sends: `"ADMIN"` with meta `{ bot: 'support-ai' }`.
- [ ] Step 1: failing tests: `auto-sends allowed high-confidence answer without changing status`, `holds permission question with Sunday text and no page`, `urgent printer outside allow-list pages on-call once`, `second hold within 2 h is not sent`, `falls back to hold on model failure`, `silent when a human replied 10 min ago`, `revert button pages on-call`, `6 h ack suppressed on autopilot days`.
- [ ] Step 2–4: FAIL → implement → PASS.
- [ ] Step 5: commit `feat(support-ai): автопілот у дні вихідних менеджерки`.

### Task 9: Mass events and Sunday waiting list

**Files:**
- Create: `src/services/support-ai/mass-events.ts`, `src/services/support-ai/sunday-digest.ts`
- Modify: `src/workers/index.ts` (repeatable `support-ai-sunday` Sun 10:00 Kyiv)
- Modify: `src/config.ts` (`SUPPORT_AI_ANNOUNCEMENTS_URL`, optional)
- Test: `__tests__/mass-events.test.ts`, `__tests__/sunday-digest.test.ts`

**Interfaces:**
- Produces: `noteMassEvent(type: 'power_outage'|'air_alert', threadId: string, city: string, now: Date): Promise<void>` — Redis sorted set per type, 30-min window; ≥ 3 distinct threads and no post for this type in 2 h → one post to the support chat General topic (no `message_thread_id`): `⚡ 3 photographers report power outage in 30 min (Lviv ×2, Kyiv ×1). Consider a broadcast →` + URL if configured. `postSundayWaitingList(api, now)` — threads `WAITING` whose `lastQuestionAt` is in last Fri 00:00–Sun 10:00 Kyiv → one post with topic links; none → nothing.
- [ ] Steps: failing tests (`third distinct thread posts once`, `same thread thrice does not post`, `second burst within 2 h silent`, `sunday list empty → no post`, `lists only WAITING from Fri–Sun`) → implement → PASS → commit `feat(support-ai): масові події й список на неділю`.

### Task 10: «🤖 Support AI» button in the admin panel

**Files:**
- Create: `src/handlers/admin/support-ai-admin.ts`; add a `🤖 Support AI` item to the admin panel menu next to the existing Talent Radar item (same menu file and pattern), visible to `ADMIN_IDS` only. No slash command (owner 16.12: button, not command).
- Modify: `src/constants/admin-texts.ts`
- Test: `src/handlers/__tests__/support-ai-admin.test.ts`

**Interfaces:**
- Consumes: `loadSettings/saveSettings/resolveMode` (Task 1), `SupportAiDraft` counts.
- Produces: screen: mode now, weekdays, on-call, allowed categories (toggle buttons `sai:a:cat:<category>`), `Autopilot today: on/off` (`sai:a:today:on|off`), weekday toggles `sai:a:wd:<0-6>`, 7-day stats per outcome. Callback data ≤ 64 bytes.
- [ ] Steps: failing tests (`item hidden for non-admin`, `non-admin callback refused`, `today off writes override for Kyiv date`, `category toggle persists`, `stats count outcomes for 7 days`) → implement → PASS → commit `feat(support-ai): кнопка Support AI в адмінці`.

### Task 11: Weekly report script

**Files:**
- Create: `scripts/support-ai-weekly-report.mjs` (runs in the bot container via the webapp repo runner `CONTAINER=playphoto-bot-bot-1 ./scripts/run-delivery-expense-audit.sh`)

**Interfaces:** per category for the last 7 days: shown, `SENT_AS_IS`, `SUPERSEDED` (with 3 sample `humanReplyText` vs `reply`, redacted), `DISMISSED`, `AUTO_SENT`, `AUTO_REVERTED`, `HELD`, `FAILED`; median latency; tokens and cost estimate.
- [ ] Steps: write with a local test DB fixture (`npx vitest` not needed; dry run against a seeded local DB) → commit `chore(support-ai): тижневий звіт`.

### Task 12: Knowledge content (gated by owner review)

**Files:**
- Modify: `knowledge/support/{processes,examples,rules,systems,guide}.md`
- Source data (local, never committed): Telegram export `~/Downloads/Telegram Lite/ChatExport_2026-12-16 (1)/`, scratch transcripts.

**Steps:**
- [ ] `guide.md`: `node scripts/support-ai/build-guide-md.mjs ~/PlayPhoto/Guides/photographer/index.html`.
- [ ] `systems.md`: from webapp `origin/main` — `apps/web/messages/workplace.uk.ts`, `apps/station/ui/src/window/texts.ts`, `apps/station/ui/src/operator/errors.ts`, `apps/station/ui/src/stand/texts.ts`, `apps/windows-agent/src/PlayPhoto.Agent.Core/Texts/Texts.cs`, `Ui/ImportNotices.cs`, `Ui/EventNotices.cs`, attention codes `apps/api/src/devices/agent/dto/heartbeat.dto.ts`, `card-health.ts`, paper codes. Table per surface: «що бачить | що означає | що зробити | коли кликати черговому». Roles only.
- [ ] `processes.md`: cluster recurring support answers from the export (09.10–16.12) into the process list from the spec «Знання»; each rule cites ≥2 dated examples in a reviewer-only appendix file kept outside git.
- [ ] `examples.md`: 40–60 pairs in tone of `support-tone.md`, names → roles, no PIN/cards/phones/third-party links.
- [ ] `rules.md`: never-say list (Global Constraints), roles, autopilot hours.
- [ ] Owner + support manager read all five files; their edits applied. **Gate:** `SUPPORT_AI_ENABLED` stays off in production until this step is checked.
- [ ] Commit `docs(support-ai): знання для підказчика (вичитано)`.

### Task 13: Release wiring

- [ ] IAM: role `playphoto-staging-ec2` gets `bedrock:InvokeModel` on `eu.anthropic.claude-sonnet-4-6` inference profile and its regional foundation models (owner applies; write the exact JSON in the PR description).
- [ ] Full local CI as in `pipeline.yml`: `npm ci`, `npm run build`, checks block, `npm test`.
- [ ] Release order: webapp (live-state + failed-login audit) → bot with `support_ai_enabled` unchecked → Task 12 gate → enable Copilot → after 2–3 weeks of the weekly report → autopilot weekdays via the admin-panel button.
