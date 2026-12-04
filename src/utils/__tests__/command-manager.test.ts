import { describe, expect, it, vi } from "vitest";

vi.mock("../../core/logger.js", () => ({
    default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { updateUserCommands } = await import("../command-manager.js");

function makeCtx() {
    const setMyCommands = vi.fn().mockResolvedValue(undefined);
    return {
        ctx: { from: { id: 42 }, api: { setMyCommands } } as any,
        setMyCommands,
    };
}

async function commandsFor(role: string, adminRole?: string) {
    const { ctx, setMyCommands } = makeCtx();
    await updateUserCommands(ctx, role, adminRole as any);
    return setMyCommands.mock.calls[0]?.[0] as Array<{ command: string; description: string }>;
}

describe("updateUserCommands", () => {
    /**
     * Роль ментора вилучена з бота разом із меню й сервісом, а обробника
     * команди /mentor не існувало вже давно: у списку висів пункт, тап по
     * якому не робив нічого взагалі.
     */
    it("не пропонує /mentor жодній ролі", async () => {
        for (const [role, adminRole] of [
            ["ADMIN", "SUPER_ADMIN"],
            ["ADMIN", "CO_FOUNDER"],
            ["ADMIN", "HR_LEAD"],
            ["ADMIN", "MENTOR_LEAD"],
            ["STAFF", undefined],
            ["CANDIDATE", undefined],
            ["OTHER", undefined],
        ] as const) {
            const commands = await commandsFor(role, adminRole);
            expect(commands.map((c) => c.command)).not.toContain("mentor");
        }
    });

    it("пропонує лише команди, для яких є обробники", async () => {
        // Обробники: /start, /support (див. handlers/commands.ts і support.ts).
        const handled = new Set(["start", "support"]);

        for (const [role, adminRole] of [
            ["ADMIN", "SUPER_ADMIN"],
            ["ADMIN", "MENTOR_LEAD"],
            ["STAFF", undefined],
            ["CANDIDATE", undefined],
        ] as const) {
            const commands = await commandsFor(role, adminRole);
            for (const { command } of commands) {
                expect(handled).toContain(command);
            }
        }
    });

    it("кожна роль отримує щонайменше /start", async () => {
        for (const [role, adminRole] of [
            ["ADMIN", "SUPER_ADMIN"],
            ["ADMIN", "MENTOR_LEAD"],
            ["STAFF", undefined],
            ["CANDIDATE", undefined],
            ["OTHER", undefined],
        ] as const) {
            const commands = await commandsFor(role, adminRole);
            expect(commands.map((c) => c.command)).toContain("start");
        }
    });

    it("ставить команди саме для чату користувача", async () => {
        const { ctx, setMyCommands } = makeCtx();
        await updateUserCommands(ctx, "CANDIDATE");

        expect(setMyCommands.mock.calls[0]?.[1]).toEqual({
            scope: { type: "chat", chat_id: 42 },
        });
    });
});

const getUserAdminRole = vi.fn();
vi.mock("../../middleware/role-check.js", () => ({ getUserAdminRole: (...a: unknown[]) => getUserAdminRole(...a) }));

/**
 * 04.12.2026: нанята фотографиня бачила в меню лише «⏳ Статус анкети» —
 * список ставив тільки /start, а вона його після найму не тиснула.
 */
describe("applyStaffCommands", () => {
    async function setup() {
        const { applyStaffCommands, setCommandsApi } = await import("../command-manager.js");
        const api = {
            setMyCommands: vi.fn().mockResolvedValue(true),
            deleteMyCommands: vi.fn().mockResolvedValue(true),
        };
        setCommandsApi(api as any);
        getUserAdminRole.mockReset().mockResolvedValue(null);
        return { applyStaffCommands, api };
    }

    it("ставить нанятій кабінет фотографа в її чаті", async () => {
        const { applyStaffCommands, api } = await setup();
        await applyStaffCommands(486213975n, true);

        const [commands, options] = api.setMyCommands.mock.calls[0]!;
        expect(commands.map((c: { command: string }) => c.command)).toEqual(["start", "support"]);
        expect(commands[0].description).toBe("📸 Мій кабінет");
        expect(options).toEqual({ scope: { type: "chat", chat_id: 486213975 } });
    });

    it("звільненій прибирає набір чату — діє загальне меню", async () => {
        const { applyStaffCommands, api } = await setup();
        await applyStaffCommands(486213975n, false);

        expect(api.deleteMyCommands).toHaveBeenCalledWith({ scope: { type: "chat", chat_id: 486213975 } });
        expect(api.setMyCommands).not.toHaveBeenCalled();
    });

    it("не підміняє адмінові Admin Panel кабінетом фотографа", async () => {
        const { applyStaffCommands, api } = await setup();
        getUserAdminRole.mockResolvedValue("SUPER_ADMIN");
        await applyStaffCommands(1n, true);
        await applyStaffCommands(1n, false);

        expect(api.setMyCommands).not.toHaveBeenCalled();
        expect(api.deleteMyCommands).not.toHaveBeenCalled();
    });

    it("не кидає, коли Telegram відмовив (людина заблокувала бота)", async () => {
        const { applyStaffCommands, api } = await setup();
        api.setMyCommands.mockRejectedValue(new Error("403: bot was blocked by the user"));

        await expect(applyStaffCommands(486213975n, true)).resolves.toBeUndefined();
    });
});
