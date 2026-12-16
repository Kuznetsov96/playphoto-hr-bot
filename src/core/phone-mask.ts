/**
 * Кандидат у телефони: 10–13 цифр з одиночними пробілами, дефісами чи дужками між ними,
 * необов’язковий «+» спереду. Двокрапка, крапка й тире не входять — час «15:00–16:00» і дата
 * «19.03.2030» не склеюються в один номер.
 */
const PHONE_CANDIDATE = /(?<![\d+])\+?\(?\d(?:[ ()-]{0,2}\d){9,12}(?!\d)/gu;

/**
 * Телефон → «…1301», як maskPhone вебаппа. Номером вважаємо запис із «+» або такий, що
 * починається з 0 чи 380. Голі 10–13 цифр (Telegram id, мітка часу в мс) лишаються — вони
 * потрібні для діагностики; список сум через пробіл («1600 1200 3000») — теж.
 */
export function maskPhones(value: string, mask: (digits: string) => string = (digits) => `…${digits.slice(-4)}`): string {
    return value.replace(PHONE_CANDIDATE, (match) => {
        const digits = match.replace(/\D/gu, "");
        const phoneLike = match.startsWith("+") || /^\(?(0|380)/u.test(match);
        return phoneLike ? mask(digits) : match;
    });
}
