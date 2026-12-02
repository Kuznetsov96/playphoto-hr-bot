// Одноразовий вхід акаунта-читача «Talent Radar» (GramJS). Нічого не пише на диск.
import readline from 'node:readline/promises';
import { Writable } from 'node:stream';
import { TelegramClient } from 'telegram';
import { LogLevel } from 'telegram/extensions/Logger.js';
import { StringSession } from 'telegram/sessions/index.js';

const USAGE = `Використання: npx tsx scripts/seeker-login.ts

Одноразовий вхід акаунта-читача. Скрипт запитає в терміналі:
  api_id, api_hash  (з my.telegram.org, під акаунтом-читачем),
  номер телефону, код із Telegram, пароль 2FA (якщо є).
Після входу друкує рядок сесії для SEEKER_TG_SESSION.
Нічого не пише на диск і не надсилає повідомлень.

  -h, --help   показати цю довідку`;

/** Помилки, після яких повтор лише знову шле SendCode (і наближає бан): вхід зупиняється. */
const STOP_CODES = new Set(['API_ID_INVALID', 'PHONE_NUMBER_INVALID', 'PHONE_NUMBER_BANNED', 'PHONE_NUMBER_FLOOD']);

function shouldStop(err: Error): boolean {
    const e = err as Error & { errorMessage?: unknown; seconds?: unknown };
    const code = typeof e.errorMessage === 'string' ? e.errorMessage : '';
    if (STOP_CODES.has(code) || code.startsWith('FLOOD_WAIT') || code.startsWith('FLOOD')) return true;
    if (typeof e.seconds === 'number') return true; // FloodWaitError GramJS
    return [...STOP_CODES].some((c) => err.message.includes(c)) || /FLOOD_WAIT|A wait of \d+ seconds/.test(err.message);
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    if (args.includes('--help') || args.includes('-h')) {
        console.log(USAGE);
        return;
    }

    let muted = false;
    const out = new Writable({
        write(chunk, _enc, cb) {
            if (!muted) process.stdout.write(chunk);
            cb();
        },
    });
    const rl = readline.createInterface({ input: process.stdin, output: out, terminal: true });
    const ask = (q: string) => rl.question(q);
    const askHidden = async (q: string) => {
        process.stdout.write(q);
        muted = true;
        try {
            return await rl.question('');
        } finally {
            muted = false;
            process.stdout.write('\n');
        }
    };

    const apiId = Number((await ask('api_id: ')).trim());
    const apiHash = (await ask('api_hash: ')).trim();
    if (!Number.isInteger(apiId) || apiId <= 0 || !apiHash) {
        rl.close();
        throw new Error('api_id має бути числом, api_hash — непорожнім');
    }

    const client = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 3 });
    client.setLogLevel(LogLevel.ERROR);
    try {
        await client.start({
            phoneNumber: async () => (await ask('Номер телефону (+380...): ')).trim(),
            phoneCode: async () => (await ask('Код із Telegram: ')).trim(),
            password: async () => askHidden('Пароль 2FA (не відображається): '),
            onError: async (err) => {
                console.error('Помилка входу:', err.message);
                if (shouldStop(err)) {
                    console.error('Вхід зупинено: повтор зараз не допоможе. Перевірте api_id/номер або зачекайте й запустіть знову.');
                    return true;
                }
                return false;
            },
        });
        console.log('\n' + client.session.save());
        console.log(
            'Додайте в секрет репозиторію бота на GitHub DOCKER_ENV рядок SEEKER_TG_SESSION=<рядок вище>, ' +
                'а також SEEKER_TG_API_ID, SEEKER_TG_API_HASH і SEEKER_CHAT_ID. ' +
                'Викат переносить DOCKER_ENV у AWS Secrets Manager і на сервер; правити Secrets Manager чи /opt/playphoto-bot/.env руками марно — наступний викат перезапише. Сесію не пересилайте в чати.',
        );
    } finally {
        rl.close();
        await client.disconnect();
        await client.destroy();
    }
}

main().then(
    () => process.exit(0),
    (e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    },
);
