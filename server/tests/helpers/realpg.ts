/**
 * Derruba as tabelas e funções do app no schema public (não o schema: preserva os privilégios padrão dos papéis).
 * Para os testes que usam o public de um Postgres real; lista nova aqui quando uma migration criar tabela ou função.
 * As tabelas do sync antigo (apagadas pela migration 0009) continuam na lista: derrubam um banco de desenvolvimento antigo.
 */
export const RESET_PUBLIC = `
  DROP TABLE IF EXISTS access_log, audit_log, resident_invites, contacts, package_events, packages, signatures,
    instance_settings, login_failures, sessions, users, units, condos, sync_condos,
    security_events, pairings, records, devices, cli_codes, journal_state, schema_migrations CASCADE;
  DROP FUNCTION IF EXISTS journal_state_monotonic();
  DROP FUNCTION IF EXISTS audit_chain_trg();
  DROP FUNCTION IF EXISTS audit_verify(uuid, bigint);
  DROP FUNCTION IF EXISTS maint_purge_login_failures();
  DROP FUNCTION IF EXISTS auth_lock_state(text, text);
  DROP FUNCTION IF EXISTS audit_verify_anchored(uuid);
  DROP FUNCTION IF EXISTS audit_head(uuid);
  DROP FUNCTION IF EXISTS portaria_apply_grants();
  DROP FUNCTION IF EXISTS auth_login(text, text);
  DROP FUNCTION IF EXISTS auth_session(bytea);
  DROP FUNCTION IF EXISTS auth_fail(text, text, text);
  DROP FUNCTION IF EXISTS auth_ok(uuid, bytea, timestamptz, text, text);
  DROP FUNCTION IF EXISTS auth_touch(bytea);
  DROP FUNCTION IF EXISTS auth_hidden(bytea);
  DROP FUNCTION IF EXISTS auth_logout(bytea);
  DROP FUNCTION IF EXISTS auth_set_password(uuid, text, int);
  DROP FUNCTION IF EXISTS auth_invite_condo(bytea);
  DROP FUNCTION IF EXISTS auth_drop_sessions(uuid, bytea)`;
