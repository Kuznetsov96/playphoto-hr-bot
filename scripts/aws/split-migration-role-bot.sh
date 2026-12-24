#!/usr/bin/env bash
# Разделение ролей базы бота (аудит БД 23.12.2026): база и таблицы переходят к
# playphoto_bot_migrator, у playphoto_bot_app остаются CONNECT, чтение и запись строк.
# SQL — scripts/aws/split-migration-role-bot.sql, проверен scripts/aws/test-migration-role-split-bot.sh
# на копии всех миграций. Тот же порядок и устройство, что у вебаппа (split-migration-role.sh там).
#
# Запускать на ноутбуке владельца, в тихий час (не 00–03 по Киеву и не в часы работы точек):
# REASSIGN на несколько секунд берёт эксклюзивную блокировку каждой таблицы. Длинный запрос
# приложения откатит всё целиком (lock_timeout 5 с), тогда просто повторить.
#
# Порядок обязателен: сначала выкатывается релиз бота, в котором deploy-production-bot.sh
# понимает migrationDatabaseUrl (скрипт это проверяет и иначе отказывается). Без него следующая
# миграция пошла бы под playphoto_bot_app, у которого уже нет CREATE, и выкат откатился бы.
#
# Что делает:
#   1. проверяет, что на проде и в origin/main лежит нужный deploy-production-bot.sh;
#   2. через SSM-проброс порта (как restrict-webapp-database-connect.sh) входит master-ролью,
#      проверяя сертификат RDS (verify-full, корень из deploy/), и выполняет SQL одной транзакцией;
#      пароль мигратора уходит в Postgres SCRAM-хешем;
#   3. дописывает migrationDatabaseUrl в секрет playphoto/production/bot-runtime, остальные ключи
#      не меняются (сверяется до и после);
#   4. входит мигратором и проверяет его права.
# Повторный запуск безопасен: роль получает новый пароль, секрет — новую строку.
set -euo pipefail
export AWS_PAGER="" AWS_DEFAULT_REGION=eu-north-1
cd "$(dirname "$0")/../.."

INSTANCE=i-0285c36d4f870dc30
MASTER_SECRET='arn:aws:secretsmanager:eu-north-1:163285045711:secret:rds!db-8c6ab5cc-eeb3-4de0-847f-f77060c0a16f-XmFSix'
RUNTIME_SECRET=playphoto/production/bot-runtime
RDS_HOST=playphoto-staging.cl0k2a2ky2t5.eu-north-1.rds.amazonaws.com
LOCAL_PORT=15432
CA_FILE="$PWD/deploy/aws/rds-ca-eu-north-1-rsa2048-g1.pem"
SQL_FILE="$PWD/scripts/aws/split-migration-role-bot.sql"

# Пароль роли уходит в Postgres готовым SCRAM-SHA-256 хешем (вход по нему проверяет тест).
# shellcheck source=scripts/aws/scram-verifier.sh
source scripts/aws/scram-verifier.sh

for tool in aws docker jq openssl python3 git; do
  command -v "$tool" >/dev/null || { echo "Нужен $tool." >&2; exit 1; }
done
[[ "$(grep -c 'BEGIN CERTIFICATE' "$CA_FILE")" == 1 ]] || { echo "В $CA_FILE должен быть ровно один сертификат." >&2; exit 1; }

echo "1. Проверяю, что выкаты бота уже умеют migrationDatabaseUrl."
git fetch --quiet origin main
git show origin/main:scripts/aws/deploy-production-bot.sh | grep -q migrationDatabaseUrl \
  || { echo "В origin/main deploy-production-bot.sh ещё без migrationDatabaseUrl: сначала релиз бота." >&2; exit 1; }
command_id="$(aws ssm send-command --instance-ids "$INSTANCE" --document-name AWS-RunShellScript \
  --comment "split-migration-role-bot precheck (read-only)" \
  --parameters '{"commands":["grep -q migrationDatabaseUrl /opt/playphoto-bot/scripts/aws/deploy-production-bot.sh && test -s /opt/playphoto-bot/rds-ca.pem && echo RELEASE_READY || echo RELEASE_OLD"]}' \
  --query Command.CommandId --output text)"
aws ssm wait command-executed --command-id "$command_id" --instance-id "$INSTANCE" || true
precheck="$(aws ssm get-command-invocation --command-id "$command_id" --instance-id "$INSTANCE" --query StandardOutputContent --output text)"
[[ "$precheck" == *RELEASE_READY* ]] || { echo "На проде ещё старый deploy-production-bot.sh ($precheck): сначала релиз бота." >&2; exit 1; }
echo "   релиз на проде и main готовы."

# Внутри $HOME: macOS mktemp -d кладёт папку в /var/folders, а colima её в контейнер не пробрасывает
# (23.12 psql не видел /work/rds-ca.pem).
mkdir -p "$HOME/.cache/playphoto-split"
WORK="$(mktemp -d "$HOME/.cache/playphoto-split/split.XXXXXX")"
chmod 700 "$WORK"
LOG="$WORK/tunnel.log"
aws ssm start-session --target "$INSTANCE" \
  --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters "{\"host\":[\"$RDS_HOST\"],\"portNumber\":[\"5432\"],\"localPortNumber\":[\"$LOCAL_PORT\"]}" \
  >"$LOG" 2>&1 &
TUNNEL_PID=$!
cleanup() {
  # session-manager-plugin — дочерний процесс aws: без него порт остаётся занят до следующего запуска.
  pkill -P "$TUNNEL_PID" 2>/dev/null || true
  kill "$TUNNEL_PID" 2>/dev/null || true
  rm -rf "$WORK"
  unset PGPASSWORD MIGRATOR_PASSWORD VERIFIER RUNTIME_JSON NEW_RUNTIME_JSON MIGRATION_URL
}
trap cleanup EXIT

for _ in $(seq 1 30); do
  grep -q "Waiting for connections" "$LOG" && break
  kill -0 "$TUNNEL_PID" 2>/dev/null || { echo "Туннель не поднялся:"; cat "$LOG"; exit 1; }
  sleep 1
done
grep -q "Waiting for connections" "$LOG" || { echo "Туннель не поднялся за 30 с:"; cat "$LOG"; exit 1; }

cp "$CA_FILE" "$WORK/rds-ca.pem"
cp "$SQL_FILE" "$WORK/split.sql"
chmod 644 "$WORK/rds-ca.pem" "$WORK/split.sql"

# Имя RDS внутри контейнера указывает на туннель (--add-host … host-gateway), поэтому
# verify-full сверяет сертификат с настоящим endpoint.
psql_as() {
  local user="$1"; shift
  docker run --rm -i -e PGPASSWORD --add-host "$RDS_HOST:host-gateway" -v "$WORK:/work:ro" postgres:16-alpine psql \
    "host=$RDS_HOST port=$LOCAL_PORT dbname=playphoto_bot user=$user sslmode=verify-full sslrootcert=/work/rds-ca.pem require_auth=scram-sha-256 connect_timeout=15" \
    --no-psqlrc --set ON_ERROR_STOP=1 "$@"
}

SECRET_JSON="$(aws secretsmanager get-secret-value --secret-id "$MASTER_SECRET" --query SecretString --output text)"
MASTER_USER="$(jq -er .username <<<"$SECRET_JSON")"
PGPASSWORD="$(jq -er .password <<<"$SECRET_JSON")"
unset SECRET_JSON
export PGPASSWORD

echo "2. Разделяю роли (одна транзакция, проверки внутри неё)."
MIGRATOR_PASSWORD="$(openssl rand -hex 32)"
VERIFIER="$(scram_verifier "$MIGRATOR_PASSWORD")"
psql_as "$MASTER_USER" --quiet --single-transaction -v verifier="$VERIFIER" -f /work/split.sql
unset VERIFIER
psql_as "$MASTER_USER" --tuples-only --no-align --command "
  select '   владельцы: ' || string_agg(owner || '=' || n, ', ')
  from (select pg_get_userbyid(c.relowner) owner, count(*) n from pg_class c
        join pg_namespace s on s.oid = c.relnamespace
        where s.nspname = 'public' and c.relkind in ('r','S') group by 1 order by 1) t"

echo "3. Дописываю migrationDatabaseUrl в $RUNTIME_SECRET."
RUNTIME_JSON="$(aws secretsmanager get-secret-value --secret-id "$RUNTIME_SECRET" --query SecretString --output text)"
export MIGRATION_URL="postgresql://playphoto_bot_migrator:${MIGRATOR_PASSWORD}@${RDS_HOST}:5432/playphoto_bot?schema=public"
NEW_RUNTIME_JSON="$(jq -c '. + {migrationDatabaseUrl: env.MIGRATION_URL}' <<<"$RUNTIME_JSON")"
unset MIGRATION_URL
keys_before="$(jq -c 'del(.migrationDatabaseUrl) | keys' <<<"$RUNTIME_JSON")"
keys_after="$(jq -c 'del(.migrationDatabaseUrl) | keys' <<<"$NEW_RUNTIME_JSON")"
# Документы идут через stdin (printf — встроенная команда), а не аргументами jq: argv виден в ps.
same_values="$(printf '%s\n%s\n' "$RUNTIME_JSON" "$NEW_RUNTIME_JSON" | jq -s '(.[0] | del(.migrationDatabaseUrl)) == (.[1] | del(.migrationDatabaseUrl))')"
if [[ "$keys_before" != "$keys_after" || "$same_values" != true ]]; then
  echo "ОШИБКА: слияние секрета изменило бы другие ключи. Секрет не тронут." >&2
  echo "Роль уже разделена: повторите скрипт, он выдаст мигратору новый пароль." >&2
  exit 1
fi
( umask 077; printf '%s' "$NEW_RUNTIME_JSON" >"$WORK/runtime.json" )
unset RUNTIME_JSON NEW_RUNTIME_JSON
if ! aws secretsmanager put-secret-value --secret-id "$RUNTIME_SECRET" \
  --secret-string "file://$WORK/runtime.json" >/dev/null; then
  echo "ОШИБКА: секрет не записан. Роль разделена, но пароль мигратора не сохранён —" >&2
  echo "повторите скрипт до следующего выката (он выдаст новый пароль и запишет его)." >&2
  exit 1
fi
rm -f "$WORK/runtime.json"
stored="$(aws secretsmanager get-secret-value --secret-id "$RUNTIME_SECRET" --query SecretString --output text \
  | jq -r --arg keys "$keys_before" '[(.migrationDatabaseUrl | startswith("postgresql://playphoto_bot_migrator:")), ((del(.migrationDatabaseUrl) | keys | tojson) == $keys)] | map(tostring) | join(" ")')"
[[ "$stored" == "true true" ]] || { echo "ОШИБКА: секрет после записи не сходится ($stored)." >&2; exit 1; }
echo "   секрет записан, остальные ключи без изменений ($(jq -r 'length' <<<"$keys_before") шт.)."

echo "4. Вход мигратором."
PGPASSWORD="$MIGRATOR_PASSWORD"
unset MIGRATOR_PASSWORD
check="$(psql_as playphoto_bot_migrator --tuples-only --no-align --command "
  select current_user
    || ' create=' || has_schema_privilege('public', 'CREATE')
    || ' migrations=' || has_table_privilege('_prisma_migrations', 'INSERT')
    || ' app_create=' || has_schema_privilege('playphoto_bot_app', 'public', 'CREATE')
    || ' app_connect=' || has_database_privilege('playphoto_bot_app', 'playphoto_bot', 'CONNECT')
    || ' ssl=' || (select ssl from pg_stat_ssl where pid = pg_backend_pid())")"
echo "   $check"
[[ "$check" == "playphoto_bot_migrator create=true migrations=true app_create=false app_connect=true ssl=true" ]] \
  || { echo "ОШИБКА: права мигратора не те, что ожидались." >&2; exit 1; }

echo "Готово: базой и таблицами владеет playphoto_bot_migrator, бот работает без DDL."
echo "Следующий выкат бота применит миграции под мигратором (в журнале: \"Migrations run as the dedicated migration role.\")."
