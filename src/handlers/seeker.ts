import { Composer, InlineKeyboard } from "grammy";
import type { Api } from "grammy";
import type { SeekerChat } from "@prisma/client";
import { SEEKER_CONFIG, SEEKER_ENABLED } from "../config.js";
import logger from "../core/logger.js";
import { seekerRepository, type SeekerRepository, type SeekerHitView } from "../seeker/repository.js";
import {
    renderChatScreen,
    renderCityPicker,
    renderCityScreen,
    renderDeleteConfirm,
    renderFirstMessageText,
    renderHitCard,
    renderHitCollapsed,
    renderSettingsHome,
    SEEKER_UNDO_MS,
    type CardView,
    type ChatRow,
    type CityRow,
} from "../seeker/views.js";
import { loadOurCities } from "../seeker/cities.js";
import { parseChatLink } from "../seeker/links.js";
import type { OurCity } from "../seeker/classifier.js";
import { formatCityUk } from "../utils/location-label.js";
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
    repo: Pick<
        SeekerRepository,
        | "getHitView" | "markHit" | "undoHit"
        | "listCities" | "setCityActive" | "listChats" | "setChatActive" | "moveChat" | "requestLeave" | "addChat"
        | "chatStats" | "getChat" | "contactedCount"
    >;
    cities: () => Promise<OurCity[]>;
    sleep: (ms: number) => Promise<void>;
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
    cities: loadOurCities,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    later: (fn, ms) => {
        setTimeout(fn, ms).unref?.();
    },
};

export const SEEKER_NOT_MEMBER = "Налаштування доступні учасникам групи Talent Radar";
export const SEEKER_SETTINGS_PAYLOAD = "radar_settings";
const JOIN_POLL_MS = 3000;
const JOIN_POLL_MAX_MS = 60_000;
const STATS_DAYS = 7;
const AWAITING_TTL_MS = 10 * 60 * 1000;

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

    // ---- Налаштування пошуку в особистому чаті ----

    const NOT_FOUND = "Не знайшла. Відкрийте налаштування знову.";

    async function loadHome(): Promise<{ cities: OurCity[]; view: CardView }> {
        const [cities, stored] = await Promise.all([deps.cities(), deps.repo.listCities()]);
        const activeBy = new Map(stored.map((c) => [c.city, c.active]));
        const rows: CityRow[] = await Promise.all(
            cities.map(async (c) => ({
                key: c.key,
                uk: c.uk,
                active: activeBy.get(c.key) ?? true,
                chatCount: (await deps.repo.listChats(c.key)).length,
            })),
        );
        return { cities, view: renderSettingsHome(rows) };
    }

    async function cityView(cities: OurCity[], key: string): Promise<CardView | null> {
        const city = cities.find((c) => c.key === key);
        if (!city) return null;
        const [stored, chats] = await Promise.all([deps.repo.listCities(), deps.repo.listChats(key)]);
        const active = stored.find((c) => c.city === key)?.active ?? true;
        return renderCityScreen({ key, uk: city.uk, active, chatCount: chats.length }, chats.map((c) => toChatRow(c, cities)));
    }

    function toChatRow(chat: SeekerChat, cities: OurCity[]): ChatRow {
        return {
            id: chat.id,
            title: chat.title,
            username: chat.username,
            city: chat.city,
            cityUk: cities.find((c) => c.key === chat.city)?.uk ?? formatCityUk(chat.city),
            active: chat.active,
            state: chat.state,
            stateDetail: chat.stateDetail,
        };
    }

    async function chatView(cities: OurCity[], chat: SeekerChat): Promise<CardView> {
        const since = new Date(deps.now() - STATS_DAYS * 86_400_000);
        const [stats, contacted] = await Promise.all([deps.repo.chatStats(chat.id, since), deps.repo.contactedCount(chat.id, since)]);
        return renderChatScreen(toChatRow(chat, cities), { hits7d: stats.hits, contacted7d: contacted });
    }

    async function openHome(ctx: MyContext) {
        const { view } = await loadHome();
        await ctx.reply(view.text, { parse_mode: "HTML", reply_markup: view.reply_markup });
    }

    const clearAwaiting = (ctx: MyContext) => {
        if (!ctx.session) return;
        delete ctx.session.seekerAwaitingLink;
        delete ctx.session.seekerAwaitingSince;
        delete ctx.session.seekerPendingLink;
        delete ctx.session.seekerPromptMessageId;
    };

    // Текст особистого чату, поки чекаємо посилання. Лише для учасниць групи; команди скасовують очікування.
    composer.on("message:text", async (ctx, next) => {
        if (!ctx.session?.seekerAwaitingLink || ctx.chat.type !== "private") return next();
        const idle = !ctx.session.step || ctx.session.step === "idle";
        const expired = deps.now() - (ctx.session.seekerAwaitingSince ?? 0) > AWAITING_TTL_MS;
        if (ctx.message.text.startsWith("/") || !idle || expired || !deps.enabled() || !(await deps.isMember(ctx.api, ctx.from.id))) {
            clearAwaiting(ctx);
            return next();
        }

        const promptId = ctx.session.seekerPromptMessageId;
        const parsed = parseChatLink(ctx.message.text);
        const show = async (text: string, kb: InlineKeyboard) => {
            if (promptId) {
                await ctx.api
                    .editMessageText(ctx.chat.id, promptId, text, { parse_mode: "HTML", reply_markup: kb, link_preview_options: { is_disabled: true } })
                    .catch((err) => logger.debug({ err }, "Seeker prompt edit skipped"));
            } else {
                await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
            }
        };
        if (parsed.kind === "invalid") {
            await show(`Надішліть посилання на чат\n\n${esc(parsed.reasonUk)}. Спробуйте ще раз.`, new InlineKeyboard().text("← Назад", "sk:home"));
            return;
        }
        await ctx.api.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
        ctx.session.seekerPendingLink = ctx.message.text.trim();
        delete ctx.session.seekerAwaitingLink;
        delete ctx.session.seekerAwaitingSince;
        const picker = renderCityPicker(await deps.cities(), "add");
        await show(picker.text, picker.reply_markup);
    });

    composer.command("radar", async (ctx, next) => {
        if (!deps.enabled() || !ctx.from) return next();
        if (ctx.chat.type === "private") {
            clearAwaiting(ctx);
            if (!(await deps.isMember(ctx.api, ctx.from.id))) {
                await ctx.reply(SEEKER_NOT_MEMBER);
                return;
            }
            await openHome(ctx);
            return;
        }
        const groupId = deps.chatId();
        if (!groupId || String(ctx.chat.id) !== groupId) return next();
        if (!(await deps.isMember(ctx.api, ctx.from.id))) return;
        const kb = new InlineKeyboard().url("Налаштування", `https://t.me/${ctx.me.username}?start=${SEEKER_SETTINGS_PAYLOAD}`);
        const sent = await ctx.reply("Налаштування пошуку", { reply_markup: kb });
        await ctx.api
            .pinChatMessage(ctx.chat.id, sent.message_id, { disable_notification: true })
            .catch((err) => logger.warn({ err, chatId: ctx.chat.id }, "Seeker settings pin failed"));
    });

    // Вхід із закріпленої кнопки: /start radar_settings. Решта payload (зокрема «radar» з тексту першого
    // повідомлення людині) проходить далі до звичайного старту.
    composer.command("start", async (ctx, next) => {
        if (ctx.match !== SEEKER_SETTINGS_PAYLOAD || ctx.chat.type !== "private" || !ctx.from || !deps.enabled()) return next();
        clearAwaiting(ctx);
        if (!(await deps.isMember(ctx.api, ctx.from.id))) {
            await ctx.reply(SEEKER_NOT_MEMBER);
            return;
        }
        await openHome(ctx);
    });

    // Будь-яка інша кнопка (підтримка, розсилка, анкета) — людина пішла в інший потік.
    composer.on("callback_query:data", async (ctx, next) => {
        if (ctx.session?.seekerAwaitingLink && !ctx.callbackQuery.data.startsWith("sk:")) clearAwaiting(ctx);
        return next();
    });

    composer.callbackQuery(/^sk:(home|city|ct|chat|cht|mv|mvto|del|delok|add|addc)(?::(.+))?$/, async (ctx, next) => {
        const maybeMsg = ctx.callbackQuery.message;
        if (!deps.enabled() || !maybeMsg || maybeMsg.chat.type !== "private") return next();
        const msg = maybeMsg;
        const action = ctx.match[1]!;
        const arg = ctx.match[2] ?? "";
        const from = ctx.callbackQuery.from;
        let answered = false;
        const answer = (text?: string, alert = false) => {
            answered = true;
            return ctx.answerCallbackQuery(text ? { text, show_alert: alert } : undefined);
        };
        const render = async (view: CardView) => {
            await ctx.api
                .editMessageText(msg.chat.id, msg.message_id, view.text, {
                    parse_mode: "HTML",
                    reply_markup: view.reply_markup,
                    link_preview_options: { is_disabled: true },
                })
                .catch((err) => logger.debug({ err }, "Seeker settings edit skipped"));
        };
        try {
            await handle();
        } catch (err) {
            logger.error({ event: "seeker.settings.failed", action, err }, "Seeker settings button failed");
            if (!answered) await ctx.answerCallbackQuery({ text: "Не вийшло, спробуйте ще раз", show_alert: true }).catch(() => {});
        }

        async function handle() {
            if (!(await deps.isMember(ctx.api, from.id))) {
                await answer(SEEKER_NOT_MEMBER, true);
                return;
            }
            if (action !== "add" && action !== "addc") clearAwaiting(ctx);
            const cities = await deps.cities();

            const showChat = async (chat: SeekerChat) => render(await chatView(cities, chat));
            const loadChat = async (id: string) => {
                const chat = await deps.repo.getChat(id);
                return chat && chat.state !== "LEFT" ? chat : null;
            };
            const gone = async () => {
                await answer(NOT_FOUND, true);
            };

            switch (action) {
                case "home": {
                    await answer();
                    await render((await loadHome()).view);
                    return;
                }
                case "city": {
                    const view = await cityView(cities, arg);
                    if (!view) return gone();
                    await answer();
                    await render(view);
                    return;
                }
                case "ct": {
                    if (!cities.some((c) => c.key === arg)) return gone();
                    const stored = await deps.repo.listCities();
                    const active = stored.find((c) => c.city === arg)?.active ?? true;
                    await deps.repo.setCityActive(arg, !active, BigInt(from.id));
                    await answer(active ? "Призупинено" : "Відновлено");
                    await render((await cityView(cities, arg))!);
                    return;
                }
                case "chat": {
                    const chat = await loadChat(arg);
                    if (!chat) return gone();
                    await answer();
                    await showChat(chat);
                    return;
                }
                case "cht": {
                    const chat = await loadChat(arg);
                    if (!chat) return gone();
                    await deps.repo.setChatActive(chat.id, !chat.active);
                    await answer(chat.active ? "Призупинено" : "Відновлено");
                    await showChat({ ...chat, active: !chat.active });
                    return;
                }
                case "mv": {
                    const chat = await loadChat(arg);
                    if (!chat) return gone();
                    await answer();
                    await render(renderCityPicker(cities, { moveChatId: chat.id }));
                    return;
                }
                case "mvto": {
                    const sep = arg.indexOf(":");
                    const chat = sep > 0 ? await loadChat(arg.slice(0, sep)) : null;
                    const city = sep > 0 ? arg.slice(sep + 1) : "";
                    if (!chat || !cities.some((c) => c.key === city)) return gone();
                    await deps.repo.moveChat(chat.id, city);
                    await answer("Перенесено");
                    await showChat({ ...chat, city });
                    return;
                }
                case "del": {
                    const chat = await loadChat(arg);
                    if (!chat) return gone();
                    await answer();
                    await render(renderDeleteConfirm(toChatRow(chat, cities)));
                    return;
                }
                case "delok": {
                    const chat = await loadChat(arg);
                    if (!chat) return gone();
                    await deps.repo.requestLeave(chat.id);
                    await answer("Читач виходить з чату");
                    const view = await cityView(cities, chat.city);
                    await render(view ?? (await loadHome()).view);
                    return;
                }
                case "add": {
                    ctx.session.seekerAwaitingLink = true;
                    ctx.session.seekerAwaitingSince = deps.now();
                    ctx.session.seekerPromptMessageId = msg.message_id;
                    delete ctx.session.seekerPendingLink;
                    await answer();
                    await render({ text: "Надішліть посилання на чат", reply_markup: new InlineKeyboard().text("← Назад", "sk:home") });
                    return;
                }
                case "addc": {
                    const link = ctx.session.seekerPendingLink;
                    const parsed = link ? parseChatLink(link) : null;
                    if (!parsed || parsed.kind === "invalid" || !cities.some((c) => c.key === arg)) {
                        await answer("Надішліть посилання ще раз", true);
                        await render((await loadHome()).view);
                        return;
                    }
                    delete ctx.session.seekerPendingLink;
                    const chat = await deps.repo.addChat({
                        inviteLink: parsed.kind === "public" ? `https://t.me/${parsed.username}` : link!,
                        username: parsed.kind === "public" ? parsed.username : null,
                        city: arg,
                        addedBy: BigInt(from.id),
                        requestChatId: BigInt(msg.chat.id),
                        requestMessageId: msg.message_id,
                    });
                    await answer();
                    await render({ text: "Вступаємо…", reply_markup: new InlineKeyboard() });
                    void watchJoin(chat.id, render);
                    return;
                }
            }
        }
    });

    /** Опитуємо стан раз на 3 с до хвилини; далі результат у це повідомлення допише читач. Поза запитом оновлення. */
    async function watchJoin(chatId: string, render: (v: CardView) => Promise<void>) {
        try {
            const home = new InlineKeyboard().text("До налаштувань", "sk:home");
            for (let waited = 0; waited < JOIN_POLL_MAX_MS; waited += JOIN_POLL_MS) {
                await deps.sleep(JOIN_POLL_MS);
                const chat = await deps.repo.getChat(chatId);
                if (!chat) return;
                if (chat.state === "PENDING_JOIN") continue;
                const detail = chat.stateDetail ? `: ${esc(chat.stateDetail)}` : "";
                const text =
                    chat.state === "JOINED"
                        ? "Вступили, читаємо з цієї хвилини"
                        : chat.state === "AWAITING_APPROVAL"
                          ? "Чат закритий, чекаємо схвалення адміна"
                          : chat.state === "FAILED"
                            ? `Не вдалося вступити${detail}`
                            : null;
                if (text) await render({ text, reply_markup: home });
                return;
            }
            await render({ text: "Ще вступаємо, результат прийде сюди", reply_markup: home });
        } catch (err) {
            logger.warn({ err, chatId }, "Seeker join watch failed");
        }
    }

    return composer;
}

export const seekerHandlers = createSeekerHandlers();
