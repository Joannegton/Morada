-- PR 10 (ID-093, S3, S14, S16, S18, S22): área do morador.
--   - Sessão do morador: 90 dias no total e 30 dias de inatividade, aplicados no servidor. A equipe continua com 12 h e o
--     auto_lock_minutes do condomínio. O CHECK da tabela vira o teto geral (90 dias); a distinção por papel é feita em auth_ok
--     (que enxerga o papel), e a inatividade em auth_touch e auth_session.
--   - Morador nunca é derrubado pela tela oculta (hidden): a sessão dele não depende de o app ficar aberto.
--   - Convites: validade máxima de 72 h e uso ou revogação, nunca os dois, como regra do banco; índices para a contagem por apto.
--   - auth_invite_condo: a rota pública de resgate só sabe o hash do código; esta função diz de que condomínio ele é (e só se o
--     convite está pendente, no prazo e o condomínio ativo), para a API abrir o withCondo certo.
-- Roda também sem os papéis (PGlite): os privilégios dependem deles e vêm de portaria_apply_grants().

DO $$
DECLARE
  c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'public.sessions'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%expires_at%created_at%12:00:00%' LOOP
    EXECUTE format('ALTER TABLE public.sessions DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE sessions ADD CONSTRAINT sessions_max_age CHECK (expires_at <= created_at + interval '90 days');

ALTER TABLE resident_invites ADD CONSTRAINT resident_invites_max_ttl CHECK (expires_at <= created_at + interval '72 hours');
ALTER TABLE resident_invites ADD CONSTRAINT resident_invites_one_end CHECK (NOT (used_at IS NOT NULL AND revoked_at IS NOT NULL));
CREATE INDEX resident_invites_pending ON resident_invites (condo_id, block, unit) WHERE used_at IS NULL AND revoked_at IS NULL;
CREATE INDEX users_residents_by_unit ON users (condo_id, block, unit) WHERE role = 'morador' AND active;

-- Igual à da 0008, e o limite absoluto depende do papel: 12 h para a equipe, 90 dias para o morador.
CREATE OR REPLACE FUNCTION auth_ok(p_user_id uuid, p_token_hash bytea, p_expires_at timestamptz, p_ip_prefix text, p_ip text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_condo    uuid;
  v_username text;
  v_role     text;
  v_must     boolean;
  v_temp_exp timestamptz;
  v_max      interval;
BEGIN
  IF coalesce(p_ip_prefix, '') = '' THEN
    RAISE EXCEPTION 'ip_prefix_obrigatorio' USING ERRCODE = 'PA003';
  END IF;
  SELECT u.condo_id, u.username, u.role, u.must_change_password, u.temp_password_expires_at
    INTO v_condo, v_username, v_role, v_must, v_temp_exp
    FROM public.users u JOIN public.condos c ON c.id = u.condo_id
   WHERE u.id = p_user_id AND u.active AND c.status = 'ativo';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'usuario_indisponivel' USING ERRCODE = 'PA001';
  END IF;
  v_max := CASE WHEN v_role = 'morador' THEN interval '90 days' ELSE interval '12 hours' END;
  IF p_expires_at > clock_timestamp() + v_max THEN
    RAISE EXCEPTION 'sessao_longa_demais' USING ERRCODE = 'PA001';
  END IF;
  IF v_must AND v_temp_exp IS NOT NULL AND v_temp_exp < now() THEN
    RAISE EXCEPTION 'senha_provisoria_expirada' USING ERRCODE = 'PA001';
  END IF;
  IF EXISTS (SELECT 1 FROM public.login_failures lf
              WHERE lf.username = v_username AND lf.ip_prefix = p_ip_prefix AND lf.locked_until > now()) THEN
    RAISE EXCEPTION 'conta_travada' USING ERRCODE = 'PA001';
  END IF;
  INSERT INTO public.sessions (token_hash, condo_id, user_id, expires_at) VALUES (p_token_hash, v_condo, p_user_id, p_expires_at);
  DELETE FROM public.sessions s
   WHERE s.user_id = p_user_id
     AND s.token_hash IN (SELECT o.token_hash FROM public.sessions o WHERE o.user_id = p_user_id
                           ORDER BY o.created_at DESC, o.token_hash OFFSET 5);
  DELETE FROM public.login_failures lf WHERE lf.username = v_username AND lf.ip_prefix = p_ip_prefix;
  IF p_ip IS NOT NULL AND (SELECT s.access_log FROM public.instance_settings s) THEN
    INSERT INTO public.access_log (condo_id, user_id, ok, ip) VALUES (v_condo, p_user_id, true, p_ip);
  END IF;
END $$;

-- Inatividade: a do condomínio para a equipe, 30 dias para o morador. A interação limpa a marca de tela oculta.
CREATE OR REPLACE FUNCTION auth_touch(p_token_hash bytea) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.sessions s SET last_seen_at = now(), hidden_at = NULL
    FROM public.condos c, public.users u
   WHERE s.token_hash = p_token_hash AND c.id = s.condo_id AND u.id = s.user_id AND u.condo_id = s.condo_id
     AND s.expires_at > now()
     AND s.last_seen_at > now() - CASE WHEN u.role = 'morador' THEN interval '30 days' ELSE c.auto_lock_minutes * interval '1 minute' END;
  RETURN FOUND;
END $$;

-- Mesma lista de colunas. Para o morador, `auto_lock_minutes` é a inatividade dele (30 dias) e a tela oculta nunca expira a sessão.
CREATE OR REPLACE FUNCTION auth_session(p_token_hash bytea)
RETURNS TABLE (user_id uuid, condo_id uuid, username text, name text, role text, block text, unit text,
               must_change_password boolean, active boolean, condo_status text, auto_lock_minutes int,
               created_at timestamptz, last_seen_at timestamptz, expires_at timestamptz, hidden_expired boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RETURN QUERY
    SELECT u.id, u.condo_id, u.username, u.name, u.role, u.block, u.unit, u.must_change_password, u.active,
           c.status, CASE WHEN u.role = 'morador' THEN 30 * 24 * 60 ELSE c.auto_lock_minutes END, s.created_at, s.last_seen_at, s.expires_at,
           (u.role <> 'morador' AND s.hidden_at IS NOT NULL AND s.hidden_at < now() - interval '60 seconds')
      FROM public.sessions s
      JOIN public.users u ON u.id = s.user_id AND u.condo_id = s.condo_id
      JOIN public.condos c ON c.id = s.condo_id
     WHERE s.token_hash = p_token_hash AND s.expires_at > now();
END $$;

CREATE OR REPLACE FUNCTION auth_hidden(p_token_hash bytea) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.sessions s SET hidden_at = COALESCE(s.hidden_at, now())
    FROM public.users u
   WHERE s.token_hash = p_token_hash AND s.expires_at > now() AND u.id = s.user_id AND u.condo_id = s.condo_id AND u.role <> 'morador';
END $$;

-- Condomínio de um convite pendente (não usado, não revogado, no prazo, condomínio ativo). Só pelo hash do código.
CREATE FUNCTION auth_invite_condo(p_code_hash bytea) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_condo uuid;
BEGIN
  SELECT i.condo_id INTO v_condo
    FROM public.resident_invites i JOIN public.condos c ON c.id = i.condo_id
   WHERE i.code_hash = p_code_hash AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now() AND c.status = 'ativo';
  RETURN v_condo;
END $$;

-- Dono e EXECUTE da função nova (a portaria_apply_grants() varre todas as auth_*).
DO $$
BEGIN
  IF current_schema() = 'public' AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_app') THEN
    PERFORM portaria_apply_grants();
  END IF;
END $$;
