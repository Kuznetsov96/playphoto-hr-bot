import logger from "../core/logger.js";
import { SCHEDULE_NOTIFICATION_SCHEDULE_CALLBACK } from "../constants/schedule-notification-callbacks.js";
import { InlineKeyboard, Bot } from "grammy";
import type { MyContext } from "../types/context.js";
import prisma from "../db/core.js";
import { candidateRepository } from "../repositories/candidate-repository.js";
import { interviewRepository } from "../repositories/interview-repository.js";
import { trainingRepository } from "../repositories/training-repository.js";
import { CandidateStatus, FunnelStep } from "@prisma/client";
import { TEAM_CHATS, HR_NAME, ADMIN_IDS, AWS_SCHEDULE_NOTIFICATIONS_ENABLED, AWS_REPLACEMENT_AUTO_CONFIRM_ENABLED, AWS_ACCESS_REVOCATIONS_ENABLED, AWS_RECRUITING_COMMANDS_ENABLED, AWS_RECRUITING_MIRROR_ENABLED, SUPPORT_THREADS_ENABLED } from "../config.js";
import { scheduleNotificationDispatcher } from "./schedule-notification-dispatcher.js";
import { recruitingCommandDispatcher } from "./recruiting-command-dispatcher.js";
import { createShootAlertDispatcher } from "./shoot-alert-dispatcher.js";
import { createShootTaskDispatcher } from "./shoot-task-dispatcher.js";
import { createTaskNoticeDispatcher } from "./task-notice-dispatcher.js";
import { startPolling } from "../utils/polling.js";
import { createReplacementNotificationDispatcher } from "./replacement-notification-dispatcher.js";
import { runAccessRevocations } from "./access-revocation-dispatcher.js";
import { taskService } from "./task-service.js";
import { truncateText } from "../utils/task-helpers.js";
import { escapeHtml, htmlToPlainText } from "../handlers/admin/utils.js";


import { CANDIDATE_TEXTS, getTrainingTypeLabel } from "../constants/candidate-texts.js";
import { processInviteReminders } from "../workers/invite-reminder.js";
import { autoCompleteOverdueInterviews } from "./interview-auto-complete.js";
import { isBotBlocked, handleBlockedCandidate } from "../utils/bot-blocked.js";
import { logBusinessEvent } from "../core/log-events.js";
import { sessionRepository } from "../repositories/session-repository.js";
import { isImpossibleMentorState } from "./funnel-anomaly-detector.js";
import { selectAbandonedScreeningCandidates } from "./abandoned-screening-selection.js";
import { buildSignedCallback } from "../utils/signed-callback.js";
import { createKyivDate } from "../utils/bot-utils.js";
import { getBirthDateRejection } from "../utils/candidate-age.js";
import { redis } from "../core/redis.js";
import { formatLocation } from "../utils/location-label.js";
import { ADMIN_TEXTS } from "../constants/admin-texts.js";
import { surnameAndName } from "../utils/person-name.js";
import { formatShiftLocationLabel } from "../utils/logistics-formatters.js";
import { isBlocklistedRecipientError } from "./telegram-blocklist-outgoing.js";


/**
 * Фоновий вокер для автоматизації воронки.
 * Перевіряє нагадування та фінальні опитування кожні 5 хвилин.
 */

/**
 * Скільки анкет полагодити за один тік. Обидві функції-ремонтники роблять по
 * два записи на кандидатку, тож без межі накопичений завал перетворював тік
 * на довгу серію записів. Залишок підбере наступний тік через п'ять хвилин —
 * ці полагодження не термінові за визначенням.
 */
const WORKER_REPAIR_BATCH_SIZE = 50;

export async function startWorker(bot: Bot<MyContext>) {
    let iteration = 0;
    let lastAutoCloseSweepAt = 0;
    let iterationInProgress = false;
    return setInterval(async () => {
        if (iterationInProgress) {
            logger.warn("Candidate workflow worker skipped an overlapping local iteration");
            return;
        }

        iterationInProgress = true;
        const leaseKey = "worker:candidate-workflow:lease";
        const leaseToken = `${process.pid}:${Date.now()}:${Math.random()}`;
        let heartbeat: NodeJS.Timeout | undefined;
        iteration++;
        try {
            const acquired = await redis.set(leaseKey, leaseToken, "PX", 15 * 60 * 1000, "NX");
            if (acquired !== "OK") {
                logger.debug("Candidate workflow worker skipped because another instance owns the lease");
                return;
            }
            heartbeat = setInterval(() => {
                redis.eval(
                    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end",
                    1,
                    leaseKey,
                    leaseToken,
                    String(15 * 60 * 1000),
                ).catch(error => logger.error({ err: error }, "Failed to renew candidate worker lease"));
            }, 60 * 1000);

            const now = new Date();
            const nowTime = now.getTime();
            logger.debug({
                event: "worker.tick",
                iteration,
                kyivTime: now.toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv' })
            }, "⚙️ Worker tick");

            // 0. Process HR Invites (24h ping / 48h reset)
            await processInviteReminders(bot);

            // 0.1. Обіцяне «надішлемо сповіщення»: нові вікна співбесід тим, хто чекає.
            try {
                const { notifyWaitlistAboutNewSlots } = await import("./interview-slot-waitlist.js");
                await notifyWaitlistAboutNewSlots(bot.api);
            } catch (e) {
                logger.error({ err: e }, "Interview waitlist notification failed");
            }

            // 1. Process HR Decisions (6 hours delay)
            const sixHoursAgo = new Date(nowTime - 6 * 60 * 60 * 1000);

            const decisionCandidates = await candidateRepository.findForDecisionNotification(sixHoursAgo);

            for (const cand of decisionCandidates) {
                try {
                    const decision = cand.hrDecision;

                    if (decision === "ACCEPTED") {
                        try {
                            await bot.api.sendMessage(
                                Number(cand.user.telegramId),
                                CANDIDATE_TEXTS["worker-offer-accepted"](),
                                {
                                    parse_mode: "HTML",
                                    reply_markup: new InlineKeyboard().text("Написати нам", "contact_hr")
                                }
                            );
                            await candidateRepository.update(cand.id, {
                                status: CandidateStatus.MENTOR_MANUAL,
                                notificationSent: true
                            });

                            logBusinessEvent({
                                event: "candidate.offer.notification_sent",
                                candidateId: cand.id,
                                telegramId: cand.user.telegramId,
                                actorType: "system",
                                actorRole: "system",
                                stage: "ACCEPTED",
                                result: "success",
                                module: "worker",
                                operation: "processDecisionNotifications",
                                safeContext: {
                                    decision,
                                },
                            });
                        } catch (sendErr: any) {
                            if (isBlocklistedRecipientError(sendErr)) {
                                // Терминально: маркер ставим как при успехе, иначе выборка notificationSent:false вечно вернёт её.
                                await candidateRepository.update(cand.id, {
                                    status: CandidateStatus.MENTOR_MANUAL,
                                    notificationSent: true
                                });
                                logger.info({ candidateId: cand.id }, "Candidate offer notification skipped: recipient on Telegram blocklist");
                            } else if (isBotBlocked(sendErr)) {
                                await handleBlockedCandidate(bot.api, cand.id, cand.fullName || "Candidate");
                            } else {
                                logger.error({ err: sendErr, candidateId: cand.id }, "Candidate offer notification delivery failed");
                                logBusinessEvent({
                                    event: "candidate.offer.notification_sent",
                                    level: "error",
                                    candidateId: cand.id,
                                    telegramId: cand.user.telegramId,
                                    actorType: "system",
                                    actorRole: "system",
                                    stage: "OFFER_DECISION",
                                    result: "failed",
                                    reasonCode: "TELEGRAM_DELIVERY_FAILED",
                                    module: "worker",
                                    operation: "processDecisionNotifications",
                                    safeContext: {
                                        decision,
                                    },
                                    error: sendErr,
                                });
                            }
                        }
                    } else if (decision === "REJECTED") {
                        try {
                            await bot.api.sendMessage(
                                Number(cand.user.telegramId),
                                CANDIDATE_TEXTS["worker-offer-rejected"]
                            );
                            await candidateRepository.update(cand.id, {
                                status: CandidateStatus.REJECTED,
                                notificationSent: true
                            });
                            logBusinessEvent({
                                event: "candidate.rejection.notification_sent",
                                candidateId: cand.id,
                                telegramId: cand.user.telegramId,
                                actorType: "system",
                                actorRole: "system",
                                stage: "REJECTED",
                                result: "success",
                                module: "worker",
                                operation: "processDecisionNotifications",
                                safeContext: {
                                    decision,
                                },
                            });
                        } catch (sendErr) {
                            if (isBlocklistedRecipientError(sendErr)) {
                                await candidateRepository.update(cand.id, {
                                    status: CandidateStatus.REJECTED,
                                    notificationSent: true
                                });
                                logger.info({ candidateId: cand.id }, "Candidate rejection notification skipped: recipient on Telegram blocklist");
                            } else if (isBotBlocked(sendErr)) {
                                await handleBlockedCandidate(bot.api, cand.id, cand.fullName || "Candidate");
                            } else {
                                logger.error({ err: sendErr, candidateId: cand.id }, "Candidate rejection notification delivery failed");
                                logBusinessEvent({
                                    event: "candidate.rejection.notification_sent",
                                    level: "error",
                                    candidateId: cand.id,
                                    telegramId: cand.user.telegramId,
                                    actorType: "system",
                                    actorRole: "system",
                                    stage: "REJECTED",
                                    result: "failed",
                                    reasonCode: "TELEGRAM_DELIVERY_FAILED",
                                    module: "worker",
                                    operation: "processDecisionNotifications",
                                    safeContext: {
                                        decision,
                                    },
                                    error: sendErr,
                                });
                            }
                        }
                    }
                } catch (e) {
                    logger.error({ err: e, candidateId: cand.id }, "Candidate workflow processing failed");
                }
            }

            // 2. Нагадування Кандидату про Співбесіду (6 годин)
            const sixHoursFuture = new Date(nowTime + 6 * 60 * 60 * 1000);
            const slots6h = await interviewRepository.findForReminder('reminded6h', sixHoursFuture);

            for (const slot of slots6h) {
                if (!slot.candidate) continue;
                try {
                    const timeStr = slot.startTime.toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' });
                    const hrDisplay = HR_NAME.startsWith("HR") ? HR_NAME : `наша HR ${HR_NAME}`;

                    const msg = await bot.api.sendMessage(
                        Number(slot.candidate.user.telegramId),
                        CANDIDATE_TEXTS["worker-interview-reminder-6h"](timeStr, hrDisplay),
                        { parse_mode: "HTML" }
                    );
                    await interviewRepository.updateSlot(slot.id, { reminded6h: true, lastReminderMsgId: msg.message_id });
                    logBusinessEvent({
                        event: "candidate.interview.reminder_sent",
                        candidateId: slot.candidate.id,
                        telegramId: slot.candidate.user.telegramId,
                        actorType: "system",
                        actorRole: "system",
                        stage: "INTERVIEW",
                        result: "success",
                        module: "worker",
                        operation: "processInterviewReminders",
                        safeContext: {
                            slotId: slot.id,
                            reminderType: "6h",
                            scheduledAt: slot.startTime.toISOString(),
                        },
                    });
                } catch (e: any) {
                    if (isBlocklistedRecipientError(e)) {
                        await interviewRepository.updateSlot(slot.id, { reminded6h: true });
                        logger.info({ candidateId: slot.candidate?.id, slotId: slot.id }, "6h interview reminder skipped: recipient on Telegram blocklist");
                    } else if (isBotBlocked(e) && slot.candidate) {
                        await handleBlockedCandidate(bot.api, slot.candidate.id, slot.candidate.fullName || "Candidate");
                    } else {
                        logger.error({ err: e, candidateId: slot.candidate?.id, slotId: slot.id }, "Failed to send 6h interview reminder");
                        logBusinessEvent({
                            event: "candidate.interview.reminder_sent",
                            level: "error",
                            candidateId: slot.candidate?.id,
                            telegramId: slot.candidate?.user.telegramId,
                            actorType: "system",
                            actorRole: "system",
                            stage: "INTERVIEW",
                            result: "failed",
                            reasonCode: "TELEGRAM_DELIVERY_FAILED",
                            module: "worker",
                            operation: "processInterviewReminders",
                            safeContext: {
                                slotId: slot.id,
                                reminderType: "6h",
                            },
                            error: e,
                        });
                    }
                }
            }

            // 3. Нагадування Кандидату про Співбесіду (10 хвилин)
            const tenMinFuture = new Date(nowTime + 10 * 60 * 1000);
            const slots10m = await interviewRepository.findForReminder('reminded10m', tenMinFuture);

            for (const slot of slots10m) {
                if (!slot.candidate) continue;
                try {
                    const meetLink = slot.candidate.googleMeetLink;
                    const timeStr = slot.startTime.toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' });
                    const hrDisplay = HR_NAME.startsWith("HR") ? HR_NAME : `наша HR ${HR_NAME}`;

                    await bot.api.sendMessage(
                        Number(slot.candidate.user.telegramId),
                        CANDIDATE_TEXTS["worker-interview-reminder-10m"](timeStr, hrDisplay, meetLink || undefined),
                        { parse_mode: "HTML" }
                    );
                    await interviewRepository.updateSlot(slot.id, { reminded10m: true });
                    logBusinessEvent({
                        event: "candidate.interview.reminder_sent",
                        candidateId: slot.candidate.id,
                        telegramId: slot.candidate.user.telegramId,
                        actorType: "system",
                        actorRole: "system",
                        stage: "INTERVIEW",
                        result: "success",
                        module: "worker",
                        operation: "processInterviewReminders",
                        safeContext: {
                            slotId: slot.id,
                            reminderType: "10m",
                            scheduledAt: slot.startTime.toISOString(),
                        },
                    });
                } catch (e: any) {
                    if (isBlocklistedRecipientError(e)) {
                        await interviewRepository.updateSlot(slot.id, { reminded10m: true });
                        logger.info({ candidateId: slot.candidate?.id, slotId: slot.id }, "10m interview reminder skipped: recipient on Telegram blocklist");
                    } else if (isBotBlocked(e) && slot.candidate) {
                        await handleBlockedCandidate(bot.api, slot.candidate.id, slot.candidate.fullName || "Candidate");
                    } else {
                        logBusinessEvent({
                            event: "candidate.interview.reminder_sent",
                            level: "error",
                            candidateId: slot.candidate?.id,
                            telegramId: slot.candidate?.user.telegramId,
                            actorType: "system",
                            actorRole: "system",
                            stage: "INTERVIEW",
                            result: "failed",
                            reasonCode: "TELEGRAM_DELIVERY_FAILED",
                            module: "worker",
                            operation: "processInterviewReminders",
                            safeContext: {
                                slotId: slot.id,
                                reminderType: "10m",
                            },
                            error: e,
                        });
                    }
                }
            }

            // --- TRAINING & DISCOVERY REMINDERS ---

            // 5. Training/Discovery Reminder (6 hours)
            const trainingSlots6h = await trainingRepository.findForReminder('reminded6h', sixHoursFuture);

            for (const slot of trainingSlots6h) {
                if (!slot.candidate && !slot.candidateDiscovery) continue;
                try {
                    const cand = (slot.candidate || slot.candidateDiscovery)!;
                    const isDiscovery = !!slot.candidateDiscovery;

                    const timeStr = slot.startTime.toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' });

                    const typeLabel = getTrainingTypeLabel(isDiscovery);
                    const msg = await bot.api.sendMessage(
                        Number(cand.user.telegramId),
                        CANDIDATE_TEXTS["worker-training-reminder-6h"](typeLabel, timeStr),
                        {
                            parse_mode: "HTML",
                            reply_markup: new InlineKeyboard().text("Написати нам", "contact_hr")
                        }
                    );
                    await trainingRepository.updateSlot(slot.id, { reminded6h: true, lastReminderMsgId: msg.message_id });
                    logBusinessEvent({
                        event: isDiscovery ? "candidate.discovery.reminder_sent" : "candidate.training.reminder_sent",
                        candidateId: cand.id,
                        telegramId: cand.user.telegramId,
                        actorType: "system",
                        actorRole: "system",
                        stage: isDiscovery ? "DISCOVERY" : "TRAINING",
                        result: "success",
                        module: "worker",
                        operation: "processTrainingReminders",
                        safeContext: {
                            slotId: slot.id,
                            reminderType: "6h",
                            scheduledAt: slot.startTime.toISOString(),
                        },
                    });
                } catch (e: any) {
                    const cand = (slot.candidate || slot.candidateDiscovery)!;
                    const isDiscovery = !!slot.candidateDiscovery;
                    if (isBlocklistedRecipientError(e)) {
                        await trainingRepository.updateSlot(slot.id, { reminded6h: true });
                        logger.info({ candidateId: cand?.id, slotId: slot.id }, "Training reminder skipped: recipient on Telegram blocklist");
                    } else if (isBotBlocked(e) && cand) {
                        await handleBlockedCandidate(bot.api, cand.id, cand.fullName || "Candidate");
                    } else {
                        logBusinessEvent({
                            event: isDiscovery ? "candidate.discovery.reminder_sent" : "candidate.training.reminder_sent",
                            level: "error",
                            candidateId: cand.id,
                            telegramId: cand.user.telegramId,
                            actorType: "system",
                            actorRole: "system",
                            stage: isDiscovery ? "DISCOVERY" : "TRAINING",
                            result: "failed",
                            reasonCode: "TELEGRAM_DELIVERY_FAILED",
                            module: "worker",
                            operation: "processTrainingReminders",
                            safeContext: {
                                slotId: slot.id,
                                reminderType: "6h",
                            },
                            error: e,
                        });
                    }
                }
            }

            // 5.1 NEW: Candidate Training Reminder (1 hour)
            const oneHourFuture = new Date(nowTime + 60 * 60 * 1000);
            const trainingSlots1h = await prisma.trainingSlot.findMany({
                where: {
                    isBooked: true,
                    startTime: { lte: oneHourFuture, gte: now },
                    reminded6h: true,
                    reminded10m: false, // Use a temporary check or add reminded1h to schema
                    candidateId: { not: null }
                },
                include: { candidate: { include: { user: true } } }
            });

            for (const slot of trainingSlots1h) {
                // To avoid spamming every 5 mins, we'd ideally need a 'reminded1h' column. 
                // Since I can't easily add it now, I'll skip this or use a cache.
                // For now, let's focus on the 10m and 5m which are more critical.
            }

            // 6. Training/Discovery Reminder (10 minutes)
            const trainingSlots10m = await trainingRepository.findForReminder('reminded10m', tenMinFuture);

            for (const slot of trainingSlots10m) {
                if (!slot.candidate && !slot.candidateDiscovery) continue;
                try {
                    const cand = (slot.candidate || slot.candidateDiscovery)!;
                    const isDiscovery = !!slot.candidateDiscovery;
                    const meetLink = isDiscovery ? cand.trainingMeetLink : cand.trainingMeetLink; // Both use same field for now

                    const timeStr = slot.startTime.toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' });

                    const typeLabel = getTrainingTypeLabel(isDiscovery);
                    await bot.api.sendMessage(
                        Number(cand.user.telegramId),
                        CANDIDATE_TEXTS["worker-training-reminder-10m"](typeLabel, timeStr, meetLink || undefined),
                        {
                            parse_mode: "HTML",
                            reply_markup: new InlineKeyboard().text("Написати нам", "contact_hr")
                        }
                    );
                    await trainingRepository.updateSlot(slot.id, { reminded10m: true });
                    logBusinessEvent({
                        event: isDiscovery ? "candidate.discovery.reminder_sent" : "candidate.training.reminder_sent",
                        candidateId: cand.id,
                        telegramId: cand.user.telegramId,
                        actorType: "system",
                        actorRole: "system",
                        stage: isDiscovery ? "DISCOVERY" : "TRAINING",
                        result: "success",
                        module: "worker",
                        operation: "processTrainingReminders",
                        safeContext: {
                            slotId: slot.id,
                            reminderType: "10m",
                            scheduledAt: slot.startTime.toISOString(),
                        },
                    });
                } catch (e: any) {
                    const cand = (slot.candidate || slot.candidateDiscovery)!;
                    const isDiscovery = !!slot.candidateDiscovery;
                    if (isBlocklistedRecipientError(e)) {
                        await trainingRepository.updateSlot(slot.id, { reminded10m: true });
                        logger.info({ candidateId: cand?.id, slotId: slot.id }, "Training reminder skipped: recipient on Telegram blocklist");
                    } else if (isBotBlocked(e) && cand) {
                        await handleBlockedCandidate(bot.api, cand.id, cand.fullName || "Candidate");
                    } else {
                        logBusinessEvent({
                            event: isDiscovery ? "candidate.discovery.reminder_sent" : "candidate.training.reminder_sent",
                            level: "error",
                            candidateId: cand.id,
                            telegramId: cand.user.telegramId,
                            actorType: "system",
                            actorRole: "system",
                            stage: isDiscovery ? "DISCOVERY" : "TRAINING",
                            result: "failed",
                            reasonCode: "TELEGRAM_DELIVERY_FAILED",
                            module: "worker",
                            operation: "processTrainingReminders",
                            safeContext: {
                                slotId: slot.id,
                                reminderType: "10m",
                            },
                            error: e,
                        });
                    }
                }
            }

            // 6.5 Нагадування наставнику прибрано 01.10.2026: наставника в процесі немає.
            // 7. Auto-Complete (Interview & Training)
            await autoCompleteOverdueInterviews(bot.api);

            // MENTOR NOTIFICATION: Delayed from startTime
            // Discovery (Знайомство) - 20 min from start
            // Training (Навчання) - 40 min from start
            const twentyMinAgo = new Date(Date.now() - 20 * 60 * 1000);
            const fortyMinAgo = new Date(Date.now() - 40 * 60 * 1000);

            const pendingMentorNotifs = await prisma.trainingSlot.findMany({
                where: {
                    isBooked: true,
                    remindedCompletion: false,
                    OR: [
                        {
                            candidateDiscovery: { status: "DISCOVERY_SCHEDULED" as any },
                            startTime: { lt: twentyMinAgo }
                        },
                        {
                            candidate: { status: CandidateStatus.TRAINING_SCHEDULED },
                            startTime: { lt: fortyMinAgo }
                        }
                    ]
                },
                // user потрібен, щоб написати кандидатці: telegramId лежить на
                // ньому, а не на Candidate.
                include: {
                    candidate: { include: { user: true } },
                    candidateDiscovery: { include: { user: true } },
                }
            });

            for (const slot of pendingMentorNotifs) {
                const cand = slot.candidate || slot.candidateDiscovery;
                if (!cand) continue;

                try {

                    // Кандидатці теж треба сказати, що зустріч завершилася.
                    // Раніше повідомлення йшло тільки менторові, і далі
                    // починався найдовший мовчазний відрізок воронки: людина
                    // не знала, чи її ще розглядають. Доставка best-effort —
                    // заблокований бот не має зривати позначку слота.
                    try {
                        await bot.api.sendMessage(
                            Number(cand.user?.telegramId ?? (cand as any).telegramId),
                            CANDIDATE_TEXTS["worker-meeting-completed"](getTrainingTypeLabel(!!slot.candidateDiscovery)),
                            {
                                parse_mode: "HTML",
                                reply_markup: new InlineKeyboard().text("Написати нам", "contact_hr"),
                            },
                        );
                    } catch (e: any) {
                        if (isBlocklistedRecipientError(e)) {
                            // Маркер remindedCompletion ставится ниже в любом случае.
                            logger.info({ candidateId: cand.id }, "Meeting-completed notice skipped: recipient on Telegram blocklist");
                        } else if (isBotBlocked(e)) {
                            await handleBlockedCandidate(bot.api, cand.id, cand.fullName || "Candidate");
                        } else {
                            logger.warn({ err: e, candidateId: cand.id }, "Meeting-completed notice to candidate failed");
                        }
                    }

                    await trainingRepository.updateSlot(slot.id, { remindedCompletion: true });
                    // IMPORTANT: We do NOT change candidate status here. They stay in the calendar/hub
                    // until the mentor manually clicks "Passed" or "Failed" in the profile.
                } catch (e) { }
            }

            // 8. Task Automations
            await processTaskAutomations(bot);

            // Run stale-item cleanup hourly and immediately after worker startup.
            if (nowTime - lastAutoCloseSweepAt >= 60 * 60 * 1000) {
                lastAutoCloseSweepAt = nowTime;

                // 9. Auto-close stale tasks (48h after workDate)
                await processAutoCloseTasks();

                // 10. Auto-close stale outgoing topics (48h after last activity)
                await processAutoCloseTopics(bot);

                // 10.1 Auto-close stale support tickets (48h after last activity)
                await processAutoCloseTickets(bot);
            }

            // 11. 🛡️ Reliability FIX: Notify abandoned applications (once a day at 11:00)
            const kyivHour = parseInt(new Intl.DateTimeFormat('uk-UA', {
                hour: '2-digit',
                hour12: false,
                timeZone: 'Europe/Kyiv'
            }).format(now));

            if (kyivHour === 11 && now.getMinutes() < 5) {
                await processAbandonedApplications(bot);
                await processAutoRejectInactiveCandidates(bot);
                await processLegacyAgeLimitCandidates(bot);
                // processStalePipelineAlert disabled: HR/Mentor/Admin see their queues in the bot menus
            }

            // 11.1 Нагадування «оберіть час зустрічі» і тривога «Mentor handoff» прибрані
            // 01.10.2026: наставника в процесі немає, слотів навчання — нуль.

            // 11.2 Funnel anomaly detection and alerting
            await processFunnelAnomalies(bot);

            // 11.3 Reliability guardrails for stuck or inconsistent pipeline states
            await processPipelineHealth(bot);

            // 12. Post-staging admin reminder (1h after staging ends)
            await processPostStagingReminder(bot);

        } catch (error) {
            logger.error({ err: error }, "Candidate workflow worker iteration failed");
        } finally {
            if (heartbeat) clearInterval(heartbeat);
            await redis.eval(
                "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
                1,
                leaseKey,
                leaseToken,
            ).catch(error => logger.error({ err: error }, "Failed to release candidate worker lease"));
            iterationInProgress = false;
        }
    }, 5 * 60 * 1000);
}

const SCHEDULE_NOTIFICATION_POLL_MS = 60 * 1000;

/**
 * Polls the backend for schedule-change notifications it has already decided to
 * send, and renders them in Telegram. Urgency, recipients, and deduplication all
 * stay in the backend; duplicate sends are prevented by the dispatcher's own
 * Redis lease. Disabled unless AWS_SCHEDULE_NOTIFICATIONS_ENABLED is true.
 */
export function startScheduleNotificationDispatcher(bot: Bot<MyContext>) {
    if (!AWS_SCHEDULE_NOTIFICATIONS_ENABLED) {
        logBusinessEvent({
            event: "bot.schedule_notifications.disabled",
            actorType: "system",
            actorRole: "system",
            result: "skipped",
            reasonCode: "FEATURE_FLAG_OFF",
            module: "worker",
            operation: "startScheduleNotificationDispatcher",
        });
        return undefined;
    }

    logBusinessEvent({
        event: "bot.schedule_notifications.started",
        actorType: "system",
        actorRole: "system",
        result: "success",
        module: "worker",
        operation: "startScheduleNotificationDispatcher",
        safeContext: { pollIntervalMs: SCHEDULE_NOTIFICATION_POLL_MS },
    });

    return setInterval(() => {
        scheduleNotificationDispatcher.runOnce(bot.api).catch(error => {
            logger.error({ err: error }, "Schedule notification dispatcher iteration failed");
        });
    }, SCHEDULE_NOTIFICATION_POLL_MS);
}

const REPLACEMENT_NOTIFICATION_POLL_MS = 60 * 1000;

/**
 * Polls the backend for replacement notifications it has already decided to
 * send (offers, closures, reopenings, owner review, reverts), and renders
 * them in Telegram. Same shape as `startScheduleNotificationDispatcher`:
 * recipients and payload content stay decided by the backend, and this loop
 * only delivers. Disabled unless AWS_REPLACEMENT_AUTO_CONFIRM_ENABLED is true,
 * so nothing polls until the auto-confirm feature itself is turned on.
 */
export function startReplacementNotificationDispatcher(bot: Bot<MyContext>) {
    if (!AWS_REPLACEMENT_AUTO_CONFIRM_ENABLED) {
        logBusinessEvent({
            event: "bot.replacement_notifications.disabled",
            actorType: "system",
            actorRole: "system",
            result: "skipped",
            reasonCode: "FEATURE_FLAG_OFF",
            module: "worker",
            operation: "startReplacementNotificationDispatcher",
        });
        return undefined;
    }

    logBusinessEvent({
        event: "bot.replacement_notifications.started",
        actorType: "system",
        actorRole: "system",
        result: "success",
        module: "worker",
        operation: "startReplacementNotificationDispatcher",
        safeContext: { pollIntervalMs: REPLACEMENT_NOTIFICATION_POLL_MS },
    });

    const dispatcher = createReplacementNotificationDispatcher(bot.api);
    return setInterval(() => {
        dispatcher.dispatchPending().catch(error => {
            logger.error({ err: error }, "Replacement notification dispatcher iteration failed");
        });
    }, REPLACEMENT_NOTIFICATION_POLL_MS);
}

const SHOOT_ALERT_POLL_MS = 60 * 1000;

/**
 * Delivers the backend's shoot alerts (shoots without a photographer) to the
 * main admin. Deliberately has no feature flag: the deploy form re-sets flags
 * on every release, and the loop is harmless while the queue is empty.
 */
export function startShootAlertDispatcher(bot: Bot<MyContext>) {
    logBusinessEvent({
        event: "bot.shoot_alerts.started",
        actorType: "system",
        actorRole: "system",
        result: "success",
        module: "worker",
        operation: "startShootAlertDispatcher",
        safeContext: { pollIntervalMs: SHOOT_ALERT_POLL_MS },
    });

    const dispatcher = createShootAlertDispatcher(bot.api);
    let running = false;
    return setInterval(() => {
        if (running) return;
        running = true;
        dispatcher.runOnce()
            .catch(error => {
                logger.error({ err: error }, "Shoot alert dispatcher iteration failed");
            })
            .finally(() => {
                running = false;
            });
    }, SHOOT_ALERT_POLL_MS);
}

const TASK_NOTICE_POLL_MS = 30 * 1000;

/** Сообщения о новых задачах кабинета. Без флага, как съёмки: пустая очередь ничего не шлёт. */
export function startTaskNoticeDispatcher(bot: Bot<MyContext>) {
    logBusinessEvent({
        event: "bot.task_notices.started",
        actorType: "system",
        actorRole: "system",
        result: "success",
        module: "worker",
        operation: "startTaskNoticeDispatcher",
        safeContext: { pollIntervalMs: TASK_NOTICE_POLL_MS },
    });
    const dispatcher = createTaskNoticeDispatcher(bot.api);
    return startPolling(() => dispatcher.runOnce(), TASK_NOTICE_POLL_MS, (error: unknown) => {
        // Только имя: в ошибке разбора могло бы оказаться название задачи.
        logger.error({ errorName: error instanceof Error ? error.name : typeof error }, "Task notice dispatcher iteration failed");
    });
}

const SHOOT_TASK_POLL_MS = 60 * 1000;

/**
 * Повідомлення фотографам про зйомки (план 4). Без флага, як диспетчер ShootAlert: форма
 * деплою перезаписує всі флаги, а порожня черга (вебапп з вимкненим SHOOT_TASKS_ENABLED)
 * нічого не шле. startPolling не дає опитуванням перекритися в одному процесі; кілька процесів
 * (репліки, перекриття виходів) потребували б оренди рядків у вебаппі — див. shoot-task-dispatcher.ts.
 */
export function startShootTaskDispatcher(bot: Bot<MyContext>) {
    logBusinessEvent({
        event: "bot.shoot_tasks.started",
        actorType: "system",
        actorRole: "system",
        result: "success",
        module: "worker",
        operation: "startShootTaskDispatcher",
        safeContext: { pollIntervalMs: SHOOT_TASK_POLL_MS },
    });
    const dispatcher = createShootTaskDispatcher(bot.api);
    return startPolling(() => dispatcher.runOnce(), SHOOT_TASK_POLL_MS, (error: unknown) => {
        // Без err цілком: помилка може нести тіло запиту з текстом повідомлення.
        logger.error({ errorName: error instanceof Error ? error.name : typeof error }, "Shoot task dispatcher iteration failed");
    });
}

const ACCESS_REVOCATION_POLL_MS = 60 * 1000;

/**
 * Polls Task 5's access-revocation queue: REVOKE rows lose channel/hub/support
 * access via `accessService.revokeAccess`, RESTORE rows get a fresh one-time
 * invite link via `accessService.createInviteLink`. Same shape as
 * `startScheduleNotificationDispatcher` — a plain `setInterval`, disabled
 * unless `AWS_ACCESS_REVOCATIONS_ENABLED` is true, so a new background loop can
 * be switched off with an env var rather than a rollback.
 */
export function startAccessRevocationDispatcher(bot: Bot<MyContext>) {
    if (!AWS_ACCESS_REVOCATIONS_ENABLED) {
        logBusinessEvent({
            event: "bot.access_revocations.disabled",
            actorType: "system",
            actorRole: "system",
            result: "skipped",
            reasonCode: "FEATURE_FLAG_OFF",
            module: "worker",
            operation: "startAccessRevocationDispatcher",
        });
        return undefined;
    }

    logBusinessEvent({
        event: "bot.access_revocations.started",
        actorType: "system",
        actorRole: "system",
        result: "success",
        module: "worker",
        operation: "startAccessRevocationDispatcher",
        safeContext: { pollIntervalMs: ACCESS_REVOCATION_POLL_MS },
    });

    return setInterval(() => {
        runAccessRevocations(bot).catch(error => {
            logger.error({ err: error }, "Access revocation dispatcher iteration failed");
        });
    }, ACCESS_REVOCATION_POLL_MS);
}

const RECRUITING_COMMAND_POLL_MS = 60 * 1000;

/**
 * Опрашивает outbox команд рекрутёра в вебаппе (фаза 3a) и применяет каждую
 * команду существующей воронкой бота — теми же вызовами hr-service, что и
 * кнопки HR-меню. Та же форма, что и `startScheduleNotificationDispatcher`:
 * plain `setInterval`, дубли между инстансами гасятся Redis-лизой самого
 * диспетчера. Выключен, пока AWS_RECRUITING_COMMANDS_ENABLED не true.
 */
export function startRecruitingCommandDispatcher(bot: Bot<MyContext>) {
    if (!AWS_RECRUITING_COMMANDS_ENABLED) {
        logBusinessEvent({
            event: "bot.recruiting_commands.disabled",
            actorType: "system",
            actorRole: "system",
            result: "skipped",
            reasonCode: "FEATURE_FLAG_OFF",
            module: "worker",
            operation: "startRecruitingCommandDispatcher",
        });
        return undefined;
    }

    logBusinessEvent({
        event: "bot.recruiting_commands.started",
        actorType: "system",
        actorRole: "system",
        result: "success",
        module: "worker",
        operation: "startRecruitingCommandDispatcher",
        safeContext: { pollIntervalMs: RECRUITING_COMMAND_POLL_MS },
    });

    return setInterval(() => {
        // Общий Api живущего бота: hr-действия шлют сообщения тем же
        // инстансом, что и кнопки, — не new Bot() на каждую команду.
        recruitingCommandDispatcher.runOnce(bot.api).catch(error => {
            logger.error({ err: error }, "Recruiting command dispatcher iteration failed");
        });
    }, RECRUITING_COMMAND_POLL_MS);
}

const RECRUITING_MIRROR_SWEEP_MS = 5 * 60 * 1000;
/** ~100 пушів за 5 хв: 3600 кандидаток без підтвердження доганяються за ~3 год. */
const RECRUITING_MIRROR_SWEEP_BATCH = 100;
const RECRUITING_MIRROR_SWEEP_LEASE = "worker:recruiting-mirror-sweep:lease";

/**
 * Сверка дзеркала кандидаток із вебаппом — страховка доставки поверх черги
 * (див. runRecruitingMirrorSweep). Лиза в Redis — щоб два інстанси не пушили
 * ту саму порцію. Вимкнено разом із самим дзеркалом.
 */
export function startRecruitingMirrorSweep() {
    if (!AWS_RECRUITING_MIRROR_ENABLED) return undefined;

    return setInterval(async () => {
        const token = `${process.pid}:${Date.now()}`;
        try {
            const acquired = await redis.set(RECRUITING_MIRROR_SWEEP_LEASE, token, "PX", RECRUITING_MIRROR_SWEEP_MS, "NX");
            if (acquired !== "OK") return;
            const { runRecruitingMirrorSweep } = await import("./recruiting-mirror/push-service.js");
            const result = await runRecruitingMirrorSweep(RECRUITING_MIRROR_SWEEP_BATCH);
            if (result.selected > 0) {
                logBusinessEvent({
                    event: "recruiting_mirror.sweep.completed",
                    actorType: "system",
                    actorRole: "system",
                    result: result.failed > 0 ? "failed" : "success",
                    module: "worker",
                    operation: "startRecruitingMirrorSweep",
                    safeContext: result,
                });
            }
        } catch (error) {
            logger.error({ err: error }, "Recruiting mirror sweep iteration failed");
        } finally {
            await redis.eval(
                "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
                1,
                RECRUITING_MIRROR_SWEEP_LEASE,
                token,
            ).catch(() => {});
        }
    }, RECRUITING_MIRROR_SWEEP_MS);
}

const REPLACEMENT_STATUS_SWEEP_MS = 5 * 60 * 1000;
const REPLACEMENT_STATUS_SWEEP_LEASE = "worker:replacement-status-sweep:lease";

/**
 * Сверка копій канонічних заявок на підміну з вебаппом. Без неї заявка, яку
 * вебапп закрив без виклику бота (власник, невдалий пошук, прибирання), лишалась
 * у боті ACTIVE назавжди, і «Мій графік» писав «шукаємо підміну» на зміні, де
 * пошуку давно немає.
 */
export function startReplacementStatusSweep(api: Bot<MyContext>["api"]) {
    return setInterval(async () => {
        const token = `${process.pid}:${Date.now()}`;
        try {
            const acquired = await redis.set(REPLACEMENT_STATUS_SWEEP_LEASE, token, "PX", REPLACEMENT_STATUS_SWEEP_MS, "NX");
            if (acquired !== "OK") return;
            const { replacementService } = await import("./replacement-service.js");
            const result = await replacementService.syncCanonicalRequests(api);
            if (result.settled > 0 || result.failed > 0) {
                logBusinessEvent({
                    event: "replacement_status.sweep.completed",
                    level: result.failed > 0 ? "warn" : "info",
                    actorType: "system",
                    actorRole: "system",
                    result: result.failed > 0 ? "failed" : "success",
                    module: "worker",
                    operation: "startReplacementStatusSweep",
                    safeContext: result,
                });
            }
        } catch (error) {
            logger.error({ err: error, module: "worker" }, "Replacement status sweep iteration failed");
        } finally {
            await redis.eval(
                "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
                1,
                REPLACEMENT_STATUS_SWEEP_LEASE,
                token,
            ).catch(() => {});
        }
    }, REPLACEMENT_STATUS_SWEEP_MS);
}

const STAFF_ACTIVATION_SWEEP_MS = 5 * 60 * 1000;
const STAFF_ACTIVATION_SWEEP_LEASE = "worker:staff-activation-sweep:lease";

/**
 * Активація нових співробітниць: привітання, HIRED у воронці, роль STAFF.
 * Співробітницю створює синк із вебаппом, але сам синк Telegram не має, а
 * активацію раніше запускала лише ручна кнопка Full Sync — і її ніхто не
 * натискав (20 людей без привітання на 01.10.2026).
 */
export function startStaffActivationSweep(api: Bot<MyContext>["api"]) {
    return setInterval(async () => {
        const token = `${process.pid}:${Date.now()}`;
        try {
            const acquired = await redis.set(STAFF_ACTIVATION_SWEEP_LEASE, token, "PX", STAFF_ACTIVATION_SWEEP_MS, "NX");
            if (acquired !== "OK") return;
            const { staffService } = await import("../modules/staff/services/index.js");
            const result = await staffService.activatePendingStaff(api);
            if (result.activatedIds.length > 0) {
                logBusinessEvent({
                    event: "staff_activation.sweep.completed",
                    actorType: "system",
                    actorRole: "system",
                    result: result.failed > 0 ? "failed" : "success",
                    module: "worker",
                    operation: "startStaffActivationSweep",
                    safeContext: { welcomed: result.welcomed, silenced: result.silenced, failed: result.failed },
                });
            }
        } catch (error) {
            logger.error({ err: error, module: "worker" }, "Staff activation sweep iteration failed");
        } finally {
            await redis.eval(
                "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
                1,
                STAFF_ACTIVATION_SWEEP_LEASE,
                token,
            ).catch(() => {});
        }
    }, STAFF_ACTIVATION_SWEEP_MS);
}

type AlertState = {
    fingerprint: string;
    alertedAt: string;
};

async function shouldSendFunnelAlert(key: string, fingerprint: string, minIntervalHours: number): Promise<boolean> {
    const existing = await sessionRepository.findByKey(key);
    if (!existing?.value) return true;

    try {
        const parsed = JSON.parse(existing.value) as AlertState;
        if (parsed.fingerprint !== fingerprint) return true;
        const alertedAt = new Date(parsed.alertedAt);
        return Date.now() - alertedAt.getTime() >= minIntervalHours * 60 * 60 * 1000;
    } catch {
        return true;
    }
}

async function saveFunnelAlertState(key: string, fingerprint: string) {
    await sessionRepository.upsert(key, JSON.stringify({
        fingerprint,
        alertedAt: new Date().toISOString(),
    } satisfies AlertState));
}

async function processFunnelAnomalies(bot: Bot<MyContext>) {
    try {
        const suspiciousMentorStates = await prisma.candidate.findMany({
            where: {
                AND: [
                    { interviewCompletedAt: null },
                    {
                        OR: [
                            { hrDecision: null },
                            { hrDecision: { not: "ACCEPTED" } }
                        ]
                    },
                    {
                        OR: [
                            { materialsSent: true },
                            { discoverySlotId: { not: null } },
                            { trainingSlotId: { not: null } },
                            {
                                status: {
                                    in: [
                                        CandidateStatus.ACCEPTED,
                                        CandidateStatus.WAITLIST_MENTOR,
                                        CandidateStatus.DISCOVERY_SCHEDULED,
                                        CandidateStatus.DISCOVERY_COMPLETED,
                                        CandidateStatus.TRAINING_SCHEDULED,
                                        CandidateStatus.TRAINING_COMPLETED,
                                        CandidateStatus.NDA,
                                        CandidateStatus.KNOWLEDGE_TEST,
                                        CandidateStatus.STAGING_SETUP,
                                        CandidateStatus.STAGING_ACTIVE,
                                        CandidateStatus.OFFLINE_STAGING,
                                        CandidateStatus.READY_FOR_HIRE,
                                        CandidateStatus.AWAITING_FIRST_SHIFT,
                                        CandidateStatus.HIRED,
                                    ]
                                }
                            }
                        ]
                    }
                ]
            },
            select: {
                id: true,
                fullName: true,
                status: true,
                currentStep: true,
                interviewCompletedAt: true,
                hrDecision: true,
                materialsSent: true,
                discoverySlotId: true,
                trainingSlotId: true,
                discoveryCompletedAt: true,
                trainingCompletedAt: true,
                ndaSentAt: true,
                ndaConfirmedAt: true,
                quizScore: true,
                testPassed: true,
                firstShiftDate: true,
                firstShiftTime: true,
            },
            orderBy: { statusChangedAt: "desc" },
            take: 100,
        });
        const impossibleMentorStates = suspiciousMentorStates.filter(isImpossibleMentorState).slice(0, 10);

        if (impossibleMentorStates.length > 0) {
            const fingerprint = impossibleMentorStates.map(c => `${c.id}:${c.status}:${c.currentStep}`).join("|");
            logBusinessEvent({
                event: "candidate.funnel.anomaly_detected",
                level: "warn",
                actorType: "system",
                actorRole: "system",
                stage: "FUNNEL",
                result: "failed",
                reasonCode: "IMPOSSIBLE_MENTOR_STATE",
                module: "worker",
                operation: "processFunnelAnomalies",
                safeContext: {
                    count: impossibleMentorStates.length,
                    sample: impossibleMentorStates.map(c => ({
                        id: c.id,
                        name: c.fullName,
                        status: c.status,
                        step: c.currentStep,
                    })),
                },
            });

            if (ADMIN_IDS.length > 0 && await shouldSendFunnelAlert("FUNNEL_IMPOSSIBLE_MENTOR_STATE", fingerprint, 6)) {
                const preview = impossibleMentorStates
                    .slice(0, 5)
                    .map(c => `${escapeHtml(surnameAndName(c.fullName || c.id))} · ${escapeHtml(c.status)}/${escapeHtml(c.currentStep)}`)
                    .join("\n");
                await bot.api.sendMessage(
                    ADMIN_IDS[0]!,
                    ADMIN_TEXTS["admin-notif-funnel-anomaly"]({ count: impossibleMentorStates.length, preview }),
                    { parse_mode: "HTML" }
                ).catch(() => { });
                await saveFunnelAlertState("FUNNEL_IMPOSSIBLE_MENTOR_STATE", fingerprint);
            }
        }

        const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);
        const recentSuspiciousMaterials = await prisma.candidate.count({
            where: {
                materialsSent: true,
                materialsSentAt: { gte: fifteenMinutesAgo },
                interviewCompletedAt: null,
                OR: [
                    { hrDecision: null },
                    { hrDecision: { not: "ACCEPTED" } }
                ]
            }
        });

        if (recentSuspiciousMaterials >= 5) {
            const fingerprint = `count:${recentSuspiciousMaterials}:since:${fifteenMinutesAgo.toISOString().slice(0, 16)}`;
            logBusinessEvent({
                event: "candidate.funnel.mass_transition_spike",
                level: "warn",
                actorType: "system",
                actorRole: "system",
                stage: "FUNNEL",
                result: "failed",
                reasonCode: "SUSPICIOUS_MATERIALS_SPIKE",
                module: "worker",
                operation: "processFunnelAnomalies",
                safeContext: {
                    count: recentSuspiciousMaterials,
                    windowMinutes: 15,
                },
            });

            if (ADMIN_IDS.length > 0 && await shouldSendFunnelAlert("FUNNEL_SUSPICIOUS_MATERIALS_SPIKE", fingerprint, 2)) {
                await bot.api.sendMessage(
                    ADMIN_IDS[0]!,
                    ADMIN_TEXTS["admin-notif-funnel-spike"]({ count: recentSuspiciousMaterials }),
                    { parse_mode: "HTML" }
                ).catch(() => { });
                await saveFunnelAlertState("FUNNEL_SUSPICIOUS_MATERIALS_SPIKE", fingerprint);
            }
        }
    } catch (e) {
        logger.error({ err: e }, "Candidate funnel anomaly detection failed");
    }
}

async function processPipelineHealth(bot: Bot<MyContext>) {
    try {
        await recoverStaleInterviewCandidates(bot);
        await repairRejectedInterviewCompletedStates();
    } catch (e) {
        logger.error({ err: e }, "Candidate pipeline health check failed");
    }
}

async function recoverStaleInterviewCandidates(bot: Bot<MyContext>) {
    const now = new Date();
    const staleCandidates = await prisma.candidate.findMany({
        where: {
            status: CandidateStatus.SCREENING,
            currentStep: FunnelStep.INTERVIEW,
            interviewSlotId: { not: null }
        },
        include: {
            user: true,
            interviewSlot: true
        },
        // Полагодження робиться по два записи на кандидатку і крутиться раз на
        // п'ять хвилин. Без межі один накопичений завал перетворював тік
        // воркера на довгу серію записів; те, що не влізло, підбере
        // наступний тік через п'ять хвилин.
        take: WORKER_REPAIR_BATCH_SIZE
    });

    const recovered: Array<{ id: string; name: string; slotEndedAt: string }> = [];

    for (const cand of staleCandidates) {
        const slot = cand.interviewSlot;
        if (!slot?.isBooked || slot.endTime >= now) continue;

        try {
            await candidateRepository.update(cand.id, {
                status: CandidateStatus.INTERVIEW_COMPLETED,
                interviewCompletedAt: slot.endTime
            });
            await interviewRepository.updateSlot(slot.id, { remindedCompletion: true });

            recovered.push({
                id: cand.id,
                name: cand.fullName || "Candidate",
                slotEndedAt: slot.endTime.toISOString(),
            });

            logBusinessEvent({
                event: "candidate.interview.stale_state_recovered",
                candidateId: cand.id,
                telegramId: cand.user.telegramId,
                actorType: "system",
                actorRole: "system",
                stage: "INTERVIEW_COMPLETED",
                result: "success",
                module: "worker",
                operation: "recoverStaleInterviewCandidates",
                safeContext: {
                    previousStatus: cand.status,
                    previousStep: cand.currentStep,
                    slotId: slot.id,
                    slotEndedAt: slot.endTime.toISOString(),
                },
            });
        } catch (err) {
            logger.error({ err, candidateId: cand.id, slotId: slot.id }, "Failed to recover stale interview candidate");
        }
    }

    return recovered;
}

async function repairRejectedInterviewCompletedStates() {
    const inconsistentCandidates = await prisma.candidate.findMany({
        where: {
            status: CandidateStatus.INTERVIEW_COMPLETED,
            // Відмову без надісланого листа не чіпаємо: її добере крок 1
            // (лист після 6 год). Раніше ремонт забирав її першим, і лист не
            // йшов нікому — 81 кандидатка за 45 днів (аудит 01.10.2026).
            OR: [
                { hrDecision: "NOSHOW" },
                { hrDecision: "REJECTED", notificationSent: true },
            ]
        },
        include: { user: true },
        // Та сама межа, що й у recoverStaleInterviewCandidates: залишок
        // підбере наступний тік.
        take: WORKER_REPAIR_BATCH_SIZE
    });

    const repaired: Array<{ id: string; name: string; decision: string | null }> = [];

    for (const cand of inconsistentCandidates) {
        try {
            await candidateRepository.update(cand.id, {
                status: CandidateStatus.REJECTED
            });

            repaired.push({
                id: cand.id,
                name: cand.fullName || "Candidate",
                decision: cand.hrDecision,
            });

            logBusinessEvent({
                event: "candidate.interview.completed_rejection_repaired",
                candidateId: cand.id,
                telegramId: cand.user.telegramId,
                actorType: "system",
                actorRole: "system",
                stage: "REJECTED",
                result: "success",
                module: "worker",
                operation: "repairRejectedInterviewCompletedStates",
                safeContext: {
                    previousStatus: cand.status,
                    hrDecision: cand.hrDecision,
                },
            });
        } catch (err) {
            logger.error({ err, candidateId: cand.id }, "Failed to repair rejected interview-completed candidate");
        }
    }

    return repaired;
}

/**
 * Training & Discovery Reminder: Нагадування кандидаткам, які отримали доступ до навчання, але не обрали час (через 24 год).
 */
/**
 * Автоматизація завдань: ранкові дайджести та нагадування про дедлайни.
 */
async function processTaskAutomations(bot: Bot<MyContext>) {
    const now = new Date();
    // Використовуємо київський час для перевірки години
    const kyivHour = parseInt(new Intl.DateTimeFormat('uk-UA', {
        hour: '2-digit',
        hour12: false,
        timeZone: 'Europe/Kyiv'
    }).format(now));

    // 1. Ранковий дайджест (8:00 - 9:00)
    if (kyivHour >= 8 && kyivHour < 9) {
        const staffToNotify = await taskService.getStaffForMorningDigest(now);

        for (const staff of staffToNotify) {
            try {
                const s = staff as any;
                const totalTasks = s.tasks.length;
                const shift = s.shifts && s.shifts.length > 0 ? s.shifts[0] : null;

                // The dedicated shift reminder already includes active tasks and parcel
                // context. Mark this digest handled to avoid two near-identical 08:00 DMs.
                if (shift) {
                    await taskService.markDigestSent(s.id);
                    continue;
                }

                let text = `🌅 <b>Доброго ранку!</b> ✨\n\n`;

                if (shift) {
                    const dateStr = new Date(shift.date).toLocaleDateString('uk-UA', { day: '2-digit', month: '2-digit', timeZone: 'Europe/Kyiv' });
                    text += `🏃 <b>Сьогодні (${dateStr}) у тебе зміна в ${escapeHtml(formatShiftLocationLabel(shift.location))}!</b> 📸\n\n`;
                }

                if (totalTasks > 0) {
                    text += `У тебе <b>${totalTasks}</b> активних завдань:\n`;
                    s.tasks.forEach((task: any, index: number) => {
                        const deadline = task.deadlineTime ? ` ⏰ До ${task.deadlineTime}` : "";
                        const taskPreview = truncateText(htmlToPlainText(task.taskText), 60);
                        text += `${index + 1}. ${escapeHtml(taskPreview)}${deadline}\n`;
                    });
                } else if (shift) {
                    text += `Активних завдань на сьогодні немає. 🙌\n`;
                } else {
                    // This case shouldn't happen based on repository query but for safety:
                    text += `Активних завдань та змін на сьогодні не знайдено. 🙌\n`;
                }

                text += `\nБажаю вдалого дня та гарних знімків! ✨`;

                const kb = new InlineKeyboard();
                if (totalTasks > 0) {
                    kb.text("📋 Мої завдання", "staff_hub_tasks_redirect");
                } else {
                    kb.text("🗓 Мій графік", SCHEDULE_NOTIFICATION_SCHEDULE_CALLBACK);
                }

                await bot.api.sendMessage(Number(s.user.telegramId), text, {
                    parse_mode: "HTML",
                    reply_markup: kb,
                    disable_notification: true
                });

                await taskService.markDigestSent(s.id);
            } catch (e) {
                if (isBlocklistedRecipientError(e)) {
                    // Терминально: дайджест отмечен отправленным, иначе её берёт каждый тик окна 8:00-9:00.
                    await taskService.markDigestSent(staff.id).catch(markErr => {
                        logger.error({ err: markErr, staffId: staff.id }, "Failed to mark morning digest handled");
                    });
                    logger.info({ staffId: staff.id }, "Staff morning digest skipped: recipient on Telegram blocklist");
                    continue;
                }
                logger.error({ err: e, staffId: staff.id }, "Staff morning digest delivery failed");
            }
        }
    }

    // 2. Нагадування про дедлайни (за 1 годину)
    const nearingDeadlineTasks = await taskService.getTasksNearingDeadline(now, 1);

    for (const task of nearingDeadlineTasks) {
        try {
            // Task has deadlineTime like "15:00"
            if (!task.deadlineTime) continue;

            const timeParts = task.deadlineTime.split(':').map(Number);
            if (timeParts.length < 2 || isNaN(timeParts[0]!) || isNaN(timeParts[1]!)) continue;
            const hours = timeParts[0]!;
            const minutes = timeParts[1]!;

            const taskDeadline = new Date(now);
            taskDeadline.setHours(hours, minutes, 0, 0);

            const diffMs = taskDeadline.getTime() - now.getTime();
            const diffMin = Math.round(diffMs / (60 * 1000));

            // Якщо до дедлайну менше 65 хвилин (щоб вловити 5-хвилинний інтервал вокера)
            if (diffMin > 0 && diffMin <= 65) {
                const taskPreview = escapeHtml(truncateText(htmlToPlainText(task.taskText), 50));
                const text = `⚠️ <b>Нагадування!</b>\n\nДо дедлайну завдання "<i>${taskPreview}</i>" залишилась 1 година! ⏰\n\nЧас: <b>${task.deadlineTime}</b>\n\nНе забудь відмітити виконання в меню. ✨`;

                await bot.api.sendMessage(Number(task.staff.user.telegramId), text, { parse_mode: "HTML" });
                await taskService.markReminderSent(task.id);
            }
        } catch (e) {
            if (isBlocklistedRecipientError(e)) {
                // Терминально: без отметки напоминание уходит в каждый тик окна.
                await taskService.markReminderSent(task.id).catch(markErr => {
                    logger.error({ err: markErr, taskId: task.id }, "Failed to mark task reminder handled");
                });
                logger.info({ taskId: task.id }, "Task deadline reminder skipped: recipient on Telegram blocklist");
                continue;
            }
            logger.error({ err: e, taskId: task.id }, "Task deadline reminder delivery failed");
        }
    }

    // 3. Сповіщення адміну про протерміновані завдання
    const overdueTasks = await taskService.getOverdueTasks(now);
    const dateStr = now.toISOString().split('T')[0];

    // Отримуємо список підтримки для сповіщення
    const { SUPPORT_IDS } = await import("../config.js");

    if (SUPPORT_IDS.length === 0) return;

    for (const task of overdueTasks) {
        try {
            const staffName = escapeHtml(truncateText(surnameAndName(task.staff.fullName), 30));
            const taskPreview = escapeHtml(truncateText(htmlToPlainText(task.taskText), 60));
            const text = ADMIN_TEXTS["admin-notif-task-overdue"]({
                name: staffName,
                task: taskPreview,
                deadline: escapeHtml(String(task.deadlineTime)),
            });

            const kb = new InlineKeyboard().text(ADMIN_TEXTS["admin-notif-btn-details"], `task_det_${task.id}_${dateStr}`);

            // Надсилаємо кожному з підтримки
            for (const adminId of SUPPORT_IDS) {
                try {
                    await bot.api.sendMessage(adminId, text, {
                        parse_mode: "HTML",
                        reply_markup: kb
                    });
                } catch (sendErr) {
                    logger.error({ err: sendErr, adminId, taskId: task.id }, "Overdue task support notification delivery failed");
                }
            }

            await taskService.markOverdueAdminNotified(task.id);
        } catch (e) {
            logger.error({ err: e, taskId: task.id }, "Overdue task notification job failed");
        }
    }
}

/**
 * Авто-закриття завдань через 48 годин після workDate
 */
async function processAutoCloseTasks() {
    const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000);
    try {
        const { default: prisma } = await import("../db/core.js");
        const result = await prisma.task.updateMany({
            where: {
                isCompleted: false,
                workDate: { lte: cutoff, not: null },
            },
            data: {
                isCompleted: true,
                completedAt: new Date(),
            },
        });
        if (result.count > 0) {
            logBusinessEvent({
                event: "task.auto_closed",
                actorType: "system",
                actorRole: "system",
                result: "success",
                module: "worker",
                operation: "processAutoCloseTasks",
                safeContext: {
                    count: result.count,
                    inactivityHours: 48,
                },
            });
        }
    } catch (e) {
        logger.error({ err: e }, "Task auto-close job failed");
    }
}

/**
 * Авто-закриття топіків вихідних повідомлень через 48 годин без активності
 */
async function processAutoCloseTopics(bot: Bot<MyContext>) {
    const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000);
    try {
        const { default: prisma } = await import("../db/core.js");
        const staleTopics = await prisma.outgoingTopic.findMany({
            where: {
                isClosed: false,
                updatedAt: { lte: cutoff },
            },
        });

        for (const topic of staleTopics) {
            try {
                // If there's a topic, try to close it in Telegram
                await bot.api.closeForumTopic(Number(topic.chatId), topic.topicId).catch(() => { });

                // Close in DB
                await prisma.outgoingTopic.update({
                    where: { id: topic.id },
                    data: { isClosed: true },
                });
                logBusinessEvent({
                    event: "support.topic.auto_closed",
                    actorType: "system",
                    actorRole: "system",
                    result: "success",
                    module: "worker",
                    operation: "processAutoCloseTopics",
                    safeContext: {
                        topicId: topic.topicId,
                        chatId: topic.chatId,
                        inactivityHours: 48,
                    },
                });
            } catch (e) {
                logger.warn({ err: e, topicId: topic.topicId }, "Support outgoing topic auto-close failed");
                // Mark as closed anyway to avoid retrying indefinitely
                await prisma.outgoingTopic.update({
                    where: { id: topic.id },
                    data: { isClosed: true },
                }).catch(() => { });
            }
        }
    } catch (e) {
        logger.error({ err: e }, "Support outgoing topic auto-close job failed");
    }
}

/**
 * Авто-закриття тікетів підтримки через 48 годин без активності
 */
async function processAutoCloseTickets(bot: Bot<MyContext>) {
    const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000);
    try {
        const { default: prisma } = await import("../db/core.js");
        const { TEAM_CHATS } = await import("../config.js");

        const staleTickets = await prisma.supportTicket.findMany({
            where: {
                status: { in: ["OPEN", "IN_PROGRESS"] },
                updatedAt: { lte: cutoff },
            },
        });

        for (const ticket of staleTickets) {
            try {
                // If there's a topic, try to close it in Telegram
                if (ticket.topicId && TEAM_CHATS.SUPPORT) {
                    await bot.api.closeForumTopic(Number(TEAM_CHATS.SUPPORT), ticket.topicId).catch(() => { });
                }

                // Close in DB
                await prisma.supportTicket.update({
                    where: { id: ticket.id },
                    data: { status: "CLOSED" },
                });

                logBusinessEvent({
                    event: "support.ticket.auto_closed",
                    actorType: "system",
                    actorRole: "system",
                    result: "success",
                    module: "worker",
                    operation: "processAutoCloseTickets",
                    safeContext: {
                        ticketId: ticket.id,
                        topicId: ticket.topicId,
                        inactivityHours: 48,
                    },
                });
            } catch (e) {
                logger.warn({ err: e, ticketId: ticket.id }, "Support ticket auto-close failed");
                // Fallback: still mark as closed in DB to avoid retry loop if TG fails
                await prisma.supportTicket.update({
                    where: { id: ticket.id },
                    data: { status: "CLOSED" },
                }).catch(() => { });
            }
        }
    } catch (e) {
        logger.error({ err: e }, "Support ticket auto-close job failed");
    }
}

/**
 * 🛡️ Reliability FIX: Нагадування кандидатам, які не дозаповнили анкету або документи.
 */
async function processAbandonedApplications(bot: Bot<MyContext>) {
    try {
        const { default: prisma } = await import("../db/core.js");
        // 1. Анкетування (SCREENING).
        // Отбор идёт от последней активности, а не от создания аккаунта: по
        // user.createdAt кандидатка, знакомая боту давно, не попадала в выборку
        // никогда — 376 из 420 анкет в проде на 03.09.2026.
        const screeningPending = await prisma.candidate.findMany({
            where: {
                status: "SCREENING",
                screeningReminderSentAt: null,
            },
            include: { user: true }
        });
        const abandonedScreening = selectAbandonedScreeningCandidates(screeningPending, new Date());

        for (const cand of abandonedScreening) {
            try {
                await bot.api.sendMessage(Number(cand.user.telegramId), CANDIDATE_TEXTS["worker-abandoned-screening"], {
                    parse_mode: "HTML",
                    reply_markup: new InlineKeyboard().text("Продовжити анкету", "resume_screening"),
                });
                // Отметка держит напоминание однократным: вокер крутится каждые
                // 5 минут, окна по времени для этого мало.
                await prisma.candidate.update({
                    where: { id: cand.id },
                    data: { screeningReminderSentAt: new Date() },
                });
                logBusinessEvent({
                    event: "candidate.screening.reminder_sent",
                    candidateId: cand.id,
                    telegramId: cand.user.telegramId,
                    actorType: "system",
                    actorRole: "system",
                    stage: "SCREENING",
                    result: "success",
                    module: "worker",
                    operation: "processAbandonedApplications",
                });
            } catch (e: any) {
                if (isBlocklistedRecipientError(e)) {
                    await prisma.candidate.update({
                        where: { id: cand.id },
                        data: { screeningReminderSentAt: new Date() },
                    });
                    logger.info({ candidateId: cand.id }, "Candidate screening reminder skipped: recipient on Telegram blocklist");
                } else if (isBotBlocked(e)) await handleBlockedCandidate(bot.api, cand.id, cand.fullName || "Candidate");
                else {
                    logger.warn({ err: e, telegramId: cand.user.telegramId }, "Candidate screening reminder delivery failed");
                    logBusinessEvent({
                        event: "candidate.screening.reminder_sent",
                        level: "warn",
                        candidateId: cand.id,
                        telegramId: cand.user.telegramId,
                        actorType: "system",
                        actorRole: "system",
                        stage: "SCREENING",
                        result: "failed",
                        reasonCode: "TELEGRAM_DELIVERY_FAILED",
                        module: "worker",
                        operation: "processAbandonedApplications",
                        error: e,
                    });
                }
            }
        }

        // 2. Документи/Онбординг — moved to processOnboardingReminders (recurring every 24h)
    } catch (e) {
        logger.error({ err: e }, "Candidate abandoned application reminder job failed");
    }
}

/**
 * Smart Reminder: Надсилає нагадування кандидаткам, які не ознайомились з NDA протягом 6 годин (та кожні 24 години після цього).
 */

function getPostStagingReminderAt(firstShiftDate: Date | null, firstShiftTime?: string | null): Date | null {
    if (!firstShiftDate) return null;

    const normalizedWindow = (firstShiftTime || "15:00-17:00").replace(/\s+/g, "");
    const match = normalizedWindow.match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/);
    if (!match) return null;

    const [, , , endHourRaw, endMinuteRaw] = match;
    const endHour = Number(endHourRaw);
    const endMinute = Number(endMinuteRaw);

    if (Number.isNaN(endHour) || Number.isNaN(endMinute) || endHour > 23 || endMinute > 59) {
        return null;
    }

    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Europe/Kyiv",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(firstShiftDate);

    const year = Number(parts.find((part) => part.type === "year")?.value);
    const month = Number(parts.find((part) => part.type === "month")?.value);
    const day = Number(parts.find((part) => part.type === "day")?.value);

    if ([year, month, day].some((value) => Number.isNaN(value))) {
        return null;
    }

    const reminderAt = createKyivDate(year, month - 1, day, endHour, endMinute);
    reminderAt.setTime(reminderAt.getTime() + 60 * 60 * 1000);
    return reminderAt;
}

/**
 * Post-Staging Reminder: 1 hour after the staging time window ends, remind admin to mark Pass/Fail.
 * Runs every 5 min. Uses STAGING_ACTIVE + firstShiftDate/firstShiftTime to detect completed stagings.
 * Reminder throttling is stored in session state, not User.updatedAt.
 */
async function processPostStagingReminder(bot: Bot<MyContext>) {
    try {
        const now = new Date();

        // Find candidates in STAGING_ACTIVE that already have staging details assigned.
        const candidates = await prisma.candidate.findMany({
            where: {
                status: CandidateStatus.STAGING_ACTIVE,
                firstShiftDate: { not: null },
                stagingNotifiedAt: { not: null }
            },
            include: { user: true, location: true }
        });

        for (const cand of candidates) {
            const reminderAt = getPostStagingReminderAt(cand.firstShiftDate, cand.firstShiftTime);
            if (!reminderAt || reminderAt.getTime() > now.getTime()) {
                continue;
            }

            const reminderKey = `candidate:post-staging-reminder:${cand.id}`;
            const stagingDateKey = `${cand.firstShiftDate?.toISOString() || "unknown"}|${cand.firstShiftTime || "15:00-17:00"}`;
            const reminderState = await sessionRepository.findByKey(reminderKey);
            if (reminderState?.value) {
                try {
                    const parsed = JSON.parse(reminderState.value) as { stagingDateKey?: string, remindedAt?: string };
                    const remindedAt = parsed.remindedAt ? new Date(parsed.remindedAt) : null;
                    if (parsed.stagingDateKey === stagingDateKey && remindedAt && now.getTime() - remindedAt.getTime() < 23 * 60 * 60 * 1000) {
                        continue;
                    }
                } catch {
                    logger.warn({ candidateId: cand.id, reminderKey }, "Invalid post-staging reminder state; continuing with send attempt");
                }
            }

            try {
                const name = cand.fullName || "Candidate";
                const loc = cand.location
                    ? formatLocation(cand.location, "listing")
                    : (cand.city || "");
                const text = ADMIN_TEXTS["admin-notif-staging-completed"]({
                    name: escapeHtml(surnameAndName(name)),
                    location: escapeHtml(loc),
                });

                const kb = new InlineKeyboard()
                    .text(ADMIN_TEXTS["admin-notif-btn-view-decide"], `view_candidate_${cand.id}`);

                const recipientIds = [ADMIN_IDS[0]].filter((id): id is number => typeof id === "number" && !Number.isNaN(id));
                let deliveredCount = 0;

                for (const recipientId of recipientIds) {
                    try {
                        await bot.api.sendMessage(recipientId, text, { parse_mode: "HTML", reply_markup: kb });
                        deliveredCount++;
                    } catch (sendError) {
                        logger.warn({ err: sendError, candidateId: cand.id, recipientId }, "Candidate post-staging admin reminder delivery failed for recipient");
                    }
                }

                if (deliveredCount === 0) {
                    throw new Error("Post-staging reminder was not delivered to any recipient");
                }

                await sessionRepository.upsert(reminderKey, JSON.stringify({
                    stagingDateKey,
                    remindedAt: now.toISOString(),
                }));

                logBusinessEvent({
                    event: "candidate.staging.admin_reminder_sent",
                    candidateId: cand.id,
                    telegramId: cand.user.telegramId,
                    actorType: "system",
                    actorRole: "system",
                    stage: "STAGING_ACTIVE",
                    result: "success",
                    module: "worker",
                    operation: "processPostStagingReminder",
                    safeContext: { deliveredCount, recipients: recipientIds },
                });
            } catch (e) {
                logger.warn({ err: e, candidateId: cand.id }, "Candidate post-staging admin reminder delivery failed");
                logBusinessEvent({
                    event: "candidate.staging.admin_reminder_sent",
                    level: "warn",
                    candidateId: cand.id,
                    telegramId: cand.user.telegramId,
                    actorType: "system",
                    actorRole: "system",
                    stage: "STAGING_ACTIVE",
                    result: "failed",
                    reasonCode: "TELEGRAM_DELIVERY_FAILED",
                    module: "worker",
                    operation: "processPostStagingReminder",
                    error: e,
                });
            }
        }
    } catch (e) {
        logger.error({ err: e }, "Candidate post-staging reminder job failed");
    }
}

/**
 * Onboarding Reminders: Every 24h, nudge READY_FOR_HIRE candidates who haven't filled data.
 * Replaces the old one-shot 24-48h window from processAbandonedApplications.
 */

/**
 * Auto-archive workflow: 
 * - На 5-й день надсилає фінальне попередження.
 * - На 7-й день переводить у REJECTED.
 */
async function processAutoRejectInactiveCandidates(bot: Bot<MyContext>) {
    try {
        const { default: prisma } = await import("../db/core.js");
        const now = new Date();
        const cutoff5Days = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000);
        const cutoff6Days = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
        const cutoff7Days = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

        // 1. ACCEPTED (Sent materials, but didn't book)
        const idleAccepted = await prisma.candidate.findMany({
            where: {
                status: "ACCEPTED", materialsSent: true, discoverySlotId: null, trainingSlotId: null,
                materialsSentAt: { lte: cutoff5Days }
            },
            include: { user: true }
        });

        // 2. NDA (Sent NDA, but didn't confirm)
        const idleNDA = await prisma.candidate.findMany({
            where: {
                status: "NDA", ndaConfirmedAt: null,
                ndaSentAt: { lte: cutoff5Days }
            },
            include: { user: true }
        });

        // 3. KNOWLEDGE_TEST (Confirmed NDA, but didn't pass test)
        const idleTest = await prisma.candidate.findMany({
            where: {
                status: "KNOWLEDGE_TEST", testPassed: { not: true },
                ndaConfirmedAt: { lte: cutoff5Days }
            },
            include: { user: true }
        });

        // NOTE:
        // STAGING_SETUP is intentionally excluded from auto-warning/auto-reject.
        // Candidates can coordinate an offline-staging date manually with admin
        // and may remain in this status for more than 7 days by design.
        const allIdle = [...idleAccepted, ...idleNDA, ...idleTest];

        for (const cand of allIdle) {
            try {
                let referenceDate = cand.materialsSentAt || cand.ndaSentAt || cand.ndaConfirmedAt || cand.statusChangedAt;
                // Fallback to avoid dropping candidates without these timestamps but they shouldn't match the queries above anyway
                if (!referenceDate) continue;

                if (referenceDate <= cutoff7Days) {
                    // Day 7: Reject
                    const rejectReason = "на стажування";

                    try {
                        await bot.api.sendMessage(Number(cand.user.telegramId),
                            `<b>Заявку скасовано</b>\n\nМи тривалий час не отримували відповіді, тому скасували вашу заявку ${rejectReason}. Бажаємо успіхів — і будемо раді, якщо колись захочете спробувати ще раз.`,
                            { parse_mode: "HTML" });
                    } catch (e: any) {
                        if (!isBotBlocked(e)) logger.warn({ err: e, candidateId: cand.id }, "Candidate inactivity rejection message delivery failed");
                    }
                    await candidateRepository.update(cand.id, { status: "REJECTED" });
                    logBusinessEvent({
                        event: "candidate.auto_rejected_inactive",
                        candidateId: cand.id,
                        telegramId: cand.user.telegramId,
                        actorType: "system",
                        actorRole: "system",
                        stage: cand.status,
                        result: "success",
                        reasonCode: "INACTIVE_7_DAYS",
                        module: "worker",
                        operation: "processAutoRejectInactiveCandidates",
                    });
                } else if (referenceDate <= cutoff5Days && referenceDate > cutoff6Days) {
                    // Day 5: Warning (We run this once a day, so it will hit exactly once)
                    // Етапи NDA й тесту прибрані з воронки — лишилися тільки
                    // ті кроки, які людина справді може зробити зараз.
                    const contextStr = cand.status === "ACCEPTED"
                        ? "на вибір часу для зустрічі"
                        : "на ваш наступний крок";

                    try {
                        await bot.api.sendMessage(Number(cand.user.telegramId),
                            `Ми все ще чекаємо ${contextStr}.\n\nЯкщо ви передумали — просто напишіть нам. Якщо відповіді не буде до завтра, ми скасуємо заявку, щоб не турбувати вас далі.`);
                        logBusinessEvent({
                            event: "candidate.inactivity.warning_sent",
                            candidateId: cand.id,
                            telegramId: cand.user.telegramId,
                            actorType: "system",
                            actorRole: "system",
                            stage: cand.status,
                            result: "success",
                            reasonCode: "INACTIVE_5_DAYS",
                            module: "worker",
                            operation: "processAutoRejectInactiveCandidates",
                        });
                    } catch (e: any) {
                        if (isBotBlocked(e)) await handleBlockedCandidate(bot.api, cand.id, cand.fullName || "Candidate");
                    }
                }
            } catch (e) { }
        }

    } catch (e) {
        logger.error({ err: e }, "Candidate auto-reject inactive job failed");
    }
}

async function processLegacyAgeLimitCandidates(bot: Bot<MyContext>) {
    const candidates = await prisma.candidate.findMany({
        where: {
            status: {
                in: [
                    CandidateStatus.SCREENING,
                    CandidateStatus.WAITLIST_HR,
                    CandidateStatus.WAITLIST,
                    CandidateStatus.MANUAL_REVIEW,
                ]
            },
            birthDate: { not: null },
        },
        include: { user: true, location: true }
    });

    for (const cand of candidates) {
        const ageRejection = getBirthDateRejection(cand.birthDate, cand.location);
        if (!ageRejection) continue;

        const hrDecision = ageRejection === "AGE_LIMIT" ? "AGE_LIMIT" : "REJECTED_SYSTEM_UNDERAGE";
        const finalText = ageRejection === "AGE_LIMIT"
            ? CANDIDATE_TEXTS["candidate-reject-age-limit"]
            : CANDIDATE_TEXTS["candidate-reject-underage"];

        try {
            await candidateRepository.update(cand.id, {
                status: CandidateStatus.REJECTED,
                hrDecision,
                isWaitlisted: false,
                notificationSent: false,
                interviewWaitlistReason: null,
                hasUnreadMessage: false,
            });

            try {
                await bot.api.sendMessage(Number(cand.user.telegramId), finalText, { parse_mode: "HTML" });
            } catch (e: any) {
                if (isBlocklistedRecipientError(e)) {
                    logger.info({ candidateId: cand.id }, "Legacy age-limit message skipped: recipient on Telegram blocklist");
                } else if (isBotBlocked(e)) {
                    await handleBlockedCandidate(bot.api, cand.id, cand.fullName || "Candidate");
                } else {
                    logger.warn({ err: e, candidateId: cand.id }, "Legacy age-limit cleanup message delivery failed");
                }
            }

            logBusinessEvent({
                event: "candidate.legacy_age_gate_fixed",
                candidateId: cand.id,
                telegramId: cand.user.telegramId,
                actorType: "system",
                actorRole: "system",
                stage: "SCREENING",
                result: "success",
                reasonCode: ageRejection,
                module: "worker",
                operation: "processLegacyAgeLimitCandidates",
            });
        } catch (error) {
            logger.error({ err: error, candidateId: cand.id }, "Legacy age-limit cleanup failed");
        }
    }
}

const SUPPORT_THREAD_JOBS_POLL_MS = 5 * 60 * 1000;
const SUPPORT_THREAD_MIGRATION_DELAY_MS = 60 * 1000;

/**
 * Постійні теми підтримки (spec 2026-10-08): через хвилину після старту — разовий
 * перехід зі старих тем, далі раз на день о 7-й — архів, назви, картки, прибирання.
 * Без прапорця не запускається нічого.
 */
export function startSupportThreadJobs(api: Bot<MyContext>["api"]) {
    if (!SUPPORT_THREADS_ENABLED) return undefined;

    // Тонкий адаптер: перевантаження ioredis.set не зводяться до простого типу.
    const redisLike = {
        get: (key: string) => redis.get(key),
        set: (key: string, value: string, ...args: (string | number)[]) =>
            (redis.set as unknown as (...params: (string | number)[]) => Promise<string | null>)(key, value, ...args),
        del: (key: string) => redis.del(key),
    };

    const load = async () => {
        const [runtime, migration, repository, service] = await Promise.all([
            import("./support-thread-runtime.js"),
            import("./support-thread-migration.js"),
            import("../repositories/support-thread-repository.js"),
            import("./support-thread-service.js"),
        ]);
        return { runtime, migration, repo: repository.supportThreadRepository, topicLink: service.topicLink };
    };

    const tick = () => load()
        .then(({ runtime, migration, repo, topicLink }) => migration.runSupportThreadTick(
            api,
            {
                redis: redisLike,
                repo,
                threads: runtime.supportThreadService,
                supportChatId: () => TEAM_CHATS.SUPPORT,
                topicLink,
                sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
            },
            { redis: redisLike, threads: runtime.supportThreadService, repo },
        ))
        .catch(error => logger.error({ err: error }, "Support thread jobs failed"));

    // Перший крок — через хвилину після старту; далі кожні 5 хвилин. Перехід
    // повторюється, доки не позначений «готово» (лок не дасть двом крокам іти разом).
    setTimeout(tick, SUPPORT_THREAD_MIGRATION_DELAY_MS);
    return setInterval(tick, SUPPORT_THREAD_JOBS_POLL_MS);
}
