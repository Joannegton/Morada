-- Verificação da cadeia de auditoria que respeita a âncora do expurgo (PR 2c, S6).
-- Quando o expurgo apaga linhas antigas, grava antes uma linha `expurgo-auditoria` (actor_kind 'suporte') com
-- meta.a_partir_de (primeira linha mantida) e meta.hash_ate (16 últimos caracteres do hash da última linha apagada).
-- Esta função acha a ÚLTIMA âncora e verifica a partir dela; a API e a CLI usam a mesma. Âncora inválida (a_partir_de
-- fora de 2..seq da âncora, linha inicial ausente ou prev_hash dela diferente de hash_ate) devolve o seq da âncora.
-- Sem âncora, é audit_verify(p_condo, 1). Roda com os privilégios de quem chama (a RLS vale para a API).

CREATE FUNCTION audit_verify_anchored(p_condo uuid) RETURNS bigint
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_anchor public.audit_log;
  v_first  public.audit_log;
  v_from   bigint := 1;
BEGIN
  SELECT * INTO v_anchor FROM public.audit_log a
   WHERE a.condo_id IS NOT DISTINCT FROM p_condo AND a.actor_kind = 'suporte' AND a.action = 'expurgo-auditoria'
   ORDER BY a.seq DESC LIMIT 1;
  IF FOUND THEN
    BEGIN
      v_from := (v_anchor.meta->>'a_partir_de')::bigint;
    EXCEPTION WHEN others THEN
      RETURN v_anchor.seq;
    END;
    IF v_from IS NULL OR v_from < 2 OR v_from > v_anchor.seq THEN
      RETURN v_anchor.seq;
    END IF;
    SELECT * INTO v_first FROM public.audit_log a WHERE a.condo_id IS NOT DISTINCT FROM p_condo AND a.seq = v_from;
    IF NOT FOUND OR right(encode(v_first.prev_hash, 'hex'), 16) IS DISTINCT FROM (v_anchor.meta->>'hash_ate') THEN
      RETURN v_anchor.seq;
    END IF;
  END IF;
  RETURN public.audit_verify(p_condo, v_from);
END $$;

DO $$
BEGIN
  IF current_schema() <> 'public' OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_app') THEN
    RAISE NOTICE 'papel portaria_app ausente ou schema diferente de public: privilégios não aplicados';
    RETURN;
  END IF;
  REVOKE ALL ON FUNCTION audit_verify_anchored(uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION audit_verify_anchored(uuid) TO portaria_app, portaria_maint;
END $$;
