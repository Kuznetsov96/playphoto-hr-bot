import { Prisma } from "@prisma/client";
import type { SeekerChat, SeekerCity, SeekerHit, SeekerChatState, SeekerAuthorStatus, SeekerVerdict } from "@prisma/client";
import prisma from "../db/core.js";

/** Знахідка + дані, потрібні для повідомлення в групі. */
export type SeekerHitView = SeekerHit & { chatTitle: string | null; chatUsername: string | null; chatTgId: bigint | null; cityUk: string };

export interface NewHit {
    chatId: string;
    tgMessageId: number;
    authorTgId: bigint | null;
    authorName: string | null;
    authorUsername: string | null;
    text: string | null;
    city: string;
    verdict: SeekerVerdict;
    authorStatus: SeekerAuthorStatus;
    formerStaffNote: string | null;
    /** Коли повідомлення надіслано в чат; null — невідомо. */
    postedAt?: Date | null;
}

export interface NewChat {
    inviteLink: string;
    city: string;
    addedBy: bigint;
    username?: string | null;
    requestChatId?: bigint | null;
    requestMessageId?: number | null;
}

export interface ChatStatePatch {
    tgChatId?: bigint | null;
    title?: string | null;
    username?: string | null;
    stateDetail?: string | null;
}

export interface ChatStats { hits: number; lastHitAt: Date | null }

export interface SeekerRepository {
    chatByTgId(tgChatId: bigint): Promise<SeekerChat | null>;
    isCityActive(city: string): Promise<boolean>;
    insertHit(data: NewHit): Promise<SeekerHitView | null>;
    /** Найновіша знахідка автора з карткою в групі (groupMessageId не null) з моменту since. */
    recentHitByAuthor(tgId: bigint, since: Date): Promise<SeekerHitView | null>;
    addRepeat(hitId: string, chatTitle: string): Promise<void>;
    setGroupMessageId(hitId: string, messageId: number): Promise<void>;
    deleteHit(hitId: string): Promise<void>;
    getHitView(hitId: string): Promise<SeekerHitView | null>;
    markHit(hitId: string, status: "CONTACTED" | "REJECTED", by: bigint, byName: string): Promise<boolean>;
    undoHit(hitId: string, by: bigint): Promise<boolean>;
    listCities(): Promise<SeekerCity[]>;
    setCityActive(city: string, active: boolean, by: bigint): Promise<void>;
    listChats(city: string): Promise<SeekerChat[]>;
    setChatActive(chatId: string, active: boolean): Promise<void>;
    moveChat(chatId: string, city: string): Promise<void>;
    requestLeave(chatId: string): Promise<void>;
    addChat(data: NewChat): Promise<SeekerChat>;
    /** Уже доданий (не LEFT) чат з тим самим публічним ніком (без урахування регістру) або хешем запрошення. */
    /** Повторна спроба для чату, що провалився: той самий рядок, нове місто й нове повідомлення-запит. */
    retryChat(chatId: string, data: { city: string; addedBy: bigint; requestChatId: bigint; requestMessageId: number }): Promise<SeekerChat>;
    findExistingChats(key: { username: string } | { inviteHash: string }): Promise<SeekerChat[]>;
    /** Only patches the queue marker, and only while the row is still PENDING_JOIN (a deleted chat is never revived). */
    setQueuedDetail(chatId: string, stateDetail: string | null): Promise<boolean>;
    /** JOINED → FAILED з причиною «вигнали»; лише якщо рядок досі JOINED. */
    markRemoved(chatId: string, removedDetail: string): Promise<boolean>;
    /** FAILED «вигнали» → JOINED (акаунт знову в чаті); лише якщо рядок досі такий. */
    restoreRemoved(chatId: string, removedDetail: string, patch: ChatStatePatch): Promise<boolean>;
    /** «I passed the captcha»: FAILED «вигнали» → PENDING_JOIN з позначкою перевірки; лише якщо рядок досі такий. */
    recheckRemoved(chatId: string, removedDetail: string, recheckDetail: string): Promise<boolean>;
    /** Курсор догону: лише вперед і лише для читаного чату. */
    bumpLastSeen(tgChatId: bigint, messageId: number): Promise<void>;
    pendingChatActions(): Promise<SeekerChat[]>;
    chatsInStates(states: SeekerChatState[]): Promise<SeekerChat[]>;
    setChatState(chatId: string, state: SeekerChatState, patch?: ChatStatePatch): Promise<void>;
    purgeOlderThan(date: Date): Promise<number>;
    chatStats(chatId: string, since: Date): Promise<ChatStats>;
    getChat(chatId: string): Promise<SeekerChat | null>;
    contactedCount(chatId: string, since: Date): Promise<number>;
}

async function toView(hit: SeekerHit): Promise<SeekerHitView> {
    const chat = await prisma.seekerChat.findUnique({ where: { id: hit.chatId }, select: { title: true, username: true, tgChatId: true } });
    return { ...hit, chatTitle: chat?.title ?? null, chatUsername: chat?.username ?? null, chatTgId: chat?.tgChatId ?? null, cityUk: hit.city };
}

export const seekerRepository: SeekerRepository = {
    chatByTgId: (tgChatId) => prisma.seekerChat.findUnique({ where: { tgChatId } }),

    // Рядка немає — місто ще не налаштовували, а за замовчуванням воно увімкнене.
    async isCityActive(city) {
        const row = await prisma.seekerCity.findUnique({ where: { city } });
        return row ? row.active : true;
    },

    async insertHit(data) {
        try {
            return await toView(await prisma.seekerHit.create({ data }));
        } catch (err) {
            if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return null;
            throw err;
        }
    },

    async recentHitByAuthor(tgId, since) {
        const hit = await prisma.seekerHit.findFirst({
            // Знахідка без картки в групі (картку не надіслано) — не повтор: інакше людина загубиться.
            where: { authorTgId: tgId, createdAt: { gte: since }, groupMessageId: { not: null } },
            orderBy: { createdAt: "desc" },
        });
        return hit ? toView(hit) : null;
    },

    async addRepeat(hitId, chatTitle) {
        // Назву того самого чату двічі не додаємо.
        await prisma.seekerHit.updateMany({
            where: { id: hitId, NOT: { repeatChatTitles: { has: chatTitle } } },
            data: { repeatChatTitles: { push: chatTitle } },
        });
    },

    async setGroupMessageId(hitId, messageId) {
        await prisma.seekerHit.update({ where: { id: hitId }, data: { groupMessageId: messageId } });
    },

    // Лише знахідку без картки: надіслану картку не прибираємо.
    async deleteHit(hitId) {
        await prisma.seekerHit.deleteMany({ where: { id: hitId, groupMessageId: null } });
    },

    async getHitView(hitId) {
        const hit = await prisma.seekerHit.findUnique({ where: { id: hitId } });
        return hit ? toView(hit) : null;
    },

    async markHit(hitId, status, by, byName) {
        const r = await prisma.seekerHit.updateMany({
            where: { id: hitId, status: "NEW" },
            data: { status, handledBy: by, handledByName: byName, handledAt: new Date() },
        });
        return r.count === 1;
    },

    // Скасувати може лише той, хто обробив.
    async undoHit(hitId, by) {
        const r = await prisma.seekerHit.updateMany({
            where: { id: hitId, status: { not: "NEW" }, handledBy: by },
            data: { status: "NEW", handledBy: null, handledByName: null, handledAt: null },
        });
        return r.count === 1;
    },

    listCities: () => prisma.seekerCity.findMany({ orderBy: { city: "asc" } }),

    async setCityActive(city, active, by) {
        await prisma.seekerCity.upsert({
            where: { city },
            create: { city, active, changedBy: by },
            update: { active, changedBy: by },
        });
    },

    listChats: (city) => prisma.seekerChat.findMany({ where: { city, state: { not: "LEFT" } }, orderBy: { createdAt: "asc" } }),

    async setChatActive(chatId, active) {
        await prisma.seekerChat.update({ where: { id: chatId }, data: { active } });
    },

    async moveChat(chatId, city) {
        await prisma.seekerChat.update({ where: { id: chatId }, data: { city } });
    },

    async requestLeave(chatId) {
        await prisma.seekerChat.update({ where: { id: chatId }, data: { state: "PENDING_LEAVE", active: false } });
    },

    addChat: (data) => prisma.seekerChat.create({ data }),

    retryChat: (chatId, data) =>
        prisma.seekerChat.update({ where: { id: chatId }, data: { ...data, state: "PENDING_JOIN", stateDetail: null, active: true } }),

    async setQueuedDetail(chatId, stateDetail) {
        const r = await prisma.seekerChat.updateMany({ where: { id: chatId, state: "PENDING_JOIN" }, data: { stateDetail } });
        return r.count === 1;
    },

    async markRemoved(chatId, removedDetail) {
        const r = await prisma.seekerChat.updateMany({ where: { id: chatId, state: "JOINED" }, data: { state: "FAILED", stateDetail: removedDetail } });
        return r.count === 1;
    },

    async restoreRemoved(chatId, removedDetail, patch) {
        const r = await prisma.seekerChat.updateMany({
            where: { id: chatId, state: "FAILED", stateDetail: removedDetail },
            data: { ...patch, state: "JOINED", stateDetail: null },
        });
        return r.count === 1;
    },

    async recheckRemoved(chatId, removedDetail, recheckDetail) {
        const r = await prisma.seekerChat.updateMany({
            where: { id: chatId, state: "FAILED", stateDetail: removedDetail },
            data: { state: "PENDING_JOIN", stateDetail: recheckDetail },
        });
        return r.count === 1;
    },

    async bumpLastSeen(tgChatId, messageId) {
        await prisma.seekerChat.updateMany({
            where: { tgChatId, state: "JOINED", OR: [{ lastSeenMessageId: null }, { lastSeenMessageId: { lt: messageId } }] },
            data: { lastSeenMessageId: messageId },
        });
    },

    findExistingChats: (key) =>
        prisma.seekerChat.findMany({
            where: {
                state: { not: "LEFT" },
                ...("username" in key
                    ? { OR: [{ username: { equals: key.username, mode: "insensitive" } }, { inviteLink: { equals: `https://t.me/${key.username}`, mode: "insensitive" } }] }
                    : { inviteLink: { contains: key.inviteHash } }),
            },
            orderBy: { createdAt: "asc" },
        }),

    pendingChatActions: () =>
        prisma.seekerChat.findMany({ where: { state: { in: ["PENDING_JOIN", "PENDING_LEAVE"] } }, orderBy: { createdAt: "asc" } }),

    chatsInStates: (states) => prisma.seekerChat.findMany({ where: { state: { in: states } } }),

    async setChatState(chatId, state, patch = {}) {
        await prisma.seekerChat.update({ where: { id: chatId }, data: { state, ...patch } });
    },

    // Прибираємо персональні дані (текст і автор); сам рядок лишається для лічильників.
    async purgeOlderThan(date) {
        const r = await prisma.seekerHit.updateMany({
            where: { createdAt: { lt: date }, purgedAt: null },
            data: { text: null, authorTgId: null, authorName: null, authorUsername: null, purgedAt: new Date() },
        });
        return r.count;
    },

    async chatStats(chatId, since) {
        const agg = await prisma.seekerHit.aggregate({
            where: { chatId, createdAt: { gte: since } },
            _count: { _all: true },
            _max: { createdAt: true },
        });
        return { hits: agg._count._all, lastHitAt: agg._max.createdAt };
    },

    getChat: (chatId) => prisma.seekerChat.findUnique({ where: { id: chatId } }),

    contactedCount: (chatId, since) => prisma.seekerHit.count({ where: { chatId, createdAt: { gte: since }, status: "CONTACTED" } }),
};
