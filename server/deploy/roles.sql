-- Papéis do Postgres (rodar como superusuário, conectado ao banco da aplicação).
--   portaria_owner: dono do banco e das tabelas; só as migrations usam. Sem superusuário.
--   portaria_app:   o que a API usa; só SELECT/INSERT/UPDATE/DELETE e USAGE em sequences. Sem DDL.
--   portaria_backup: o que o serviço `backup` usa para o pg_dump; só SELECT no schema public, sessão somente leitura, 2 conexões.
--   portaria_maint: BYPASSRLS; dono só das funções auth_*/gatilho da auditoria (migration 0008); usado pela CLI de suporte e pelo expurgo.
--                   O segredo dele NÃO é montado no contêiner da API (S2).
-- Variáveis psql: owner_pw, app_pw, backup_pw, maint_pw. Idempotente (pode rodar de novo).
-- Uso: psql -v ON_ERROR_STOP=1 -v owner_pw=... -v app_pw=... -v backup_pw=... -v maint_pw=... -f roles.sql

SELECT format('CREATE ROLE portaria_owner LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB PASSWORD %L', :'owner_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_owner') \gexec
SELECT format('CREATE ROLE portaria_app LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB PASSWORD %L', :'app_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_app') \gexec
SELECT format('CREATE ROLE portaria_backup LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB PASSWORD %L', :'backup_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_backup') \gexec
SELECT format('CREATE ROLE portaria_maint LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB BYPASSRLS PASSWORD %L', :'maint_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_maint') \gexec
SELECT format('ALTER ROLE portaria_owner PASSWORD %L', :'owner_pw') \gexec
SELECT format('ALTER ROLE portaria_app PASSWORD %L', :'app_pw') \gexec
SELECT format('ALTER ROLE portaria_backup PASSWORD %L', :'backup_pw') \gexec
SELECT format('ALTER ROLE portaria_maint PASSWORD %L', :'maint_pw') \gexec
ALTER ROLE portaria_maint BYPASSRLS;

-- RLS está FORCE nas tabelas do condomínio: o pg_dump precisa ler tudo (o dump sai cifrado).
ALTER ROLE portaria_backup BYPASSRLS;

-- A migration 0008 passa a posse das funções auth_* ao portaria_maint: o dono precisa poder assumir o papel.
GRANT portaria_maint TO portaria_owner;

-- Transação esquecida aberta pela API não segura lock nem conexão para sempre.
ALTER ROLE portaria_app SET idle_in_transaction_session_timeout = '15s';

SELECT current_database() AS db \gset
SELECT format('ALTER DATABASE %I OWNER TO portaria_owner', :'db') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO portaria_app', :'db') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO portaria_backup', :'db') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO portaria_maint', :'db') \gexec
-- Sem tabela temporária: o search_path das funções SECURITY DEFINER já exclui pg_temp, e isto fecha o resto.
SELECT format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', :'db') \gexec

-- Só lê o que o pg_dump precisa (tabelas e sequences do schema public, inclusive schema_migrations e security_events);
-- não escreve nada e não enxerga outros schemas.
ALTER ROLE portaria_backup SET default_transaction_read_only = on;
ALTER ROLE portaria_backup CONNECTION LIMIT 2;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO portaria_app;
GRANT USAGE ON SCHEMA public TO portaria_backup;
GRANT USAGE ON SCHEMA public TO portaria_maint;
-- Sem CREATE no schema: a migration 0008 concede e revoga durante o ALTER FUNCTION ... OWNER TO.
GRANT SELECT ON ALL TABLES IN SCHEMA public TO portaria_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO portaria_backup;

-- Vale para as tabelas que o dono criar daqui em diante (migrations futuras).
-- Função nova do dono não nasce executável por PUBLIC. (Sem `IN SCHEMA`: a forma por schema só ACRESCENTA ao padrão global,
-- que dá EXECUTE a PUBLIC, e não o retira; para valer, o REVOKE é global do papel.) portaria_apply_grants() cobre o resto.
ALTER DEFAULT PRIVILEGES FOR ROLE portaria_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE portaria_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO portaria_app;
ALTER DEFAULT PRIVILEGES FOR ROLE portaria_owner IN SCHEMA public
  GRANT USAGE ON SEQUENCES TO portaria_app;
ALTER DEFAULT PRIVILEGES FOR ROLE portaria_owner IN SCHEMA public
  GRANT SELECT ON TABLES TO portaria_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE portaria_owner IN SCHEMA public
  GRANT SELECT ON SEQUENCES TO portaria_backup;
