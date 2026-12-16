import { maskPhones } from "../../core/phone-mask.js";

const IBAN = /UA\d{27}(?!\d)/gu;
/** 13–19 цифр, між якими дозволені одиночні пробіли чи дефіси; без цифр з обох боків. */
const CARD = /(?<![\d])\d(?:[ -]?\d){12,18}(?!\d)/gu;
/** «пін», «pin», «код» і за ними (через кілька слів) 4–8 цифр — лишаємо слова, ховаємо цифри. */
const PIN = /((?<![\p{L}\d])(?:пін|pin|код)[^\d\n]{0,20}?)\d{4,8}(?!\d)/giu;

/**
 * Прибирає з тексту те, чого не можна зберігати й віддавати моделі:
 * IBAN, номер картки, ПІН/код, телефон. Викликати до шифрування й запису.
 */
export function redactForAi(text: string): string {
    const redacted = text
        .replace(IBAN, "[iban]")
        .replace(CARD, "[картка]")
        .replace(PIN, "$1[пін]");
    return maskPhones(redacted, () => "[телефон]");
}
