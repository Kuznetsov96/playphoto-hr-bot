#!/usr/bin/env bash
# Проверка scripts/aws/split-migration-role-bot.sql на копии всех миграций бота (аудит БД 23.12.2026).
#
# Поднимает одноразовый postgres:16 и повторяет устройство RDS: master — CREATEROLE/CREATEDB,
# не суперпользователь; playphoto_bot_app владеет базой playphoto_bot и прогнал все миграции;
# CONNECT для PUBLIC закрыт. Затем выполняет SQL разделения (дважды) и проверяет, что:
#   - бот читает и пишет, но не может CREATE/ALTER/DROP/TRUNCATE и писать в журнал миграций;
#   - `prisma migrate deploy` под ботом без новых миграций проходит (его зовёт npm start:live);
#   - мигратор входит по паролю из SCRAM-хеша, применяет новую миграцию, бот сразу пишет в её
#     таблицу (права по умолчанию), а повторный migrate deploy под ботом снова проходит;
#   - pg_dump под ролью бота (ночная копия) проходит.
# Нужны Docker и prisma из node_modules основного checkout бота (или PRISMA_BIN).
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT="$PWD"
PRISMA_BIN="${PRISMA_BIN:-$ROOT/node_modules/.bin/prisma}"
if [[ ! -x "$PRISMA_BIN" ]]; then
  PRISMA_BIN="$(git -C "$ROOT" worktree list --porcelain | sed -n '1s/^worktree //p')/node_modules/.bin/prisma"
fi
[[ -x "$PRISMA_BIN" ]] || { echo "prisma не найден, задайте PRISMA_BIN" >&2; exit 1; }

# shellcheck source=scripts/aws/scram-verifier.sh
source scripts/aws/scram-verifier.sh

PORT="${TEST_PG_PORT:-55443}"
NAME="bot-role-split-test-$$"
WORK="$(mktemp -d)"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

docker run -d --name "$NAME" -e POSTGRES_PASSWORD=super -p "127.0.0.1:$PORT:5432" postgres:16-alpine >/dev/null
for _ in $(seq 1 40); do docker exec "$NAME" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
sleep 2

as_super() { docker exec -i "$NAME" psql -U postgres -v ON_ERROR_STOP=1 -q; }
# -h по сетевому адресу: в образе локальные подключения без пароля, а проверяется вход по паролю.
ip="$(docker exec "$NAME" hostname -i | awk '{print $1}')"
as_role() { local user="$1" pw="$2"; shift 2; docker exec -i -e PGPASSWORD="$pw" "$NAME" psql -h "$ip" -U "$user" -d playphoto_bot -v ON_ERROR_STOP=1 -q "$@"; }
must_fail() {
  local label="$1"; shift
  if "$@" >/dev/null 2>&1; then echo "FAIL: $label — прошло, а должно было отказать" >&2; exit 1; fi
  echo "ok   $label — отказ"
}
bot_url() { printf 'postgresql://%s:%s@127.0.0.1:%s/playphoto_bot?schema=public' "$1" "$2" "$PORT"; }

MASTER_PW=master APP_PW=app
as_super <<SQL
CREATE ROLE rdsmaster LOGIN CREATEROLE CREATEDB PASSWORD '$MASTER_PW';
SET ROLE rdsmaster;
CREATE ROLE playphoto_bot_app LOGIN PASSWORD '$APP_PW';
RESET ROLE;
CREATE DATABASE playphoto_bot OWNER playphoto_bot_app;
REVOKE CONNECT ON DATABASE playphoto_bot FROM PUBLIC;
-- На RDS master (rds_superuser) входит в базу бота и без этого права; локально оно нужно явно.
GRANT CONNECT ON DATABASE playphoto_bot TO rdsmaster;
SQL

echo "Миграции под playphoto_bot_app (как на проде до разделения)."
DATABASE_URL="$(bot_url playphoto_bot_app "$APP_PW")" \
  "$PRISMA_BIN" migrate deploy --schema prisma/schema.prisma >"$WORK/migrate1.log" 2>&1 \
  || { tail -20 "$WORK/migrate1.log" >&2; exit 1; }
migrations=(prisma/migrations/[0-9]*/)
echo "ok   ${#migrations[@]} миграций применены"

MIGRATOR_PW="$(openssl rand -hex 32)"
VERIFIER="$(scram_verifier "$MIGRATOR_PW")"
docker cp scripts/aws/split-migration-role-bot.sql "$NAME:/tmp/split.sql" >/dev/null
for pass in 1 2; do
  as_role rdsmaster "$MASTER_PW" --single-transaction -v verifier="$VERIFIER" -f /tmp/split.sql
  echo "ok   SQL разделения, проход $pass (с проверками внутри транзакции)"
done
must_fail "SQL в чужой базе" docker exec -i -e PGPASSWORD="$MASTER_PW" "$NAME" \
  psql -h "$ip" -U rdsmaster -d postgres -v ON_ERROR_STOP=1 -q --single-transaction -v verifier="$VERIFIER" -f /tmp/split.sql

echo "Бот: DML есть, DDL нет."
as_role playphoto_bot_app "$APP_PW" -c 'select count(*) from "User"' >/dev/null && echo "ok   SELECT"
as_role playphoto_bot_app "$APP_PW" -c 'begin; update "User" set id = id where false; delete from "User" where false; rollback' >/dev/null && echo "ok   UPDATE/DELETE"
must_fail "CREATE TABLE" as_role playphoto_bot_app "$APP_PW" -c "create table zz_app (x int)"
must_fail "ALTER TABLE" as_role playphoto_bot_app "$APP_PW" -c 'alter table "User" add column zz int'
must_fail "DROP TABLE" as_role playphoto_bot_app "$APP_PW" -c 'drop table "User" cascade'
must_fail "TRUNCATE" as_role playphoto_bot_app "$APP_PW" -c 'truncate "User" cascade'
must_fail "CREATE SCHEMA" as_role playphoto_bot_app "$APP_PW" -c "create schema zz"
must_fail "INSERT _prisma_migrations" as_role playphoto_bot_app "$APP_PW" -c "insert into _prisma_migrations (id, checksum, migration_name, started_at) values ('x', 'x', 'x', now())"
must_fail "чужой пароль мигратора" as_role playphoto_bot_migrator "$(openssl rand -hex 32)" -c "select 1"
DATABASE_URL="$(bot_url playphoto_bot_app "$APP_PW")" \
  "$PRISMA_BIN" migrate deploy --schema prisma/schema.prisma >"$WORK/migrate-noop.log" 2>&1 \
  || { tail -20 "$WORK/migrate-noop.log" >&2; echo "FAIL: migrate deploy под ботом без новых миграций" >&2; exit 1; }
echo "ok   migrate deploy под ботом без новых миграций (старт контейнера)"

echo "Мигратор: новая миграция и права по умолчанию."
cp -R prisma "$WORK/prisma"
mkdir -p "$WORK/prisma/migrations/29991231000000_role_split_probe"
printf 'CREATE TABLE "zz_role_split_probe" ("id" SERIAL PRIMARY KEY, "note" TEXT NOT NULL);\n' \
  >"$WORK/prisma/migrations/29991231000000_role_split_probe/migration.sql"
must_fail "новая миграция под ботом" env DATABASE_URL="$(bot_url playphoto_bot_app "$APP_PW")" \
  "$PRISMA_BIN" migrate deploy --schema "$WORK/prisma/schema.prisma"
DATABASE_URL="$(bot_url playphoto_bot_migrator "$MIGRATOR_PW")" \
  "$PRISMA_BIN" migrate deploy --schema "$WORK/prisma/schema.prisma" >"$WORK/migrate2.log" 2>&1 \
  || { tail -20 "$WORK/migrate2.log" >&2; exit 1; }
echo "ok   migrate deploy под playphoto_bot_migrator"
as_role playphoto_bot_app "$APP_PW" -c "insert into zz_role_split_probe (note) values ('x'); delete from zz_role_split_probe" >/dev/null \
  && echo "ok   бот пишет в таблицу новой миграции (включая последовательность)"
DATABASE_URL="$(bot_url playphoto_bot_app "$APP_PW")" \
  "$PRISMA_BIN" migrate deploy --schema "$WORK/prisma/schema.prisma" >"$WORK/migrate3.log" 2>&1 \
  || { tail -20 "$WORK/migrate3.log" >&2; exit 1; }
echo "ok   migrate deploy под ботом после мигратора"

echo "Ночная копия под ролью бота."
docker exec -e PGPASSWORD="$APP_PW" "$NAME" pg_dump -h "$ip" -U playphoto_bot_app --format=custom --no-owner --no-acl playphoto_bot >/dev/null \
  && echo "ok   pg_dump"

echo "Разделение ролей бота работает: бот без DDL, миграции под отдельной ролью."
