/** Виды обновлений, которые бот просит у Telegram. Лишнего не просим: чего нет в списке, того бот не увидит. */
export function allowedUpdates({ supportThreads, hrIntake }: { supportThreads: boolean; hrIntake: boolean }) {
    return [
        "message", "callback_query", "my_chat_member", "chat_member", "chat_join_request",
        // Правки й реакції потрібні лише постійним темам підтримки: без
        // прапорця їх не просимо, щоб старий маршрут їх не бачив зовсім.
        ...(supportThreads ? (["edited_message", "message_reaction"] as const) : []),
        // Правки и удаления в чатах HR учёту не нужны.
        ...(hrIntake ? (["business_connection", "business_message"] as const) : []),
    ] as const;
}
