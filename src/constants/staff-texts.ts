export const STAFF_TEXTS = {
  /**
   * Доступ до закритої бази знань — каналу з матеріалами по роботі.
   *
   * Посилання персональне й одноразове, але людині це знати не треба: вона
   * просто хоче потрапити всередину, тож механіка з тексту прибрана.
   */
  "channel-invite-welcome": `<b>Вітаємо в команді PlayPhoto</b>\n\nОсь твоє посилання на базу знань — там усі матеріали по роботі.`,
  "channel-invite-back": `<b>З поверненням</b>\n\nОсь твоє посилання на базу знань.`,
  "channel-invite-link": `Твоє посилання на базу знань.`,
  "channel-invite-denied": `Доступ до бази знань відкривається після оформлення.`,
  "channel-btn-join": `Приєднатися`,
  "guide-btn-open": `Відкрити гід фотографа`,
  "guide-link-note": `Гід фотографа — особисте посилання, не пересилай його.`,
  /**
   * У меню співробітниці стоїть у ряду з іншими пунктами, де в кожного є свій
   * значок, — без емодзі кнопка читалася б як недороблена. Це той випадок,
   * коли емодзі розрізняє пункти, а не прикрашає.
   */
  "channel-btn-get-link": `📚 База знань`,

  "welcome-message": `Привіт! Раді, що ти з нами 💛\n\nПроведу тебе до першої зміни — це кілька кроків, почнемо просто зараз.`,
  "ask-name": `Як тебе звати?
(Напиши, будь ласка, своє ім’я та прізвище)`,
  "error-name-format": (p: { error: string | number }) => `⚠️ ${p.error}
Як тебе звати?
(Напиши, будь ласка, своє ім’я та прізвище)`,
  "hr-error-format-session": `⚠️ Invalid format. Try again:
DD.MM HH:MM-HH:MM
Example: 05.02 10:00-14:00`,
  "hr-error-past-time": `⚠️ This time has already passed (or date is in the past).`,
  "hr-error-end-before-start": `⚠️ End time must be after start time.`,
  "hr-success-created-slots": (p: { count: string | number, date: string | number }) => `✅ Created ${p.count} slots (15 min each) for ${p.date}! 📅`,
  "hr-error-generic": (p: { error: string | number }) => `❌ Error: ${p.error}`,
  "hr-success-added-single-slot": (p: { dateTime: string | number }) => `✅ Added one slot: ${p.dateTime}`,
  "hr-error-create-slot": `❌ Error creating slot.`,
  "hr-ask-time-for-date": (p: { date: string | number }) => `📅 Date ${p.date} accepted. Now enter start time (e.g., 14:30):`,
  "hr-error-format-date": `⚠️ Invalid format. Enter 'DD.MM HH:MM' or just 'DD.MM'.`,
  "hr-error-time-format": `⚠️ Invalid time. Try again (HH:MM):`,
  "hr-error-no-date-selected": `❌ Error: No date selected. Use calendar.`,
  "hr-error-time-range-format": `⚠️ Invalid format. Try again (HH:MM-HH:MM):`,
  "hr-error-end-before-start-short": `⚠️ End before start.`,
  "hr-success-added-multiple-slots": (p: { count: string | number, date: string | number }) => `✅ Added ${p.count} slots for ${p.date}!`,
  "hr-menu-leads": (p: { count: number }) => p.count > 0 ? `🔥 Leads (${p.count})` : `📥 Leads`,
  "hr-menu-refresh": `🔄 Refresh`,
  "hr-menu-sessions": `📅 Schedule`,
  "hr-menu-back": `⬅️ Back`,
  "hr-menu-decisions": (p: { count: number }) => p.count > 0 ? `⚖️ Decisions (${p.count})` : `⚖️ Decisions`,
  "hr-menu-waitlist": (p: { count: number }) => p.count > 0 ? `⏳ Waitlist (${p.count})` : `⏳ Waitlist`,
  "hr-menu-offline-staging": (p: { count: number }) => p.count > 0 ? `📸 Staging (${p.count})` : `📸 Staging`,
  "hr-menu-final-setup": (p: { count: number }) => p.count > 0 ? `📋 Final Step (${p.count})` : `📋 Final Step`,
  "hr-menu-back-home": `🏠 Menu`,
  "hr-btn-back-to-calendar": `⬅️ Back to Calendar`,
  "staff-btn-home": `🏠 Меню`,
  "staff-replacement-accepted": (p: { details: string }) => `✅ <b>Підміну підтверджено</b>

Ця зміна закріплена за тобою:
${p.details}

Більше пропозицій на цю дату бот не надсилатиме. У розділі «Мій графік» зміна може з’явитися трохи пізніше після синхронізації адміністратором.`,
  "staff-replacement-other-offer-closed": (p: { details: string }) => `Цю пропозицію закрито, бо ти вже підтвердила іншу зміну на цю дату.

${p.details}`,
  "staff-replacement-canonical-failed": `Не вдалося створити запит на підміну. Спробуй ще раз або напиши в підтримку.`,
  // Бекенд доступний і відповів осмислено: пошук уже триває. Порада
  // «спробуй ще раз» тут марна — повтор упреться в той самий конфлікт.
  "staff-replacement-already-open": `Пошук на цю зміну вже триває. Щойно хтось погодиться — ми одразу напишемо.`,
  "staff-replacement-search-active-hub": `🔎 <i>Шукаємо підміну. Поки її не підтвердили, ця зміна залишається твоєю.</i>`,
  "staff-replacement-search-active-schedule": `🔎 <i>шукаємо підміну — зміна поки твоя</i>`,
  "staff-replacement-pending-sync-hub": `✅ <i>Підміна підтверджена, графік синхронізується</i>`,
  "staff-replacement-pending-sync-schedule": `✅ <i>підміна підтверджена</i>`,
  "staff-replacement-pending-sync-reminder": `✅ Підміну підтверджено. Основний графік ще синхронізується.`,
  "staff-replacement-overridden-requester": `Підтверджену підміну закрито: актуальний графік уже змінено.`,
  "staff-replacement-overridden-acceptor": (p: { details: string }) => `⚠️ <b>Підміну змінено в актуальному графіку</b>

Ця зміна більше не закріплена за тобою:
${p.details}

Орієнтуйся на розділ «Мій графік». Якщо зміна все ж мала залишитися твоєю, напиши в підтримку.`,
  "staff-replacement-confirmed-cancelled-requester": `Підтверджену підміну скасовано адміністратором.

Орієнтуйся на актуальний графік у боті. Якщо інформація не відповідає домовленості, напиши в підтримку.`,
  "staff-replacement-confirmed-cancelled-acceptor": (p: { details: string }) => `⚠️ <b>Підтверджену підміну скасовано адміністратором</b>

Ця зміна більше не закріплена за тобою:
${p.details}

Орієнтуйся на розділ «Мій графік». Якщо це не відповідає домовленості, напиши в підтримку.`,
  // Sent when the candidate had marked this day unavailable. Naming that first
  // is the point: she is being asked anyway, and pretending otherwise reads as
  // if nobody looked at her preferences.
  "staff-replacement-offer-unavailable-wave": (p: { location: string; date: string; time: string }) => `Знаємо, що ти позначала цей день як зайнятий — і це ок.
Просто на випадок, якщо плани змінилися: зміна ще вільна.

📍 ${p.location}
📅 ${p.date}
🕐 ${p.time}

Якщо не можеш — тисни «Не можу», нічого пояснювати не треба 💛`,
  // The default, and what an older backend that sends no `availabilityKind`
  // falls back to: it claims nothing about what she did or did not mark.
  "staff-replacement-offer": (p: { location: string; date: string; time: string }) => `🔔 Потрібна підміна на зміну — можливо, тобі підійде.

📍 ${p.location}
📅 ${p.date}
🕐 ${p.time}

Якщо не можеш — тисни «Не можу», нічого пояснювати не треба 💛`,
  // Чем заменяется карточка оффера после ответа. Переписывание на месте, а не
  // новое сообщение: исход читается там же, где названа смена, и лента не растёт
  // на девятнадцать сообщений с одного пошуку.
  "staff-replacement-offer-answered-accepted": (p: { location: string; date: string; time: string }) => `✅ <b>Ти виходиш на цю зміну</b>

📍 ${p.location}
📅 ${p.date}
🕐 ${p.time}

Перевір «Мій графік» 💛`,
  // Отказ — одной строкой: рішення прийнято, повертатися до цієї зміни немає
  // потреби, але слід має лишитися читабельним.
  "staff-replacement-offer-answered-declined": (p: { location: string; date: string }) => `🚫 Ти відмовилась — ${p.location}, ${p.date}`,
  "staff-replacement-offer-answered-gone": (p: { location: string; date: string }) => `⌛️ Зміну вже закрито — хтось відгукнувся раніше.

📍 ${p.location}
📅 ${p.date}`,
  // Когда разбор карточки не удался: деталей нет, но сообщение обязано
  // перестать выглядеть действующим.
  // Після «Це помилка, скасувати» на тій самій карточці (09.10.2026).
  "staff-replacement-offer-answered-undone": (p: { location: string; date: string }) => `↩️ Ти скасувала — ${p.location}, ${p.date}`,
  "staff-replacement-offer-answered-undone-bare": `↩️ Ти скасувала цю зміну`,
  "staff-replacement-offer-answered-accepted-bare": `✅ Ти виходиш на цю зміну. Перевір «Мій графік» 💛`,
  "staff-replacement-offer-answered-declined-bare": `🚫 Ти відмовилась від цієї зміни`,
  "staff-replacement-offer-answered-gone-bare": `⌛️ Зміну вже закрито — хтось відгукнувся раніше`,
  // Вакансія: на зміні ще нікого немає, і ніхто не зникав. Слово «підміна»
  // тут збрехало б — саме тому словник з замінами не перетинається.
  // Єдине сповіщення, адресоване не кандидату, а тій, кого підміняють:
  // власник запустив пошук за неї. Без нього людина дізнавалась про це,
  // побачивши чужого на своїй зміні. Кнопок немає — рішення вже прийняте.
  "staff-search-started": (p: { location: string; date: string; time: string }) => `🔎 Ми шукаємо тобі підміну на цю зміну.

📍 ${p.location}
📅 ${p.date}
🕐 ${p.time}

Щойно хтось погодиться — напишемо. Поки що зміна лишається твоєю 💛`,
  "staff-open-shift-offer": (p: { location: string; date: string; time: string }) => `🆕 Вільна зміна — можеш взяти.

📍 ${p.location}
📅 ${p.date}
🕐 ${p.time}

Хто перший погодиться — за тим і зміна 💛`,
  "staff-open-shift-btn-accept": `✅ Беру`,
  "staff-open-shift-btn-decline": `🚫 Не можу`,
  "staff-open-shift-taken": (p: { location: string; date: string }) => `Цю зміну вже взяли: ${p.location}, ${p.date}.`,
  /**
   * Підтвердження взятої вакансії. Несе кнопку скасування — саме через
   * відсутність цього повідомлення промах пальцем раніше не було чим виправити.
   * Про вікно сказано прямо: кнопка, яка мовчки перестає працювати, гірша за її
   * відсутність.
   */
  "staff-open-shift-accepted-confirm": (p: { location: string; date: string; time: string }) => `✅ Зміна твоя

📍 ${p.location}
📅 ${p.date}
🕐 ${p.time}

Перевір «Мій графік» 💛
Якщо натиснула помилково — скасуй протягом 15 хвилин.`,
  "staff-open-shift-released": (p: { location: string; date: string }) => `Зміна на ${p.location} ${p.date} знову вільна — та, що погодилась, скасувала це одразу.
Якщо готова, можеш взяти 🌸`,
  "staff-open-shift-undo-done": `Скасовано, зміна знову вільна 💛`,
  "staff-replacement-offer-btn-accept": `✅ Можу вийти`,
  "staff-replacement-offer-btn-decline": `🚫 Не можу`,
  "staff-replacement-offer-accepted": `Зміна твоя 💛 Перевір «Мій графік».`,
  "staff-replacement-offer-declined": `Зрозуміло, дякуємо за відповідь 💛`,
  "staff-replacement-offer-gone": `Зміну вже закрито — хтось був раніше 💛`,
  /** Узкая всплывашка: обрезается после ~45 символов, поэтому только действие. */
  "staff-replacement-offer-error": `Спробуй ще раз за хвилину.`,
  /** Плашка з кнопкою «ОК» — місця більше, тому тут і куди звертатися. */
  "staff-replacement-offer-error-alert": `Не вдалося зберегти відповідь.

Спробуй ще раз за хвилину. Якщо не вийде — напиши в підтримку.`,
  "staff-replacement-offer-closed": (p: { location: string; date: string }) => `Зміну на ${p.location} ${p.date} вже закрито. Дякуємо, що відгукнулася 💛`,
  "staff-replacement-offer-reopened": (p: { location: string; date: string }) => `Зміна на ${p.location} ${p.date} знову вільна — попередня домовленість скасувалася.
Якщо готова, можеш взяти 🌸`,
  "staff-replacement-undo-done": `Скасовано, зміна знову у пошуку 💛`,
  "staff-replacement-accepted-btn-undo": `↩️ Це помилка, скасувати`,
  "staff-replacement-undo-ans-window-closed": `Час на скасування минув — напиши в підтримку.`,
  "staff-replacement-undo-ans-failed": `Не вийшло. Спробуй ще раз.`,
  "staff-replacement-reverted-by-owner": (p: { location: string; date: string }) => `Підміну на ${p.location} ${p.date} скасовано адміністратором. Пошук продовжується.`,
  "staff-replacement-reverted-by-candidate": (p: { location: string; date: string }) => `Домовленість на ${p.location} ${p.date} скасувалася — фотографиня, яка погодилась, відмінила це одразу. Пошук заміни триває.`,
  "hr-help-decisions": `<b>Candidate Decisions</b> ⚖️`,
  "hr-label-all-decisions-made": `✅ All decisions made!`,
  "hr-label-error-id-not-found": `Error: ID not found`,
  "hr-label-candidate-not-found": `Candidate not found.`,
  "hr-btn-personal-invite": `💌 Personal Invite`,
  "hr-ans-personal-invite-sent": (p: { name: string | number }) => `Invitation sent to ${p.name}! ✨`,
  "hr-btn-accept-offer": `🎉 Accept (Offer)`,
  "hr-btn-reject": `❌ Reject`,
  "hr-btn-reschedule": `🗓️ Reschedule`,
  "hr-btn-write-message": `✍️ Message`,
  "hr-btn-change-location": `📍 Change Location`,
  "hr-btn-send-offer-now": `⚡️ Send Offer NOW`,
  "hr-ans-accepted": `Decision: ACCEPTED. Offer in 6 hours. ✅`,
  "hr-ans-rejected": `Decision: REJECTED. ❌`,
  "hr-ask-reply": (p: { userId: string | number }) => `Enter response for candidate (ID: ${p.userId}): ✍️`,
  "hr-btn-cancel": `✖️ Cancel`,
  "hr-label-no-new-candidates": `No new applications.`,
  "hr-label-new-candidates-header": `🆕 <b>New Applications:</b>`,
  "hr-help-new-cand-notice": ``,
  "hr-btn-add-time": `➕ Add Time`,
  "hr-ask-add-time": `✍️ <b>Enter date and time</b>
Choose input format:
📍 <b>Single slot</b>
<code>DD.MM HH:MM</code>
Example: <code>05.02 10:00</code>
📅 <b>Window (multiple slots)</b>
<code>DD.MM HH:MM-HH:MM</code>
Example: <code>05.02 10:00-14:00</code>
<i>(15 min slots will be created)</i>`,
  "hr-help-tattoo": `💍 <b>Appearance Check</b>
Candidates who reported tattoos/piercings.
Your approval is needed to proceed to interview booking. ✅/❌`,
  "hr-label-all-tattoos-checked": `All checks completed! ✨\nGreat job, HR! 🌸`,
  "hr-label-tattoo-action-hint": `Action needed:`,
  "hr-label-no-unread-messages": `No unread messages! ✨`,
  "hr-btn-reply-hint": `Click button below to reply!`,
  "hr-btn-reply": `✍️ Reply`,
  "hr-help-waitlist": `⏳ <b>Candidate Pools</b>
🗓️ <b>Needs Interview Slot</b> — candidates who could not book an interview time.
📍 <b>Location Reserve</b> — candidates saved for a location that is currently full.
👉 Add interview slots, then notify the Needs Interview Slot pool.`,
  "hr-label-waitlist-empty": `Everyone is scheduled! 🎉`,
  "hr-label-waitlist-location-full-header": `📍 Location reserve`,
  "hr-label-waitlist-no-slot-header": `📅 Needs interview slot`,
  "hr-btn-assign-time": `🗓️ Schedule`,
  "hr-label-no-offline-staging": `No one in offline staging. 🌸`,
  "hr-btn-passed": `✅ Pass`,
  "hr-btn-failed": `❌ Fail`,
  "hr-info-staging-success-cand": `✅ <b>Стажування пройдено</b>
Ти чудово впоралася на локації 💛
Лишився останній крок перед офіційним графіком — дані для договору NDA.
Натисни кнопку нижче, щоб заповнити.`,
  "hr-ans-status-updated-success": `Status updated: Success! 🎉`,
  "hr-btn-schedule-created": `✅ Schedule Ready`,
  "hr-info-broadcast-confirm": (p: { city: string | number, count: string | number }) => `🌆 City: <b>${p.city}</b>
👥 Candidates in queue: <b>${p.count}</b>
Are you sure you want to send invitations to all these candidates?`,
  "hr-btn-yes-send-all": `✅ Yes, Send All`,
  "hr-ans-broadcast-started": `Broadcast started... ⏳`,
  "hr-btn-invite-individual": `📩 Invite to Interview`,
  "hr-info-broadcast-done": (p: { count: string | number, city: string | number }) => `📢 Broadcast finished! Successfully sent ${p.count} invitations in ${p.city}. 🚀`,
  "hr-label-waitlist-none": `Waitlist is empty 🌸`,
  "hr-info-waitlist-broadcast-confirm": (p: { locationName: string | number, count: string | number }) => `🏢 Location: <b>${p.locationName}</b>\n⏳ Candidates in reserve: <b>${p.count}</b>\n\nSend invitation to all candidates in reserve for this location? ✨`,
  "hr-ans-waitlist-broadcast-started": `Waitlist broadcast started... ⏳`,
  "hr-info-waitlist-broadcast-item": (p: { fullName: string | number, locationName: string | number }) => `Привіт, ${p.fullName} 💛
На локації <b>${p.locationName}</b> з’явилося вільне місце.
Ми готові запросити тебе на коротку online-співбесіду у Google Meet. Скоріше обирай зручний час за кнопкою нижче, поки його не забронювали інші — і я одразу надішлю посилання на зустріч!`,
  "hr-info-waitlist-broadcast-done": (p: { count: string | number, locationName: string | number }) => `📢 Broadcast finished! Invited ${p.count} girls to ${p.locationName}. 🚀`,
  // Постійна тема в чаті підтримки (spec 2026-10-08): без «запитів» і «тікетів» —
  // просто розмова з підтримкою в цьому чаті.
  "support-thread-ack": `Передали в підтримку — відповідь прийде сюди.`,
  // Автопілот помічника у вихідні менеджерки (spec 2026-12-16 «Autopilot: правила»).
  "support-ai-auto-footer": `🤖 Автовідповідь. Якщо не допомогло — напиши, передамо черговому.`,
  "support-ai-hold-urgent": `Передали черговому, відповімо якнайшвидше 💛`,
  // `day` — найближчий день людей у знахідному відмінку: «неділю», «суботу» (autopilot.ts).
  "support-ai-hold-normal": (p: { day: string }) => `Передали в підтримку. Відповімо в ${p.day} зранку 💛`,
  // Утримання вже в день людей (пізня job з автопілота) чи автопілот щодня — без дня.
  "support-ai-hold-normal-soon": `Передали в підтримку. Відповімо найближчим часом 💛`,
  "support-thread-failed": `❌ Не вдалося передати повідомлення в підтримку. Спробуй ще раз за хвилину.`,
  "support-thread-entry": `<b>Напиши сюди — передамо в підтримку.</b>
Можна текстом, фото або кружечком.`,
  "support-thread-task-entry": (p: { task: string }) => `❓ <b>Уточнення по завданню:</b>
<i>«${p.task}»</i>

Напиши, що саме незрозуміло, — передамо в підтримку.`,
  "support-thread-unsupported": `Такий формат не вийде передати в підтримку. Напиши текстом або надішли фото.`,
  "support-thread-inactive-alert": `Кабінет закрито. Напиши сюди — передамо в підтримку.`,
  "support-ans-already-processing": `Твій запит уже обробляється 💛`,
  "support-info-already-open": `<b>Твій діалог з куратором вже відкритий.</b>
Просто напиши повідомлення сюди, і я миттєво передам його кураторам. ✨`,
  "support-ask-issue": `<b>Пиши все, що тебе турбує 💛</b>
Опиши питання або ситуацію одним повідомленням — передам кураторам.
<i>Можна текстом, фото або кружечком.</i>`,
  "support-ans-assigned": (p: { ticketId: string | number }) => `✅ You assigned ticket #${p.ticketId} to yourself`,
  "support-info-assigned-to-user": `✅ <b>Твоє повідомлення вже в роботі</b>
Зачекай, будь ласка, ми вже вивчаємо деталі і скоро відповімо.`,
  "support-ans-already-closed": `Ticket already closed.`,
  "support-ask-reply": `💬 <b>Write response to photographer:</b>
Ticket will be closed after sending.`,
  "support-ans-urgent-status": (p: { ticketId: string | number, status: string | number }) => `Ticket #${p.ticketId} marked as ${p.status}`,
  "support-ans-user-not-found": `User not found.`,
  "support-info-transferred-dm": (p: { urgent: boolean, ticketId: string | number, name: string | number, location: string | number }) => `<b>${p.urgent ? "Urgent ticket" : "Ticket"} #${p.ticketId} transferred to you</b>

${p.name}
${p.location}
In progress`,
  "support-btn-go-to-topic": `Go to topic`,
  "support-ans-transferred": (p: { adminName: string | number }) => `✅ Transferred to ${p.adminName}`,
  "support-ans-closed": `Ticket closed! ✖️`,
  "support-info-closed-by-user": `🔒 User closed the ticket.`,
  "support-info-closed-by-admin": `🔒 Curator closed the ticket.`,
  "support-info-closed-notice": `<b>Ми закрили твій запит.</b> Дякуємо за довіру! 🌸`,
  "support-info-no-active-ticket": `ℹ️ <b>У тебе наразі немає відкритого запиту.</b>
Якщо виникло питання або потрібна допомога — натисни кнопку нижче, щоб створити новий запит.`,
  "support-btn-write-to-support": `🤍 Написати в сапорт`,
  "support-error-not-found": `⚠️ Ticket not found.`,
  "support-info-reply-from-admin": (p: { text: string | number }) => `💬 <b>Відповідь куратора:</b>
${p.text}`,
  "support-error-reply-failed": `❌ Error sending reply.`,
  "support-info-ticket-created": `✅ <b>Твій запит створено</b>
Отримали повідомлення — скоро відповімо 💛
<i>Можеш писати сюди далі, якщо захочеш щось додати.</i>`,
  "support-info-clarification-sent": `✅ <b>Питання по задачі відправлено!</b> 📤
Куратор отримав твій запит і скоро відпише. Очікуй сповіщення! ⏳`,
  "support-info-clarification-closed": `✅ <b>Питання по задачі закрито.</b> 🌸`,
  "support-error-topic-failed": (p: { ticketId: string | number, error: string | number }) => `🆘 Error creating topic for Ticket #${p.ticketId}. Error: ${p.error}
Please check bot permissions (Manage Topics).`,
  "support-info-restored-ticket": (p: { ticketId: string | number, fullName: string | number, username: string | number, issueText: string | number }) => `<b>Restored ticket #${p.ticketId}</b>
👤 <b>${p.fullName}</b> (@${p.username})
📄 <i>${p.issueText}</i>`,
  "support-btn-close": `🔒 Close`,
  "support-btn-force-close": `🔒 Force Close`,
  "support-ans-force-closed": `✅ Ticket closed (no notification)`,
  "support-info-force-closed": (p: { ticketId: string | number }) => `✅ Ticket #${p.ticketId} force closed.`,
  "support-error-delivery-failed": `❌ Failed to deliver message (bot blocked).`,
  "admin-panel-title": `<b>PlayPhoto</b>`,
  "admin-panel-summary": (p: { photographers: number; locations: number }) => `${p.photographers} ${p.photographers === 1 ? "photographer" : "photographers"} · ${p.locations} ${p.locations === 1 ? "location" : "locations"}`,
  "support-panel-overdue": (p: { overdue: number }) => p.overdue > 0 ? `${p.overdue} overdue ${p.overdue === 1 ? "task" : "tasks"}` : `No overdue tasks`,
  "support-panel-action": `Choose action:`,
  "staff-search-title": `🔎 <b>Staff Search</b>`,
  "staff-search-prompt": `Enter staff name or phone:`,
  "staff-search-wait": `⏳ Searching...`,
  "staff-search-not-found": `❌ Staff member not found.`,
  "status-SCREENING": `Screening`,
  "status-INTERVIEW_SCHEDULED": `Interview Scheduled`,
  "status-INTERVIEW_COMPLETED": `Interview Completed`,
  "status-DECISION_PENDING": `Decision Pending`,
  "status-ACTIVE": `Active`,
  "status-WAITLIST": `Waitlist`,
  "status-REJECTED": `Rejected`,
  "status-HIRED": `Hired`,
  "status-ACCEPTED": `Accepted (Offer)`,
  "status-NOSHOW": `No Show`,
  "status-TRAINING_SCHEDULED": `Training Scheduled`,
  "status-TRAINING_COMPLETED": `Training Completed`,
  "status-OFFLINE_STAGING": `Offline Staging`,
  "status-AWAITING_FIRST_SHIFT": `Awaiting First Shift`,
  "admin-profile-section-basics": `<b>PROFILE</b>`,
  "admin-profile-section-selection": `<b>RECRUITMENT (HR)</b>`,
  "admin-profile-section-training": `<b>TRAINING (MENTOR)</b>`,
  "admin-profile-section-current": `<b>CURRENT STAGE</b>`,
  "admin-profile-materials": `Training Materials:`,
  "admin-profile-test-passed": `Training Test:`,
  "admin-profile-status-sent": `Sent`,
  "admin-profile-status-not-sent": `Not sent`,
  "admin-profile-status-passed": `Passed`,
  "admin-profile-status-waiting": `Waiting`,
  "admin-profile-title-self": `<b>Your PlayPhoto Profile</b>`,
  "admin-profile-title-other": `<b>Staff Profile</b>`,
  "admin-profile-candidate-title": `<b>Candidate Profile</b>`,
  "admin-profile-name": `Name:`,
  "admin-profile-phone": `Phone:`,
  "admin-profile-locations": `Locations:`,
  "admin-profile-age": `Age:`,
  "admin-profile-city": `City:`,
  "admin-profile-source": `Source:`,
  "admin-profile-appearance": `Appearance:`,
  "admin-profile-status": `Status:`,
  "admin-profile-interview-time": `Time (Interview):`,
  "admin-profile-telegram": `Telegram:`,
  "admin-profile-meet-interview": `Meet (Interview):`,
  "admin-profile-meet-training": `Meet (Training):`,
  "admin-profile-staging-date": `Staging Date:`,
  "admin-profile-decision-hr": `HR Decision:`,
  "admin-profile-notification-sent": `Broadcast Status:`,
  "admin-profile-notification-status-sent": `Sent`,
  "admin-profile-notification-status-pending": `Pending (6h wait)`,
  "admin-profile-decision-accepted": `ACCEPTED`,
  "admin-profile-decision-rejected": `REJECTED`,
  "admin-profile-select-action": `Select action:`,
  "admin-bday-scan-start": `Scanning birthdays...`,
  "admin-bday-check-complete": `Check complete.`,
  "admin-shifts-none": `No shifts found for this day.`,
  "admin-staff-none-loc": `Staff not assigned.`,
  "admin-history-only-super": `Super Admin only.`,
  "admin-history-no-selection": `No user selected.`,
  "admin-history-user-not-found": `User not found.`,
  "admin-history-empty": `Chat history is empty.`,
  "admin-history-caption": (p: { name: string | number, count: string | number }) => `Chat history: ${p.name} (${p.count} records)`,
  "admin-main-team": `Team`,
  "admin-main-finance": `Finance`,
  "admin-main-system": `System`,
  "admin-main-logistics": `Logistics`,
  "admin-header-role": (p: { role: string | number }) => `Role: ${p.role}`,
  "admin-header-balance": (p: { balance: string | number }) => `Balance: ${p.balance} UAH`,
  "admin-bday-menu-title": `<b>Birthdays</b>`,
  "admin-bday-select-month": `Select month:`,
  "admin-bday-btn-all-months": `All Months`,
  "admin-bday-no-birthdays": (p: { monthName: string | number }) => `No birthdays in ${p.monthName}.`,
  "admin-bday-no-staff": `No staff with birth dates.`,
  "admin-bday-header-month": (p: { monthName: string | number }) => `<b>Birthdays — ${p.monthName}</b>`,
  "admin-bday-header-all": `<b>Birthdays</b>`,
  "admin-topic-btn-fwd": `Fwd to Kuznetsov`,
  "admin-topic-btn-close": `Close Topic`,
  "admin-topic-ans-closed": `Topic closed`,
  "admin-topic-ans-fwd-ok": `Forwarded to Kuznetsov`,
  "admin-topic-info-fwd": `<b>Forwarded from Admin</b>`,
  "admin-topic-info-outgoing": `<i>Outgoing message from Admin</i>`,
  "admin-topic-task-prefix": `<b>TASK:</b>\n`,
  "admin-ticket-summary-header": (p: { id: string | number }) => `<b>Ticket #${p.id}</b>`,
  "admin-ticket-summary-status": (p: { status: string | number }) => `Status: ${p.status}`,
  "admin-ticket-summary-created": (p: { date: string | number }) => `Created: ${p.date}`,
  "admin-ticket-summary-author": (p: { name: string | number }) => `Author: ${p.name}`,
  "admin-ticket-summary-urgent": `<b>URGENT</b>`,
  "admin-ticket-summary-issue": `<b>Issue:</b>`,
  "admin-ticket-summary-result": `<b>Result:</b>`,
  "admin-ticket-status-new": `New`,
  "admin-ticket-status-inprogress": `In Progress`,
  "admin-ticket-status-closed": `Closed`,
  "admin-ticket-not-found": `Ticket not found.`,
  "admin-ops-back": `Back`,
  "admin-staging-title": `<b>Offline Staging</b>`,
  "admin-staging-select": `Select candidate to assign staging:`,
  "admin-staging-none": `No candidates for staging`,
  "admin-staging-details-date": `Set Staging Date`,
  "admin-staging-details-date-confirm": `Confirm/Change Date`,
  "admin-staging-details-partner": `Choose Partner`,
  "admin-staging-details-back": `Back`,
  "admin-staging-ask-date": `Enter staging date (DD.MM.YYYY):`,
  "admin-staging-partner-title": `<b>Partner Selection</b>`,
  "admin-staging-partner-loc": (p: { location: string | number }) => `Location: <b>${p.location}</b>`,
  "admin-staging-partner-none": `No active photographers on location`,
  "admin-staging-ans-partner-ok": (p: { name: string | number }) => `Partner assigned: ${p.name}`,
  "admin-staging-ans-assigned": (p: { name: string | number }) => `<b>Assigned!</b>\n\nPartner: ${p.name}\nBoth notified.`,
  "admin-staging-select-loc-title": `<b>Select Staging Location:</b>`,
  "admin-staging-select-loc-hint": `(May differ from candidate preference)`,
  "admin-staging-select-loc-filter-hint": `<b>Select Location:</b>
(City or spot for filtering)`,
  "admin-staging-details-time": (p: { time: string | number }) => `Time: ${p.time}`,
  "admin-staging-details-loc": (p: { loc: string | number }) => `Place: ${p.loc}`,
  "admin-staging-ask-custom-time": `<b>Enter custom staging time:</b>\n\nExample: 12:00-14:30`,
  "admin-staging-err-select-loc": `Select location first!`,
  "admin-staging-success-title": `<b>Success!</b>`,
  "admin-staging-success-msg": (p: { partner: string | number, candidate: string | number, time: string | number, location: string | number }) => `Photographer <b>${p.partner}</b> assigned as partner for <b>${p.candidate}</b> at ${p.time} in ${p.location}.`,
  "admin-staging-partner-active-title": `Photographers with shifts today:`,
  "admin-staging-partner-none-assigned": `No location selected`,
  "admin-staging-back-btn": `Back`,
  "admin-staging-active-none": `No active staging`,
  "admin-staging-ready-none": `No one waiting for schedule`,
  "admin-staging-label-unassigned": (p: { count: string | number }) => `Unassigned (${p.count})`,
  "admin-staging-label-active": (p: { count: string | number }) => `Active Staging (${p.count})`,
  "admin-staging-label-ready": (p: { count: string | number }) => `Ready for Schedule (${p.count})`,
  "admin-staging-header-active": `<b>Active Staging</b>\nSelect candidate to record results:`,
  "admin-staging-header-ready": `<b>Waiting for Schedule</b>\nSelect candidate to finalize hiring:`,
  "admin-staging-unnamed": `Unnamed`,
  "admin-staging-card-location": (p: { loc: string | number }) => `Location: ${p.loc}`,
  "admin-staging-card-partner": (p: { partner: string | number }) => `Partner: ${p.partner}`,
  "admin-staging-card-result": `Staging result:`,
  "admin-staging-card-status-pass": `Staging Passed`,
  "admin-staging-card-status-docs": `Documents received`,
  "admin-staging-card-final-step": `Final step: confirm that the schedule is created.`,
  "admin-btn-schedule-created": `Schedule Created`,
  "admin-ans-success-notified": `Success recorded! Candidate notified.`,
  "admin-ans-success-hired": `Success! Photographer hired.`,
  "admin-search-staff-not-found": `Staff member not found.`,
  "admin-search-cand-prompt": `Enter Name, Surname or Username to search candidate:`,
  "admin-search-staff-prompt": `Enter Name or Surname of staff member to search:`,
  "admin-search-no-results": `No one found.`,
  "admin-search-no-name": `Unnamed`,
  "admin-msg-success": `Message sent to photographer and logged.`,
  "admin-msg-err-delivery": `Send Error: bot blocked or invalid ID.`,
  "admin-btn-main-menu": `Main Menu`,
  "admin-ans-gen-report": `Generating report...`,
  "broadcast-ans-success": `✅ Суперово! Твоє підтвердження отримано. Гарного дня! ✨`,
  "broadcast-ans-decline": `Бачу, що виникли запитання. Напиши деталі сюди — команда допоможе 💛`,
  "broadcast-ask-decline-reason": `<b>Напиши, будь ласка, причину, чому ти не згодна:</b>\n\nТвоє повідомлення буде передано кураторам у вигляді тікета, і вони зв’яжуться з тобою найближчим часом.`,
  "broadcast-popup-not-found": `⚠️ Не вдалося знайти цю розсилку.`,
  "broadcast-popup-no-pending-confirm": `⚠️ Для тебе тут немає активного підтвердження.`,
  "broadcast-popup-no-pending-decline": `⚠️ Для тебе тут немає активної відповіді.`,
  "broadcast-popup-already-confirmed": `✅ Ти вже підтвердила ознайомлення.`,
  "broadcast-popup-already-declined": `ℹ️ Ти вже позначила, що маєш заперечення.`,
  "broadcast-popup-confirmed": `✅ Підтвердження зафіксовано.`,
  "broadcast-popup-open-decline-form": `✍️ Відкриваю форму для пояснення.`,
  "broadcast-sent-count": (p: { count: string | number }) => `✅ Broadcast sent to ${p.count} recipients!`,
  "admin-err-insufficient-perms": `Insufficient permissions.`,
  "admin-prompt-number": `Enter a number.`,
  "admin-success-need-updated": (p: { count: string | number }) => `Location need updated: ${p.count}`,
  "admin-success-city-updated": (p: { city: string | number }) => `City changed to: ${p.city}`,
  "admin-success-date-saved": (p: { date: string | number }) => `First shift date saved: ${p.date}\n\nNow choose a partner in the menu.`,
  "admin-success-time-updated": (p: { time: string | number }) => `Staging time changed to: ${p.time}.\n\nNow choose a partner to finish.`,
  "admin-pref-stats-title": `<b>Schedule Preferences Status</b>`,
  "admin-pref-stats-date": (p: { date: string | number }) => `Broadcast Date: <b>${p.date}</b>`,
  "admin-pref-stats-confirmed": (p: { count: string | number }) => `<b>CONFIRMED (${p.count}):</b>`,
  "admin-pref-stats-declined": (p: { count: string | number }) => `<b>DECLINED (${p.count}):</b>`,
  "admin-pref-stats-pending": (p: { count: string | number }) => `<b>PENDING (${p.count}):</b>`,
  "admin-pref-stats-none": `<i>none yet</i>`,
  "admin-pref-stats-all-filled": `<i>all filled!</i>`,
  "admin-pref-stats-err-not-found": `No active preference broadcast found.`,
  "admin-ans-already-processing": `Your request is already being processed!`,
  "admin-btn-refresh": `Refresh`,
  "admin-btn-home": `Menu`,
  "admin-err-access-denied": `Access denied (Main Admin only)`,
  "admin-staging-candidate-not-found": `Candidate not found.`,
  "stats-funnel-title": `📊 <b>PlayPhoto Recruitment Funnel</b>`,
  "stats-funnel-city": (p: { city: string | number }) => `📍 City: <b>${p.city}</b>`,
  "stats-funnel-total": (p: { count: string | number }) => `📥 Total in DB: <b>${p.count}</b>`,
  "stats-funnel-header-status": `<b>Current Statuses:</b>`,
  "stats-funnel-header-conv": `<b>Funnel Conversion:</b>`,
  "stats-funnel-weekly": (p: { count: string | number }) => `📆 Last 7 days: <b>+${p.count}</b> new apps`,
  "stats-funnel-item-screening": (p: { count: string | number }) => `⬜️ Screening (New): ${p.count}`,
  "stats-funnel-item-waitlist": (p: { count: string | number }) => `⏳ Waitlist: ${p.count}`,
  "stats-funnel-item-manual": (p: { count: string | number }) => `💍 Manual Review (tattoo): ${p.count}`,
  "stats-funnel-item-interview-sch": (p: { count: string | number }) => `📅 Interview Scheduled: ${p.count}`,
  "stats-funnel-item-interview-comp": (p: { count: string | number }) => `✅ Interview Conducted: ${p.count}`,
  "stats-funnel-item-decision": (p: { count: string | number }) => `⚖️ Waiting Decision: ${p.count}`,
  "stats-funnel-item-accepted": (p: { count: string | number }) => `🎉 Accepted (Offer): ${p.count}`,
  "stats-funnel-item-training": (p: { count: string | number }) => `🎓 In Training: ${p.count}`,
  "stats-funnel-item-staging": (p: { count: string | number }) => `📸 Offline Staging: ${p.count}`,
  "stats-funnel-item-hired": (p: { count: string | number }) => `💼 Hired: ${p.count}`,
  "stats-funnel-item-rejected": (p: { count: string | number }) => `❌ Rejected: ${p.count}`,
  "stats-funnel-conv-app-acc": (p: { percent: string | number }) => `App → Accepted: <b>${p.percent}%</b>`,
  "stats-funnel-conv-int-acc": (p: { percent: string | number }) => `Interview → Accepted: <b>${p.percent}%</b>`,
  "admin-err-super-admin-only": `Main Admin only`,
  "admin-timeline-history-caption": `Full User History`,
  "btn-cancel": `✖️ Cancel`,
  "btn-back": `⬅️ Back`,
  "admin-btn-pass": `Pass`,
  "admin-btn-fail": `Fail`,
  "admin-finance-balances": `Balances`,
  "admin-finance-report": `Report & Sync`,
  "admin-finance-sync-dds": `Sync with DDS`,
  "admin-finance-statement": `7-day Statement`,
  "admin-finance-collecting": `Collecting data...`,
  "admin-finance-gen-statement": (p: { fopKey: string | number }) => `Generating 7-day statement (${p.fopKey})...`,
  "admin-finance-syncing-dds": (p: { date: string | number }) => `Syncing DDS for ${p.date}...`,
  "admin-stats-general": `General Stats`,
  "admin-stats-by-city": `By Cities`,
  "admin-stats-select-city": `<b>Select city to view stats:</b>`,
  "admin-stats-no-data": `No city data found`,
  "admin-sys-tasks": `Tasks Dashboard`,
  "admin-sys-broadcast": `Broadcasts`,
  "admin-sys-back": `Back`,
  "admin-sys-err-tasks": (p: { error: string | number }) => `Error opening tasks dashboard: ${p.error}`,
  "admin-tasks-title": (p: { date: string | number }) => `<b>Tasks Dashboard | ${p.date}</b>`,
  "admin-tasks-no-tasks": `No tasks for this date.`,
  "admin-tasks-urgent": `\n<b>URGENT:</b>\n`,
  "admin-tasks-loc-unknown": `Not set`,
  "admin-tasks-next": `Next`,
  "admin-tasks-history": `History`,
  "admin-tasks-new": `New Task`,
  "admin-tasks-details-title": `**Task Details**`,
  "admin-tasks-whom": (p: { name: string | number }) => `**To:** ${p.name}`,
  "admin-tasks-date": (p: { date: string | number, deadline: string | number }) => `**Date:** ${p.date}${p.deadline}`,
  "admin-tasks-date-soon": `Next shift`,
  "admin-tasks-city": (p: { city: string | number }) => `**City:** ${p.city}`,
  "admin-tasks-location": (p: { location: string | number }) => `**Location:** ${p.location}`,
  "admin-tasks-text": (p: { text: string | number }) => `**Text:**\n> ${p.text}`,
  "admin-tasks-has-file": `**Has attachment**`,
  "admin-tasks-status-label": (p: { status: string | number }) => `**Status:** ${p.status}`,
  "admin-tasks-status-done": `Completed`,
  "admin-tasks-status-pending": `Pending`,
  "admin-tasks-btn-toggle": `Toggle Status`,
  "admin-tasks-btn-view-file": `View Attachment`,
  "admin-tasks-btn-msg-staff": `Message Staff`,
  "admin-tasks-btn-delete": `Delete Task`,
  "admin-tasks-btn-back-list": `Back to List`,
  "admin-tasks-ans-not-found": `Task not found`,
  "admin-tasks-ans-toggled": `Status updated`,
  "admin-tasks-del-conf": `**Are you sure you want to delete this task?**`,
  "admin-tasks-del-yes": `Yes, delete`,
  "admin-tasks-del-no": `Cancel`,
  "admin-tasks-ans-deleted": `Task deleted`,
  "admin-tasks-calendar-title": `**Select date to view tasks:**`,
  "hr-hub-title": `🚀 <b>HR Hub</b>`,
  "list-header-attention": `👇 NEED ATTENTION`,
  "list-header-upcoming": `🕒 UPCOMING`,
  "list-header-completed": `✅ COMPLETED`,
  "list-header-new": `🆕 NEW`,
  "list-header-waitlist": `⏳ RESERVE (SOS)`,
  "month-1": `January`,
  "month-2": `February`,
  "month-3": `March`,
  "month-4": `April`,
  "month-5": `May`,
  "month-6": `June`,
  "month-7": `July`,
  "month-8": `August`,
  "month-9": `September`,
  "month-10": `October`,
  "month-11": `November`,
  "month-12": `December`,
  "hr-ans-user-not-linked": "Candidate not linked",
  "hr-ans-offer-sent-now": "Offer sent NOW",
  // Тексти кандидаткам переїхали до constants/candidate-texts.ts (09.09.2026).
  // Вони жили тут серед адмінських рядків і тому не потрапили під вичитку
  // воронки: залишалися на «ти», з емодзі на поганих новинах. Нових
  // кандидатських рядків у цьому файлі бути не повинно — див. AGENTS.md.
  "support-status-urgent": "🔴 Urgent",
  "support-status-normal": "🟢 Normal",
  "support-ans-ticket-closed": "Ticket closed! ✖️",
  "support-error-ticket-not-found": "⚠️ Ticket not found.",
  "support-info-admin-reply-to-topic": (p: { replyText: string | number }) => `💬 <b>Response:</b> \n${p.replyText}`,
  "staff-deactivated-shield": `<b>Account Inactive</b>\nAccess to PlayPhoto services has been discontinued.`,
  // «Зміна» в текстах графіка — лише робочий день; дія — «оновлено»: заголовок
  // «Термінова зміна у графіку» поруч із «4 зміни» читався подвійно (12.10.2026).
  // Рядки подій — formatChangeLine у utils/format-schedule-message.ts: один стиль
  // і для сповіщення з місяцем, і для термінового.
  "schedule-notif-normal-title": `🗓 <b>Графік оновлено</b>`,
  "schedule-notif-urgent-title": `🚨 <b>Терміново: графік оновлено</b>`,
  // Для тієї, хто просила підміну, це добра новина, а не аварія: заголовок
  // «Термінова зміна у графіку» і «➖ Знято зміну» читалися як те, що зміну
  // забрали. Ім’я кажемо, бо саме його вона спитає першим — кому передати
  // ключі й кого набрати; без імені — без здогадок про стать.
  "schedule-notif-replacement-found-title": `✅ <b>Підміну знайдено</b>`,
  "schedule-notif-replacement-given": (p: { shift: string | number; name?: string | undefined }) =>
    `${p.shift}\n` +
    (p.name ? `Зміну бере ${p.name}. ` : `Зміну передано колезі. `) +
    `Цей день у тебе тепер вільний.`,
  // Без знімка зміни: обіцяти «деталі уточнюються» не можна — ніхто їх не
  // надішле. Подробиці є лише в «Мій графік».
  "schedule-notif-added-unknown": `Нова зміна — подробиці в «Мій графік».`,
  "schedule-notif-removed-unknown": `Знято зміну — подробиці в «Мій графік».`,
  "schedule-notif-updated-unknown": `Зміну оновлено — подробиці в «Мій графік».`,
  // Підсумок, коли місяць прочитати не вдалося: число подій тут не пишемо —
  // «Всього змін: 19» читалося як 19 робочих днів.
  "schedule-notif-see-schedule": `Повний графік — у «Мій графік».`,
  "schedule-notif-btn-schedule": `🗓 Мій графік`,
  // Та сама назва, що в меню: людина шукає підміну під одним іменем.
  "schedule-notif-btn-replacement": `🔁 Шукати підміну`,
  "schedule-notif-ans-confirmed": `Дякуємо! Підтвердження записали 💛`,
  "schedule-notif-ans-declined": `Дякуємо, відповідь записали. Щоб змінити цю зміну, напиши в підтримку.`,
  "schedule-notif-ans-expired": `Це сповіщення вже неактуальне.`,

  // Щит устаревших кнопок (handlers/index.ts). Было по-английски — «This
  // button is outdated. Updating menu... ✨» — посреди украинского бота.
  // Спливашка узкая, поэтому действие идёт первым (docs/tone-of-voice.md, §4).
  "stale-button-popup": `Відкриваю актуальне меню — ця кнопка вже застаріла.`,
  // Было «Зверніться … 🌸»: «ви» посреди «ти» и эмодзи в отказе (§1, §3).
  "stale-button-deactivated-popup": `Твій акаунт деактивовано. Якщо це помилка — звернись до адміністратора.`,
  "schedule-notif-ans-unavailable": `Спробуй ще раз за хвилину.`,
  /** Плашка з кнопкою «ОК» — місця більше, тому тут і куди звертатися. */
  "schedule-notif-ans-unavailable-alert": `Не вдалося зберегти відповідь.

Спробуй ще раз за хвилину. Якщо не вийде — напиши в підтримку.`,
  // Сбор пожеланий на следующий месяц.
  //
  // Тон дружелюбно-нейтральный: сообщение приходит одному человеку двенадцать
  // раз в год, и бодрость, которая умиляет в первый раз, на пятый раздражает.
  // Родовых форм нет — словарь фотографов их не использует, а состав команды
  // может смениться. Термин «підміна», как во всех остальных текстах.
  "staff-preferences-invite": (p: { monthName: string; deadline: string }) => `📅 <b>Графік на ${p.monthName}</b>

Привіт! Збираємо побажання на наступний місяць.
Познач дні, коли не зможеш вийти — врахуємо їх, коли будемо складати графік.

Заповнити треба до ${p.deadline}.`,

  // Последствие названо здесь, а не в первом сообщении: угроза в приглашении
  // портит тон, а до дедлайна ещё есть время.
  //
  // Последствие — то, что происходит на деле: генератор не ставит смены тому,
  // кто не ответил (`schedule-generator.ts` в вебаппе, «не ответивший — не
  // кандидат»). Прежнее «зміни можуть випасти на незручні дні» обещало место в
  // графике, которого не будет, и молчать выглядело безопасно.
  //
  // Без эмодзи: графік — сухой регистр (docs/tone-of-voice.md, §2).
  "staff-preferences-reminder": (p: { monthName: string; deadline: string }) => `Нагадуємо про побажання на ${p.monthName}.

Останній день — ${p.deadline}. Графік складаємо з тих, хто відповів: якщо не встигнеш, у графіку на ${p.monthName} тебе не буде.

Можеш виходити будь-коли — натисни «Заповнити зараз», потім «Немає побажань» і «Зберегти».`,

  // Запасной текст для строки без дедлайна: у сбора пожеланий `pingUntil` есть
  // всегда, но пингер не должен молчать или врать, если его нет.
  "staff-preferences-reminder-undated": `Нагадуємо про побажання на наступний місяць.

Графік складаємо з тих, хто відповів. Можеш виходити будь-коли — натисни «Заповнити зараз», потім «Немає побажань» і «Зберегти».`,

  // Человеку без ограничений иначе незачем нажимать хоть что-то, и он попадёт
  // в список забывших вместе с теми, кто правда забыл.
  "staff-preferences-no-limits-hint": `Можеш виходити будь-коли цього місяця?
Просто натисни «Готово» — так ми знатимемо, що ти в курсі.`,

  // Сюда попадает и опоздавший, и тот, кто подал раньше и хочет поправить.
  // Прежний текст обещал первому график и підміну в нём — но без поданных
  // пожеланий генератор его не ставит, и підміняти нечего. Путь для обоих
  // один — підтримка; кнопка «Написати в підтримку» идёт рядом с текстом.
  "staff-preferences-window-closed": (p: { monthName: string }) => `Збір побажань на ${p.monthName} уже закрито.

Якщо потрібно щось змінити — звернись у підтримку.`,

  "staff-preferences-btn-support": `Написати в підтримку`,

  // «Спробуйте» было из словаря кандидатов: флоу пожеланий везде на «ти».
  "staff-preferences-save-failed": `Не вдалося зберегти побажання. Спробуй ще раз — якщо не вийде, звернись у підтримку.`,

  "staff-preferences-already-saved": `Побажання вже збережені.`,
  "staff-preferences-check-before-save": `Перевір дні й натисни «Зберегти» ще раз.`,
  "staff-preferences-day-unavailable": `Цей день не можна вибрати.`,
  "staff-preferences-comment-too-long": (p: { max: number; length: number }) => `Коментар задовгий: ${p.length} символів, а можна до ${p.max}. Скороти й надішли ще раз.`,

  /**
   * Сповіщення про нове завдання — спільне для всіх трьох майстрів
   * постановки (з дашборду задач, з профілю співробітниці, масове). Раніше
   * кожен майстер малював власний текст, і той самий факт звучав по-різному
   * залежно від того, яким адмінським екраном скористалися.
   *
   * Формулювання взяте з дашборду/масового майстра (було в task-creation.ts
   * і task-bulk.ts, ідентичне байт-у-байт) — воно тепліше й персональніше
   * («Бажаю успіхів! Ти впораєшся!»), ніж сухіше "📋 Нове завдання на
   * {date}!" з task-flow.ts. Дедлайн і completionHint — окремі опційні шматки,
   * щоб не плодити варіанти самого шаблону.
   *
   * Рівно один емоційний емодзі на весь текст (💖 в кінці) — правило
   * тестується в staff-texts-tone.test.ts. 📅 і ⏰ — маркери полів, а не
   * прикраса, тож заголовок і підказка про підтвердження обходяться без
   * власних емодзі.
   */
  "staff-task-notification": (p: { text: string; date: string; deadlineTime?: string | null; completionHint?: boolean }) => {
    const deadlineText = p.deadlineTime ? `\n⏰ Дедлайн: ${p.deadlineTime}` : "";
    const completionHint = p.completionHint
      ? `\n\n<b>Для завершення потрібно надіслати підтвердження в розділі «Мої завдання».</b>`
      : "";
    return `<b>Нове завдання!</b>\n\n${p.text}\n\n📅 Дата: ${p.date}${deadlineText}${completionHint}\n\nБажаю успіхів! Ти впораєшся! 💖`;
  },
  "staff-task-notification-btn-tasks": `📋 Мої завдання`,

  // Возврат доступа после RESTORE. Ссылка одноразовая, поэтому текст об этом
  // явно предупреждает — иначе человек может переслать её кому-то ещё,
  // рассчитывая, что она сработает снова.
  "access-restore-invite": (p: { link: string }) => `👋 <b>Вітаємо назад!</b>

Тобі знову відкрито доступ до команди PlayPhoto. Приєднуйся за посиланням нижче:

🔗 <a href="${p.link}">Приєднатися до каналу PlayPhoto</a>

Посилання одноразове й діє тільки для тебе ✨`,

  /**
   * Нагадування фотографу про зйомку ДН (план 4, docs/superpowers/specs/2026-10-07-shoots-bot-design.md
   * у репо вебаппа). Терміни — сухо, без емоційних емодзі; маркери 📍 📅 🕐 — структура.
   * Ім’я — клієнта і лише в позиції підпису: відмінювати не треба. Вільний текст сюди
   * приходить уже екранованим і обрізаним (escapeHtml + clip з utils/shoot-format.ts).
   */
  "shoot-task-block-title": `Зйомка`,
  "shoot-task-client": (p: { client: string }) => `Клієнт: ${p.client}`,
  "shoot-task-no-phone": `телефону ще немає — адміністратор додасть його.`,
  "shoot-task-phone-hidden": `телефон приховано.`,
  "shoot-task-child": (p: { name: string }) => `Іменинник: ${p.name}`,
  // Побажання — вільний текст адміністратора, часто в кілька рядків: цитата відділяє його від
  // службових рядків. Приходить уже екранованим.
  "shoot-task-notes": (p: { notes: string }) => `Побажання:\n<blockquote>${p.notes}</blockquote>`,
  "shoot-task-assigned-head": `Тобі призначено зйомку.`,
  "shoot-task-assigned-due": (p: { due: string }) =>
    `Фото — до ${p.due} включно. Надішли їх у касі цієї точки: «Надіслати фото».`,
  "shoot-task-photos-due-head": `Чекаємо фото зі зйомки.`,
  "shoot-task-term": (p: { due: string }) => `Термін — ${p.due} включно.`,
  "shoot-task-send-hint": `У касі точки натисни «Надіслати фото» — можна зі своєї зміни або зі зміни колеги.`,
  "shoot-task-due-today-head": `Сьогодні останній день, щоб надіслати фото.`,
  "shoot-task-overdue-head": (p: { days: string }) => `Термін минув ${p.days} тому, фото ще немає.`,
  "shoot-task-overdue-can-move": `Надішли фото з каси — зі своєї зміни або зі зміни колеги — або обери новий термін.`,
  "shoot-task-overdue-no-move": `Надішли фото з каси — зі своєї зміни або зі зміни колеги. Новий термін тепер призначає адміністратор — напиши в підтримку.`,
  "shoot-task-returned-head": `Фото повернули на доопрацювання.`,
  "shoot-task-returned-what": `Що виправити:`,
  "shoot-task-returned-due": (p: { due: string }) =>
    `Новий термін — ${p.due} включно. Виправ і надішли знову з каси.`,
  "shoot-task-due-changed-head": (p: { due: string }) => `Термін змінено: тепер до ${p.due} включно.`,
  "shoot-task-remind-that-day": `Нагадаю зранку в цей день.`,
  "shoot-task-unassigned": `Тебе знято з цієї зйомки — від тебе нічого не потрібно.`,
  "shoot-task-cancelled": `Зйомку скасовано — від тебе нічого не потрібно.`,
  // Лише коли payload каже, що шлях Б увімкнено (SHOOT_PHOTOS_SESSION_ENABLED у вебаппі).
  "shoot-task-path-b": `Якщо зміни немає — на екрані PIN-коду натисни «Надіслати фото ДН».`,
  // Ранкове повідомлення в день зйомки: рядок у нагадуванні про зміну, а без зміни — окреме
  // повідомлення з точкою. Час — інтервали з вебаппа, як у «Тобі призначено зйомку».
  "shoot-today-line": (p: { time: string }) => `🎂 ${p.time} — зйомка ДН`,
  "shoot-today-line-no-time": `🎂 Зйомка ДН`,
  "shoot-today-greeting": (p: { name: string }) => `👋 <b>Доброго ранку, ${p.name}!</b>`,
  "shoot-task-pick-due": (p: { current: string }) =>
    `Зараз термін — ${p.current}. Обери новий.\nПеренести можна один раз — далі лише через адміністратора.`,
  "shoot-task-confirm-due": (p: { due: string }) =>
    `Новий термін — ${p.due}?\nПісля цього змінити його зможе лише адміністратор.`,
  // Стан «Готово» після переносу: рядок стає на місце рядка терміну — одна дата в повідомленні.
  "shoot-task-due-moved": (p: { due: string }) => `Новий термін — ${p.due} включно. Нагадаю зранку в цей день.`,
  "shoot-task-returned-due-moved": (p: { due: string }) =>
    `Новий термін — ${p.due} включно. Виправ і надішли знову з каси. Нагадаю зранку в цей день.`,
  "shoot-task-btn-move": `Обрати інший термін`,
  "shoot-task-btn-confirm": `Так, перенести`,
  "shoot-task-btn-back": `Назад`,
  // Спливашки на кнопки: ≤ 45 символів, дія першою (staff-texts-callback-length.test.ts).
  "shoot-task-ans-not-yours": `Ця зйомка вже не твоя.`,
  "shoot-task-ans-cancelled": `Зйомку скасовано.`,
  "shoot-task-ans-received": `Фото вже на перевірці.`,
  "shoot-task-ans-moved": `Термін уже перенесено — напиши в підтримку.`,
  "shoot-task-ans-out-of-range": `Дата вже недоступна — обери іншу.`,
  "shoot-task-ans-retry": `Спробуй ще раз за хвилину.`,
  // Перенос, на який вебапп не встиг відповісти за час спливашки: результат перемалює повідомлення.
  "shoot-task-ans-moving": `Переношу — повідомлення оновиться.`,
  // Перенос відбувся, а повідомлення не вдалось перемалювати: дата — у спливашці (≤ 45 символів).
  "shoot-task-ans-moved-to": (p: { due: string }) => `Новий термін — ${p.due}.`,
  "shoot-task-support-prefix": (p: { line: string }) => `❓ <b>Питання по зйомці:</b>\n${p.line}`,
  "shoot-task-support-open-topic": (p: { line: string }) =>
    `❓ From a shoot reminder: ${p.line}`,

  /**
   * Пропозиція зйомки фотографам точки (частина C, таблиця «Сообщения части C» спеку у вебаппі).
   * Іде багатьом: лише точка, дата, інтервали, тривалість і ставка — ні клієнта, ні телефону.
   * Сума — сухо, без 💛. `location` приходить уже екранованим, `date` — «сб 16.03».
   */
  "shoot-offer-head": `🆕 Зйомка — можеш взяти.`,
  "shoot-offer-fee": (p: { amount: string }) => `Оплата — ${p.amount} грн.`,
  "shoot-offer-first-wins": `Хто перший погодиться — за тим і зйомка.`,
  // «Зйомка твоя» після «Беру»: далі тіло ASSIGNED без першого рядка.
  "shoot-offer-taken-head": `✅ Зйомка твоя.`,
  "shoot-offer-taken-undo-hint": `Якщо натиснула помилково — скасуй протягом 15 хвилин.`,
  // Правка доставленої пропозиції: кнопки знімаються, лишається один рядок.
  "shoot-offer-closed-taken": (p: { location: string; date: string }) => `Цю зйомку вже взяли: ${p.location}, ${p.date}.`,
  "shoot-offer-closed": (p: { location: string; date: string }) => `Пропозицію закрито: ${p.location}, ${p.date}.`,
  "shoot-offer-reopened": (p: { location: string; date: string }) =>
    `Зйомка на ${p.location} ${p.date} знову вільна — та, що погодилась, скасувала це одразу.\nЯкщо можеш — бери.`,
  // Правка «✅ Зйомка твоя» після її «Скасувати»: лише точка й час — ні клієнта, ні телефону.
  "shoot-offer-undone-head": `Скасовано, зйомка знову вільна.`,
  "shoot-offer-btn-take": `✅ Беру`,
  "shoot-offer-btn-decline": `🚫 Не можу`,
  "shoot-offer-btn-undo": `Скасувати`,
  // Спливашки на кнопки пропозиції: ≤ 45 символів (staff-texts-callback-length.test.ts).
  // Збій — спільний «shoot-task-ans-retry».
  "shoot-offer-ans-taken": `Зйомка твоя — деталі нижче.`,
  "shoot-offer-ans-already-taken": `Зйомку вже взяли — хтось був раніше 💛`,
  "shoot-offer-ans-declined": `Зрозуміло, дякуємо за відповідь 💛`,
  "shoot-offer-ans-started": `Зйомка вже почалась.`,
  "shoot-offer-ans-ineligible": `У тебе в цей час зміна або зйомка.`,
  "shoot-offer-ans-already-answered": `Ти вже відповіла на цю пропозицію.`,
  "shoot-offer-ans-undone": `Скасовано, зйомка знову вільна 💛`,
  // Плашка з «ОК» (show_alert), а не тост: вікно закрито назавжди, кнопка зникає.
  "shoot-offer-ans-undo-closed": `Скасувати вже не можна — напиши в підтримку.`,

  /**
   * Загальний екран збою для співробітниці — пара до candidate-error-generic
   * (на «ти»). Вибір за роллю — utils/error-screen-texts.ts. Раніше всім ішло
   * «Ой, щось пішло не так!» з 🐾 і ✨ (погоджено власником 01.10.2026).
   */
  "staff-error-generic": `<b>Не вдалося виконати дію</b>\n\nНатисни /start і спробуй ще раз.`,
  "staff-error-stale-screen": `Цей екран уже застарів. Натисни /start, щоб відкрити актуальне меню.`,
  /** Привʼязка Telegram до акаунта вебаппа: /start link_<код>. */
  "telegram-link-success": `Готово, акаунт PlayPhoto підключено. Тепер можна надсилати тест собі.`,
  "telegram-link-expired": `Посилання застаріло. Відкрий налаштування акаунта у вебзастосунку й натисни «Connect Telegram» ще раз.`,
  "telegram-link-already-linked": `Цей Telegram уже підключено до іншого акаунта.`,
  "telegram-link-unavailable": `Не вдалося підключити зараз. Спробуй ще раз за хвилину.`,

  /**
   * «Готівка і зарплата» (Посилання на оплату, етап 3). Гроші сухо, без емодзі.
   * Суми приходять уже відформатованими (`1 250 грн`, пробіли нерозривні),
   * рядки — уже екрановані. «До здачі» і «Ми винні тобі» — два окремі числа:
   * взаємозаліку немає.
   */
  "money-title": `<b>Готівка і зарплата</b>`,
  "money-hand-in": (p: { amount: string }) => `До здачі: ${p.amount}`,
  /** `more` — над рядком уже є суми до здачі з реквізитами; без них «ще» читалось би як залишок. */
  "money-unassigned": (p: { amount: string; more?: boolean }) =>
    `До здачі ${p.more ? "ще " : ""}${p.amount} — реквізити уточни в керівника.`,
  "money-salary-owed": (p: { amount: string }) => `Ми винні тобі: ${p.amount}`,
  /** Хоч один рядок має кнопку переказу. */
  "money-hand-in-hint": `Переказуй за кнопкою — сума й призначення вже вказані. Або скопіюй реквізити.`,
  /** Кнопок переказу немає — лише реквізити. */
  "money-hand-in-hint-requisites": `Скопіюй реквізити й переказуй зі своєї картки.`,
  "money-after-transfer": `Після переказу сума зникне, щойно гроші надійдуть.`,
  "money-all-clear": `Здавати нічого, і ми тобі нічого не винні.`,
  "money-requisites": (p: { amount: string; recipientName: string; iban: string; recipientCode: string; purpose: string }) =>
    `<b>Реквізити для переказу</b>\n\n` +
    `Сума: ${p.amount}\n` +
    `Отримувач: <code>${p.recipientName}</code>\n` +
    `IBAN: <code>${p.iban}</code>\n` +
    `Код отримувача: <code>${p.recipientCode}</code>\n` +
    `Призначення: <code>${p.purpose}</code>\n\n` +
    `Натисни на поле, щоб скопіювати. За 3 хвилини реквізити сховаються.`,
  "money-btn-pay": (p: { amount: string }) => `Переказати ${p.amount}`,
  /** Кілька рахунків — кнопки різняться сумою, інакше було б дві однакові «Реквізити». */
  "money-btn-requisites": (p: { amount?: string } = {}) => (p.amount ? `Реквізити на ${p.amount}` : `Реквізити`),
  "money-error": `Не вдалося завантажити суми. Спробуй ще раз за хвилину.`,
  "money-btn-retry": `Спробувати ще раз`,
  /** Профіль не пов'язаний із співробітником у вебаппі — повтор не допоможе. */
  "money-unavailable": `Розділ поки недоступний — звернись до керівника.`,
  /** Старе повідомлення меню після зміни розкладки кнопок: перемальовується, дія не виконується. */
  "staff-hub-menu-outdated": `Меню оновилося — натисни кнопку ще раз.`,
};
