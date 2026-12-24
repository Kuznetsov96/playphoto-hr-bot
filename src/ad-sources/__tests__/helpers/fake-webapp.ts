import type { AdCard, AdDecision, AdTouchPayload, AdTouchResult } from "../../contract.js";
import { AwsBusinessApiError } from "../../../services/aws-business-client.js";

export const ENQUIRY = "0b6f0c1e-1111-4222-8333-444455556666";
export const makeCard = (over: Partial<AdCard> = {}): AdCard => ({
    publicId: ENQUIRY, name: "Оля", username: "olya", platformName: "Борщагівка", variantLetter: "A", date: "2026-12-23",
    channel: "HR", decision: null, platformChoices: [], ...over,
});
export const CHOICES = [{ code: "p1", name: "Борщагівка" }, { code: "p2", name: "Позняки" }, { code: "p3", name: "OLX" }];
export const refusal = (status: number, code?: string) => new AwsBusinessApiError(status, code, "refused");

/** Ведёт себя как AdEnquiriesService: повтор касания отвечает нынешним состоянием и ничего не меняет. */
export function fakeWebapp(card: AdCard = makeCard()) {
    const state = { card: card as AdCard | null, failure: null as Error | null, delay: async () => {} };
    const answer = async () => { await state.delay(); if (state.failure) throw state.failure; };
    return {
        state,
        result: (): AdTouchResult => ({ enquiry: structuredClone(state.card), created: true, skipped: null }),
        reads: [] as AdTouchPayload[],
        async pushAdTouch(touch: AdTouchPayload) {
            this.reads.push(touch);
            await answer();
            return this.result();
        },
        async setAdDecision(_id: string, decision: AdDecision) {
            await answer();
            const erased = decision === "NOT_CANDIDATE" ? { name: null, username: null, platformChoices: [] } : {};
            state.card = { ...state.card!, ...erased, decision };
            return structuredClone(state.card);
        },
        async setAdPlatform(_id: string, code: string) {
            await answer();
            state.card = { ...state.card!, platformName: CHOICES.find((item) => item.code === code)!.name, platformChoices: [] };
            return structuredClone(state.card);
        },
    };
}
