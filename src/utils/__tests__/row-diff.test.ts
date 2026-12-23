import { describe, expect, it } from "vitest";
import { rowDiffers, sameRowSet } from "../row-diff.js";

describe("rowDiffers", () => {
    it("однакові значення, дати за часом, null дорівнює відсутньому значенню", () => {
        expect(rowDiffers(
            { a: "x", at: new Date("2026-12-23T10:00:00Z"), n: null },
            { a: "x", at: new Date("2026-12-23T10:00:00.000Z"), n: null },
        )).toBe(false);
    });

    it("undefined у next — «не чіпати», не зміна", () => {
        expect(rowDiffers({ a: "x" }, { a: "x", b: undefined })).toBe(false);
    });

    it("поле, якого не вибрали, вважається зміненим — краще зайвий запис, ніж пропущений", () => {
        expect(rowDiffers({ a: "x" }, { a: "x", b: null })).toBe(true);
    });

    it("бачить зміну значення, дати і null ↔ значення", () => {
        expect(rowDiffers({ a: "x" }, { a: "y" })).toBe(true);
        expect(rowDiffers({ at: new Date(1) }, { at: new Date(2) })).toBe(true);
        expect(rowDiffers({ at: null }, { at: new Date(2) })).toBe(true);
        expect(rowDiffers({ phone: "+380" }, { phone: null })).toBe(true);
        expect(rowDiffers({ active: true }, { active: false })).toBe(true);
    });
});

describe("sameRowSet", () => {
    const key = (row: { d: number; o: string }) => `${row.d}|${row.o}`;
    it("порядок не важливий, склад — важливий", () => {
        expect(sameRowSet([{ d: 1, o: "10" }, { d: 2, o: "10" }], [{ d: 2, o: "10" }, { d: 1, o: "10" }], key)).toBe(true);
        expect(sameRowSet([{ d: 1, o: "10" }], [{ d: 1, o: "11" }], key)).toBe(false);
        expect(sameRowSet([{ d: 1, o: "10" }], [], key)).toBe(false);
    });
});
