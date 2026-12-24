-- PR 5a (S3, S21): prazo de segundo plano aplicado no servidor. O cliente avisa (POST /auth/hidden, keepalive) quando a tela
-- fica oculta; o servidor grava `hidden_at`. Qualquer requisição autenticada com `hidden_at` mais antigo que 60 s derruba a
-- sessão (a API apaga e responde 401), mesmo que o app tenha sido morto pelo sistema e nunca chame o logout. Interação real
-- (gravação ou /auth/activity, que passam por auth_touch) limpa a marca; GET não limpa.
ALTER TABLE sessions ADD COLUMN hidden_at timestamptz;

-- Mesma lista de colunas de antes mais `hidden_expired` (calculado com o relógio do banco, o mesmo que grava hidden_at).
DROP FUNCTION auth_session(bytea);
CREATE FUNCTION auth_session(p_token_hash bytea)
RETURNS TABLE (user_id uuid, condo_id uuid, username text, name text, role text, block text, unit text,
               must_change_password boolean, active boolean, condo_status text, auto_lock_minutes int,
               created_at timestamptz, last_seen_at timestamptz, expires_at timestamptz, hidden_expired boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RETURN QUERY
    SELECT u.id, u.condo_id, u.username, u.name, u.role, u.block, u.unit, u.must_change_password, u.active,
           c.status, c.auto_lock_minutes, s.created_at, s.last_seen_at, s.expires_at,
           (s.hidden_at IS NOT NULL AND s.hidden_at < now() - interval '60 seconds')
      FROM public.sessions s
      JOIN public.users u ON u.id = s.user_id AND u.condo_id = s.condo_id
      JOIN public.condos c ON c.id = s.condo_id
     WHERE s.token_hash = p_token_hash AND s.expires_at > now();
END $$;

-- Tela oculta: marca o início (a primeira marca vale até uma interação limpá-la). Não renova a inatividade.
CREATE FUNCTION auth_hidden(p_token_hash bytea) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.sessions s SET hidden_at = COALESCE(s.hidden_at, now())
   WHERE s.token_hash = p_token_hash AND s.expires_at > now();
END $$;

-- Igual à da 0008, e a interação limpa a marca de tela oculta.
CREATE OR REPLACE FUNCTION auth_touch(p_token_hash bytea) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.sessions s SET last_seen_at = now(), hidden_at = NULL
    FROM public.condos c
   WHERE s.token_hash = p_token_hash AND c.id = s.condo_id
     AND s.expires_at > now()
     AND s.last_seen_at > now() - c.auto_lock_minutes * interval '1 minute';
  RETURN FOUND;
END $$;

-- Dono e EXECUTE das funções novas (a portaria_apply_grants() varre todas as auth_*). A coluna nova não muda o GRANT:
-- a API continua sem nenhum privilégio direto em `sessions`.
DO $$
BEGIN
  IF current_schema() = 'public' AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_app') THEN
    PERFORM portaria_apply_grants();
  END IF;
END $$;
