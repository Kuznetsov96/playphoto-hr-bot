import prisma from '../db/core.js';
import { novaPoshtaService } from './nova-poshta-service.js';
import logger from '../core/logger.js';
import { ParcelStatus } from '@prisma/client';
import { Bot, InlineKeyboard } from 'grammy';
import { BOT_TOKEN, TEAM_CHATS, AWS_PARCELS_CANONICAL_READ_ENABLED, NP_RECIPIENT_PHONE } from '../config.js';
import { LOGISTICS_TEXTS_ADMIN, LOGISTICS_TEXTS_STAFF } from '../constants/logistics-constants.js';
import { logBusinessEvent } from '../core/log-events.js';
import { buildSignedCallback } from '../utils/signed-callback.js';
import { isDuplicateManualProxyRequest } from '../modules/staff/handlers/logistics-rejection.js';
import {
    canMarkParcelPickedUpManually,
    initialParcelStatus,
    observeNpTracking,
    resolveParcelStatusTransition,
    selectTtnsClosedForTracking,
} from './parcel-status-transition.js';
import { formatLogisticsLocation, formatLogisticsPhotographerName } from "../utils/logistics-formatters.js";
import { escapeHtml } from "../handlers/admin/utils.js";
import { parcelCanonicalReadService, type CanonicalParcel } from './parcel-canonical-read.js';
import { isoDayOfWeekInKyiv } from '../utils/location-opening-hours.js';
import { deliveredEntryData, kyivShiftDateRange } from './parcel-followup-rules.js';
import { parcelFollowupService } from './parcel-followup-service.js';
import { installBlocklistOutgoingGuard } from "./telegram-blocklist-outgoing.js";
import { isQuietHour } from "../utils/quiet-hours.js";
import { fetchNpPickupFact } from "./parcel-np-check.js";
import {
    MANUAL_PROXY_NOT_NEEDED,
    MANUAL_PROXY_REQUESTED,
    kyivClock,
    parcelSourceLabelEn,
    proxyFollowupAction,
    proxyRequestOutcome,
    staffProxyNudge,
    type ProxyRequestOutcome,
    type StaffProxyNudge,
} from "./parcel-proxy-followup-rules.js";

const bot = new Bot(BOT_TOKEN);
installBlocklistOutgoingGuard(bot.api);

type LogisticsSupportIssueType = 'NO_SHIFT' | 'REJECTED' | 'DELAYED' | 'SHIPMENT_LOCKED' | 'MANUAL_PROXY';


/** `HH:MM` → години й хвилини; некоректний рядок — null. */
function parseClock(value: string): { h: number; m: number } | null {
    const match = /^(\d{1,2}):(\d{2})/u.exec(value.trim());
    return match ? { h: Number(match[1]), m: Number(match[2]) } : null;
}

/** Скільки посилок за прохід може зникнути зі списку вебаппа, перш ніж це вважається збоєм. */
const MAX_PARCELS_GONE_PER_PASS = 30;

export class LogisticsService {
    /**
     * Один цикл логистики бота: статусы посылок и весь разговор в Telegram.
     *
     * Имя сменилось с `syncIncomingParcels` не косметически. Опроса Новой Почты
     * здесь больше нет — посылки находит веб, и старое имя обещало бы читателю
     * ровно то, что удалено (Task 7). Осталось то, чем бот владеет: напоминания,
     * эскалации, передача посылки следующей смене.
     */
    async runLogisticsCycle() {
        try {
            // ОПРОС НП УДАЛЁН (Task 7). Раньше здесь бот сам ходил в Новую Почту по
            // телефону получателя и заводил посылки у себя. Теперь их находит веб —
            // он единственный владелец данных о посылке, и второй независимый опрос
            // означал бы два источника правды с разными правилами сопоставления.
            //
            // Вместе с опросом ушёл и фильтр личных посылок менеджера: он переехал в
            // веб (personal-parcel-filter.ts) — туда, где теперь происходит запись.
            //
            // Карточку для состояния разговора заводит syncActiveParcelsStatus, когда
            // видит в списке от веба посылку, которой у бота ещё нет.

            // 1. Sync existing active parcels via Tracking API (Manual & Auto)
            await this.syncActiveParcelsStatus();

            // 2. Посилка на точці без відповідальної: кур'єрську закріплюємо за
            // зміною, забрану повз бота — показуємо підтримці. До 08.10.2026 такі
            // після одного повідомлення зміні випадали з усіх нагадувань.
            await parcelFollowupService.assignDeliveredParcels();

            // 3. Remind staff to upload content photo (2h after pickup)
            await this.remindPhotoUpload();

            // 4. Check for stale parcels (ARRIVED > 2 days)
            await this.checkStaleParcels();

            // 5. Однократні сигнали підтримці: 3 дні без фото / фото без підтвердження
            await parcelFollowupService.alertOverdueParcels();

            // 6. Remind staff who accepted but haven't picked up (2h before shift end)
            await this.remindBeforeShiftEnd();

            // 7. Hand off parcels stuck in PICKUP_IN_PROGRESS after shift end
            await this.handoffExpiredShiftParcels();
        } catch (error) {
            logger.error({ err: error }, 'Logistics synchronization failed');
        }
    }

    /**
     * Reads the active-parcel set that drives `syncActiveParcelsStatus`.
     *
     * Behind the flag, this is unchanged legacy behavior. Ahead of it, the set of
     * active TTNs comes from the canonical web API instead of the bot's own
     * mirror — but the bot's `Parcel` row is still the sole store of conversation
     * state (responsibleStaffId, reminders, acceptedAt), so callers must resolve
     * back to the local row by `ttn` before writing anything.
     */
    private async readParcels(): Promise<CanonicalParcel[]> {
        if (!AWS_PARCELS_CANONICAL_READ_ENABLED) {
            const rows = await prisma.parcel.findMany({
                where: { status: { notIn: ['COMPLETED', 'CANCELLED'] } }
            });
            return rows.map(row => ({
                ttn: row.ttn,
                status: row.status,
                locationId: row.locationId,
                npAddress: row.npAddress,
                npCity: row.npCity,
                scheduledDate: row.scheduledDate,
                arrivedAt: row.arrivedAt,
                deliveryType: row.deliveryType
            }));
        }
        const canonical = await parcelCanonicalReadService.findActive();

        // Веб отдаёт посылку как активную вечно: закрывает её ФОТОГРАФ и САППОРТ
        // через Telegram, а у веба таких статусов нет вовсе — VERIFYING и
        // COMPLETED живут только здесь (граница владения: веб владеет фактами
        // НП, бот владеет разговором). Поэтому спрашиваем свою базу, а не
        // canonical.status: для закрытой посылки он навсегда DELIVERED, и
        // фильтр по нему не отсекал бы ничего.
        const localStatuses = await prisma.parcel.findMany({
            where: { ttn: { in: canonical.map(parcel => parcel.ttn) } },
            select: { ttn: true, status: true },
        });
        const closedTtns = selectTtnsClosedForTracking(
            new Map(localStatuses.map(row => [row.ttn, row.status])),
        );

        return canonical.filter(parcel => !closedTtns.has(parcel.ttn));
    }

    /**
     * Tracks statuses of all active parcels in DB
     */
    async syncActiveParcelsStatus() {
        const activeParcels = await this.readParcels();

        if (activeParcels.length === 0) return;

        if (AWS_PARCELS_CANONICAL_READ_ENABLED) {
            await this.syncCanonicalLocations(activeParcels);
            await this.syncCanonicalDeliveryTypes(activeParcels);
            await this.cancelParcelsGoneFromWebapp(activeParcels);
        }

        // С телефоном получателя НП отдаёт ссылку переадресации (observeNpTracking); без
        // настроенного телефона — пустая строка, как раньше.
        const trackingDocs = activeParcels.map(p => ({ DocumentNumber: p.ttn, Phone: NP_RECIPIENT_PHONE }));
        const statuses = await novaPoshtaService.trackParcels(trackingDocs);

        if (statuses && Array.isArray(statuses)) {
            for (const statusDoc of statuses) {
                const parcel = activeParcels.find(p => p.ttn === statusDoc.Number);
                if (!parcel) continue;

                // Conversation state (id, deliveryType) lives only in the bot's own
                // table — resolved by ttn regardless of where the active-set came from.
                //
                // ЗАВОДИМ КАРТОЧКУ, ЕСЛИ ЕЁ НЕТ. Пока бот сам опрашивал НП, строку
                // создавал processIncomingDocument. Когда активный список приходит из
                // веба, такой строки может не быть вовсе — и раньше здесь стоял
                // `continue`, то есть новая посылка молча выпадала: ни уведомления
                // смене, ни отслеживания статуса. Карточка нужна не ради данных о
                // посылке (они у веба), а ради состояния РАЗГОВОРА: кто отвечает за
                // получение, какие напоминания уже отправлены. Поля НП копируем как
                // есть — веб остаётся их владельцем, здесь это зеркало для джойна.
                const existingParcel = await prisma.parcel.findUnique({ where: { ttn: parcel.ttn } });
                const initialStatus = initialParcelStatus(observeNpTracking(statusDoc));
                const localParcel =
                    existingParcel ??
                    (await prisma.parcel.create({
                        data: {
                            ttn: parcel.ttn,
                            status: initialStatus,
                            locationId: parcel.locationId,
                            // Тип доставки знає вебапп. Запасний варіант за npAddress
                            // хибний: адресу НП має й кур'єрська посилка, тож усі 38
                            // кур'єрських на 08.10.2026 записані як 'Warehouse'.
                            deliveryType: parcel.deliveryType ?? (parcel.npAddress ? 'Warehouse' : 'Address'),
                            npCity: parcel.npCity,
                            npAddress: parcel.npAddress,
                            scheduledDate: parcel.scheduledDate,
                            ...(initialStatus === 'DELIVERED' ? { deliveredAt: new Date() } : {})
                        }
                    }));

                // Нова посилка без точки: точку призначає власник у вебаппі, і без
                // сигналу про це ніхто не дізнавався — notifyUnmatchedParcel ніхто
                // не викликав. Один раз, у мить, коли бот уперше бачить посилку.
                if (!existingParcel && AWS_PARCELS_CANONICAL_READ_ENABLED && !parcel.locationId) {
                    await this.notifyUnmatchedParcel(localParcel.id, parcel.npCity, parcel.npAddress);
                }

                const npStatus = observeNpTracking(statusDoc);
                const newStatus = resolveParcelStatusTransition(localParcel.status, npStatus, localParcel.deliveryType);
                if (localParcel.status !== newStatus) {
                    const updated = await prisma.parcel.update({
                        where: { id: localParcel.id },
                        data: {
                            status: newStatus,
                            staleAlertSentAt: null,
                            ...(newStatus === 'DELIVERED' ? deliveredEntryData(localParcel.status, new Date()) : {})
                        },
                        include: { location: true }
                    });

                    logBusinessEvent({
                        event: "logistics.parcel.status_updated",
                        actorType: "system",
                        actorRole: "system",
                        result: "success",
                        module: "logistics-service",
                        operation: "syncActiveParcelsStatus",
                        safeContext: {
                            parcelId: updated.id,
                            oldStatus: localParcel.status,
                            newStatus,
                            statusSource: "nova_poshta_tracking",
                        },
                    });
                    await this.notifyStaffOnShift(updated.id, newStatus);
                }
            }
        }
    }

    /**
     * Точка посилки належить вебаппу: невідому посилку туди прив'язує власник,
     * і він же може перенести її на іншу точку. Бот копіював точку лише при
     * створенні рядка, тож прив'язка, зроблена пізніше, до нього не доходила —
     * зміні не казали про посилку, нагадувань не було (21 посилка на 01.10.2026).
     *
     * Посилку, що щойно отримала точку й уже чекає у відділенні, зміна має
     * побачити зараз: без цього її нікому й не забирати.
     */
    private async syncCanonicalLocations(parcels: CanonicalParcel[]) {
        for (const parcel of parcels) {
            if (!parcel.locationId) continue;
            const local = await prisma.parcel.findUnique({
                where: { ttn: parcel.ttn },
                select: { id: true, locationId: true, status: true }
            });
            if (!local || local.locationId === parcel.locationId) continue;
            if (local.status === 'COMPLETED' || local.status === 'CANCELLED') continue;

            await prisma.parcel.update({
                where: { id: local.id },
                data: { locationId: parcel.locationId }
            });
            logBusinessEvent({
                event: "logistics.parcel.location_synced",
                actorType: "system",
                actorRole: "system",
                result: "success",
                module: "logistics-service",
                operation: "syncCanonicalLocations",
                safeContext: { parcelId: local.id, hadLocation: local.locationId !== null, status: local.status },
            });
            if (local.locationId === null && local.status === 'ARRIVED') {
                await this.notifyStaffOnShift(local.id, 'ARRIVED');
            }
        }
    }

    /**
     * Тип доставки теж належить вебаппу. Бот вгадував його за npAddress і
     * помилявся для кожної кур'єрської посилки: зміна бачила «Вже видано Новою
     * Поштою» замість «Доставлено кур'єром», а трекінг вів її як відділення.
     * null від вебаппа (ще не знає або старіша версія) нічого не стирає.
     */
    private async syncCanonicalDeliveryTypes(parcels: CanonicalParcel[]) {
        for (const parcel of parcels) {
            if (!parcel.deliveryType) continue;
            const local = await prisma.parcel.findUnique({
                where: { ttn: parcel.ttn },
                select: { id: true, deliveryType: true, status: true }
            });
            if (!local || local.deliveryType === parcel.deliveryType) continue;
            if (local.status === 'COMPLETED' || local.status === 'CANCELLED') continue;

            await prisma.parcel.update({
                where: { id: local.id },
                data: { deliveryType: parcel.deliveryType }
            });
            logBusinessEvent({
                event: "logistics.parcel.delivery_type_synced",
                actorType: "system",
                actorRole: "system",
                result: "success",
                module: "logistics-service",
                operation: "syncCanonicalDeliveryTypes",
                safeContext: { parcelId: local.id, from: local.deliveryType, to: parcel.deliveryType, status: local.status },
            });
        }
    }

    /**
     * Вебапп віддає боту ВСІ відомі йому посилки, крім скасованих. Тож відкрита в
     * боті посилка, якої в цьому списку немає, — скасована у вебаппі (переадресація
     * НП) або вебаппу невідома. Раніше вона лишалась відкритою назавжди: висіла в
     * «Посилки локації», кнопка «Прийняти» працювала.
     *
     * Запобіжник: порожній список або забагато зникнень за прохід — це збій
     * вебаппа, а не скасування; тоді нічого не чіпаємо.
     */
    private async cancelParcelsGoneFromWebapp(parcels: CanonicalParcel[]) {
        if (parcels.length === 0) return;
        const known = new Set(parcels.map(parcel => parcel.ttn));
        const open = await prisma.parcel.findMany({
            where: { status: { notIn: ['COMPLETED', 'CANCELLED'] } },
            select: { id: true, ttn: true }
        });
        const gone = open.filter(parcel => !known.has(parcel.ttn));
        if (gone.length === 0) return;
        if (gone.length > MAX_PARCELS_GONE_PER_PASS) {
            logger.warn({ gone: gone.length }, 'Too many parcels missing from the web app list — not cancelling');
            return;
        }
        await prisma.parcel.updateMany({
            where: { id: { in: gone.map(parcel => parcel.id) }, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
            data: { status: 'CANCELLED' }
        });
        logBusinessEvent({
            event: "logistics.parcel.cancelled_absent_from_webapp",
            actorType: "system",
            actorRole: "system",
            result: "success",
            module: "logistics-service",
            operation: "cancelParcelsGoneFromWebapp",
            safeContext: { ttns: gone.map(parcel => parcel.ttn) },
        });
    }

    /**
     * Notifies support about a new parcel that couldn't be auto-matched to a location
     */
    private async notifyUnmatchedParcel(parcelId: string, city: string | null, address: string | null) {
        const text = `📦 <b>New Parcel — Location Unknown</b>\n\n` +
            `A new incoming parcel was detected but could not be auto-assigned to a location.\n\n` +
            `<b>City:</b> ${escapeHtml(city || 'Unknown')}\n` +
            `<b>Address:</b> ${escapeHtml(address || 'Unknown')}\n\n` +
            (AWS_PARCELS_CANONICAL_READ_ENABLED
                // Точку посилки тримає вебапп: призначена тут, у боті, вона не
                // дійде до вебаппа й буде перезаписана, щойно там з'явиться своя.
                ? `Assign a location in the web app (Logistics → Parcels). The shift on that location is notified automatically.`
                : `Please assign a location manually.`);

        const kb = new InlineKeyboard();
        if (!AWS_PARCELS_CANONICAL_READ_ENABLED) {
            kb.text('📍 Assign Location', `admin_parcel_loc_${parcelId}`).row();
        }
        kb.text('📋 View Details', `admin_parcel_view_details_${parcelId}`);

        const options: any = { parse_mode: 'HTML', reply_markup: kb };
        if (TEAM_CHATS.LOGISTICS !== undefined) {
            options.message_thread_id = TEAM_CHATS.LOGISTICS;
        }

        await bot.api.sendMessage(TEAM_CHATS.SUPPORT, text, options)
            .catch(err => logger.error({ err, parcelId }, 'Logistics unmatched parcel support notification failed'));
    }

    /**
     * Notifies support about a parcel issue
     */
    async notifySupport(parcelId: string, type: LogisticsSupportIssueType) {
        const parcel = await prisma.parcel.findUnique({
            where: { id: parcelId },
            include: { location: true, responsibleStaff: true }
        });
        if (!parcel) return;

        let text = '';
        const ttn = `<code>${parcel.ttn}</code>`;
        const loc = `<b>${escapeHtml(formatLogisticsLocation(parcel.location))}</b>`;

        switch (type) {
            case 'NO_SHIFT':
                text = `⚠️ <b>No Photographer on Shift</b>\n\nParcel ${ttn} has arrived at ${loc}, but nobody is scheduled today.\n\nPlease coordinate manually. 📦`;
                break;
            case 'REJECTED':
                if (parcel.rejectionCount >= 2) {
                    text = `🚨 <b>Parcel Rejected</b>\n\nPhotographer at ${loc} cannot pick up parcel ${ttn} today! (Rejections: ${parcel.rejectionCount})\n\nUrgent action required. ⚡️`;
                } else {
                    text = `ℹ️ Photographer at ${loc} declined parcel ${ttn}. Someone else on shift may pick it up.`;
                }
                break;
            case 'DELAYED':
                text = `⏳ <b>Parcel Waiting at Nova Poshta</b>\n\nParcel ${ttn} for ${loc} has been waiting at the Nova Poshta branch for more than 2 days, and nobody has picked it up.\n\nAsk the photographer on shift to pick it up before it is sent back. 📦`;
                break;
            case 'SHIPMENT_LOCKED':
                text =
                    `🚧 <b>NP Shipment Locked</b>\n\n` +
                    `Parcel ${ttn} for ${loc} is already in a state where trustee creation via API is blocked.\n\n` +
                    `<b>Photographer:</b> ${parcel.responsibleStaff?.fullName || 'Unknown'}\n` +
                    `<b>Current status:</b> ${parcel.status}\n` +
                    `<b>Last NP error:</b> ${parcel.npTrusteeError || 'Unknown'}\n\n` +
                    `Please verify who actually received the parcel and make sure the content photo flow is completed.`;
                break;
            case 'MANUAL_PROXY':
                text =
                    `📝 <b>Manual NP Proxy Required</b>\n\n` +
                    `Parcel ${ttn} for ${loc} (${escapeHtml(parcelSourceLabelEn(parcel))}) needs a manual trustee/proxy assignment in Nova Poshta.\n\n` +
                    `<b>Photographer:</b> ${parcel.responsibleStaff?.fullName || 'Unknown'}\n` +
                    `<b>Phone:</b> ${parcel.recipientPhone || parcel.responsibleStaff?.npPhone || parcel.responsibleStaff?.phone || 'Unknown'}\n` +
                    `<b>Status:</b> ${parcel.status}\n\n` +
                    `After you create the proxy manually, confirm it below so the photographer can continue with the content photo flow.`;
                break;
        }

        const kb = new InlineKeyboard();
        if (type === 'MANUAL_PROXY') {
            kb.text("✅ Proxy Created", `admin_parcel_manual_proxy_done_${parcelId}`).row();
        }
        kb.text("⚙️ Manage Parcel", `admin_parcel_view_details_${parcelId}`);
        const targetChat = TEAM_CHATS.SUPPORT;
        const threadId = TEAM_CHATS.LOGISTICS;

        const options: any = {
            parse_mode: 'HTML',
            reply_markup: kb
        };

        if (threadId !== undefined) {
            options.message_thread_id = threadId;
        }

        const sent = await bot.api.sendMessage(targetChat, text, options).catch(err => {
            logger.error({ err, parcelId, type }, 'Logistics support notification failed');
            return null;
        });

        // Нагадування відповідають на це повідомлення, а «Proxy Created» з нагадування
        // закриває і його — інакше в чаті лишається жива кнопка вже зробленої справи.
        if (type === 'MANUAL_PROXY' && sent) {
            await prisma.parcel.update({ where: { id: parcelId }, data: { proxySupportMessageId: sent.message_id } })
                .catch(err => logger.warn({ err, parcelId }, 'Logistics proxy support message id was not saved'));
        }
    }

    async requestManualProxy(parcelId: string, params: { telegramId?: number; requestedPhone: string }) {
        const parcel = await prisma.parcel.findUnique({
            where: { id: parcelId },
            include: { location: true, responsibleStaff: true }
        });
        if (!parcel) return null;

        if (isDuplicateManualProxyRequest(
            parcel.npTrusteeLastAttemptAt,
            parcel.npTrusteeError,
            params.requestedPhone,
            parcel.recipientPhone,
        )) {
            return { parcel, duplicate: true } as const;
        }

        const updated = await prisma.parcel.update({
            where: { id: parcelId },
            data: {
                recipientPhone: params.requestedPhone,
                npTrusteeOrderRef: null,
                npTrusteeOrderNumber: null,
                npTrusteeError: MANUAL_PROXY_REQUESTED,
                npTrusteeLastAttemptAt: new Date(),
                // Новий запит — нові нагадування: попередні належали іншому запиту.
                proxySupportMessageId: null,
                proxyReminderSentAt: null,
                proxyUrgentSentAt: null,
                proxyStaffNudgedAt: null,
                proxyConfirmedAt: null,
            },
            include: { location: true, responsibleStaff: true }
        });

        logBusinessEvent({
            event: 'logistics.parcel.manual_proxy_requested',
            actorType: 'staff',
            actorRole: 'staff',
            telegramId: params.telegramId,
            result: 'success',
            reasonCode: 'MANUAL_PROXY',
            module: 'logistics-service',
            operation: 'requestManualProxy',
            safeContext: {
                parcelId,
                ttn: updated.ttn,
                requestedPhone: params.requestedPhone,
                locationName: updated.location?.name || 'Unknown',
                responsibleStaffId: updated.responsibleStaffId,
                responsibleStaffName: updated.responsibleStaff?.fullName || null
            }
        });

        await this.notifySupport(parcelId, 'MANUAL_PROXY');
        return { parcel: updated, duplicate: false } as const;
    }

    async notifyManualProxyReady(parcelId: string) {
        const parcel = await prisma.parcel.findUnique({
            where: { id: parcelId },
            include: { responsibleStaff: true, location: true }
        });
        if (!parcel?.responsibleStaffId || !parcel.responsibleStaff) return null;

        const user = await prisma.user.findUnique({ where: { id: parcel.responsibleStaff.userId } });
        if (!user) return null;

        const kb = new InlineKeyboard().text(LOGISTICS_TEXTS_STAFF.btn_photo, buildSignedCallback("pph", parcel.id));
        const text =
            `✅ <b>Доручення оформлено.</b>\n\n` +
            `Посилку <code>${parcel.ttn}</code> для <b>${escapeHtml(formatLogisticsLocation(parcel.location))}</b> вже можна забирати у Новій Пошті.\n\n` +
            `Коли забереш посилку, натисни кнопку нижче й надішли фото вмісту.`;

        await bot.api.sendMessage(Number(user.telegramId), text, {
            parse_mode: 'HTML',
            reply_markup: kb
        }).catch(err => logger.error({ err, parcelId, telegramId: user.telegramId }, 'Logistics manual proxy ready notification failed'));

        return parcel;
    }

    async handleShipmentLocked(
        parcelId: string,
        params: {
            telegramId?: number;
            attemptedPhone?: string;
            errorMessage?: string | undefined;
            shouldNotifySupport?: boolean;
            source: 'parcel_phone_ok' | 'parcel_phone_change';
        }
    ) {
        const parcel = await prisma.parcel.findUnique({
            where: { id: parcelId },
            include: { location: true, responsibleStaff: true }
        });
        if (!parcel) return;

        const shouldMarkDelivered = !['DELIVERED', 'VERIFYING', 'COMPLETED', 'CANCELLED'].includes(parcel.status);

        if (shouldMarkDelivered) {
            await prisma.parcel.update({
                where: { id: parcelId },
                data: {
                    status: 'DELIVERED',
                    staleAlertSentAt: null,
                    ...deliveredEntryData(parcel.status, new Date()),
                }
            });

            logBusinessEvent({
                event: 'logistics.parcel.status_updated',
                actorType: params.telegramId ? 'staff' : 'system',
                actorRole: params.telegramId ? 'staff' : 'system',
                telegramId: params.telegramId,
                result: 'success',
                module: 'logistics-service',
                operation: 'handleShipmentLocked',
                reasonCode: 'SHIPMENT_LOCKED',
                safeContext: {
                    parcelId,
                    oldStatus: parcel.status,
                    newStatus: 'DELIVERED',
                    statusSource: 'np_trustee_locked',
                },
            });
        }

        logBusinessEvent({
            event: 'logistics.parcel.trustee_locked',
            level: 'warn',
            actorType: params.telegramId ? 'staff' : 'system',
            actorRole: params.telegramId ? 'staff' : 'system',
            telegramId: params.telegramId,
            result: 'failed',
            reasonCode: 'SHIPMENT_LOCKED',
            module: 'logistics-service',
            operation: 'handleShipmentLocked',
            safeContext: {
                parcelId,
                ttn: parcel.ttn,
                locationName: parcel.location?.name || 'Unknown',
                deliveryType: parcel.deliveryType,
                parcelStatus: shouldMarkDelivered ? 'DELIVERED' : parcel.status,
                attemptedPhone: params.attemptedPhone,
                responsibleStaffId: parcel.responsibleStaffId,
                responsibleStaffName: parcel.responsibleStaff?.fullName || null,
                hasContentPhotos: parcel.contentPhotoIds.length > 0,
                source: params.source,
                shouldNotifySupport: Boolean(params.shouldNotifySupport),
                npTrusteeError: params.errorMessage || parcel.npTrusteeError || null,
            },
        });

        if (params.shouldNotifySupport) {
            await this.notifySupport(parcelId, 'SHIPMENT_LOCKED');
        }
    }

    async markPickedUpManually(
        parcelId: string,
        params: {
            telegramId?: number;
            source?: 'admin_logistics';
            notifyStaff?: boolean;
        } = {}
    ) {
        const parcel = await prisma.parcel.findUnique({
            where: { id: parcelId },
            include: { location: true, responsibleStaff: true }
        });
        if (!parcel) return null;
        // VERIFYING в том же ряду, что COMPLETED и CANCELLED: фотограф уже сдала
        // фото, отмечать выдачу поздно. Иначе запись ниже откатила бы статус в
        // DELIVERED и обнулила отметки об отправленных напоминаниях — посылку,
        // с которой человек закончил, снова начали бы о ней напоминать.
        if (!canMarkParcelPickedUpManually(parcel.status)) {
            return parcel;
        }

        const updated = await prisma.parcel.update({
            where: { id: parcelId },
            data: {
                status: 'DELIVERED',
                acceptedAt: parcel.acceptedAt ?? new Date(),
                staleAlertSentAt: null,
                ...deliveredEntryData(parcel.status, new Date()),
                photoReminderSentAt: null,
                shiftEndReminderSentAt: null,
            },
            include: { location: true, responsibleStaff: true }
        });

        logBusinessEvent({
            event: 'logistics.parcel.manual_pickup_marked',
            actorType: 'admin',
            actorRole: 'admin',
            telegramId: params.telegramId,
            result: 'success',
            reasonCode: 'MANUAL_PICKUP',
            module: 'logistics-service',
            operation: 'markPickedUpManually',
            safeContext: {
                parcelId,
                ttn: updated.ttn,
                oldStatus: parcel.status,
                newStatus: updated.status,
                locationName: updated.location?.name || 'Unknown',
                deliveryType: updated.deliveryType,
                responsibleStaffId: updated.responsibleStaffId,
                responsibleStaffName: updated.responsibleStaff?.fullName || null,
                hasContentPhotos: updated.contentPhotoIds.length > 0,
                source: params.source || 'admin_logistics',
            },
        });

        if (params.notifyStaff !== false) {
            await this.notifyStaffOnShift(parcelId, 'DELIVERED');
        }

        return updated;
    }

    /**
     * Notifies staff on shift about a parcel
     */
    async notifyStaffOnShift(parcelId: string, triggerStatus: ParcelStatus) {
        const parcel = await prisma.parcel.findUnique({
            where: { id: parcelId },
            include: { location: true }
        });

        if (!parcel || !parcel.locationId) return;

        // After 20:00 Kyiv time, notify next day's staff instead of today's
        const now = new Date();
        const { shiftStart, shiftEnd } = this.getKyivShiftDateRange(now);

        const shifts = await prisma.workShift.findMany({
            where: {
                locationId: parcel.locationId,
                date: { gte: shiftStart, lt: shiftEnd }
            },
            include: { staff: true }
        });

        if (shifts.length === 0) {
            if (triggerStatus === 'ARRIVED' || triggerStatus === 'DELIVERED') {
                await this.notifySupport(parcelId, 'NO_SHIFT');
            }
            return;
        }

        // Кур'єрська посилка без відповідальної: замість листа «для всіх» її
        // закріплюють за зміною (або пропонують узяти, якщо людей кілька).
        if (
            triggerStatus === 'DELIVERED' &&
            parcel.deliveryType === 'Address' &&
            !parcel.responsibleStaffId &&
            parcel.contentPhotoIds.length === 0
        ) {
            await parcelFollowupService.followUpDeliveredParcel(parcel.id, now);
            return;
        }

        for (const shift of shifts) {
            const user = await prisma.user.findUnique({ where: { id: shift.staff.userId } });
            if (!user) continue;

            let text = '';
            let kb = new InlineKeyboard();

            if (triggerStatus === 'EXPECTED') {
                text = LOGISTICS_TEXTS_STAFF.expected(parcel.ttn, parcel.location?.name || '');
            } else if (triggerStatus === 'ARRIVED') {
                text = LOGISTICS_TEXTS_STAFF.arrived(parcel.ttn, parcel.location?.name || '');
                kb.text(LOGISTICS_TEXTS_STAFF.btn_accept, `parcel_accept_${parcel.id}`)
                    .text(LOGISTICS_TEXTS_STAFF.btn_reject, buildSignedCallback("prj", parcel.id)).danger();
            } else if (triggerStatus === 'DELIVERED') {
                text = parcel.deliveryType === 'Address'
                    ? LOGISTICS_TEXTS_STAFF.delivered_address(parcel.ttn, parcel.location?.name || '')
                    : LOGISTICS_TEXTS_STAFF.delivered_pickup_completed(parcel.ttn, parcel.location?.name || '');
                kb.text(LOGISTICS_TEXTS_STAFF.btn_photo, buildSignedCallback("pph", parcel.id));
            }

            if (text) {
                const options: any = { parse_mode: 'HTML' };
                if (kb.inline_keyboard.length > 0) {
                    options.reply_markup = kb;
                }
                await bot.api.sendMessage(Number(user.telegramId), text, options).catch(err => {
                    logger.error({ err, telegramId: user.telegramId, parcelId }, 'Logistics staff notification failed');
                });
            }
        }
    }

    /**
     * Returns today's (or tomorrow's after 20:00) shift date range in Kyiv time,
     * as UTC-anchored Date boundaries suitable for WorkShift.date queries.
     */
    private getKyivShiftDateRange(now: Date): { shiftStart: Date; shiftEnd: Date } {
        return kyivShiftDateRange(now);
    }

    /**
     * Parses closing time from Location.schedule text for a given day of week.
     * Schedule format: "Пн-Пт — 15:00-21:00\nСб-Нд — 12:00-21:00"
     * Returns hour and minute of closing, or null if unparseable.
     */
    private parseScheduleCloseTime(schedule: string, dayOfWeek: number): { h: number; m: number } | null {
        // dayOfWeek: 0=Sun,1=Mon,...,6=Sat
        const DAY_RANGES: { days: number[]; pattern: RegExp }[] = [
            { days: [1, 2, 3, 4, 5], pattern: /пн.{0,5}пт/i },
            { days: [6, 0], pattern: /сб.{0,5}нд/i },
            { days: [6], pattern: /сб/i },
            { days: [0], pattern: /нд/i },
            { days: [1], pattern: /пн/i },
            { days: [2], pattern: /вт/i },
            { days: [3], pattern: /ср/i },
            { days: [4], pattern: /чт/i },
            { days: [5], pattern: /пт/i },
        ];

        for (const line of schedule.split('\n')) {
            for (const range of DAY_RANGES) {
                if (!range.days.includes(dayOfWeek)) continue;
                if (!range.pattern.test(line)) continue;

                // Support both hyphen and en/em-dash as time separator
                const timeMatch = line.match(/(\d{1,2}):(\d{2})[\s]*[-–—][\s]*(\d{1,2}):(\d{2})/);
                if (timeMatch) {
                    return { h: parseInt(timeMatch[3]!), m: parseInt(timeMatch[4]!) };
                }
            }
        }
        return null;
    }

    /**
     * Returns the shift end time for a location on a given date.
     * Uses WorkShift.endTime if available, otherwise parses Location.schedule.
     */
    private async getShiftEndTime(locationId: string, date: Date): Promise<Date | null> {
        const dayStart = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
        const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

        // Try WorkShift.endTime first
        const shift = await prisma.workShift.findFirst({
            where: { locationId, date: { gte: dayStart, lt: dayEnd }, endTime: { not: null } },
            orderBy: { endTime: 'desc' }
        });
        if (shift?.endTime) return shift.endTime;

        // Fallback: години роботи точки. Спершу канонічні openingHours із вебаппа —
        // текстове Location.schedule ніхто не оновлює, і кінець зміни за ним
        // зсувався, щойно точка змінювала години.
        const location = await prisma.location.findUnique({
            where: { id: locationId },
            include: { openingHours: true }
        });
        const isoDay = isoDayOfWeekInKyiv(date);
        const canonicalDay = location?.openingHours?.find(day => day.dayOfWeek === isoDay);
        const canonicalClose = canonicalDay?.closes;
        // closes < opens — точка працює після півночі: закриття вже наступного дня.
        const closesNextDay = Boolean(canonicalDay && canonicalDay.closes <= canonicalDay.opens);
        const closeFromSchedule = location?.schedule ?? null;
        if (!canonicalClose && !closeFromSchedule) return null;

        // Use Kyiv time to determine day of week — parse directly from formatToParts
        // to avoid timezone shifts when re-parsing a date string
        const kyivParts = new Intl.DateTimeFormat('en-US', {
            timeZone: 'Europe/Kyiv',
            weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit'
        }).formatToParts(date);

        const weekdayNames: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
        const weekdayStr = kyivParts.find(p => p.type === 'weekday')?.value ?? '';
        const kyivDow = weekdayNames[weekdayStr] ?? 0;

        const kyivDay = kyivParts.find(p => p.type === 'day')?.value ?? '01';
        const kyivMonth = kyivParts.find(p => p.type === 'month')?.value ?? '01';
        const kyivYear = kyivParts.find(p => p.type === 'year')?.value ?? '2000';

        const closeTime = canonicalClose
            ? parseClock(canonicalClose)
            : this.parseScheduleCloseTime(closeFromSchedule!, kyivDow);
        if (!closeTime) return null;

        // Build close time anchored to Kyiv timezone (resolve actual UTC offset for DST)
        // Create a rough UTC estimate, then use Intl to find the real Kyiv offset for that moment
        const roughUtc = new Date(Date.UTC(parseInt(kyivYear), parseInt(kyivMonth) - 1, parseInt(kyivDay), closeTime.h, closeTime.m));
        const offsetMin = this.getKyivUtcOffsetMinutes(roughUtc);
        const closeUtc = new Date(roughUtc.getTime() - offsetMin * 60 * 1000);
        return canonicalClose && closesNextDay ? new Date(closeUtc.getTime() + 24 * 60 * 60 * 1000) : closeUtc;
    }

    /**
     * Returns the UTC offset in minutes for Europe/Kyiv at a given moment.
     * Handles DST transitions automatically via Intl.
     */
    private getKyivUtcOffsetMinutes(date: Date): number {
        const utcStr = date.toLocaleString('en-US', { timeZone: 'UTC' });
        const kyivStr = date.toLocaleString('en-US', { timeZone: 'Europe/Kyiv' });
        return (new Date(kyivStr).getTime() - new Date(utcStr).getTime()) / 60000;
    }

    private getKyivCalendarDateRange(now: Date, dayOffset = 0): { shiftStart: Date; shiftEnd: Date } {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: 'Europe/Kyiv',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).formatToParts(now);

        let y = 0, mo = 0, d = 0;
        for (const p of parts) {
            if (p.type === 'year') y = parseInt(p.value);
            if (p.type === 'month') mo = parseInt(p.value);
            if (p.type === 'day') d = parseInt(p.value);
        }

        const shiftStart = new Date(Date.UTC(y, mo - 1, d + dayOffset));
        const shiftEnd = new Date(Date.UTC(y, mo - 1, d + dayOffset + 1));
        return { shiftStart, shiftEnd };
    }

    /**
     * Нагадування підтримці про ручне доручення і закриття запитів, які вже не потрібні.
     * Крутиться окремо від годинного циклу (раз на 10 хвилин, logistics-worker): годинний
     * цикл рахує годину від старту бота, і «через годину» перетворилось би на «через дві».
     */
    async followUpManualProxies(now: Date = new Date()) {
        const requests = await prisma.parcel.findMany({
            where: { npTrusteeError: MANUAL_PROXY_REQUESTED },
            include: { location: true, responsibleStaff: true },
        });

        for (const parcel of requests) {
            const outcome = proxyRequestOutcome(parcel.status, parcel.responsibleStaffId);
            if (outcome !== 'PENDING') {
                await this.closeManualProxyRequest(parcel, outcome);
                continue;
            }
            if (isQuietHour(now) || !parcel.npTrusteeLastAttemptAt) continue;

            const shiftEnd = parcel.locationId ? await this.getShiftEndTime(parcel.locationId, now) : null;
            const action = proxyFollowupAction({
                requestedAt: parcel.npTrusteeLastAttemptAt,
                reminderSentAt: parcel.proxyReminderSentAt,
                urgentSentAt: parcel.proxyUrgentSentAt,
            }, shiftEnd, now);
            if (action === 'NONE') continue;

            // Годинний трекінг міг ще не побачити видачу: питаємо НП перед тим, як турбувати.
            const fact = await fetchNpPickupFact(parcel.ttn);
            if (fact.kind === 'PICKED_UP') {
                await this.closeManualProxyRequest(parcel, 'PICKED_UP');
                continue;
            }

            // Займаємо нагадування до відправки: два прогони, що наклались, не надішлють його двічі.
            const field = action === 'URGENT' ? 'proxyUrgentSentAt' : 'proxyReminderSentAt';
            const claimed = await prisma.parcel.updateMany({
                where: { id: parcel.id, npTrusteeError: MANUAL_PROXY_REQUESTED, [field]: null },
                data: { [field]: now },
            });
            if (claimed.count === 0) continue;

            const sent = await this.sendProxyReminder(parcel, action, { shiftEnd, now });
            if (!sent) {
                await prisma.parcel.updateMany({ where: { id: parcel.id, [field]: now }, data: { [field]: null } });
                continue;
            }
            if (action === 'URGENT') {
                await prisma.parcel.updateMany({ where: { id: parcel.id, proxyReminderSentAt: null }, data: { proxyReminderSentAt: now } });
            }
        }
    }

    /**
     * «Доручення досі немає» від фотографині. Повертає, що відповісти їй.
     */
    async nudgeManualProxyFromStaff(parcelId: string, now: Date = new Date()): Promise<{ decision: StaffProxyNudge; nudgedAt: Date | null }> {
        const parcel = await prisma.parcel.findUnique({
            where: { id: parcelId },
            include: { location: true, responsibleStaff: true },
        });
        if (!parcel) return { decision: 'NOT_PENDING', nudgedAt: null };

        const decision = staffProxyNudge({
            status: parcel.status,
            npTrusteeError: parcel.npTrusteeError,
            requestedAt: parcel.npTrusteeLastAttemptAt,
            nudgedAt: parcel.proxyStaffNudgedAt,
            confirmedAt: parcel.proxyConfirmedAt,
        }, now);
        if (decision !== 'NUDGE') return { decision, nudgedAt: parcel.proxyStaffNudgedAt };

        // Спершу займаємо натиск у самому UPDATE, потім шлемо: два швидкі натиски
        // пройшли б перевірку вище обидва і дали б підтримці два нагадування.
        const claimed = await prisma.parcel.updateMany({
            where: {
                id: parcel.id,
                npTrusteeError: MANUAL_PROXY_REQUESTED,
                proxyStaffNudgedAt: parcel.proxyStaffNudgedAt,
            },
            data: { proxyStaffNudgedAt: now },
        });
        if (claimed.count === 0) return { decision: 'ALREADY_NUDGED', nudgedAt: parcel.proxyStaffNudgedAt ?? now };

        const shiftEnd = parcel.locationId ? await this.getShiftEndTime(parcel.locationId, now) : null;
        const sent = await this.sendProxyReminder(parcel, 'STAFF_WAITING', { shiftEnd, now });
        if (!sent) {
            // Не дійшло — повертаємо позначку, щоб наступний натиск спробував знову.
            await prisma.parcel.updateMany({
                where: { id: parcel.id, proxyStaffNudgedAt: now },
                data: { proxyStaffNudgedAt: parcel.proxyStaffNudgedAt },
            });
            return { decision: 'NOT_PENDING', nudgedAt: null };
        }
        // Автоматичне перше нагадування після цього вже зайве.
        await prisma.parcel.updateMany({
            where: { id: parcel.id, proxyReminderSentAt: null },
            data: { proxyReminderSentAt: now },
        });
        return { decision, nudgedAt: now };
    }

    private async sendProxyReminder(
        parcel: { id: string; ttn: string; npTrusteeLastAttemptAt: Date | null; proxySupportMessageId: number | null; deliveryType: string | null; npAddress: string | null; location: any; responsibleStaff: any },
        kind: 'REMINDER' | 'URGENT' | 'STAFF_WAITING',
        context: { shiftEnd: Date | null; now: Date },
    ): Promise<boolean> {
        const minutes = parcel.npTrusteeLastAttemptAt
            ? Math.max(1, Math.round((context.now.getTime() - parcel.npTrusteeLastAttemptAt.getTime()) / 60000))
            : null;
        const text = LOGISTICS_TEXTS_ADMIN.manual_proxy_reminder({
            kind,
            ttn: parcel.ttn,
            loc: escapeHtml(formatLogisticsLocation(parcel.location)),
            source: escapeHtml(parcelSourceLabelEn(parcel)),
            staff: escapeHtml(formatLogisticsPhotographerName(parcel.responsibleStaff)),
            waitedMinutes: minutes,
            shiftEndsAt: context.shiftEnd ? kyivClock(context.shiftEnd) : null,
        });
        const kb = new InlineKeyboard()
            .text("✅ Proxy Created", `admin_parcel_manual_proxy_done_${parcel.id}`).row()
            .text("⚙️ Manage Parcel", `admin_parcel_view_details_${parcel.id}`);
        const options: any = { parse_mode: 'HTML', reply_markup: kb };
        if (TEAM_CHATS.LOGISTICS !== undefined) options.message_thread_id = TEAM_CHATS.LOGISTICS;
        if (parcel.proxySupportMessageId) {
            options.reply_parameters = { message_id: parcel.proxySupportMessageId, allow_sending_without_reply: true };
        }

        const sent = await bot.api.sendMessage(TEAM_CHATS.SUPPORT, text, options).then(() => true).catch(err => {
            logger.error({ err, parcelId: parcel.id, kind }, 'Logistics manual proxy reminder failed');
            return false;
        });
        if (sent) {
            logBusinessEvent({
                event: 'logistics.parcel.manual_proxy_reminder_sent',
                actorType: kind === 'STAFF_WAITING' ? 'staff' : 'system',
                actorRole: kind === 'STAFF_WAITING' ? 'staff' : 'system',
                result: 'success',
                module: 'logistics-service',
                operation: 'sendProxyReminder',
                safeContext: { parcelId: parcel.id, kind, waitedMinutes: minutes },
            });
        }
        return sent;
    }

    /**
     * Запит більше не потрібен: посилку видали, передали наступній зміні або закрили.
     * Повідомлення в чаті підтримки втрачає кнопку й каже чому — жива кнопка вже
     * непотрібної справи і є та плутанина, яку ми прибираємо.
     */
    private async closeManualProxyRequest(
        parcel: { id: string; ttn: string; proxySupportMessageId: number | null },
        outcome: Exclude<ProxyRequestOutcome, 'PENDING'>,
    ) {
        const closed = await prisma.parcel.updateMany({
            where: { id: parcel.id, npTrusteeError: MANUAL_PROXY_REQUESTED },
            data: { npTrusteeError: MANUAL_PROXY_NOT_NEEDED },
        });
        if (closed.count === 0) return;

        logBusinessEvent({
            event: 'logistics.parcel.manual_proxy_closed',
            actorType: 'system',
            actorRole: 'system',
            result: 'success',
            module: 'logistics-service',
            operation: 'closeManualProxyRequest',
            safeContext: { parcelId: parcel.id, outcome },
        });

        if (parcel.proxySupportMessageId) {
            await bot.api.editMessageText(
                TEAM_CHATS.SUPPORT,
                parcel.proxySupportMessageId,
                LOGISTICS_TEXTS_ADMIN.manual_proxy_not_needed(parcel.ttn, outcome),
                { parse_mode: 'HTML' },
            ).catch(err => logger.warn({ err, parcelId: parcel.id }, 'Logistics proxy support message was not updated'));
        }
    }

    /**
     * Sends a reminder to staff who accepted a parcel but haven't picked it up yet,
     * when 2 hours remain before their shift ends.
     */
    async remindBeforeShiftEnd() {
        const now = new Date();

        const parcels = await prisma.parcel.findMany({
            where: {
                status: 'PICKUP_IN_PROGRESS',
                responsibleStaffId: { not: null },
                locationId: { not: null },
                shiftEndReminderSentAt: null,
            },
            include: { responsibleStaff: { include: { user: true } }, location: true }
        });

        for (const parcel of parcels) {
            if (!parcel.locationId) continue;

            const endTime = await this.getShiftEndTime(parcel.locationId, now);
            if (!endTime) continue;

            const msUntilEnd = endTime.getTime() - now.getTime();
            // Remind if 1h45m–2h15m remain (30-min window to avoid re-triggering on each sync)
            if (msUntilEnd < 2.25 * 60 * 60 * 1000 && msUntilEnd > 1.75 * 60 * 60 * 1000) {
                const tid = parcel.responsibleStaff?.user?.telegramId;
                if (!tid) continue;

                const endTimeStr = endTime.toLocaleTimeString('uk-UA', {
                    timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit'
                });

                const kb = new InlineKeyboard()
                    .text(LOGISTICS_TEXTS_STAFF.btn_photo, buildSignedCallback("pph", parcel.id));

                const sent = await bot.api.sendMessage(
                    Number(tid),
                    LOGISTICS_TEXTS_STAFF.pickup_reminder(parcel.ttn, endTimeStr),
                    { parse_mode: 'HTML', reply_markup: kb }
                ).then(() => true).catch(err => { logger.error({ err, ttn: parcel.ttn, parcelId: parcel.id }, 'Logistics shift-end reminder delivery failed'); return false; });

                if (sent) {
                    await prisma.parcel.update({
                        where: { id: parcel.id },
                        data: { shiftEndReminderSentAt: new Date() }
                    });
                }

                logBusinessEvent({
                    event: "logistics.parcel.shift_end_reminder_sent",
                    actorType: "system",
                    actorRole: "system",
                    result: "success",
                    module: "logistics-service",
                    operation: "remindBeforeShiftEnd",
                    safeContext: {
                        parcelId: parcel.id,
                    },
                });
            }
        }
    }

    /**
     * After shift end: resets PICKUP_IN_PROGRESS parcels back to ARRIVED,
     * notifies the old responsible staff, then notifies the next shift.
     */
    async handoffExpiredShiftParcels() {
        const now = new Date();

        const parcels = await prisma.parcel.findMany({
            where: {
                status: { in: ['PICKUP_IN_PROGRESS', 'DELIVERED'] },
                responsibleStaffId: { not: null },
                locationId: { not: null },
            },
            include: { responsibleStaff: { include: { user: true } }, location: true }
        });

        for (const parcel of parcels) {
            if (!parcel.locationId) continue;

            const endTime = await this.getShiftEndTime(parcel.locationId, now);
            if (!endTime) continue;

            // Only hand off after shift end
            if (now.getTime() <= endTime.getTime()) continue;

            // If staff accepted AFTER shift end — they belong to the next shift, don't evict
            if (parcel.acceptedAt && parcel.acceptedAt.getTime() > endTime.getTime()) continue;

            // DELIVERED = physically picked up from NP. Don't reset to ARRIVED —
            // just remind the staff to upload photos. The parcel is already on location.
            if (parcel.status === 'DELIVERED') {
                const freshParcel = await prisma.parcel.findUnique({
                    where: { id: parcel.id },
                    include: { responsibleStaff: { include: { user: true } } }
                });

                const tid = freshParcel?.responsibleStaff?.user?.telegramId;
                const shouldSendPostShiftReminder = Boolean(
                    freshParcel &&
                    freshParcel.status === 'DELIVERED' &&
                    freshParcel.contentPhotoIds.length === 0 &&
                    freshParcel.shiftEndReminderSentAt === null &&
                    tid
                );

                if (shouldSendPostShiftReminder) {
                    const kb = new InlineKeyboard()
                        .text(LOGISTICS_TEXTS_STAFF.btn_photo, buildSignedCallback("pph", parcel.id));

                    const sent = await bot.api.sendMessage(
                        Number(tid),
                        `⏰ Зміна закінчилась, але фото посилки <code>${parcel.ttn}</code> ще не завантажено.\nБудь ласка, надішли фото вмісту. 📸`,
                        { parse_mode: 'HTML', reply_markup: kb }
                    ).then(() => true).catch(err => {
                        logger.error({ err, ttn: parcel.ttn, parcelId: parcel.id }, 'Logistics post-shift photo reminder delivery failed');
                        return false;
                    });

                    if (sent) {
                        await prisma.parcel.update({
                            where: { id: parcel.id },
                            data: { shiftEndReminderSentAt: new Date() }
                        });
                    }
                }

                continue;
            }

            const oldTid = parcel.responsibleStaff?.user?.telegramId;

            // PICKUP_IN_PROGRESS but not picked up — reset for next shift
            await prisma.parcel.update({
                where: { id: parcel.id },
                data: {
                    status: 'ARRIVED',
                    responsibleStaffId: null,
                    acceptedAt: null,
                    recipientPhone: null,
                    shiftEndReminderSentAt: null,
                    photoReminderSentAt: null,
                    staleAlertSentAt: null,
                }
            });

            // Notify old staff
            if (oldTid) {
                await bot.api.sendMessage(
                    Number(oldTid),
                    LOGISTICS_TEXTS_STAFF.shift_ended_handoff(parcel.ttn),
                    { parse_mode: 'HTML' }
                ).catch(err => logger.error({ err, ttn: parcel.ttn, parcelId: parcel.id }, 'Logistics handoff notification to previous staff failed'));
            }

            logBusinessEvent({
                event: "logistics.parcel.handed_off_after_shift",
                actorType: "system",
                actorRole: "system",
                result: "success",
                module: "logistics-service",
                operation: "handoffExpiredShiftParcels",
                safeContext: {
                    parcelId: parcel.id,
                },
            });

            // Notify next shift (if already started)
            await this.notifyNextShiftAboutLeftover(parcel.id);
        }
    }

    /**
     * Notifies the staff of the next shift about a leftover parcel.
     * Called after handoff and also at start of each sync cycle.
     */
    private async notifyShiftAboutLeftover(parcelId: string, shiftStart: Date, shiftEnd: Date) {
        const parcel = await prisma.parcel.findUnique({
            where: { id: parcelId },
            include: { location: true }
        });
        if (!parcel?.locationId) return;

        const shifts = await prisma.workShift.findMany({
            where: {
                locationId: parcel.locationId,
                date: { gte: shiftStart, lt: shiftEnd }
            },
            include: { staff: { include: { user: true } } }
        });

        for (const shift of shifts) {
            const tid = shift.staff?.user?.telegramId;
            if (!tid) continue;

            const kb = new InlineKeyboard()
                .text(LOGISTICS_TEXTS_STAFF.btn_accept, `parcel_accept_${parcel.id}`)
                .text(LOGISTICS_TEXTS_STAFF.btn_reject, buildSignedCallback("prj", parcel.id)).danger();

            await bot.api.sendMessage(
                Number(tid),
                LOGISTICS_TEXTS_STAFF.leftover_parcel(parcel.ttn),
                { parse_mode: 'HTML', reply_markup: kb }
            ).catch(err => logger.error({ err, ttn: parcel.ttn, parcelId: parcel.id }, 'Logistics leftover parcel notification to next shift failed'));
        }
    }

    async notifyNextShiftAboutLeftover(parcelId: string) {
        const now = new Date();
        const { shiftStart, shiftEnd } = this.getKyivShiftDateRange(now);
        await this.notifyShiftAboutLeftover(parcelId, shiftStart, shiftEnd);
    }

    async notifyTomorrowShiftAboutLeftover(parcelId: string) {
        const { shiftStart, shiftEnd } = this.getKyivCalendarDateRange(new Date(), 1);
        await this.notifyShiftAboutLeftover(parcelId, shiftStart, shiftEnd);
    }

    /**
     * Нагадування завантажити фото — через 2 години після того, як посилку забрали.
     *
     * Лише DELIVERED. До 06.12.2026 сюди потрапляв і PICKUP_IN_PROGRESS — посилка,
     * яку тільки погодились забрати: Fly Kids (Рівне) о 14:50 отримала «завантаж фото
     * вмісту» через дві години після «Так, заберу», коли доручення ще не було, а
     * коробка лежала в поштоматі. Фото прийшло, підтримка його підтвердила, і
     * посилка закрилась за три дні до видачі. Про незабрану посилку нагадує
     * remindBeforeShiftEnd.
     */
    private async remindPhotoUpload() {
        const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);

        const parcels = await prisma.parcel.findMany({
            where: {
                status: 'DELIVERED',
                contentPhotoIds: { isEmpty: true },
                photoReminderSentAt: null,
                responsibleStaffId: { not: null },
                acceptedAt: { not: null, lt: twoHoursAgo },
                // Взяли зранку, забрали щойно: дві години рахуються від видачі.
                OR: [{ deliveredAt: null }, { deliveredAt: { lt: twoHoursAgo } }],
            },
            include: { responsibleStaff: { include: { user: true } }, location: true }
        });

        for (const parcel of parcels) {
            const tid = parcel.responsibleStaff?.user?.telegramId;
            if (!tid) continue;

            const kb = new InlineKeyboard()
                .text(LOGISTICS_TEXTS_STAFF.btn_photo, buildSignedCallback("pph", parcel.id));

            const sent = await bot.api.sendMessage(Number(tid),
                `⏰ <b>Нагадування:</b> будь ласка, завантаж фото вмісту посилки <code>${parcel.ttn}</code> (${escapeHtml(formatLogisticsLocation(parcel.location))}).\n\nНатисни кнопку нижче: 📸`,
                { parse_mode: 'HTML', reply_markup: kb }
            ).then(() => true).catch(err => { logger.error({ err, ttn: parcel.ttn, parcelId: parcel.id }, 'Logistics photo reminder delivery failed'); return false; });

            if (sent) {
                await prisma.parcel.update({
                    where: { id: parcel.id },
                    data: { photoReminderSentAt: new Date() }
                });
                logBusinessEvent({
                    event: "logistics.parcel.photo_reminder_sent",
                    actorType: "system",
                    actorRole: "system",
                    result: "success",
                    module: "logistics-service",
                    operation: "remindPhotoUpload",
                    safeContext: {
                        parcelId: parcel.id,
                    },
                });
            }
        }
    }

    /**
     * Alerts support about parcels waiting at Nova Poshta (ARRIVED) for more than 2 days.
     * DELIVERED без фото тут більше немає: про неї сигналить alertOverdueParcels
     * з відліком від deliveredAt, а не від updatedAt.
     */
    private async checkStaleParcels() {
        const twoDaysAgo = new Date();
        twoDaysAgo.setDate(twoDaysAgo.getDate() - 2);

        const staleParcels = await prisma.parcel.findMany({
            where: {
                status: 'ARRIVED',
                updatedAt: { lt: twoDaysAgo },
                staleAlertSentAt: null,
            },
            include: { location: true }
        });

        for (const parcel of staleParcels) {
            const daysSinceUpdate = Math.floor((Date.now() - parcel.updatedAt.getTime()) / (1000 * 60 * 60 * 24));
            await this.notifySupport(parcel.id, 'DELAYED');
            await prisma.parcel.update({ where: { id: parcel.id }, data: { staleAlertSentAt: new Date() } });
            logger.warn({ ttn: parcel.ttn, days: daysSinceUpdate, parcelId: parcel.id }, 'Logistics stale parcel alert sent');
        }
    }
}

export const logisticsService = new LogisticsService();
