import logger from "../core/logger.js";
import { matchesSeekerKeywords } from "./keywords.js";
import type { OurCity, Verdict } from "./classifier.js";
import type { resolveAuthor } from "./author.js";
import type { SeekerHitView, SeekerRepository } from "./repository.js";
import type { PipelineStats } from "./stats.js";

export interface IncomingChatMessage {
    tgChatId: bigint;
    messageId: number;
    authorTgId: bigint | null;
    authorIsBot: boolean;
    authorName: string;
    authorUsername: string | null;
    text: string;
    chatTitle: string;
    /** Коли повідомлення надіслано (Telegram date, мс); з подій GramJS і з історії. */
    dateMs?: number;
}

export interface PipelineDeps {
    repo: SeekerRepository;
    classify: (text: string, cities: OurCity[]) => Promise<Verdict>;
    resolveAuthor: typeof resolveAuthor;
    ourCities: () => Promise<OurCity[]>;
    notifier: { send(hit: SeekerHitView): Promise<number>; appendRepeat(hit: SeekerHitView): Promise<void> };
    now: () => Date;
    /** Лічильники для погодинного seeker.stats (необов'язково). */
    stats?: PipelineStats;
}

export type PipelineResult = "ignored" | "filtered" | "duplicate" | "repeat" | "notified";

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const REPEAT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

type KnownChat = NonNullable<Awaited<ReturnType<SeekerRepository["chatByTgId"]>>>;

/** Чат відомий, увімкнений, ми в ньому, і місто чату активне. */
async function listening(chatTgId: bigint, repo: SeekerRepository): Promise<KnownChat | null> {
    const chat = await repo.chatByTgId(chatTgId);
    if (!chat || !chat.active || chat.state !== "JOINED") return null;
    return (await repo.isCityActive(chat.city)) ? chat : null;
}

export async function handleIncoming(m: IncomingChatMessage, d: PipelineDeps): Promise<PipelineResult> {
    const chat = await listening(m.tgChatId, d.repo);
    if (!chat) return "ignored";
    if (m.authorTgId === null || m.authorIsBot) return "ignored";

    const author = await d.resolveAuthor(m.authorTgId);
    if (author.status === "skip") return "ignored";
    if (!matchesSeekerKeywords(m.text)) return "filtered";
    d.stats?.keywordPassed(m.tgChatId);

    const verdict = await d.classify(m.text, await d.ourCities());
    d.stats?.verdict(m.tgChatId, verdict.kind);
    if (verdict.kind === "not_seeker" || verdict.kind === "other_city") return "filtered";

    // Класифікація тривала — налаштування могли змінитися.
    if (!(await listening(m.tgChatId, d.repo))) return "ignored";

    const earlier = await d.repo.recentHitByAuthor(m.authorTgId, new Date(d.now().getTime() - REPEAT_WINDOW_MS));
    // recentHitByAuthor повертає лише знахідки з карткою: рядок без картки повтором не рахується.
    if (earlier) {
        // Те саме повідомлення доставлено вдруге — нічого не пишемо й не сповіщаємо.
        if (earlier.chatId === chat.id && earlier.tgMessageId === m.messageId) return "duplicate";
        const known = earlier.chatTitle === m.chatTitle || earlier.repeatChatTitles.includes(m.chatTitle);
        if (!known) {
            await d.repo.addRepeat(earlier.id, m.chatTitle);
            await d.notifier.appendRepeat({ ...earlier, repeatChatTitles: [...earlier.repeatChatTitles, m.chatTitle] });
        }
        return "repeat";
    }

    const hit = await d.repo.insertHit({
        chatId: chat.id,
        tgMessageId: m.messageId,
        authorTgId: m.authorTgId,
        authorName: m.authorName,
        authorUsername: m.authorUsername,
        text: m.text,
        city: (verdict.kind === "seeker" ? verdict.cityKey : null) ?? chat.city,
        verdict: verdict.kind === "seeker" ? "SEEKER" : "UNCHECKED",
        authorStatus: author.status,
        formerStaffNote: author.status === "FORMER_STAFF" ? author.note : null,
        postedAt: m.dateMs === undefined ? null : new Date(m.dateMs),
    });
    if (!hit) return "duplicate";

    let groupMessageId: number;
    try {
        groupMessageId = await d.notifier.send(hit);
    } catch (err) {
        // Картку не надіслано — прибираємо рядок, щоб повторна доставка чи наступний допис надіслали її знову.
        await d.repo.deleteHit(hit.id).catch((delErr) =>
            logger.error({ event: "seeker.hit.delete_failed", hitId: hit.id, error: errText(delErr) }, "seeker hit delete after failed send failed; row without card is ignored by repeat check and purged in 90 days"),
        );
        logger.error({ event: "seeker.hit.send_failed", hitId: hit.id, error: errText(err) }, "seeker hit card not sent, hit removed");
        throw err;
    }
    await d.repo.setGroupMessageId(hit.id, groupMessageId);
    d.stats?.notified(m.tgChatId);
    return "notified";
}
