export type ParsedChatLink =
    | { kind: "public"; username: string }
    | { kind: "invite"; hash: string }
    | { kind: "invalid"; reasonUk: string };

const NOT_A_LINK = "не схоже на посилання на чат";
const USERNAME = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;

/** Розбирає посилання на чат: t.me/<нік>, @нік, t.me/+хеш, t.me/joinchat/хеш. */
export function parseChatLink(input: string): ParsedChatLink {
    const raw = input.trim();
    let path: string;
    if (raw.startsWith("@")) {
        path = raw.slice(1);
    } else {
        const m = /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(.+)$/i.exec(raw);
        if (!m) return { kind: "invalid", reasonUk: NOT_A_LINK };
        path = m[1]!;
    }
    path = path.split(/[?#]/)[0]!;
    const parts = path.split("/").filter(Boolean);
    const first = parts[0];
    if (!first) return { kind: "invalid", reasonUk: NOT_A_LINK };

    if (first.startsWith("+")) {
        const hash = first.slice(1);
        return hash ? { kind: "invite", hash } : { kind: "invalid", reasonUk: NOT_A_LINK };
    }
    if (first.toLowerCase() === "joinchat") {
        const hash = parts[1];
        return hash ? { kind: "invite", hash } : { kind: "invalid", reasonUk: NOT_A_LINK };
    }
    if (!USERNAME.test(first)) return { kind: "invalid", reasonUk: NOT_A_LINK };
    if (first.toLowerCase().endsWith("bot")) return { kind: "invalid", reasonUk: "це бот, а не чат" };
    return { kind: "public", username: first };
}

/** Посилання на повідомлення: публічний чат — за ніком, приватний — t.me/c/<id без -100>. */
export function messageUrl(chatUsername: string | null, tgChatId: bigint, messageId: number): string {
    if (chatUsername) return `https://t.me/${chatUsername}/${messageId}`;
    const internal = tgChatId.toString().replace(/^-100/, "");
    return `https://t.me/c/${internal}/${messageId}`;
}

export function profileUrl(username: string | null): string | null {
    return username ? `https://t.me/${username}` : null;
}
