-- Esquema do servidor central (docs/arquitetura-servidor-central.md; PR 2a: S2, S6, S11, S13).
-- Os dados passam a ficar legíveis pelo servidor, uma linha por condomínio, isoladas por RLS.
-- As tabelas da sincronização antiga (0001-0007) continuam até o PR 2b; só a `condos` antiga muda de nome,
-- para a nova ocupar o nome do plano. Ela e o resto do sync são apagados no 2b.
--
-- Papéis (deploy/roles.sql):
--   portaria_owner  dono das tabelas (roda esta migration). FORCE RLS vale para ele também.
--   portaria_app    a API. Só enxerga o condomínio da transação (app.condo_id); sem SELECT em `sessions`,
--                   sem SELECT em users.password_hash, sem UPDATE/DELETE em audit_log e package_events.
--   portaria_maint  BYPASSRLS; dono só das funções abaixo e usado pela CLI de suporte e pelo expurgo.
-- A RLS protege contra BUG DE ESCOPO da API (consulta sem filtro, id de outro condomínio). Não protege contra uma API
-- comprometida: ela escolhe o app.condo_id e chama auth_ok. A defesa contra isso é a operação (docs, S4, S5).
-- As funções abaixo usam public.* fixo no corpo e search_path = pg_catalog, public, pg_temp: o schema é sempre public.
-- Sem os papéis (desenvolvimento, PGlite) a migration só cria o esquema; os privilégios dependem deles.

ALTER TABLE condos RENAME TO sync_condos;
ALTER INDEX condos_pkey RENAME TO sync_condos_pkey;
ALTER INDEX condos_recovery_auth_hash_key RENAME TO sync_condos_recovery_auth_hash_key;

CREATE TABLE condos (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  status            text NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo', 'suspenso')),
  retention_days    int NOT NULL DEFAULT 180 CHECK (retention_days BETWEEN 30 AND 3650),
  auto_lock_minutes int NOT NULL DEFAULT 5 CHECK (auto_lock_minutes BETWEEN 2 AND 30),
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- Lista de aptos do condomínio. Sem linhas = sem lista.
CREATE TABLE units (
  condo_id uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  block    text NOT NULL DEFAULT '' CHECK (length(block) <= 20),
  unit     text NOT NULL CHECK (length(unit) BETWEEN 1 AND 20),
  PRIMARY KEY (condo_id, block, unit)
);

-- Equipe e moradores. O usuário é único na instalação (o login não pede o condomínio).
CREATE TABLE users (
  id                       uuid NOT NULL DEFAULT gen_random_uuid(),
  condo_id                 uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  username                 text NOT NULL UNIQUE CHECK (username ~ '^[a-z][a-z0-9._-]{2,23}$'),
  name                     text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  role                     text NOT NULL CHECK (role IN ('sindico', 'subsindico', 'porteiro', 'morador')),
  block                    text CHECK (length(block) <= 20),
  unit                     text CHECK (length(unit) BETWEEN 1 AND 20),
  password_hash            text NOT NULL,
  must_change_password     boolean NOT NULL DEFAULT true,
  temp_password_expires_at timestamptz,
  active                   boolean NOT NULL DEFAULT true,
  created_by               uuid,
  created_at               timestamptz NOT NULL DEFAULT now(),
  deactivated_at           timestamptz,
  PRIMARY KEY (id),
  UNIQUE (condo_id, id),
  CHECK ((role = 'morador') = (unit IS NOT NULL)),
  CHECK (block IS NULL OR unit IS NOT NULL),
  FOREIGN KEY (condo_id, created_by) REFERENCES users (condo_id, id) ON DELETE SET NULL (created_by)
);
-- No máximo um síndico ativo por condomínio (a troca é pelo suporte).
CREATE UNIQUE INDEX users_one_sindico ON users (condo_id) WHERE role = 'sindico' AND active;
CREATE INDEX users_by_condo ON users (condo_id);

-- Só o sha256 do token. Sem IP e sem user-agent. A API não lê esta tabela: usa as funções auth_*.
CREATE TABLE sessions (
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  token_hash   bytea PRIMARY KEY CHECK (length(token_hash) = 32),
  condo_id     uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  user_id      uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  CHECK (expires_at <= created_at + interval '12 hours'),  -- limite absoluto de um turno (S14)
  UNIQUE (condo_id, id),
  FOREIGN KEY (condo_id, user_id) REFERENCES users (condo_id, id) ON DELETE CASCADE
);
CREATE INDEX sessions_by_user ON sessions (user_id, created_at);

-- Erros de senha por (usuário digitado, prefixo de IP), sem FK: usuário inexistente cai no mesmo caminho (S5), e o
-- tempo e o limite não denunciam quem existe. Só as funções auth_* mexem aqui; o expurgo é maint_purge_login_failures().
CREATE TABLE login_failures (
  username     text NOT NULL CHECK (length(username) BETWEEN 1 AND 64),
  ip_prefix    text NOT NULL CHECK (length(ip_prefix) BETWEEN 1 AND 64),
  failures     int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (username, ip_prefix)
);
CREATE INDEX login_failures_by_last ON login_failures (last_at);

-- Uma linha só. Quem liga o access_log é o suporte (portaria_maint), nunca a API.
CREATE TABLE instance_settings (
  only_row   boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  access_log boolean NOT NULL DEFAULT false  -- S11: desligado até a confirmação jurídica (Marco Civil, art. 15)
);
INSERT INTO instance_settings DEFAULT VALUES;

CREATE TABLE signatures (
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  condo_id    uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  delivery_id uuid NOT NULL,
  png         bytea NOT NULL CHECK (length(png) <= 524288 AND substring(png FROM 1 FOR 8) = '\x89504e470d0a1a0a'::bytea),
  sha256      bytea NOT NULL CHECK (length(sha256) = 32),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (condo_id, id),
  UNIQUE (condo_id, delivery_id)
);

CREATE TABLE packages (
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  condo_id       uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  code           text NOT NULL CHECK (code ~ '^[A-Za-z0-9._-]{1,64}$'),
  carrier        text NOT NULL CHECK (carrier IN ('mercado_livre', 'correios', 'outra')),
  block          text NOT NULL DEFAULT '' CHECK (length(block) <= 20),
  unit           text NOT NULL CHECK (length(unit) BETWEEN 1 AND 20),
  recipient_name text NOT NULL DEFAULT '' CHECK (length(recipient_name) <= 80),
  status         text NOT NULL DEFAULT 'aguardando' CHECK (status IN ('aguardando', 'entregue', 'devolvido', 'cancelado')),
  received_at    timestamptz NOT NULL DEFAULT now(),
  received_by    uuid,
  delivered_at   timestamptz,
  delivered_by   uuid,
  picked_up_by   text CHECK (length(picked_up_by) <= 60),
  signature_id   uuid,
  closed_reason  text CHECK (length(closed_reason) <= 80),
  client_op_id   uuid,
  client_op_hash bytea CHECK (length(client_op_hash) = 32),  -- S21: mesmo clientOpId com outro conteúdo é conflito
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (condo_id, id),
  UNIQUE (condo_id, client_op_id),
  FOREIGN KEY (condo_id, received_by) REFERENCES users (condo_id, id) ON DELETE SET NULL (received_by),
  FOREIGN KEY (condo_id, delivered_by) REFERENCES users (condo_id, id) ON DELETE SET NULL (delivered_by),
  FOREIGN KEY (condo_id, signature_id) REFERENCES signatures (condo_id, id) ON DELETE SET NULL (signature_id)
);
-- O bloqueio de duplicado pendente é regra do banco.
CREATE UNIQUE INDEX packages_pending_code ON packages (condo_id, code) WHERE status = 'aguardando';
CREATE INDEX packages_by_unit ON packages (condo_id, block, unit, status);
CREATE INDEX packages_by_received ON packages (condo_id, received_at DESC);

-- delivery_id é o id da encomenda que abriu a retirada. Adiada: packages.signature_id aponta de volta para signatures.
ALTER TABLE signatures ADD FOREIGN KEY (condo_id, delivery_id) REFERENCES packages (condo_id, id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;

-- Trilha da encomenda: só acréscimo para a API. Sai em cascata, pelo expurgo (portaria_maint).
CREATE TABLE package_events (
  id         bigserial PRIMARY KEY,
  condo_id   uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  package_id uuid NOT NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  user_id    uuid,
  user_name  text NOT NULL CHECK (length(user_name) <= 60),  -- fotografia: continua depois que a conta sai
  user_role  text NOT NULL CHECK (user_role IN ('sindico', 'subsindico', 'porteiro', 'morador')),
  action     text NOT NULL CHECK (action IN ('recebido', 'apto_alterado', 'entregue', 'devolvido', 'cancelado', 'reparo')),
  detail     text CHECK (length(detail) <= 200),
  UNIQUE (condo_id, id),
  FOREIGN KEY (condo_id, package_id) REFERENCES packages (condo_id, id) ON DELETE CASCADE,
  FOREIGN KEY (condo_id, user_id) REFERENCES users (condo_id, id) ON DELETE SET NULL (user_id)
);
CREATE INDEX package_events_by_package ON package_events (condo_id, package_id, at);

-- Telefones por apto (até 2, validados pelo domínio). Nunca entram no CSV.
CREATE TABLE contacts (
  condo_id   uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  block      text NOT NULL DEFAULT '' CHECK (length(block) <= 20),
  unit       text NOT NULL CHECK (length(unit) BETWEEN 1 AND 20),
  entries    jsonb NOT NULL CHECK (jsonb_typeof(entries) = 'array' AND jsonb_array_length(entries) BETWEEN 1 AND 2),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  PRIMARY KEY (condo_id, block, unit),
  FOREIGN KEY (condo_id, updated_by) REFERENCES users (condo_id, id) ON DELETE SET NULL (updated_by)
);

-- Convites de morador (fase própria): só o sha256 do código, uso único.
CREATE TABLE resident_invites (
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  condo_id   uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  code_hash  bytea NOT NULL UNIQUE CHECK (length(code_hash) = 32),
  block      text NOT NULL DEFAULT '' CHECK (length(block) <= 20),
  unit       text NOT NULL CHECK (length(unit) BETWEEN 1 AND 20),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  used_by    uuid,
  revoked_at timestamptz,
  PRIMARY KEY (id),
  UNIQUE (condo_id, id),
  FOREIGN KEY (condo_id, created_by) REFERENCES users (condo_id, id) ON DELETE SET NULL (created_by),
  FOREIGN KEY (condo_id, used_by) REFERENCES users (condo_id, id) ON DELETE SET NULL (used_by)
);

-- Auditoria encadeada por hash (S6): uma cadeia por condomínio e uma da instalação (condo_id nulo, só o suporte grava).
-- seq, prev_hash, hash e at são sempre calculados pelo gatilho. Ids de usuário ficam sem FK: um SET NULL quebraria a cadeia.
CREATE TABLE audit_log (
  id            bigserial PRIMARY KEY,
  condo_id      uuid REFERENCES condos ON DELETE CASCADE,
  seq           bigint NOT NULL DEFAULT 0,
  at            timestamptz NOT NULL DEFAULT now(),
  actor_kind    text NOT NULL CHECK (actor_kind IN ('usuario', 'suporte', 'sistema')),
  actor_user_id uuid,
  actor_support text CHECK (actor_support ~ '^[A-Za-z0-9 ._@-]{1,60}$'),
  action        text NOT NULL CHECK (action ~ '^[a-z0-9-]{1,60}$'),
  target_user_id uuid,
  meta          jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(meta) = 'object' AND length(meta::text) <= 4096),
  prev_hash     bytea NOT NULL DEFAULT '\x'::bytea,
  hash          bytea NOT NULL DEFAULT '\x'::bytea,
  CHECK ((actor_kind = 'suporte') = (actor_support IS NOT NULL))
);
CREATE UNIQUE INDEX audit_log_chain ON audit_log (condo_id, seq) WHERE condo_id IS NOT NULL;
CREATE UNIQUE INDEX audit_log_chain_install ON audit_log (seq) WHERE condo_id IS NULL;

-- Só logins (S11), desligada por padrão (instance_settings.access_log). Retenção de 6 meses, expurgada pelo portaria_maint.
-- A API não tem privilégio aqui: grava só por auth_ok e auth_fail.
CREATE TABLE access_log (
  id       bigserial PRIMARY KEY,
  condo_id uuid NOT NULL,
  user_id  uuid NOT NULL,
  at       timestamptz NOT NULL DEFAULT now(),
  ok       boolean NOT NULL,
  ip       text NOT NULL CHECK (length(ip) <= 64)  -- IP completo com porta
);
CREATE INDEX access_log_by_at ON access_log (at);

-- RLS: toda tabela com condo_id (em `condos`, o próprio id). FORCE vale também para o dono.
DO $$
DECLARE
  t text;
  col text;
  cond text;
BEGIN
  FOREACH t IN ARRAY ARRAY['condos', 'units', 'users', 'sessions', 'signatures', 'packages', 'package_events',
                           'contacts', 'resident_invites', 'audit_log', 'access_log'] LOOP
    col := CASE WHEN t = 'condos' THEN 'id' ELSE 'condo_id' END;
    cond := format($f$%I = NULLIF(current_setting('app.condo_id', true), '')::uuid$f$, col);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY condo_isolation ON %I USING (%s) WITH CHECK (%s)', t, cond, cond);
  END LOOP;
END $$;

-- A API nunca escreve linha de suporte na auditoria (nem passando o condo_id certo).
CREATE POLICY audit_no_support ON audit_log AS RESTRICTIVE FOR INSERT WITH CHECK (actor_kind <> 'suporte');

-- Cadeia: h = sha256(h_anterior || linha canônica). Início da cadeia: 32 bytes zero.
-- A linha canônica é um array JSON (sem separador ambíguo; nulo é null).
CREATE FUNCTION audit_line_hash(r audit_log) RETURNS bytea
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT sha256(r.prev_hash || convert_to(jsonb_build_array(
    r.seq,
    r.condo_id,
    to_char(r.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
    r.actor_kind,
    r.actor_user_id,
    r.actor_support,
    r.action,
    r.target_user_id,
    r.meta)::text, 'UTF8'))
$$;

CREATE FUNCTION audit_chain_trg() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_seq  bigint;
  v_hash bytea;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(coalesce(NEW.condo_id::text, 'instalacao'), 727028));
  IF NEW.condo_id IS NULL THEN
    SELECT a.seq, a.hash INTO v_seq, v_hash FROM public.audit_log a WHERE a.condo_id IS NULL ORDER BY a.seq DESC LIMIT 1;
  ELSE
    SELECT a.seq, a.hash INTO v_seq, v_hash FROM public.audit_log a WHERE a.condo_id = NEW.condo_id ORDER BY a.seq DESC LIMIT 1;
  END IF;
  NEW.seq := coalesce(v_seq, 0) + 1;
  NEW.prev_hash := coalesce(v_hash, decode(repeat('00', 32), 'hex'));
  NEW.at := clock_timestamp();
  NEW.hash := public.audit_line_hash(NEW);
  RETURN NEW;
END $$;

CREATE TRIGGER audit_chain BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_chain_trg();

-- Verificador: devolve o seq da primeira linha inconsistente (início da cadeia, hash, encadeamento ou salto de seq),
-- ou nulo se íntegra. A primeira linha tem de ser a p_from_seq (com 1, também com prev_hash zerado): apagar a linha 1
-- é detectado. Depois de um expurgo de linhas antigas (PR 2c), quem chama passa o seq âncora.
-- Roda com os privilégios de quem chama: a API chama dentro de withCondo (só enxerga o próprio condomínio);
-- a cadeia da instalação (condo nulo) só o suporte vê. Apagar linhas do FIM não é detectável aqui: por isso a
-- "cabeça" (audit_head) é mostrada ao síndico para ele anotar.
CREATE FUNCTION audit_verify(p_condo uuid, p_from_seq bigint DEFAULT 1) RETURNS bigint
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  r public.audit_log;
  v_prev_seq bigint;
  v_prev_hash bytea;
BEGIN
  FOR r IN SELECT * FROM public.audit_log a WHERE a.condo_id IS NOT DISTINCT FROM p_condo ORDER BY a.seq LOOP
    IF v_prev_seq IS NULL AND (r.seq <> p_from_seq OR (p_from_seq = 1 AND r.prev_hash <> decode(repeat('00', 32), 'hex'))) THEN
      RETURN p_from_seq;  -- a linha de início sumiu ou foi trocada
    END IF;
    IF v_prev_seq IS NOT NULL AND (r.seq <> v_prev_seq + 1 OR r.prev_hash <> v_prev_hash) THEN
      RETURN r.seq;
    END IF;
    IF r.hash <> public.audit_line_hash(r) THEN
      RETURN r.seq;
    END IF;
    v_prev_seq := r.seq;
    v_prev_hash := r.hash;
  END LOOP;
  RETURN NULL;
END $$;

-- Cabeça da cadeia: número da última linha e os 16 últimos caracteres (hex) do hash.
CREATE FUNCTION audit_head(p_condo uuid) RETURNS TABLE (seq bigint, head text)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RETURN QUERY
    SELECT a.seq, right(encode(a.hash, 'hex'), 16) FROM public.audit_log a
     WHERE a.condo_id IS NOT DISTINCT FROM p_condo ORDER BY a.seq DESC LIMIT 1;
END $$;

-- Funções de autenticação (S2). SECURITY DEFINER, dono portaria_maint (BYPASSRLS), search_path fixo, EXECUTE só para a API.
-- O hash da senha sai por aqui, só para a comparação na API; nenhum SELECT a devolve.
-- p_ip_prefix (/24 ou /64 calculado pela API) é obrigatório e não vazio: sem ele o bloqueio por (conta, prefixo) não existe.

-- Usuário pelo nome (já normalizado). Sem linha = não existe. Com o par (conta, prefixo) travado, o hash vem nulo
-- (o bloqueio vale antes de gastar CPU com o scrypt). Para usuário inexistente use auth_lock_state.
CREATE FUNCTION auth_login(p_username text, p_ip_prefix text)
RETURNS TABLE (user_id uuid, condo_id uuid, role text, name text, password_hash text, must_change_password boolean,
               temp_password_expires_at timestamptz, active boolean, condo_status text, locked_until timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF coalesce(p_ip_prefix, '') = '' THEN
    RAISE EXCEPTION 'ip_prefix_obrigatorio' USING ERRCODE = 'PA003';
  END IF;
  RETURN QUERY
    SELECT u.id, u.condo_id, u.role, u.name,
           CASE WHEN lf.locked_until > now() THEN NULL ELSE u.password_hash END,
           u.must_change_password, u.temp_password_expires_at, u.active, c.status, lf.locked_until
      FROM public.users u
      JOIN public.condos c ON c.id = u.condo_id
      LEFT JOIN public.login_failures lf ON lf.username = u.username AND lf.ip_prefix = p_ip_prefix
     WHERE u.username = p_username;
END $$;

-- Até quando o par (usuário digitado, prefixo) está travado; nulo se livre. Vale para usuário que não existe também.
CREATE FUNCTION auth_lock_state(p_username text, p_ip_prefix text) RETURNS timestamptz
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_until timestamptz;
BEGIN
  IF coalesce(p_ip_prefix, '') = '' THEN
    RAISE EXCEPTION 'ip_prefix_obrigatorio' USING ERRCODE = 'PA003';
  END IF;
  SELECT lf.locked_until INTO v_until FROM public.login_failures lf
   WHERE lf.username = p_username AND lf.ip_prefix = p_ip_prefix AND lf.locked_until > now();
  RETURN v_until;
END $$;

-- Sessão pelo sha256 do token. Sem linha = inexistente ou vencida no limite absoluto. A inatividade (auto_lock_minutes
-- contra last_seen_at) quem julga é a API. Não renova nada (S3).
CREATE FUNCTION auth_session(p_token_hash bytea)
RETURNS TABLE (user_id uuid, condo_id uuid, username text, name text, role text, block text, unit text,
               must_change_password boolean, active boolean, condo_status text, auto_lock_minutes int,
               created_at timestamptz, last_seen_at timestamptz, expires_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RETURN QUERY
    SELECT u.id, u.condo_id, u.username, u.name, u.role, u.block, u.unit, u.must_change_password, u.active,
           c.status, c.auto_lock_minutes, s.created_at, s.last_seen_at, s.expires_at
      FROM public.sessions s
      JOIN public.users u ON u.id = s.user_id AND u.condo_id = s.condo_id
      JOIN public.condos c ON c.id = s.condo_id
     WHERE s.token_hash = p_token_hash AND s.expires_at > now();
END $$;

-- Erro de senha, de conta existente ou não (mesmo caminho: o tempo e o limite não denunciam quem existe).
-- Por par (usuário digitado, prefixo): 5 erros = 1 min, dobrando até 15 min, sem trava permanente; a contagem recomeça
-- depois de 1 h sem erro. account_ceiling = true quando a soma dos erros da conta na última hora (todos os prefixos)
-- chega a 100: a API grava o alerta `login-ataque`; não tranca ninguém. O access_log (se ligado) só registra conta que existe.
CREATE FUNCTION auth_fail(p_username text, p_ip_prefix text, p_ip text DEFAULT NULL)
RETURNS TABLE (locked_until timestamptz, account_ceiling boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_failures int;
  v_until    timestamptz;
  v_total    bigint;
  v_user     uuid;
  v_condo    uuid;
BEGIN
  IF coalesce(p_ip_prefix, '') = '' THEN
    RAISE EXCEPTION 'ip_prefix_obrigatorio' USING ERRCODE = 'PA003';
  END IF;
  INSERT INTO public.login_failures AS lf (username, ip_prefix, failures, last_at)
  VALUES (p_username, p_ip_prefix, 1, now())
  ON CONFLICT (username, ip_prefix) DO UPDATE
    SET failures = CASE WHEN lf.last_at < now() - interval '1 hour' THEN 1 ELSE lf.failures + 1 END,
        last_at = now()
  RETURNING lf.failures INTO v_failures;
  IF v_failures >= 5 THEN
    v_until := now() + least(power(2, least(v_failures - 5, 4)), 15)::int * interval '1 minute';
  END IF;
  UPDATE public.login_failures lf SET locked_until = v_until WHERE lf.username = p_username AND lf.ip_prefix = p_ip_prefix;
  SELECT coalesce(sum(lf.failures), 0) INTO v_total FROM public.login_failures lf
   WHERE lf.username = p_username AND lf.last_at > now() - interval '1 hour';
  IF p_ip IS NOT NULL AND (SELECT s.access_log FROM public.instance_settings s) THEN
    SELECT u.id, u.condo_id INTO v_user, v_condo FROM public.users u WHERE u.username = p_username;
    IF FOUND THEN
      INSERT INTO public.access_log (condo_id, user_id, ok, ip) VALUES (v_condo, v_user, false, p_ip);
    END IF;
  END IF;
  RETURN QUERY SELECT v_until, v_total >= 100;
END $$;

-- Login certo: cria a sessão (no máximo 5 por usuário: a mais antiga cai) e zera só o par (conta, prefixo).
-- Recusa usuário desativado, condomínio suspenso, par travado e senha provisória vencida (a API checa antes; aqui é a
-- segunda barreira). p_ip só é gravado com instance_settings.access_log ligado.
CREATE FUNCTION auth_ok(p_user_id uuid, p_token_hash bytea, p_expires_at timestamptz, p_ip_prefix text, p_ip text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_condo    uuid;
  v_username text;
  v_must     boolean;
  v_temp_exp timestamptz;
BEGIN
  IF coalesce(p_ip_prefix, '') = '' THEN
    RAISE EXCEPTION 'ip_prefix_obrigatorio' USING ERRCODE = 'PA003';
  END IF;
  SELECT u.condo_id, u.username, u.must_change_password, u.temp_password_expires_at
    INTO v_condo, v_username, v_must, v_temp_exp
    FROM public.users u JOIN public.condos c ON c.id = u.condo_id
   WHERE u.id = p_user_id AND u.active AND c.status = 'ativo';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'usuario_indisponivel' USING ERRCODE = 'PA001';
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

-- Gravação ou interação: renova a inatividade (S3). Os GETs não chamam. Só renova sessão ainda válida (limite absoluto e
-- inatividade do condomínio); devolve false se já venceu (a API responde 401).
CREATE FUNCTION auth_touch(p_token_hash bytea) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE public.sessions s SET last_seen_at = now()
    FROM public.condos c
   WHERE s.token_hash = p_token_hash AND c.id = s.condo_id
     AND s.expires_at > now()
     AND s.last_seen_at > now() - c.auto_lock_minutes * interval '1 minute';
  RETURN FOUND;
END $$;

CREATE FUNCTION auth_logout(p_token_hash bytea) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  DELETE FROM public.sessions s WHERE s.token_hash = p_token_hash;
END $$;

-- Derruba as sessões de um usuário (troca de senha, papel, desativação), menos p_keep. Só do condomínio da transação:
-- sem app.condo_id (fora de withCondo) é erro, não "zero linhas".
CREATE FUNCTION auth_drop_sessions(p_user_id uuid, p_keep bytea DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_condo uuid := NULLIF(current_setting('app.condo_id', true), '')::uuid;
BEGIN
  IF v_condo IS NULL THEN
    RAISE EXCEPTION 'condo_ausente' USING ERRCODE = 'PA002';
  END IF;
  DELETE FROM public.sessions s
   WHERE s.user_id = p_user_id AND s.condo_id = v_condo AND (p_keep IS NULL OR s.token_hash <> p_keep);
END $$;

-- Expurgo (só portaria_maint; o job é do PR 2c): erros de senha sem atividade há mais de 1 dia. Devolve quantas linhas saíram.
CREATE FUNCTION maint_purge_login_failures() RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_n bigint;
BEGIN
  DELETE FROM public.login_failures lf WHERE lf.last_at < now() - interval '1 day';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

-- Privilégios. Só com os papéis do deploy/roles.sql e no schema public (testes com schema próprio e dev ficam de fora).
-- Tudo explícito: não depende dos default privileges do roles.sql.
DO $$
DECLARE
  t text;
  f regprocedure;
BEGIN
  IF current_schema() <> 'public' OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_app') THEN
    RAISE NOTICE 'papel portaria_app ausente ou schema diferente de public: privilégios não aplicados';
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_maint') THEN
    RAISE EXCEPTION 'papel portaria_maint ausente: rode deploy/roles.sql (com maint_pw) antes desta migration';
  END IF;

  FOREACH t IN ARRAY ARRAY['condos', 'units', 'users', 'sessions', 'login_failures', 'instance_settings', 'signatures', 'packages',
                           'package_events', 'contacts', 'resident_invites', 'audit_log', 'access_log'] LOOP
    EXECUTE format('REVOKE ALL ON %I FROM portaria_app', t);
    -- Sem TRUNCATE e sem REFERENCES/TRIGGER: o expurgo só precisa de DML.
    EXECUTE format('REVOKE ALL ON %I FROM portaria_maint', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO portaria_maint', t);
  END LOOP;
  GRANT USAGE ON SEQUENCE package_events_id_seq, audit_log_id_seq, access_log_id_seq TO portaria_maint;
  -- access_log só se grava por auth_ok/auth_fail: nem a sequence é da API (os default privileges dariam USAGE).
  REVOKE ALL ON SEQUENCE access_log_id_seq FROM portaria_app;

  -- Criar e apagar condomínio é com o suporte; a API só lê e ajusta retenção e bloqueio.
  GRANT SELECT, UPDATE (name, retention_days, auto_lock_minutes) ON condos TO portaria_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON units, contacts TO portaria_app;
  -- password_hash: a API grava, mas não lê (a comparação usa auth_login). Por isso SELECT * em users falha: liste as colunas.
  GRANT SELECT (id, condo_id, username, name, role, block, unit, must_change_password, temp_password_expires_at, active,
                created_by, created_at, deactivated_at) ON users TO portaria_app;
  GRANT INSERT ON users TO portaria_app;
  GRANT UPDATE (name, role, block, unit, password_hash, must_change_password, temp_password_expires_at, active, deactivated_at)
    ON users TO portaria_app;
  -- Sem DELETE: encomenda e assinatura saem pelo expurgo (portaria_maint), que leva os eventos em cascata.
  -- UPDATE por coluna: só o que as rotas mudam (corrigir apto, baixar, devolver/cancelar). Novas colunas: migration nova.
  GRANT SELECT, INSERT ON packages, resident_invites TO portaria_app;
  GRANT UPDATE (block, unit, status, delivered_at, delivered_by, picked_up_by, signature_id, closed_reason, updated_at) ON packages TO portaria_app;
  GRANT UPDATE (used_at, used_by, revoked_at) ON resident_invites TO portaria_app;
  GRANT SELECT, INSERT ON signatures TO portaria_app;
  -- Só acréscimo.
  GRANT SELECT, INSERT ON package_events, audit_log TO portaria_app;
  GRANT USAGE ON SEQUENCE package_events_id_seq, audit_log_id_seq TO portaria_app;

  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND (p.proname LIKE 'auth\_%' OR p.proname LIKE 'audit\_%' OR p.proname LIKE 'maint\_%') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;

  -- Para ser dono de função, o maint precisa de CREATE no schema (regra do ALTER FUNCTION ... OWNER TO). Só durante esta
  -- migration: o roles.sql não concede e o fim do bloco revoga.
  GRANT CREATE ON SCHEMA public TO portaria_maint;
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'auth\_%' LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO portaria_maint', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO portaria_app', f);
  END LOOP;
  -- O gatilho da cadeia lê todas as linhas da cadeia, e o expurgo roda sem a API: também são do maint.
  ALTER FUNCTION audit_chain_trg() OWNER TO portaria_maint;
  ALTER FUNCTION maint_purge_login_failures() OWNER TO portaria_maint;
  REVOKE CREATE ON SCHEMA public FROM portaria_maint;
  GRANT EXECUTE ON FUNCTION audit_verify(uuid, bigint), audit_head(uuid), audit_line_hash(audit_log) TO portaria_app, portaria_maint;
  GRANT EXECUTE ON FUNCTION maint_purge_login_failures() TO portaria_maint;
END $$;
