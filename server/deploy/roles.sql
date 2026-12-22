-- Papéis do Postgres (rodar como superusuário, conectado ao banco da aplicação).
--   portaria_owner: dono do banco e das tabelas; só as migrations usam. Sem superusuário.
--   portaria_app:   o que a API usa; só SELECT/INSERT/UPDATE/DELETE e USAGE em sequences. Sem DDL.
--   portaria_backup: o que o serviço `backup` usa para o pg_dump; só SELECT no schema public, sessão somente leitura, 2 conexões.
-- Variáveis psql: owner_pw, app_pw, backup_pw. Idempotente (pode rodar de novo).
-- Uso: psql -v ON_ERROR_STOP=1 -v owner_pw=... -v app_pw=... -v backup_pw=... -f roles.sql

SELECT format('CREATE ROLE portaria_owner LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB PASSWORD %L', :'owner_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_owner') \gexec
SELECT format('CREATE ROLE portaria_app LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB PASSWORD %L', :'app_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_app') \gexec
SELECT format('CREATE ROLE portaria_backup LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB PASSWORD %L', :'backup_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_backup') \gexec
SELECT format('ALTER ROLE portaria_owner PASSWORD %L', :'owner_pw') \gexec
SELECT format('ALTER ROLE portaria_app PASSWORD %L', :'app_pw') \gexec
SELECT format('ALTER ROLE portaria_backup PASSWORD %L', :'backup_pw') \gexec

-- Transação esquecida aberta pela API não segura lock nem conexão para sempre.
ALTER ROLE portaria_app SET idle_in_transaction_session_timeout = '15s';

SELECT current_database() AS db \gset
SELECT format('ALTER DATABASE %I OWNER TO portaria_owner', :'db') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO portaria_app', :'db') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO portaria_backup', :'db') \gexec

-- Só lê o que o pg_dump precisa (tabelas e sequences do schema public, inclusive schema_migrations e security_events);
-- não escreve nada e não enxerga outros schemas.
ALTER ROLE portaria_backup SET default_transaction_read_only = on;
ALTER ROLE portaria_backup CONNECTION LIMIT 2;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO portaria_app;
GRANT USAGE ON SCHEMA public TO portaria_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO portaria_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO portaria_backup;

-- Vale para as tabelas que o dono criar daqui em diante (migrations futuras).
ALTER DEFAULT PRIVILEGES FOR ROLE portaria_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO portaria_app;
ALTER DEFAULT PRIVILEGES FOR ROLE portaria_owner IN SCHEMA public
  GRANT USAGE ON SEQUENCES TO portaria_app;
ALTER DEFAULT PRIVILEGES FOR ROLE portaria_owner IN SCHEMA public
  GRANT SELECT ON TABLES TO portaria_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE portaria_owner IN SCHEMA public
  GRANT SELECT ON SEQUENCES TO portaria_backup;
