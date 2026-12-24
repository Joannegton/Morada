-- Privilégios canônicos numa função (PR 3, S2, S19). A restauração (pg_restore como portaria_owner, --no-owner) cria as tabelas
-- como dono: os default privileges do roles.sql dão CRUD à portaria_app em toda tabela nova e as ACLs do dump são relativas ao
-- padrão, então os REVOKE da 0008 NÃO voltam (a API passaria a ler `sessions`, `users.password_hash` etc.) e as funções auth_*
-- ficariam do portaria_owner (sem BYPASSRLS). `portaria_apply_grants()` reaplica TUDO das migrations 0008 a 0010, começando
-- por REVOKE ALL, e é idempotente. Roda no fim desta migration e, no restore.sh, depois do pg_restore e das migrations,
-- com a API parada. Quem chama: portaria_owner (EXECUTE só dele). Migration futura que mudar privilégio edita a função
-- (nova migration com CREATE OR REPLACE), nunca só um GRANT solto.
-- Só com os papéis do deploy/roles.sql (testes e dev, sem eles, ficam de fora).

CREATE FUNCTION portaria_apply_grants() RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t text;
  f regprocedure;
  has_backup boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_backup');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_app') THEN
    RAISE NOTICE 'papel portaria_app ausente: privilégios não aplicados';
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_maint') THEN
    RAISE EXCEPTION 'papel portaria_maint ausente: rode deploy/roles.sql (com maint_pw) antes';
  END IF;

  -- Tabelas: começa de zero para a API e o suporte (tira o que os default privileges deram).
  FOREACH t IN ARRAY ARRAY['condos', 'units', 'users', 'sessions', 'login_failures', 'instance_settings', 'signatures', 'packages',
                           'package_events', 'contacts', 'resident_invites', 'audit_log', 'access_log'] LOOP
    EXECUTE format('REVOKE ALL ON public.%I FROM portaria_app', t);
    -- Sem TRUNCATE e sem REFERENCES/TRIGGER: o expurgo só precisa de DML.
    EXECUTE format('REVOKE ALL ON public.%I FROM portaria_maint', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO portaria_maint', t);
  END LOOP;
  REVOKE ALL ON public.schema_migrations FROM portaria_app;
  REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM portaria_app, portaria_maint;
  GRANT USAGE ON SEQUENCE public.package_events_id_seq, public.audit_log_id_seq, public.access_log_id_seq TO portaria_maint;

  -- Criar e apagar condomínio é com o suporte; a API só lê e ajusta retenção e bloqueio.
  GRANT SELECT, UPDATE (name, retention_days, auto_lock_minutes) ON public.condos TO portaria_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.units, public.contacts TO portaria_app;
  -- password_hash: a API grava, mas não lê (a comparação usa auth_login).
  GRANT SELECT (id, condo_id, username, name, role, block, unit, must_change_password, temp_password_expires_at, active,
                created_by, created_at, deactivated_at) ON public.users TO portaria_app;
  GRANT INSERT ON public.users TO portaria_app;
  GRANT UPDATE (name, role, block, unit, password_hash, must_change_password, temp_password_expires_at, active, deactivated_at)
    ON public.users TO portaria_app;
  GRANT SELECT, INSERT ON public.packages, public.resident_invites TO portaria_app;
  GRANT UPDATE (block, unit, status, delivered_at, delivered_by, picked_up_by, signature_id, closed_reason, updated_at) ON public.packages TO portaria_app;
  GRANT UPDATE (used_at, used_by, revoked_at) ON public.resident_invites TO portaria_app;
  GRANT SELECT, INSERT ON public.signatures TO portaria_app;
  -- Só acréscimo (sem UPDATE nem DELETE). access_log: nem a sequence é da API (só auth_ok/auth_fail gravam).
  GRANT SELECT, INSERT ON public.package_events, public.audit_log TO portaria_app;
  GRANT USAGE ON SEQUENCE public.package_events_id_seq, public.audit_log_id_seq TO portaria_app;

  -- Backup: só leitura de tudo (o que o roles.sql concede), também depois de uma restauração.
  IF has_backup THEN
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO portaria_backup;
    GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO portaria_backup;
  END IF;

  -- Funções: ninguém por padrão (PUBLIC e a API); depois os EXECUTE de cada uma.
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND (p.proname LIKE 'auth\_%' OR p.proname LIKE 'audit\_%' OR p.proname LIKE 'maint\_%' OR p.proname = 'portaria_apply_grants') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM portaria_app', f);
  END LOOP;
  REVOKE ALL ON FUNCTION public.portaria_apply_grants() FROM portaria_maint;

  -- Dono das funções de autenticação, do gatilho da cadeia e do expurgo: portaria_maint (BYPASSRLS). Para ser dono, o maint
  -- precisa de CREATE no schema (regra do ALTER FUNCTION ... OWNER TO), só durante este bloco.
  GRANT CREATE ON SCHEMA public TO portaria_maint;
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'auth\_%' LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO portaria_maint', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO portaria_app', f);
  END LOOP;
  ALTER FUNCTION public.audit_chain_trg() OWNER TO portaria_maint;
  ALTER FUNCTION public.maint_purge_login_failures() OWNER TO portaria_maint;
  REVOKE CREATE ON SCHEMA public FROM portaria_maint;
  GRANT EXECUTE ON FUNCTION public.audit_verify(uuid, bigint), public.audit_head(uuid), public.audit_line_hash(public.audit_log),
    public.audit_verify_anchored(uuid) TO portaria_app, portaria_maint;
  GRANT EXECUTE ON FUNCTION public.maint_purge_login_failures() TO portaria_maint;
END $$;

REVOKE ALL ON FUNCTION portaria_apply_grants() FROM PUBLIC;

DO $$
BEGIN
  IF current_schema() = 'public' AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_app') THEN
    PERFORM portaria_apply_grants();
  END IF;
END $$;
