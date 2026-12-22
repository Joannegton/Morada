-- Papéis do Postgres (rodar como superusuário, conectado ao banco da aplicação).
--   portaria_owner: dono do banco e das tabelas; só as migrations usam. Sem superusuário.
--   portaria_app:   o que a API usa; só SELECT/INSERT/UPDATE/DELETE e USAGE em sequences. Sem DDL.
-- Variáveis psql: owner_pw, app_pw. Idempotente (pode rodar de novo).
-- Uso: psql -v ON_ERROR_STOP=1 -v owner_pw=... -v app_pw=... -f roles.sql

SELECT format('CREATE ROLE portaria_owner LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB PASSWORD %L', :'owner_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_owner') \gexec
SELECT format('CREATE ROLE portaria_app LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB PASSWORD %L', :'app_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_app') \gexec
SELECT format('ALTER ROLE portaria_owner PASSWORD %L', :'owner_pw') \gexec
SELECT format('ALTER ROLE portaria_app PASSWORD %L', :'app_pw') \gexec

-- Transação esquecida aberta pela API não segura lock nem conexão para sempre.
ALTER ROLE portaria_app SET idle_in_transaction_session_timeout = '15s';

SELECT current_database() AS db \gset
SELECT format('ALTER DATABASE %I OWNER TO portaria_owner', :'db') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO portaria_app', :'db') \gexec

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO portaria_app;

-- Vale para as tabelas que o dono criar daqui em diante (migrations futuras).
ALTER DEFAULT PRIVILEGES FOR ROLE portaria_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO portaria_app;
ALTER DEFAULT PRIVILEGES FOR ROLE portaria_owner IN SCHEMA public
  GRANT USAGE ON SEQUENCES TO portaria_app;
