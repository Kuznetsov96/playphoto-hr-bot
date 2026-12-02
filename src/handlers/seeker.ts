import { Composer } from "grammy";
import type { Api } from "grammy";
import { SEEKER_CONFIG, SEEKER_ENABLED } from "../config.js";
import logger from "../core/logger.js";
import { seekerRepository, type SeekerRepository, type SeekerHitView } from "../seeker/repository.js";
import { renderFirstMessageText, renderHitCard, renderHitCollapsed, SEEKER_UNDO_MS, type CardView } from "../seeker/views.js";
import type { MyContext } from "../types/context.js";

const MEMBER_TTL_MS = 5 * 60 * 1000;
const MEMBER_STATUSES = new Set(["creator", "administrator", "member"]);
const memberCache = new Map<number, { ok: boolean; until: number }>();

/** Чи людина зараз у групі рекрутерів (кеш 5 хвилин). Збій Telegram = «ні», без кешу. */
export async function isSeekerMember(api: Api, userId: number): Promise<boolean> {
    const cached = memberCache.get(userId);
    if (cached && cached.until > Date.now()) return cached.ok;
    const chatId = SEEKER_CONFIG.chatId;
    if (!chatId) return false;
    try {
        const m = await api.getChatMember(chatId, userId);
        const ok = MEMBER_STATUSES.has(m.status);
        memberCache.set(userId, { ok, until: Date.now() + MEMBER_TTL_MS });
        return ok;
    } catch (err) {
        logger.warn({ err, userId }, "Seeker membership check failed");
        return false;
    }
}

export interface SeekerHandlerDeps {
    repo: Pick<SeekerRepository, "getHitView" | "markHit" | "undoHit">;
    enabled: () => boolean;
    chatId: () => string | undefined;
    isMember: (api: Api, userId: number) => Promise<boolean>;
    now: () => number;
    later: (fn: () => void, ms: number) => void;
}

const defaultDeps: SeekerHandlerDeps = {
    repo: seekerRepository,
    enabled: () => SEEKER_ENABLED,
    chatId: () => SEEKER_CONFIG.chatId,
    isMember: isSeekerMember,
    now: () => Date.now(),
    later: (fn, ms) => {
        setTimeout(fn, ms).unref?.();
    },
};

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function createSeekerHandlers(deps: SeekerHandlerDeps = defaultDeps) {
    const composer = new Composer<MyContext>();

    composer.callbackQuery(/^sk:([crut]):([^:]+)$/, async (ctx, next) => {
        if (!deps.enabled()) return next();
        const chatId = deps.chatId();
        const maybeMsg = ctx.callbackQuery.message;
        if (!chatId || !maybeMsg || String(maybeMsg.chat.id) !== chatId) return next();
        const msg = maybeMsg;

        const action = ctx.match[1]!;
        const hitId = ctx.match[2]!;
        const from = ctx.callbackQuery.from;
        let answered = false;
        const answer = (text?: string, alert = false) => {
            answered = true;
            return ctx.answerCallbackQuery(text ? { text, show_alert: alert } : undefined);
        };
        try {
            await handle();
        } catch (err) {
            logger.error({ event: "seeker.button.failed", action, hitId, err }, "Seeker button failed");
            if (!answered) await ctx.answerCallbackQuery({ text: "Не вийшло, спробуйте ще раз", show_alert: true }).catch(() => {});
        }

        async function handle() {

        if (!(await deps.isMember(ctx.api, from.id))) {
            await answer("Ця кнопка для рекрутерів.", true);
            return;
        }

        const render = async (card: CardView) => {
            await ctx.api
                .editMessageText(msg.chat.id, msg.message_id, card.text, {
                    parse_mode: "HTML",
                    reply_markup: card.reply_markup,
                    link_preview_options: { is_disabled: true },
                })
                .catch((err) => logger.debug({ err }, "Seeker card edit skipped"));
        };
        const inWindow = (hit: SeekerHitView) => hit.handledAt !== null && deps.now() - hit.handledAt.getTime() <= SEEKER_UNDO_MS;

        const hit = await deps.repo.getHitView(hitId);
        if (!hit) {
            await answer("Сповіщення не знайдено.", true);
            return;
        }

        if (action === "t") {
            const text = `<code>${esc(renderFirstMessageText(ctx.me.username))}</code>`;
            try {
                await ctx.api.sendMessage(from.id, `Текст для першого повідомлення:\n\n${text}`, {
                    parse_mode: "HTML",
                    link_preview_options: { is_disabled: true },
                });
                await answer();
            } catch {
                await answer("Відкрийте бота в особистих, щоб отримати текст", true);
            }
            return;
        }

        if (action === "c" || action === "r") {
            const byName = [from.first_name, from.last_name].filter(Boolean).join(" ");
            const won = await deps.repo.markHit(hitId, action === "c" ? "CONTACTED" : "REJECTED", BigInt(from.id), byName);
            const fresh = (await deps.repo.getHitView(hitId)) ?? hit;
            if (!won) {
                await answer(`Вже відмітила ${fresh.handledByName ?? "колега"}`);
                if (fresh.status !== "NEW") await render(renderHitCollapsed(fresh, inWindow(fresh)));
                return;
            }
            await answer();
            await render(renderHitCollapsed(fresh, true));
            deps.later(() => {
                void deps.repo
                    .getHitView(hitId)
                    .then((h) => (h && h.status !== "NEW" && h.handledAt?.getTime() === fresh.handledAt?.getTime() ? render(renderHitCollapsed(h, false)) : undefined))
                    .catch((err) => logger.warn({ err }, "Seeker undo-window close failed"));
            }, SEEKER_UNDO_MS);
            return;
        }

        // action === "u"
        if (hit.status === "NEW") {
            await answer("Вже скасовано.");
            await render(renderHitCard(hit));
            return;
        }
        if (hit.handledBy !== BigInt(from.id)) {
            await answer("Скасувати може лише та, хто відмітила.", true);
            return;
        }
        if (!inWindow(hit)) {
            await answer("Час на скасування минув.", true);
            await render(renderHitCollapsed(hit, false));
            return;
        }
        if (!(await deps.repo.undoHit(hitId, BigInt(from.id)))) {
            await answer("Не вдалося скасувати.", true);
            return;
        }
        await answer("Скасовано");
        await render(renderHitCard((await deps.repo.getHitView(hitId)) ?? { ...hit, status: "NEW" }));
        }
    });

    return composer;
}

export const seekerHandlers = createSeekerHandlers();
