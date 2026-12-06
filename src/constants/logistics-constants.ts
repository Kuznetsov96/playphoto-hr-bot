/**
 * Personal parcels filter — these NP destinations belong to the owner,
 * not to any location. The system must silently ignore them.
 */
export const NP_PERSONAL_FILTER = {
    city: 'Харків',
    warehouses: ['65', '104'],
    addresses: ['ландау'],
};

export const NP_LOCATIONS_MAP = [
    { name: 'Leoland', city: 'Львів', npPoints: ['80', '33826'] },
    { name: 'Drive City', city: 'Львів', npPoints: ['26740', '6'] },
    { name: 'Dragon Park', city: 'Львів', npPoints: ['34023'] },
    { name: 'Fly Kids (Львів)', city: 'Львів', npPoints: ['25'] },
    { name: 'Smile Park (Львів)', city: 'Львів', npPoints: ['36716'] },
    { name: 'Smile Park (Troieshchyna)', city: 'Київ', npPoints: ['38007'] },
    { name: 'Smile Park (Darynok)', city: 'Київ', npPoints: ['3095', '78'] },
    { name: 'Fly Kids (Київ)', city: 'Київ', npPoints: ['371', '39911'] },
    { name: 'Volkland 1 (Бабурка)', city: 'Запоріжжя', npPoints: ['6179', '6'] },
    { name: 'Volkland 2 (Шевчик)', city: 'Запоріжжя', npPoints: ['6177', '50236'] },
    { name: 'Volkland 3 (Перемоги)', city: 'Запоріжжя', npPoints: ['36080'] },
    { name: 'Karamel (Коломия)', city: 'Коломия', npPoints: ['36870'] },
    { name: 'Karamel (Шептицький)', city: 'Шептицький', npPoints: ['36303'] },
    { name: 'Fly Kids (Рівне)', city: 'Рівне', npPoints: ['19', '55207'] },
    { name: 'Fantasy Town', city: 'Черкаси', npPoints: ['32583'] },
    { name: 'Smile Park (Харків)', city: 'Харків', npPoints: ['23410'] },
    { name: 'Karamel (Самбір)', city: 'Самбір', npPoints: ['2', '36699'] },
    { name: 'Dytyache Horyshche', city: 'Хмельницький', npPoints: ['56717'] },
];

export const LOGISTICS_TEXTS_STAFF = {
    'expected': (ttn: string, loc: string) => `📦 <b>Очікується посилка!</b>\n\nНа локацію <b>${loc}</b> прямує посилка.\nТТН: <code>${ttn}</code>\n\nЯ повідомлю, як тільки вона прибуде! ✨`,
    'arrived': (ttn: string, loc: string) => `🔔 <b>Посилка прибула!</b>\n\nТТН <code>${ttn}</code> вже чекає у відділенні/поштоматі для <b>${loc}</b>.\n\nЧи зможеш забрати її сьогодні?`,
    'delivered_address': (ttn: string, loc: string) => `🚚 <b>Кур'єр доставив посилку!</b>\n\nТТН <code>${ttn}</code> доставлено на <b>${loc}</b>.\nБудь ласка, розпакуй та сфотографуй вміст. ✨`,
    'delivered_pickup_completed': (ttn: string, loc: string) => `📬 <b>Нова Пошта вже відмітила посилку як отриману.</b>\n\nТТН <code>${ttn}</code> для <b>${loc}</b> вже видано.\n\nЯкщо посилка вже у тебе, додай фото вмісту. Якщо її забрала не ти, напиши в підтримку.`,
    // Кнопка из старого сообщения по закрытой посылке — чаще всего переадресованной
    // на нову накладну (код НП 104). Нова накладна приходить окремим повідомленням.
    'parcel_no_longer_active': (ttn: string) => `ℹ️ <b>Посилка вже неактуальна.</b>\n\nТТН <code>${ttn}</code> закрито — найчастіше її переадресовано на нову накладну. Якщо так, нова накладна прийде окремим повідомленням, коли посилка прибуде. Зараз нічого робити не потрібно.`,
    'btn_accept': '✅ Так, заберу',
    'btn_reject': '❌ Не можу',
    'btn_photo': '📸 Сфотографувати вміст',
    'btn_photo_done': '✅ Готово',
    'btn_photo_cancel': '✖️ Скасувати',
    'ask_phone': (phone: string) => `Оформлюємо доручення на твій номер <b>${phone}</b>?\n\n<i>(Нова Пошта надішле код саме на цей номер)</i>`,
    'btn_confirm_phone': '✅ Так, номер вірний',
    'btn_change_phone': '✏️ Інший номер',
    'manual_proxy_requested': 'Номер збережено. Передаю сапорту задачу на ручне оформлення доручення в Новій Пошті.\n\nЩойно доручення підтвердять, я попрошу тебе додати фото вмісту посилки. ✨',
    'mandatory_pickup': '🚨 <b>ОБОВ’ЯЗКОВО:</b> Посилку потрібно забрати сьогодні, інакше вона поїде назад!',
    'already_taken': (name: string) => `Цю посилку вже забирає <b>${name}</b>.`,
    'transferred': `Цю посилку вже передано наступній зміні. Гарного дня! 🌿`,
    'pickup_reminder': (ttn: string, endTime: string) => `⏰ <b>Нагадування:</b> посилка <code>${ttn}</code> ще не забрана.\n\nТвоя зміна закінчується о <b>${endTime}</b>. Якщо не зможеш забрати — посилку буде автоматично передано наступній зміні.`,
    'shift_ended_handoff': (ttn: string) => `🔄 Твоя зміна закінчилась. Посилка <code>${ttn}</code> передана наступній зміні.`,
    'leftover_parcel': (ttn: string) => `📦 На твоїй локації є посилка <code>${ttn}</code>, яку не встигли забрати на попередній зміні. Вона очікує в пункті видачі НП.`,
    'photo_upload_progress': (count: number) => `📸 Фото збережено: <b>${count}</b>.\n\nМожна надіслати ще або натиснути «Готово».`,
    'photo_upload_empty': 'Спочатку надішли хоча б одне фото, а потім натисни «Готово».',
    'photo_upload_waiting': 'Надішли фото або натисни «Готово», коли завершиш.',
    'photo_upload_cancelled': 'Відправку фото скасовано, фото не передано сапорту. Якщо потрібно, почни ще раз кнопкою «Сфотографувати вміст».',
    'photo_upload_cancelled_photo_ignored': 'Фото не додано, бо відправку перед цим було скасовано. Якщо хочеш передати фото сапорту, почни ще раз кнопкою «Сфотографувати вміст».',
    'photo_upload_reminder': (count: number) => `⏳ У тебе ще не завершене завантаження фото.\n\nЗбережено фото: <b>${count}</b>.\nЯкщо вже все надіслала, натисни «Готово». Якщо ні, можна додати ще фото.`,
    'photo_received': (count: number) => `✅ Фото отримано: <b>${count}</b>. Передаю сапорту для підтвердження. Дякую! ✨`,
    // Кур'єрська посилка без відповідальної: раніше зміні приходило одне
    // повідомлення без адресата, і посилка тижнями висіла «для всіх».
    'courier_assigned': (ttn: string, loc: string) => `🚚 <b>Кур'єр доставив посилку на ${loc}.</b>\n\nТТН <code>${ttn}</code> закріплено за тобою. Розпакуй посилку й сфотографуй вміст — кнопка нижче.`,
    'courier_claim_prompt': (ttn: string, loc: string) => `🚚 <b>Кур'єр доставив посилку на ${loc}.</b>\n\nТТН <code>${ttn}</code>. Розпакуй посилку й сфотографуй вміст. Посилка закріпиться за тією, хто перша натисне кнопку нижче.`,
    // Кнопку «Сфотографувати вміст» натиснули, а Нова Пошта видачі не показує. Бот
    // питає НП у ту ж мить (06.12.2026, Fly Kids Рівне: фото й підтвердження за три дні
    // до того, як коробку забрали з поштомату). Аргумент place уже екранований.
    'pickup_not_confirmed': (p: { ttn: string; where: 'AT_POINT' | 'ON_THE_WAY' | 'UNKNOWN'; place: string | null; proxyPending: boolean }) => {
        const head = p.where === 'UNKNOWN'
            ? `⚠️ <b>Не вдалося перевірити посилку в Новій Пошті.</b>\n\nТТН <code>${p.ttn}</code>.`
            : p.where === 'ON_THE_WAY'
                ? `⚠️ <b>Посилка ще в дорозі.</b>\n\nТТН <code>${p.ttn}</code> Нова Пошта ще не доставила.`
                : `⚠️ <b>Нова Пошта ще не видала посилку.</b>\n\nТТН <code>${p.ttn}</code> зараз тут: ${p.place ?? 'відділення чи поштомат'}.`;
        const proxy = p.proxyPending
            ? `\n\nДоручення ще оформлює підтримка. Я напишу, щойно воно буде готове.`
            : '';
        return `${head}${proxy}\n\nФото вмісту надсилай, коли посилка вже в тебе. Якщо вона вже в тебе, натисни «Посилка вже в мене».`;
    },
    'btn_pickup_self_confirm': '✅ Посилка вже в мене',
    'btn_pickup_not_yet': 'Ще не забрала',
    'pickup_not_yet_ack': (ttn: string) => `Добре. Коли забереш посилку <code>${ttn}</code>, натисни «Сфотографувати вміст» нижче.`,
    // Стара кнопка з нагадування: посилку передали іншій зміні або її ще ніхто не брав.
    'photo_flow_not_accepted': (ttn: string) => `ℹ️ <b>Посилку ще не закріплено за тобою.</b>\n\nТТН <code>${ttn}</code>. Відкрий «📦 Посилки локації» і натисни «Забрати», якщо збираєшся її забрати.`,
    'list_status_picking_up_self': 'Забираєш ти',
    'list_status_picking_up_other': (name: string) => `Забирає ${name}`,
    'list_status_proxy_pending': 'чекає доручення від підтримки',
    // «Доручення досі немає» (06.12.2026): до цього фотографиня писала в чат, і «доручення
    // немає» о 15:09 у Рівному не дійшло нікуди.
    'btn_proxy_still_missing': 'Доручення досі немає',
    'proxy_nudge_sent': '✅ Нагадала підтримці. Щойно доручення буде готове, я напишу.',
    'proxy_nudge_too_soon': 'Запит передано щойно, підтримка його бачить. Щойно доручення буде готове, я напишу.\n\nЯкщо за пів години нічого не прийде, натисни кнопку ще раз.',
    'proxy_nudge_already': (time: string) => `Підтримці вже нагадано о ${time}. Щойно доручення буде готове, я напишу.`,
    'proxy_ready_already': (ttn: string) => `✅ <b>Доручення вже оформлено.</b>\n\nПосилку <code>${ttn}</code> можна забирати. Коли вона буде в тебе, натисни «Сфотографувати вміст».`,
    'proxy_request_closed': 'Цей запит уже закрито: посилку видали або передали іншій зміні. Робити нічого не потрібно.',
    // Звідки посилка — щоб фото не пішло до сусідньої (Рівне, 02.12.2026).
    'photo_upload_prompt_for': (ttn: string, source: string) => `Посилка <code>${ttn}</code> · ${source}.\n\nНадішли 1 або кілька фото вмісту саме цієї посилки. Коли завершиш, натисни «Готово».`
};

export const LOGISTICS_TEXTS_ADMIN = {
    'menu_title': '📦 Logistics Management',
    'parcel_details': (ttn: string, status: string, loc: string) => `<b>Parcel:</b> <code>${ttn}</code>\n<b>Location:</b> ${loc}\n<b>Status:</b> ${status}`,
    'btn_mark_picked_up_manual': '📬 Picked Up Manually',
    'btn_mark_manual_proxy_done': '✅ Proxy done',
    'btn_verify': '✅ Everything is fine',
    'btn_view_photo': '🖼 View Content Photo',
    'alert_not_picked_up': (ttn: string, days: number) => `⚠️ <b>ALARM:</b> Parcel <code>${ttn}</code> has not been picked up for ${days} days!`,
    'confirmed': '✅ Parcel confirmed and cleared from active list.',
    'manual_pickup_marked': '📬 Parcel marked as picked up manually. Staff should now finish the photo step.',
    'manual_proxy_requested': (p: { ttn: string; loc: string; staff: string; phone: string }) =>
        `📝 <b>Set up a Nova Poshta proxy by hand</b>\n\n` +
        `TTN: <code>${p.ttn}</code>\n` +
        `Location: <b>${p.loc}</b>\n` +
        `Photographer: ${p.staff}\n` +
        `Proxy phone: <code>${p.phone}</code>\n\n` +
        `Tap the button below once it's done to unlock the photographer's next step.`,
    'manual_proxy_marked': '✅ Proxy confirmed. The photographer can move on to the content photo.',
    // Нагадування про ручне доручення (06.12.2026). Останнє речення адресоване тим 6 із 8
    // випадків, коли доручення зробили, а кнопку не натиснули: фотографиня чекає саме її.
    'manual_proxy_reminder': (p: { kind: 'REMINDER' | 'URGENT' | 'STAFF_WAITING'; ttn: string; loc: string; source: string; staff: string; waitedMinutes: number | null; shiftEndsAt: string | null }) => {
        const head = p.kind === 'URGENT'
            ? `🚨 <b>Proxy needed before the shift ends${p.shiftEndsAt ? ` at ${p.shiftEndsAt}` : ''}</b>`
            : p.kind === 'STAFF_WAITING'
                ? `🙋 <b>The photographer is still waiting for the proxy</b>`
                : `⏰ <b>Proxy still not confirmed</b>`;
        const waited = p.waitedMinutes !== null ? `Requested ${p.waitedMinutes} min ago.\n` : '';
        const shift = p.kind !== 'URGENT' && p.shiftEndsAt ? `Shift ends at ${p.shiftEndsAt}.\n` : '';
        return `${head}\n\n` +
            `TTN <code>${p.ttn}</code> · ${p.loc} · ${p.source}\n` +
            `Photographer: ${p.staff}\n` +
            `${waited}${shift}\n` +
            `Create the proxy in Nova Poshta and tap «✅ Proxy Created». If it is already done, tap it anyway: the photographer only learns about it from this button.`;
    },
    'manual_proxy_not_needed': (ttn: string, outcome: 'PICKED_UP' | 'HANDED_OFF' | 'CLOSED') =>
        outcome === 'PICKED_UP'
            ? `✅ <b>No proxy needed anymore.</b> TTN <code>${ttn}</code> is already picked up.`
            : outcome === 'HANDED_OFF'
                ? `↪️ <b>Proxy request closed.</b> TTN <code>${ttn}</code> went to the next shift; a new request will come if needed.`
                : `✖️ <b>Proxy request closed.</b> TTN <code>${ttn}</code> is no longer active.`,
    'new_photo_alert': (ttn: string, loc: string) => `📸 <b>New Content Photo Received!</b>\n\nParcel: <code>${ttn}</code>\nLocation: ${loc}\n\nPlease verify the contents.`,
    // npLine — що каже Нова Пошта про видачу (parcel-pickup-gate.npFactLineForSupport):
    // до 06.12.2026 картка не казала нічого, і фото посилки, що лежала в поштоматі,
    // підтвердили одним натиском.
    'new_photo_caption': (p: { ttn: string, location: string, sender: string, npLine?: string, source?: string, selfConfirmed?: boolean }) =>
        `📸 <b>Content Photo for TTN:</b> <code>${p.ttn}</code>\n` +
        `📍 <b>Location:</b> ${p.location}\n` +
        (p.source ? `📦 <b>Delivery:</b> ${p.source}\n` : '') +
        `👤 <b>Photographer:</b> ${p.sender}\n` +
        (p.npLine ? `${p.npLine}\n` : '') +
        (p.selfConfirmed ? `✋ The photographer says the parcel is with her, before Nova Poshta showed the pick-up.\n` : '') +
        `\n<i>Please verify the contents and confirm receipt.</i>`,
    // Сигнали підтримці (англійською — вимога власника). Аргументи вже
    // екрановані: ТТН цифрами, локація й ім'я через форматери.
    'outside_pickup_alert': (p: { ttn: string; loc: string; deliveredOn: string }) =>
        `📬 <b>Picked Up Outside the Bot</b>\n\n` +
        `Nova Poshta handed out parcel <code>${p.ttn}</code> for <b>${p.loc}</b> on ${p.deliveredOn}, ` +
        `but nobody picked it up through the bot, so no photographer is responsible for it.\n\n` +
        `Find out who has the parcel and ask them to add content photos in the bot (Parcels at location → Add content photo).`,
    'photo_overdue_alert': (p: { ttn: string; loc: string; delivered: string; responsible: string | null }) =>
        `⏰ <b>No Content Photos for 3 Days</b>\n\n` +
        `<b>Parcel:</b> <code>${p.ttn}</code>\n` +
        `<b>Location:</b> ${p.loc}\n` +
        `<b>Delivered:</b> ${p.delivered}\n` +
        `<b>Responsible:</b> ${p.responsible ?? 'nobody'}\n\n` +
        (p.responsible
            ? `Remind them to unpack the parcel and add content photos in the bot, or find out what is holding it up.`
            : `Find out who has the parcel and ask them to add content photos in the bot (Parcels at location → Add content photo).`),
    'review_overdue_alert': (p: { ttn: string; loc: string; submittedBy: string; submitted: string }) =>
        `📸 <b>Photos Waiting for Review</b>\n\n` +
        `<b>Parcel:</b> <code>${p.ttn}</code>\n` +
        `<b>Location:</b> ${p.loc}\n` +
        `<b>Submitted by:</b> ${p.submittedBy}\n` +
        `<b>Submitted:</b> ${p.submitted}\n\n` +
        `Open the content photos and confirm if everything is fine.`
};
