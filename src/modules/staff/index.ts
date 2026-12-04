import { Composer } from "grammy";
import type { MyContext } from "../../types/context.js";
import { staffHandlers, handleTaskProofMessage } from "./handlers/menu.js";
import { staffMoneyHandlers } from "./handlers/money.js";
import { handleStaffMessage } from "./handlers/support.js";
import { handleStaffThreadMessage } from "./handlers/support-thread-entry.js";
import { SUPPORT_THREADS_ENABLED } from "../../config.js";
import { handlePreferenceComment } from "../../handlers/preferences-flow.js";
import { bot } from "../../core/bot.js";

export const staffModule = new Composer<MyContext>();

// 1. Register Staff Menu and features
staffModule.use(staffHandlers);
staffModule.use(staffMoneyHandlers);

// 3. Handle Messages (Support Flow for Staff)
staffModule.on("message", async (ctx, next) => {
    // A. Task proof collection takes priority over generic text handlers.
    if (await handleTaskProofMessage(ctx)) return;

    // B. Check for Preference Flow Comment first
    if (await handlePreferenceComment(ctx)) return;

    // C. Attempt to handle as staff support message. З постійними темами сюди
    // доходить усе, що не забрав жоден сценарій, — і йде в тему людини.
    const handled = SUPPORT_THREADS_ENABLED
        ? await handleStaffThreadMessage(ctx)
        : await handleStaffMessage(ctx, bot);
    if (handled) return;

    // Continue if not handled
    await next();
});
// Stray Message Handler (Last resort for staff)
staffModule.on("message", async (ctx) => {
    // Only handle if not in a specific step
    const isIdle = !ctx.session.step || ctx.session.step === "idle";

    if (isIdle && ctx.chat?.type === "private") {
        const { ScreenManager } = await import("../../utils/screen-manager.js");
        await ScreenManager.showUnknownCommand(ctx);
    }
});
