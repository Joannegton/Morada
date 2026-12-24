-- PR 6 (ID-089, S2): a API deixa de ter UPDATE em users.password_hash. A senha só muda por auth_set_password, que age no
-- condomínio da transação (app.condo_id), como as demais auth_*: uma API com bug de escopo não regrava a senha de outro
-- condomínio nem grava hash fora do fluxo de troca/redefinição. p_temp_hours nulo = senha definitiva (encerra a provisória);
-- com horas = provisória (exige trocar, vence em p_temp_hours). Devolve falso se a conta não existe neste condomínio.

CREATE FUNCTION auth_set_password(p_user_id uuid, p_hash text, p_temp_hours int DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_condo uuid := NULLIF(current_setting('app.condo_id', true), '')::uuid;
BEGIN
  IF v_condo IS NULL THEN
    RAISE EXCEPTION 'condo_ausente' USING ERRCODE = 'PA002';
  END IF;
  IF coalesce(p_hash, '') = '' OR (p_temp_hours IS NOT NULL AND p_temp_hours NOT BETWEEN 1 AND 720) THEN
    RAISE EXCEPTION 'senha_invalida' USING ERRCODE = 'PA004';
  END IF;
  UPDATE public.users u
     SET password_hash = p_hash,
         must_change_password = (p_temp_hours IS NOT NULL),
         temp_password_expires_at = CASE WHEN p_temp_hours IS NULL THEN NULL ELSE now() + p_temp_hours * interval '1 hour' END
   WHERE u.id = p_user_id AND u.condo_id = v_condo;
  RETURN FOUND;
END $$;

-- Mesma função da 0011, sem password_hash no UPDATE da API (a 0011 fica como está; esta a recria).
CREATE OR REPLACE FUNCTION portaria_apply_grants() RETURNS void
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

  -- Começa NEGANDO TUDO no schema (inclusive o que não está na lista abaixo e o que os default privileges deram), depois concede.
  REVOKE ALL ON ALL TABLES IN SCHEMA public FROM portaria_app, portaria_maint;
  REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM portaria_app, portaria_maint;
  -- Funções: nem PUBLIC nem a API por padrão (isto inclui esta própria função); os EXECUTE de cada uma vêm abaixo.
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, portaria_app;

  FOREACH t IN ARRAY ARRAY['condos', 'units', 'users', 'sessions', 'login_failures', 'instance_settings', 'signatures', 'packages',
                           'package_events', 'contacts', 'resident_invites', 'audit_log', 'access_log'] LOOP
    -- Sem TRUNCATE e sem REFERENCES/TRIGGER: o expurgo só precisa de DML.
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO portaria_maint', t);
  END LOOP;
  GRANT USAGE ON SEQUENCE public.package_events_id_seq, public.audit_log_id_seq, public.access_log_id_seq TO portaria_maint;

  -- Criar e apagar condomínio é com o suporte; a API só lê e ajusta retenção e bloqueio.
  GRANT SELECT, UPDATE (name, retention_days, auto_lock_minutes) ON public.condos TO portaria_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.units, public.contacts TO portaria_app;
  -- password_hash: a API nem lê (a comparação usa auth_login) nem atualiza: a troca é só por auth_set_password (0014). O INSERT
  -- (conta nova com provisória) continua.
  GRANT SELECT (id, condo_id, username, name, role, block, unit, must_change_password, temp_password_expires_at, active,
                created_by, created_at, deactivated_at) ON public.users TO portaria_app;
  GRANT INSERT ON public.users TO portaria_app;
  GRANT UPDATE (name, role, block, unit, must_change_password, temp_password_expires_at, active, deactivated_at)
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

  -- Esta função só é do dono (nem o maint a executa).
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


-- Aplica já (dono e EXECUTE de auth_set_password, e o REVOKE do UPDATE em password_hash).
DO $$
BEGIN
  IF current_schema() = 'public' AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_app') THEN
    PERFORM portaria_apply_grants();
  END IF;
END $$;
