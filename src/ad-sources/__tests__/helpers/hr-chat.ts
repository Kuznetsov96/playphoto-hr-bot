/** Обновления подключённого аккаунта HR в той форме, в какой их видела живая проба 23.12.2026. */
export const HR_ID = 900;
export const PERSON_ID = 111;
export const CONNECTION_ID = "conn-hr";

/** Настройки, с которыми приём включён. Ставить до импорта config.ts. */
export const INTAKE_ENV = {
    AWS_HR_INTAKE_ENABLED: "true",
    HR_BUSINESS_TELEGRAM_ID: String(HR_ID),
    BUSINESS_DATA_SOURCE: "aws",
    AWS_BUSINESS_API_URL: "http://127.0.0.1:9",
    AWS_BUSINESS_API_TOKEN: "t".repeat(32),
};

const hr = { id: HR_ID, is_bot: false, first_name: "HR-імʼя", username: "hr_nick" };
const person = { id: PERSON_ID, is_bot: false, first_name: "Оля", last_name: "Коваль", username: "olia_k" };
const seconds = (at: string) => Date.parse(at) / 1000;

type Fields = Record<string, unknown>;
export const incoming = (messageId: number, at: string, content: Fields = {}, from: Fields = {}): any => {
    const sender = { ...person, ...from };
    return {
        business_connection_id: CONNECTION_ID, message_id: messageId, date: seconds(at),
        chat: { id: sender.id, type: "private", first_name: sender.first_name, username: sender.username },
        from: sender, ...content,
    };
};
export const outgoing = (messageId: number, at: string, content: Fields = {}): any => ({
    ...incoming(messageId, at), from: hr, ...content,
});
export const connection = (fields: Fields = {}): any => ({
    id: CONNECTION_ID, user: hr, user_chat_id: HR_ID, date: seconds("2026-12-23T09:00:00Z"),
    rights: {}, is_enabled: true, ...fields,
});

export const MARKERS = {
    platforms: [{ code: "p1", marker: "Борщагівка" }, { code: "p2", marker: "Позняки" }],
    variants: [{ code: "v1", marker: "вакансії фотографа" }],
};
export const FROM_AD = "Вітаю! Пишу щодо вакансії фотографа з групи «Борщагівка»";
