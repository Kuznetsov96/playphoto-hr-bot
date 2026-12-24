import { expect, it } from "vitest";
import { allowedUpdates } from "../allowed-updates.js";

const BASE = ["message", "callback_query", "my_chat_member", "chat_member", "chat_join_request"];

it("чаты HR запрашиваются только при включённом приёме, остальное как раньше", () => {
    expect(allowedUpdates({ supportThreads: false, hrIntake: false })).toEqual(BASE);
    expect(allowedUpdates({ supportThreads: true, hrIntake: false })).toEqual([...BASE, "edited_message", "message_reaction"]);
    expect(allowedUpdates({ supportThreads: false, hrIntake: true })).toEqual([...BASE, "business_connection", "business_message"]);
});
