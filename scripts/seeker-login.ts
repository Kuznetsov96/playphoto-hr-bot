// Одноразовий вхід акаунта-читача «Talent Radar» (GramJS). Нічого не пише на диск.
import readline from 'node:readline/promises';
import { Writable } from 'node:stream';
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';

const USAGE = `Використання: npx tsx scripts/seeker-login.ts

Одноразовий вхід акаунта-читача. Скрипт запитає в терміналі:
  api_id, api_hash  (з my.telegram.org, під акаунтом-читачем),
  номер телефону, код із Telegram, пароль 2FA (якщо є).
Після входу друкує рядок сесії для SEEKER_TG_SESSION.
Нічого не пише на диск і не надсилає повідомлень.

  -h, --help   показати цю довідку`;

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
    try {
        await client.start({
            phoneNumber: async () => (await ask('Номер телефону (+380...): ')).trim(),
            phoneCode: async () => (await ask('Код із Telegram: ')).trim(),
            password: async () => askHidden('Пароль 2FA (не відображається): '),
            onError: async (err) => {
                console.error('Помилка входу:', err.message);
                return false;
            },
        });
        console.log('\n' + client.session.save());
        console.log('Вставте в /opt/playphoto-bot/.env як SEEKER_TG_SESSION; не пересилайте в чати');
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
