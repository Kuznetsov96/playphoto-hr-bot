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
    renderDuplicateChat,
    isDuplicateFailure,
    renderGroupPin,
    renderHitCard,
    renderHitCollapsed,
    renderSettingsHome,
    SEEKER_CHAT_TEXTS,
    RECHECK_DETAIL,
    REMOVED_DETAIL,
    isQueueMarker,
    SEEKER_UNDO_MS,
    type CardView,
    type ChatRow,
    type CityRow,
} from "../seeker/views.js";
import { loadOurCities } from "../seeker/cities.js";
import { parseChatLink } from "../seeker/links.js";
import type { OurCity } from "../seeker/classifier.js";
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
        | "listCities" | "setCityActive" | "listChats" | "setChatActive" | "moveChat" | "requestLeave" | "addChat" | "findExistingChats" | "retryChat"
        | "chatStats" | "getChat" | "contactedCount" | "recheckRemoved"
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

export const SEEKER_NOT_MEMBER = "Settings are available to Talent Radar group members";
export const SEEKER_SETTINGS_PAYLOAD = "radar_settings";
const CAPTCHA_ACK = "Checking that the reader is back in the chat. The result will come as a new message.";
const CAPTCHA_STALE = "Nothing to check: the chat is no longer marked as removed.";
const JOIN_POLL_MS = 3000;
const JOIN_POLL_MAX_MS = 60_000;
const STATS_DAYS = 7;
const AWAITING_TTL_MS = 10 * 60 * 1000;

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function createSeekerHandlers(deps: SeekerHandlerDeps = defaultDeps) {
    const composer = new Composer<MyContext>();

    composer.callbackQuery(/^sk:([cru]):([^:]+)$/, async (ctx, next) => {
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
            if (!answered) await ctx.answerCallbackQuery({ text: "Something went wrong, try again", show_alert: true }).catch(() => {});
        }

        async function handle() {

        if (!(await deps.isMember(ctx.api, from.id))) {
            await answer("This button is for recruiters.", true);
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
        // Кнопка має належати саме картці цієї знахідки: чужа чи підроблена картка нічого не відмічає.
        if (!hit || (hit.groupMessageId !== null && hit.groupMessageId !== msg.message_id)) {
            await answer("Alert not found.", true);
            return;
        }

        if (action === "c" || action === "r") {
            const byName = [from.first_name, from.last_name].filter(Boolean).join(" ");
            const won = await deps.repo.markHit(hitId, action === "c" ? "CONTACTED" : "REJECTED", BigInt(from.id), byName);
            const fresh = (await deps.repo.getHitView(hitId)) ?? hit;
            if (!won) {
                await answer(`Already handled by ${fresh.handledByName ?? "a colleague"}`);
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
            await answer("Already undone.");
            await render(renderHitCard(hit));
            return;
        }
        if (hit.handledBy !== BigInt(from.id)) {
            await answer("Only the person who marked it can undo.", true);
            return;
        }
        if (!inWindow(hit)) {
            await answer("The undo window has passed.", true);
            await render(renderHitCollapsed(hit, false));
            return;
        }
        if (!(await deps.repo.undoHit(hitId, BigInt(from.id)))) {
            await answer("Could not undo.", true);
            return;
        }
        await answer("Undone");
        await render(renderHitCard((await deps.repo.getHitView(hitId)) ?? { ...hit, status: "NEW" }));
        }
    });

    // ---- Налаштування пошуку в особистому чаті ----

    const NOT_FOUND = "Not found. Open settings again.";

    async function loadHome(fromAdmin = false): Promise<{ cities: OurCity[]; view: CardView }> {
        const [cities, stored] = await Promise.all([deps.cities(), deps.repo.listCities()]);
        const activeBy = new Map(stored.map((c) => [c.city, c.active]));
        const rows: CityRow[] = await Promise.all(
            cities.map(async (c) => ({
                key: c.key,
                active: activeBy.get(c.key) ?? true,
                chatCount: (await deps.repo.listChats(c.key)).filter((ch) => !isDuplicateFailure(ch)).length,
            })),
        );
        return { cities, view: renderSettingsHome(rows, { fromAdmin }) };
    }

    async function cityView(cities: OurCity[], key: string): Promise<CardView | null> {
        const city = cities.find((c) => c.key === key);
        if (!city) return null;
        const [stored, allChats] = await Promise.all([deps.repo.listCities(), deps.repo.listChats(key)]);
        const chats = allChats.filter((ch) => !isDuplicateFailure(ch));
        const active = stored.find((c) => c.city === key)?.active ?? true;
        return renderCityScreen({ key, active, chatCount: chats.length }, chats.map((c) => toChatRow(c, cities)));
    }

    function toChatRow(chat: SeekerChat, cities: OurCity[]): ChatRow {
        return {
            id: chat.id,
            title: chat.title,
            username: chat.username,
            city: chat.city,
            cityUk: chat.city,
            active: chat.active,
            state: chat.state,
            stateDetail: chat.stateDetail,
        };
    }

    async function chatView(cities: OurCity[], chat: SeekerChat): Promise<CardView> {
        const since = new Date(deps.now() - STATS_DAYS * 86_400_000);
        const [stats, contacted, stored] = await Promise.all([deps.repo.chatStats(chat.id, since), deps.repo.contactedCount(chat.id, since), deps.repo.listCities()]);
        const cityActive = stored.find((c) => c.city === chat.city)?.active ?? true;
        return renderChatScreen({ ...toChatRow(chat, cities), cityActive }, { hits7d: stats.hits, contacted7d: contacted });
    }

    async function openHome(ctx: MyContext) {
        if (ctx.session) delete ctx.session.seekerFromAdmin;
        const { view } = await loadHome();
        await ctx.reply(view.text, { parse_mode: "HTML", reply_markup: view.reply_markup });
    }

    /** A live row wins; a FAILED row is only a retry candidate, and duplicate-failure rows carry no information. */
    const findExisting = async (parsed: Exclude<ReturnType<typeof parseChatLink>, { kind: "invalid" }>) => {
        const rows = await deps.repo.findExistingChats(parsed.kind === "public" ? { username: parsed.username } : { inviteHash: parsed.hash });
        return rows.find((r) => r.state !== "FAILED") ?? rows.find((r) => !isDuplicateFailure(r)) ?? null;
    };

    /** Чат із цим ніком чи запрошенням уже доданий: нічого не створюємо, показуємо наявний. */
    async function duplicateView(parsed: Exclude<ReturnType<typeof parseChatLink>, { kind: "invalid" }>): Promise<CardView | null> {
        const existing = await findExisting(parsed);
        // Провалений чат не «вже доданий»: повторне додавання просто пробує ще раз.
        return existing && existing.state !== "FAILED" ? renderDuplicateChat(toChatRow(existing, [])) : null;
    }

    const clearAwaiting = (ctx: MyContext) => {
        if (!ctx.session) return;
        delete ctx.session.seekerAwaitingLink;
        delete ctx.session.seekerAwaitingSince;
        delete ctx.session.seekerPendingLink;
        delete ctx.session.seekerPromptMessageId;
        delete ctx.session.seekerPendingCity;
    };

    /** Один шлях додавання чату для кнопки міста і для вибору міста після посилання. */
    async function startJoin(opts: {
        link: string;
        parsed: Exclude<ReturnType<typeof parseChatLink>, { kind: "invalid" }>;
        city: string;
        addedBy: number;
        chatId: number;
        messageId: number;
        render: (v: CardView) => Promise<void>;
    }) {
        const { parsed, link } = opts;
        const existing = await findExisting(parsed);
        if (existing && existing.state !== "FAILED") {
            await opts.render(renderDuplicateChat(toChatRow(existing, [])));
            return;
        }
        if (existing) {
            await deps.repo.retryChat(existing.id, { city: opts.city, addedBy: BigInt(opts.addedBy), requestChatId: BigInt(opts.chatId), requestMessageId: opts.messageId });
            await opts.render({ text: SEEKER_CHAT_TEXTS.joining, reply_markup: new InlineKeyboard() });
            void watchJoin(existing.id, opts.render);
            return;
        }
        const chat = await deps.repo.addChat({
            inviteLink: parsed.kind === "public" ? `https://t.me/${parsed.username}` : link,
            username: parsed.kind === "public" ? parsed.username : null,
            city: opts.city,
            addedBy: BigInt(opts.addedBy),
            requestChatId: BigInt(opts.chatId),
            requestMessageId: opts.messageId,
        });
        await opts.render({ text: SEEKER_CHAT_TEXTS.joining, reply_markup: new InlineKeyboard() });
        void watchJoin(chat.id, opts.render);
    }

    const firstToken = (text: string) => text.trim().split(/\s+/)[0] ?? "";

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
        const parsed = parseChatLink(firstToken(ctx.message.text));
        const presetCity = ctx.session.seekerPendingCity;
        const back = presetCity ? `sk:city:${presetCity}` : "sk:home";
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
            await show(`Send the chat link\n\n${esc(parsed.reasonUk)}. Try again.`, new InlineKeyboard().text("← Back", back));
            return;
        }
        await ctx.api.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
        const link = firstToken(ctx.message.text);
        const dup = await duplicateView(parsed);
        if (dup) {
            clearAwaiting(ctx);
            await show(dup.text, dup.reply_markup);
            return;
        }
        if (presetCity) {
            const cities = await deps.cities();
            if (cities.some((c) => c.key === presetCity)) {
                clearAwaiting(ctx);
                let target = promptId;
                if (!target) target = (await ctx.reply(SEEKER_CHAT_TEXTS.joining)).message_id;
                const messageId = target;
                await startJoin({
                    link, parsed, city: presetCity, addedBy: ctx.from.id, chatId: ctx.chat.id, messageId,
                    render: async (v) => {
                        await ctx.api
                            .editMessageText(ctx.chat.id, messageId, v.text, { parse_mode: "HTML", reply_markup: v.reply_markup, link_preview_options: { is_disabled: true } })
                            .catch((err) => logger.debug({ err }, "Seeker settings edit skipped"));
                    },
                });
                return;
            }
            delete ctx.session.seekerPendingCity;
        }
        ctx.session.seekerPendingLink = link;
        delete ctx.session.seekerAwaitingLink;
        ctx.session.seekerAwaitingSince = deps.now();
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
        const kb = new InlineKeyboard().url("Settings", `https://t.me/${ctx.me.username}?start=${SEEKER_SETTINGS_PAYLOAD}`);
        const sent = await ctx.reply(renderGroupPin(ctx.me.username), {
            parse_mode: "HTML",
            reply_markup: kb,
            link_preview_options: { is_disabled: true },
        });
        await ctx.api
            .pinChatMessage(ctx.chat.id, sent.message_id, { disable_notification: true })
            .catch((err) => logger.warn({ err, chatId: ctx.chat.id }, "Seeker settings pin failed"));
    });

    // Вхід із закріпленої кнопки: /start radar_settings. Решта payload (зокрема «source_radar» з тексту першого
    // повідомлення людині — облік джерела кандидатки в commands.ts) проходить далі до звичайного старту.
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

    /**
     * «I passed the captcha» під повідомленням «Removed from …» (особисте чи в групі): рядок знову в черзі, але лише
     * на перевірку членства — читач нічого не вступає; уже в чаті — JOINED і «Back in …».
     */
    composer.callbackQuery(/^sk:cap:([^:]+)$/, async (ctx, next) => {
        const msg = ctx.callbackQuery.message;
        if (!deps.enabled() || !msg) return next();
        const inGroup = String(msg.chat.id) === deps.chatId();
        if (msg.chat.type !== "private" && !inGroup) return next();
        try {
            if (!(await deps.isMember(ctx.api, ctx.callbackQuery.from.id))) {
                await ctx.answerCallbackQuery({ text: SEEKER_NOT_MEMBER, show_alert: true });
                return;
            }
            const ok = await deps.repo.recheckRemoved(ctx.match[1]!, REMOVED_DETAIL, RECHECK_DETAIL);
            await ctx.answerCallbackQuery({ text: ok ? CAPTCHA_ACK : CAPTCHA_STALE, show_alert: !ok });
            await ctx.api
                .editMessageReplyMarkup(msg.chat.id, msg.message_id, inGroup ? {} : { reply_markup: new InlineKeyboard().text("To settings", "sk:home") })
                .catch((err) => logger.debug({ err }, "Seeker captcha button removal skipped"));
        } catch (err) {
            logger.error({ event: "seeker.captcha.failed", err }, "Seeker captcha button failed");
            await ctx.answerCallbackQuery({ text: "Something went wrong, try again", show_alert: true }).catch(() => {});
        }
    });

    composer.callbackQuery(/^sk:(home|city|ct|chat|cht|mv|mvto|del|delok|add|addin|addc|capc)(?::(.+))?$/, async (ctx, next) => {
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
            if (!answered) await ctx.answerCallbackQuery({ text: "Something went wrong, try again", show_alert: true }).catch(() => {});
        }

        async function handle() {
            if (!(await deps.isMember(ctx.api, from.id))) {
                await answer(SEEKER_NOT_MEMBER, true);
                return;
            }
            if (action !== "add" && action !== "addc" && action !== "addin") clearAwaiting(ctx);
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
                    await render((await loadHome(!!ctx.session.seekerFromAdmin)).view);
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
                    await answer(active ? "Paused" : "Resumed");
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
                    await answer(chat.active ? "Paused" : "Resumed");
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
                    await answer("Moved");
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
                case "capc": {
                    const chat = await loadChat(arg);
                    if (!chat) return gone();
                    const ok = await deps.repo.recheckRemoved(chat.id, REMOVED_DETAIL, RECHECK_DETAIL);
                    await answer(ok ? CAPTCHA_ACK : CAPTCHA_STALE, !ok);
                    await showChat((await deps.repo.getChat(chat.id)) ?? chat);
                    return;
                }
                case "delok": {
                    const chat = await loadChat(arg);
                    if (!chat) return gone();
                    await deps.repo.requestLeave(chat.id);
                    await answer("The reader is leaving the chat");
                    const view = await cityView(cities, chat.city);
                    await render(view ?? (await loadHome()).view);
                    return;
                }
                case "add": {
                    ctx.session.seekerAwaitingLink = true;
                    ctx.session.seekerAwaitingSince = deps.now();
                    ctx.session.seekerPromptMessageId = msg.message_id;
                    delete ctx.session.seekerPendingLink;
                    delete ctx.session.seekerPendingCity;
                    await answer();
                    await render({ text: "Send the chat link", reply_markup: new InlineKeyboard().text("← Back", "sk:home") });
                    return;
                }
                case "addin": {
                    const city = cities.find((c) => c.key === arg);
                    if (!city) return gone();
                    ctx.session.seekerAwaitingLink = true;
                    ctx.session.seekerAwaitingSince = deps.now();
                    ctx.session.seekerPromptMessageId = msg.message_id;
                    ctx.session.seekerPendingCity = city.key;
                    delete ctx.session.seekerPendingLink;
                    await answer();
                    await render({
                        text: `Send the chat link for ${esc(city.key)}`,
                        reply_markup: new InlineKeyboard().text("← Back", `sk:city:${city.key}`),
                    });
                    return;
                }
                case "addc": {
                    const link = ctx.session.seekerPendingLink;
                    const parsed = link ? parseChatLink(link) : null;
                    const since = ctx.session.seekerAwaitingSince;
                    const expired = since !== undefined && deps.now() - since > AWAITING_TTL_MS;
                    if (!link || !parsed || parsed.kind === "invalid" || expired || !cities.some((c) => c.key === arg)) {
                        clearAwaiting(ctx);
                        await answer("Send the link again", true);
                        await render((await loadHome(!!ctx.session.seekerFromAdmin)).view);
                        return;
                    }
                    clearAwaiting(ctx);
                    await answer();
                    await startJoin({ link, parsed, city: arg, addedBy: from.id, chatId: msg.chat.id, messageId: msg.message_id, render });
                    return;
                }
            }
        }
    });

    /**
     * Опитуємо стан раз на 3 с до хвилини. Підсумок у це повідомлення пише лише читач;
     * тут — тільки «Ще вступаємо…», якщо за хвилину читач так і не взявся. Поза запитом оновлення.
     */
    async function watchJoin(chatId: string, render: (v: CardView) => Promise<void>) {
        try {
            for (let waited = 0; waited < JOIN_POLL_MAX_MS; waited += JOIN_POLL_MS) {
                await deps.sleep(JOIN_POLL_MS);
                const chat = await deps.repo.getChat(chatId);
                if (!chat || chat.state !== "PENDING_JOIN") return;
            }
            const last = await deps.repo.getChat(chatId);
            // The reader already wrote a queued message with the expected time: do not overwrite it.
            if (last?.state === "PENDING_JOIN" && isQueueMarker(last.stateDetail)) return;
            await render({ text: SEEKER_CHAT_TEXTS.stillJoining, reply_markup: new InlineKeyboard().text("To settings", "sk:home") });
        } catch (err) {
            logger.warn({ err, chatId }, "Seeker join watch failed");
        }
    }

    /** Вхід з адмінки: той самий екран налаштувань, з кнопкою «← Адмінка». Редагує повідомлення з меню. */
    async function openFromAdmin(ctx: MyContext) {
        if (!ctx.from || !deps.enabled() || !(await deps.isMember(ctx.api, ctx.from.id))) return;
        clearAwaiting(ctx);
        ctx.session.seekerFromAdmin = true;
        const { view } = await loadHome(true);
        await ctx.editMessageText(view.text, { parse_mode: "HTML", reply_markup: view.reply_markup, link_preview_options: { is_disabled: true } });
    }

    return Object.assign(composer, { openFromAdmin });
}

export const seekerHandlers = createSeekerHandlers();

/** Чи показувати кнопку «Пошук людей» в адмінці: функція увімкнена і людина в групі Talent Radar. */
export async function canOpenRadarFromAdmin(ctx: MyContext): Promise<boolean> {
    return SEEKER_ENABLED && !!ctx.from && (await isSeekerMember(ctx.api, ctx.from.id));
}

export const openRadarFromAdmin = (ctx: MyContext) => seekerHandlers.openFromAdmin(ctx);
