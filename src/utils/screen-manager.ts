import { Context, InlineKeyboard } from "grammy";
import type { MyContext, MenuId, StackEntry, SessionData } from "../types/context.js";
import logger from "../core/logger.js";
import { menuRegistry } from "./menu-registry.js";

/**
 * ScreenManager implements the "Single Message Interface" (SMI) pattern.
 * It manages transitions between UI screens, maintains a navigation stack with state preservation,
 * and handles common Telegram API errors.
 */
export class ScreenManager {
    /**
     * Fields from session that should be preserved in the navigation stack.
     */
    private static readonly PRESERVED_FIELDS: (keyof SessionData)[] = [
        'selectedUserId',
        'selectedCandidateId',
        'selectedLocationId',
        'candidateProfileMenuId',
        'selectedSlotId',
        'selectedDate',
        'candidatePage',
        'hiringNeedsPage',
        'broadcastCity',
        'broadcastLocationId',
        'statsView'
    ];

    /**
     * Renders a screen. 
     */
    static async renderScreen(
        ctx: MyContext, 
        text: string, 
        reply_markup?: any, 
        options: {
            pushToStack?: boolean;
            forceNew?: boolean;
            photoId?: string | null;
            manualMenuId?: string;
            /**
             * Не чіпати повідомлення, під яким натиснули кнопку: новий екран іде
             * окремим повідомленням. Для кнопок під сповіщеннями — без цього
             * «🗓 Мій графік» переписував саме сповіщення про графік меню, і
             * людина втрачала текст, який хотіла звірити (аудит 12.10.2026).
             */
            keepTapped?: boolean;
        } | boolean = {}
    ): Promise<number | undefined> {
        const chatId = ctx.chat?.id;
        if (!chatId) return undefined;

        let pushToStack = false;
        let forceNew = false;
        let photoId: string | null = null;
        let manualMenuId: string | null = null;
        let keepTapped = false;

        if (typeof options === 'boolean') {
            forceNew = options;
        } else {
            pushToStack = options.pushToStack || false;
            forceNew = options.forceNew || false;
            photoId = options.photoId || null;
            manualMenuId = options.manualMenuId || null;
            keepTapped = options.keepTapped || false;
            if (keepTapped) forceNew = true;
        }

        // 1. Manage Navigation Stack
        //
        // В стек кладётся menuId, и goBack умеет вернуться только на экран с
        // клавиатурой. Экран без reply_markup положить туда нечем — попадать
        // назад будет некуда. Раньше такой вызов молча не делал ничего: три
        // шага анкеты передавали pushToStack: true без клавиатуры и просто не
        // попадали в историю, а кнопки «Назад» на них не было. Теперь
        // несостоявшийся push виден в логах — это ошибка вызывающего кода, а
        // не штатная ситуация.
        if (pushToStack) {
            const menuId = manualMenuId || (typeof reply_markup === 'string' ? reply_markup : (reply_markup as any)?.id);

            if (typeof menuId !== 'string') {
                // Две разные ситуации. Экран без клавиатуры с pushToStack — ошибка
                // вызывающего кода (так три шага анкеты выпадали из истории).
                // Экран с обычной InlineKeyboard без id меню — норма: у таких
                // экранов своя кнопка «🏠 Меню», вернуться на них «Назад» нельзя
                // по устройству стека. Раньше warn стоял на оба, и настоящую
                // ошибку было не найти среди штатных экранов.
                const hasKeyboard = reply_markup !== undefined && reply_markup !== null;
                logger[hasKeyboard ? "debug" : "warn"](
                    { step: ctx.session?.step, callbackData: ctx.callbackQuery?.data },
                    hasKeyboard
                        ? "renderScreen: pushToStack skipped — inline keyboard has no menu id"
                        : "renderScreen: pushToStack ignored — screen has no keyboard to navigate back to"
                );
            } else {
                const lastEntry = ctx.session.navStack[ctx.session.navStack.length - 1];

                if (!lastEntry || lastEntry.menuId !== menuId) {
                    // Create a snapshot of the CURRENT state
                    const stateSnapshot: any = {};
                    this.PRESERVED_FIELDS.forEach(field => {
                        const val = (ctx.session as any)[field];
                        if (val !== undefined) {
                            stateSnapshot[field] = JSON.parse(JSON.stringify(val));
                        }
                    });

                    ctx.session.navStack.push({ menuId: menuId as MenuId, state: stateSnapshot });
                    if (ctx.session.navStack.length > 15) ctx.session.navStack.shift();
                }
            }
        }

        // 2. Automatic Garbage Collection (Parallel & Non-blocking)
        if ((forceNew || photoId) && ctx.session.messagesToDelete && ctx.session.messagesToDelete.length > 0) {
            const ids = [...ctx.session.messagesToDelete];
            ctx.session.messagesToDelete = [];
            // Don't await deletions, do them in parallel
            Promise.allSettled(ids.map(id => ctx.api.deleteMessage(chatId, id).catch(() => {})));
        }

        try {
            const previousMsgId = ctx.session.messagesToDelete ? ctx.session.messagesToDelete[ctx.session.messagesToDelete.length - 1] : null;
            let actualMarkup = typeof reply_markup === 'string' ? menuRegistry.get(reply_markup) : reply_markup;
            const canEdit = !forceNew && !photoId && ctx.callbackQuery && ctx.callbackQuery.message && !ctx.callbackQuery.message.photo;

            if (canEdit) {
                // Ensure reply_markup is compatible with editMessageText
                const markup = (actualMarkup instanceof InlineKeyboard) ? actualMarkup : (actualMarkup as any);

                // ATOMIC UPDATE: Single call for both text and buttons
                await ctx.editMessageText(text, {
                    parse_mode: "HTML",
                    reply_markup: markup || undefined,
                    link_preview_options: { is_disabled: true }
                });
                // Id повідомлення, де стоїть екран: на нього вказують таймери,
                // що згодом переписують екран (повернення реквізитів).
                return ctx.callbackQuery!.message!.message_id;
            } else {
                // keepTapped: сповіщення, під яким натиснули, лишається в чаті як є.
                if (!keepTapped && ctx.callbackQuery && ctx.callbackQuery.message) {
                    await ctx.api.deleteMessage(chatId, ctx.callbackQuery.message.message_id).catch(() => {});
                } else if (previousMsgId) {
                    await ctx.api.deleteMessage(chatId, previousMsgId).catch(() => {});
                    ctx.session.messagesToDelete = ctx.session.messagesToDelete.filter(id => id !== previousMsgId);
                }

                let msg;
                if (photoId) {
                    msg = await ctx.replyWithPhoto(photoId, {
                        caption: text,
                        parse_mode: "HTML",
                        reply_markup: actualMarkup || undefined
                    });
                } else {
                    msg = await ctx.reply(text, {
                        parse_mode: "HTML",
                        reply_markup: actualMarkup || undefined,
                        link_preview_options: { is_disabled: true }
                    });
                }

                if (!ctx.session.messagesToDelete) ctx.session.messagesToDelete = [];
                ctx.session.messagesToDelete.push(msg.message_id);
                return msg.message_id;
            }
        } catch (e: any) {
            const errorMsg = e.message || "";
            if (errorMsg.includes("message is not modified")) {
                await ctx.answerCallbackQuery().catch(() => {});
                // Той самий текст уже стоїть у натиснутому повідомленні.
                return ctx.callbackQuery?.message?.message_id;
            }

            logger.error({ err: e, menuId: typeof reply_markup === 'string' ? reply_markup : 'obj' }, "renderScreen: Transition failed");
            
            try {
                const actualMarkup = typeof reply_markup === 'string' ? menuRegistry.get(reply_markup) : reply_markup;
                const msg = await ctx.reply(text, {
                    parse_mode: "HTML",
                    reply_markup: actualMarkup || undefined,
                    link_preview_options: { is_disabled: true }
                });
                if (!ctx.session.messagesToDelete) ctx.session.messagesToDelete = [];
                ctx.session.messagesToDelete.push(msg.message_id);
                return msg.message_id;
            } catch (replyError) {
                logger.error({ err: replyError }, "renderScreen: Emergency recovery failed");
                return undefined;
            }
        }
    }

    /**
     * Pops the last screen from the stack and navigates to it, restoring associated state.
     */
    static async goBack(ctx: MyContext, fallbackText: string, fallbackMenuOrId?: any) {
        const navigateTo = async (entry: StackEntry | string, text: string) => {
            const menuId = typeof entry === 'string' ? entry : entry.menuId;
            const state = typeof entry === 'string' ? null : entry.state;
            
            // Restore state if available
            if (state) {
                Object.assign(ctx.session, state);
                logger.debug({ menuId, state }, "Restored state during navigation");
            }

            const actualMarkup = typeof menuId === 'string' ? menuRegistry.get(menuId) : menuId;
            const markup = (actualMarkup instanceof InlineKeyboard) ? actualMarkup : (actualMarkup as any);
            
            try {
                // ATOMIC UPDATE: Change text and keyboard in ONE call to avoid flashing.
                await ctx.editMessageText(text, {
                    parse_mode: "HTML",
                    reply_markup: markup || undefined,
                    link_preview_options: { is_disabled: true }
                });
                return true;
            } catch (e: any) {
                if (e.message?.includes("message is not modified")) return true;
                // Fallback to fresh screen if editing fails
                await this.renderScreen(ctx, text, menuId, { forceNew: true });
                return true;
            }
        };

        if (!ctx.session.navStack || ctx.session.navStack.length === 0) {
            ctx.session.navStack = [];
            
            if (fallbackMenuOrId) {
                await navigateTo(fallbackMenuOrId, fallbackText);
            } else if (ctx.session.step?.startsWith("screening_")) {
                // Кандидатка в анкеті. Стек порожній — сесія в Redis живе
                // добу, тож «почала ввечері, натиснула Назад вранці» це
                // звичайний сценарій, а не край. Раніше вона потрапляла на
                // екран «PlayPhoto Admin» з чужими кнопками; тепер бачить
                // свій же крок анкети з підписом, куди він веде.
                await this.renderScreen(ctx, fallbackText);
            } else {
                // Absolute fallback to main admin menu. (The recruiter's own HR hub
                // was removed 2026-09-03; candidate-detail screens like
                // hr-candidate-unified are now reached only from the admin tree,
                // so admin-main is the correct fallback for them too.)
                await navigateTo('admin-main', "<b>PlayPhoto</b>");
            }
            return;
        }

        // 1. Pop the CURRENT screen (the one we are leaving)
        ctx.session.navStack.pop();
        
        // 2. Look at what's now at the top
        const previousEntry = ctx.session.navStack[ctx.session.navStack.length - 1];
        
        if (previousEntry) {
            await navigateTo(previousEntry, fallbackText);
        } else if (fallbackMenuOrId) {
            await navigateTo(fallbackMenuOrId, fallbackText);
        }
    }

    static async renderError(ctx: MyContext, text: string) {
        const kb = new InlineKeyboard().text("🏠 Меню", "staff_hub_nav");
        await this.renderScreen(ctx, text, kb, { forceNew: true });
    }

    static async showUnknownCommand(ctx: MyContext) {
        // Кнопка веде в staff_hub_nav — це екран команди, тому звертання на «ти».
        const text = "<b>Не розпізнав цю команду</b>\n\nСкористайся кнопками меню або натисни /start, щоб повернутися в головне меню.";
        const kb = new InlineKeyboard().text("🏠 Меню", "staff_hub_nav");
        await this.renderScreen(ctx, text, kb);
    }
}
