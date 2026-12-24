import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const root = mkdtempSync(join(tmpdir(), "playphoto-live-deploy-"));
const fakeBin = join(root, "bin");
const deployDirectory = join(root, "deploy");
const rollbackDirectory = join(deployDirectory, ".rollback");
mkdirSync(fakeBin, { recursive: true });
mkdirSync(rollbackDirectory, { recursive: true });

const oldImage = "registry.example/bot@sha256:" + "a".repeat(64);
const newImage = "registry.example/bot@sha256:" + "b".repeat(64);

const executable = (name, source) => {
    const path = join(fakeBin, name);
    writeFileSync(path, source, { mode: 0o755 });
};

executable(
    "aws",
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *"secretsmanager get-secret-value"* ]]; then
  printf '%s\\n' '{"dockerEnv":"BOT_TOKEN=dummy'"\${HR_ID_LINE:-}"'","googleServiceAccountJson":"{}","databaseUrl":"postgresql://app:pw@db:5432/bot?schema=public&sslmode=require",'"\${MIGRATION_FIELD:-}"'"businessApiUrl":"https://api.example","businessApiToken":"12345678901234567890123456789012","redisUrl":"redis://redis:6379"}'
elif [[ "$*" == *"ecr get-login-password"* ]]; then
  printf 'password'
else
  exit 1
fi
`
);

executable("sleep", "#!/usr/bin/env bash\nexit 0\n");
executable("flock", "#!/usr/bin/env bash\nexit 0\n");
executable(
    "docker",
    `#!/usr/bin/env bash
set -euo pipefail
args="$*"
printf '%s|%s\\n' "$args" "\${DATABASE_URL:-}" >>"\${DEPLOY_TEST_STATE}/docker.log"
case "$args" in
  # Пароль дочитать, как настоящий docker: иначе пишущий получает SIGPIPE и выкат «молча» падает через раз.
  *"login --username AWS"*) cat >/dev/null; exit 0 ;;
  *"logout "*) exit 0 ;;
  *"ps --quiet bot"*) echo bot-container ;;
  *"{{json .Config.Cmd}}"*) echo '["npm","run","start:live"]' ;;
  *".State.Health"*) echo healthy ;;
  *".RestartCount"*) echo 0 ;;
  *"up -d --remove-orphans"*)
    if [[ "\${FAIL_DEPLOY:-false}" == "true" && ! -e "\${DEPLOY_TEST_STATE}/failed-once" ]]; then
      touch "\${DEPLOY_TEST_STATE}/failed-once"
      exit 1
    fi
    ;;
esac
exit 0
`
);

const writeRuntime = () => {
    writeFileSync(
        join(deployDirectory, "rds-ca.pem"),
        readFileSync("deploy/aws/rds-ca-eu-north-1-rsa2048-g1.pem", "utf8")
    );
    writeFileSync(join(deployDirectory, ".env"), "ORIGINAL_ENV=true\n", { mode: 0o600 });
    writeFileSync(join(deployDirectory, "google-service-account.json"), "{}\n", { mode: 0o600 });
    writeFileSync(join(deployDirectory, "compose.aws.yaml"), "services: {}\n");
    writeFileSync(join(deployDirectory, "compose.aws.live.yaml"), "services: {}\n");
    writeFileSync(
        join(deployDirectory, "release.env"),
        `BOT_IMAGE=${newImage}\nBOT_RUNTIME_MODE=live\nAWS_SCHEDULE_SHADOW_READ_ENABLED=false\nAWS_SCHEDULE_CANONICAL_READ_ENABLED=false\nAWS_SCHEDULE_NOTIFICATIONS_ENABLED=false\nAWS_REPLACEMENTS_SHADOW_ENABLED=false\nAWS_REPLACEMENTS_CANONICAL_ENABLED=false\nAWS_REMINDERS_CANONICAL_READ_ENABLED=false\nAWS_PREFERENCES_CANONICAL_WRITE_ENABLED=false\n`
    );
    writeFileSync(join(rollbackDirectory, ".env"), "ROLLBACK_ENV=true\n", { mode: 0o600 });
    writeFileSync(join(rollbackDirectory, "google-service-account.json"), "{}\n", { mode: 0o600 });
    writeFileSync(join(rollbackDirectory, "compose.aws.yaml"), "services: {}\n");
    writeFileSync(join(rollbackDirectory, "compose.aws.live.yaml"), "services: {}\n");
    writeFileSync(join(rollbackDirectory, "runtime.env"), `BOT_IMAGE=${oldImage}\nBOT_RUNTIME_MODE=live\n`, {
        mode: 0o600
    });
    writeFileSync(
        join(rollbackDirectory, "installed-release.env"),
        `BOT_IMAGE=${oldImage}\nBOT_RUNTIME_MODE=standby\nGIT_SHA=previous\n`,
        { mode: 0o600 }
    );
};

const run = (failDeploy, { migrationUrl = "", removeCa = false, hrIntake = "false", hrIdLine = "" } = {}) => {
    writeRuntime();
    if (removeCa) rmSync(join(deployDirectory, "rds-ca.pem"));
    rmSync(join(root, "failed-once"), { force: true });
    rmSync(join(root, "docker.log"), { force: true });
    return spawnSync("bash", ["scripts/aws/deploy-production-bot.sh"], {
        cwd: process.cwd(),
        encoding: "utf8",
        env: {
            ...process.env,
            PATH: `${fakeBin}:${process.env.PATH}`,
            BOT_IMAGE: newImage,
            BOT_RUNTIME_MODE: "live",
            RUNTIME_SECRET_ID: "test/runtime",
            AWS_REGION: "eu-north-1",
            AWS_SCHEDULE_SHADOW_READ_ENABLED: "false",
            AWS_SCHEDULE_CANONICAL_READ_ENABLED: "false",
            AWS_SCHEDULE_NOTIFICATIONS_ENABLED: "false",
            AWS_REPLACEMENTS_SHADOW_ENABLED: "false",
            AWS_REPLACEMENTS_CANONICAL_ENABLED: "false",
            AWS_REMINDERS_CANONICAL_READ_ENABLED: "false",
            AWS_PREFERENCES_CANONICAL_WRITE_ENABLED: "false",
            AWS_PARCELS_CANONICAL_READ_ENABLED: "false",
            SUPPORT_THREADS_ENABLED: "false",
            ANNOUNCEMENTS_SYNC_ENABLED: "false",
            ANNOUNCEMENTS_COMMANDS_ENABLED: "false",
            AWS_HR_INTAKE_ENABLED: hrIntake,
            HR_ID_LINE: hrIdLine,
            DEPLOY_DIRECTORY: deployDirectory,
            DEPLOY_TEST_STATE: root,
            FAIL_DEPLOY: failDeploy ? "true" : "false",
            MIGRATION_FIELD: migrationUrl ? `"migrationDatabaseUrl":"${migrationUrl}",` : ""
        }
    });
};

try {
    const success = run(false);
    if (success.status !== 0) throw new Error(`Live deploy simulation failed: ${success.stderr}`);
    const deployedEnv = readFileSync(join(deployDirectory, ".env"), "utf8");
    if (!deployedEnv.includes("AWS_SCHEDULE_SHADOW_READ_ENABLED=false")) {
        throw new Error("Live deploy did not force the reviewed shadow flag");
    }
    if (!deployedEnv.includes("AWS_SCHEDULE_NOTIFICATIONS_ENABLED=false")) {
        throw new Error("Deployed env must carry the notifications flag");
    }
    if (!deployedEnv.includes("AWS_SCHEDULE_CANONICAL_READ_ENABLED=false")) {
        throw new Error("Live deploy did not force the reviewed canonical flag");
    }
    if (!deployedEnv.includes("AWS_REPLACEMENTS_SHADOW_ENABLED=false")) {
        throw new Error("Live deploy did not force the reviewed replacements shadow flag");
    }
    if (!deployedEnv.includes("AWS_REPLACEMENTS_CANONICAL_ENABLED=false")) {
        throw new Error("Live deploy did not force the reviewed replacements canonical flag");
    }
    if (!deployedEnv.includes("AWS_REMINDERS_CANONICAL_READ_ENABLED=false")) {
        throw new Error("Live deploy did not force the reviewed reminders canonical read flag");
    }
    if (!deployedEnv.includes("AWS_PREFERENCES_CANONICAL_WRITE_ENABLED=false")) {
        throw new Error("Live deploy did not force the reviewed preferences canonical write flag");
    }
    if (!deployedEnv.includes("SUPPORT_THREADS_ENABLED=false")) {
        throw new Error("Live deploy did not force the reviewed support threads flag");
    }
    if (!deployedEnv.includes("ANNOUNCEMENTS_SYNC_ENABLED=false")) {
        throw new Error("Live deploy did not force the reviewed announcements sync flag");
    }
    if (!deployedEnv.includes("ANNOUNCEMENTS_COMMANDS_ENABLED=false")) {
        throw new Error("Live deploy did not force the reviewed announcements commands flag");
    }
    if (!deployedEnv.includes("AWS_PARCELS_CANONICAL_READ_ENABLED=false")) {
        throw new Error("Live deploy did not force the reviewed parcels canonical read flag");
    }

    const strict = "sslmode=require&sslcert=/etc/playphoto/rds-ca.pem&sslaccept=strict";
    if (!deployedEnv.includes(`DATABASE_URL=postgresql://app:pw@db:5432/bot?schema=public&${strict}\n`)) {
        throw new Error("Deployed DATABASE_URL must verify the RDS certificate");
    }
    const dockerCalls = (log) => readFileSync(join(root, "docker.log"), "utf8").split("\n");
    const order = (calls) => [
        calls.findIndex((line) => line.includes("run --rm --no-deps -e DATABASE_URL bot npx prisma migrate deploy")),
        calls.findIndex((line) => line.includes("up -d --remove-orphans"))
    ];
    let calls = dockerCalls();
    let [migrate, up] = order(calls);
    if (migrate < 0 || up < 0 || migrate > up) throw new Error("Migrations must run before the bot is replaced");
    if (!calls[migrate].endsWith(`|postgresql://app:pw@db:5432/bot?schema=public&${strict}`)) {
        throw new Error("Without migrationDatabaseUrl migrations must use the runtime role");
    }

    const withMigrator = run(false, { migrationUrl: "postgresql://migrator:pw2@db:5432/bot?schema=public" });
    if (withMigrator.status !== 0) throw new Error(`Migrator deploy simulation failed: ${withMigrator.stderr}`);
    calls = dockerCalls();
    [migrate, up] = order(calls);
    if (migrate < 0 || !calls[migrate].endsWith(`|postgresql://migrator:pw2@db:5432/bot?schema=public&${strict}`)) {
        throw new Error("Migrations must run as the migration role when it is configured");
    }
    if (readFileSync(join(deployDirectory, ".env"), "utf8").includes("migrator")) {
        throw new Error("The migration role must never reach the bot .env");
    }

    // HR intake: the deploy succeeds either way, but says when people will not be counted.
    const hrWarning = "WARNING: HR chat intake is off";
    for (const [name, options, warns] of [
        ["flag off", { hrIntake: "false", hrIdLine: "\\nHR_BUSINESS_TELEGRAM_ID=900" }, true],
        ["id missing", { hrIntake: "true" }, true],
        ["id empty", { hrIntake: "true", hrIdLine: "\\nHR_BUSINESS_TELEGRAM_ID=" }, true],
        ["id is a nick", { hrIntake: "true", hrIdLine: "\\nHR_BUSINESS_TELEGRAM_ID=@somebody" }, true],
        ["flag and id set", { hrIntake: "true", hrIdLine: "\\nHR_BUSINESS_TELEGRAM_ID=900" }, false]
    ]) {
        const result = run(false, options);
        if (result.status !== 0) throw new Error(`HR intake, ${name}: deploy failed: ${result.stderr}`);
        if (result.stderr.includes(hrWarning) !== warns) throw new Error(`HR intake, ${name}: wrong warning: ${result.stderr}`);
        if (/900|somebody/u.test(result.stdout + result.stderr)) throw new Error(`HR intake, ${name}: the id was printed`);
        if (!readFileSync(join(deployDirectory, ".env"), "utf8").includes(`AWS_HR_INTAKE_ENABLED=${options.hrIntake}\n`)) {
            throw new Error(`HR intake, ${name}: the flag did not reach the bot`);
        }
    }

    const noCa = run(false, { removeCa: true });
    if (noCa.status === 0 || !noCa.stderr.includes("exactly one RDS root certificate")) {
        throw new Error("Deploy without the RDS certificate must be refused");
    }

    const failure = run(true);
    if (failure.status === 0) throw new Error("Forced deployment failure unexpectedly succeeded");
    const restoredRelease = readFileSync(join(deployDirectory, "release.env"), "utf8");
    const restoredEnv = readFileSync(join(deployDirectory, ".env"), "utf8");
    if (!restoredRelease.includes(`BOT_IMAGE=${oldImage}`) || !restoredEnv.includes("ROLLBACK_ENV=true")) {
        throw new Error("Forced deployment failure did not restore the immutable rollback runtime");
    }

    console.log("Production bot live deploy and local rollback simulations passed.");
} finally {
    rmSync(root, { recursive: true, force: true });
}
