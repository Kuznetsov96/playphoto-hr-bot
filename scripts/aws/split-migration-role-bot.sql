-- Разделение ролей базы бота (аудит БД 23.12.2026, OWASP A01 — наименьшие права).
--
-- До: playphoto_bot_app владел и базой playphoto_bot, и всеми таблицами (миграции шли под ним
-- при каждом старте контейнера), то есть мог DROP/TRUNCATE/ALTER что угодно. После: базой и
-- объектами владеет playphoto_bot_migrator (только для `prisma migrate deploy` в выкате),
-- у playphoto_bot_app — CONNECT и SELECT/INSERT/UPDATE/DELETE, журнал миграций только на чтение.
--
-- Выполняется под master-ролью RDS в базе playphoto_bot одной транзакцией:
--   psql --single-transaction -v verifier='SCRAM-SHA-256$…' -f split-migration-role-bot.sql
-- Повторный запуск безопасен. Его же гоняет scripts/aws/test-migration-role-split-bot.sh.

\set ON_ERROR_STOP on

DO $$
BEGIN
  IF current_database() <> 'playphoto_bot' THEN
    RAISE EXCEPTION 'run in database playphoto_bot, not %', current_database();
  END IF;
END
$$;

-- REASSIGN берёт ACCESS EXCLUSIVE на каждую таблицу: за длинным запросом не ждать, а откатиться.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

SELECT format('CREATE ROLE playphoto_bot_migrator LOGIN PASSWORD %L', :'verifier')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'playphoto_bot_migrator') \gexec

-- SUPERUSER/REPLICATION master не может ни выдать, ни снять; проверка ниже требует, чтобы их не было.
ALTER ROLE playphoto_bot_migrator WITH LOGIN NOCREATEDB NOCREATEROLE PASSWORD :'verifier';
ALTER ROLE playphoto_bot_migrator SET statement_timeout = '15min';
ALTER ROLE playphoto_bot_migrator SET idle_in_transaction_session_timeout = '5min';

-- REASSIGN OWNED требует прав обеих ролей: master временно входит в обе. На RDS master
-- (rds_superuser) может не иметь ADMIN на старую роль — тогда GRANT отказывает, а REASSIGN
-- проходит по правам rds_superuser. Не прошёл и он — откатывается вся транзакция.
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['playphoto_bot_app', 'playphoto_bot_migrator'] LOOP
    BEGIN
      EXECUTE format('GRANT %I TO %I', role_name, current_user);
    EXCEPTION WHEN insufficient_privilege OR invalid_grant_operation THEN
      RAISE NOTICE 'master не может войти в %, полагаемся на rds_superuser', role_name;
    END;
  END LOOP;
END
$$;

-- Вместе с таблицами переходит и сама база: схема public принадлежит pg_database_owner,
-- поэтому CREATE в ней получает мигратор, а у бота он пропадает.
REASSIGN OWNED BY playphoto_bot_app TO playphoto_bot_migrator;

-- Смена владельца базы переписывает права владельца на нового: CONNECT бота возвращается явно.
-- PUBLIC CONNECT закрыт 23.12 (db-role-guards.mjs) — его не возвращаем.
GRANT CONNECT ON DATABASE playphoto_bot TO playphoto_bot_app;
REVOKE CREATE ON DATABASE playphoto_bot FROM playphoto_bot_app;
GRANT USAGE ON SCHEMA public TO playphoto_bot_app;
REVOKE CREATE ON SCHEMA public FROM playphoto_bot_app;

DO $$
DECLARE
  object record;
BEGIN
  FOR object IN
    SELECT format('%I.%I', schemaname, tablename) AS name
    FROM pg_tables WHERE schemaname = 'public' AND tableowner = 'playphoto_bot_migrator'
      AND tablename <> '_prisma_migrations'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO playphoto_bot_app', object.name);
  END LOOP;
  FOR object IN
    SELECT format('%I.%I', schemaname, viewname) AS name
    FROM pg_views WHERE schemaname = 'public' AND viewowner = 'playphoto_bot_migrator'
  LOOP
    EXECUTE format('GRANT SELECT ON %s TO playphoto_bot_app', object.name);
  END LOOP;
  FOR object IN
    SELECT format('%I.%I', n.nspname, c.relname) AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'S' AND n.nspname = 'public'
      AND pg_get_userbyid(c.relowner) = 'playphoto_bot_migrator'
  LOOP
    EXECUTE format('GRANT USAGE, SELECT, UPDATE ON SEQUENCE %s TO playphoto_bot_app', object.name);
  END LOOP;
  -- Журнал миграций пишет только мигратор. Чтение нужно `migrate deploy` при старте бота
  -- (применять ему уже нечего) и ночной копии.
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    REVOKE ALL ON public._prisma_migrations FROM playphoto_bot_app;
    GRANT SELECT ON public._prisma_migrations TO playphoto_bot_app;
  END IF;
END
$$;

ALTER DEFAULT PRIVILEGES FOR ROLE playphoto_bot_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO playphoto_bot_app;
ALTER DEFAULT PRIVILEGES FOR ROLE playphoto_bot_migrator IN SCHEMA public
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO playphoto_bot_app;

DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['playphoto_bot_app', 'playphoto_bot_migrator'] LOOP
    BEGIN
      EXECUTE format('REVOKE %I FROM %I', role_name, current_user);
    EXCEPTION WHEN insufficient_privilege OR invalid_grant_operation THEN
      NULL;
    END;
  END LOOP;
END
$$;

-- Проверка внутри той же транзакции: любое расхождение — исключение и откат всего.
DO $$
DECLARE
  owned_by_app int;
  missing int;
  extra int;
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'playphoto_bot_migrator'
             AND (rolsuper OR rolreplication OR rolcreaterole OR rolcreatedb OR rolbypassrls)) THEN
    RAISE EXCEPTION 'playphoto_bot_migrator has elevated attributes';
  END IF;
  IF (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'playphoto_bot') <> 'playphoto_bot_migrator' THEN
    RAISE EXCEPTION 'playphoto_bot is not owned by playphoto_bot_migrator';
  END IF;
  IF NOT has_database_privilege('playphoto_bot_app', 'playphoto_bot', 'CONNECT')
     OR has_database_privilege('playphoto_bot_app', 'playphoto_bot', 'CREATE') THEN
    RAISE EXCEPTION 'playphoto_bot_app must CONNECT to playphoto_bot without CREATE';
  END IF;
  IF has_database_privilege('public', 'playphoto_bot', 'CONNECT') THEN
    RAISE EXCEPTION 'PUBLIC can CONNECT to playphoto_bot';
  END IF;

  SELECT count(*) INTO owned_by_app FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND pg_get_userbyid(c.relowner) = 'playphoto_bot_app';
  IF owned_by_app > 0 THEN
    RAISE EXCEPTION 'playphoto_bot_app still owns % objects in public', owned_by_app;
  END IF;

  SELECT count(*) INTO missing FROM pg_tables
  WHERE schemaname = 'public' AND tableowner = 'playphoto_bot_migrator'
    AND tablename <> '_prisma_migrations'
    AND NOT (has_table_privilege('playphoto_bot_app', format('%I.%I', schemaname, tablename), 'SELECT')
         AND has_table_privilege('playphoto_bot_app', format('%I.%I', schemaname, tablename), 'INSERT')
         AND has_table_privilege('playphoto_bot_app', format('%I.%I', schemaname, tablename), 'UPDATE')
         AND has_table_privilege('playphoto_bot_app', format('%I.%I', schemaname, tablename), 'DELETE'));
  IF missing > 0 THEN
    RAISE EXCEPTION 'playphoto_bot_app lacks DML on % tables', missing;
  END IF;

  SELECT count(*) INTO extra FROM pg_tables
  WHERE schemaname = 'public'
    AND has_table_privilege('playphoto_bot_app', format('%I.%I', schemaname, tablename), 'TRUNCATE');
  IF extra > 0 THEN
    RAISE EXCEPTION 'playphoto_bot_app can still TRUNCATE % tables', extra;
  END IF;

  IF to_regclass('public._prisma_migrations') IS NOT NULL
     AND (NOT has_table_privilege('playphoto_bot_app', 'public._prisma_migrations', 'SELECT')
          OR has_table_privilege('playphoto_bot_app', 'public._prisma_migrations', 'INSERT')
          OR has_table_privilege('playphoto_bot_app', 'public._prisma_migrations', 'UPDATE')
          OR has_table_privilege('playphoto_bot_app', 'public._prisma_migrations', 'DELETE')) THEN
    RAISE EXCEPTION '_prisma_migrations must be read-only for playphoto_bot_app';
  END IF;

  IF has_schema_privilege('playphoto_bot_app', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'playphoto_bot_app can still CREATE in schema public';
  END IF;
  IF NOT has_schema_privilege('playphoto_bot_migrator', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'playphoto_bot_migrator cannot CREATE in schema public';
  END IF;
END
$$;
