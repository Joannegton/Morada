-- Esquema inicial da sincronização (docs/arquitetura-sync.md rev. 3, seção 4.1; limites da seção 7).
-- O servidor guarda só blobs cifrados e metadados mínimos, sem dado pessoal.
-- schema_migrations é criada pelo runner (com checksum), não aqui.
-- Ainda não publicada: pode ser editada até o primeiro deploy. Depois, só migrations novas.

-- Códigos de uso único gerados pela CLI.
CREATE TABLE cli_codes (
  code_hash  bytea PRIMARY KEY CHECK (length(code_hash) = 32),  -- sha256
  purpose    text NOT NULL CHECK (purpose IN ('enroll', 'reenroll', 'rotation')),
  condo_id   uuid,                                               -- nulo só em 'enroll'
  expires_at timestamptz NOT NULL,
  used       boolean NOT NULL DEFAULT false,
  CHECK ((purpose = 'enroll') = (condo_id IS NULL))
);

CREATE TABLE condos (
  id                    uuid PRIMARY KEY,
  epoch                 uuid NOT NULL DEFAULT gen_random_uuid(),  -- trocado na restauração do dump e na rotação
  key_id                bytea NOT NULL CHECK (length(key_id) = 16),
  rev                   bigint NOT NULL DEFAULT 0,                -- contador por condomínio
  gc_rev                bigint NOT NULL DEFAULT 0,                -- tombstones com rev <= gc_rev já foram apagados
  bytes_used            bigint NOT NULL DEFAULT 0,
  recovery_auth_hash    bytea UNIQUE CHECK (length(recovery_auth_hash) = 32),
  recovery_blob         bytea CHECK (length(recovery_blob) <= 512),
  recovery_reset_device uuid,                                     -- criador ao criar o código
  last_rotation_id      uuid,                                     -- idempotência da rotação
  created_on            date NOT NULL DEFAULT current_date
);

CREATE TABLE devices (
  id             uuid PRIMARY KEY,
  condo_id       uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  token_hash     bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  label_blob     bytea CHECK (length(label_blob) <= 512),         -- nulo até o aparelho ter M
  pending        boolean NOT NULL DEFAULT false,                  -- pareamento aguardando confirmação
  created_on     date NOT NULL DEFAULT current_date,
  last_seen_on   date NOT NULL DEFAULT current_date,
  revoked_on     date,
  revoked_reason text CHECK (revoked_reason IN
                   ('revoked', 'key-rotated', 'left', 'pairing-rejected', 'pairing-expired', 'restore')),
  CHECK ((revoked_on IS NULL) = (revoked_reason IS NULL))
);
CREATE INDEX devices_by_condo ON devices (condo_id);

CREATE TABLE records (
  condo_id   uuid    NOT NULL REFERENCES condos ON DELETE CASCADE,
  rid        bytea   NOT NULL CHECK (length(rid) = 16),
  rev        bigint  NOT NULL,
  blob       bytea   NOT NULL,                                    -- iv(12) || ciphertext+tag
  deleted    boolean NOT NULL DEFAULT false,                      -- tombstone
  deleted_on date,
  PRIMARY KEY (condo_id, rid),
  -- Tombstone: exatamente 284 bytes. Registro vivo: de 540 a 262 172 bytes.
  CHECK ((deleted AND length(blob) = 284) OR (NOT deleted AND length(blob) BETWEEN 540 AND 262172)),
  CHECK (deleted = (deleted_on IS NOT NULL))
);
CREATE UNIQUE INDEX records_by_rev ON records (condo_id, rev);

CREATE TABLE pairings (
  id             uuid PRIMARY KEY,
  condo_id       uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  created_by     uuid NOT NULL REFERENCES devices,
  auth_hash      bytea NOT NULL UNIQUE CHECK (length(auth_hash) = 32),
  blob           bytea NOT NULL CHECK (length(blob) <= 512),
  expires_at     timestamptz NOT NULL,
  failures       int NOT NULL DEFAULT 0,
  claimed_device uuid REFERENCES devices,
  confirmed      boolean NOT NULL DEFAULT false
);
CREATE INDEX pairings_by_condo ON pairings (condo_id);

CREATE TABLE security_events (
  id            bigserial PRIMARY KEY,
  condo_id      uuid NOT NULL REFERENCES condos ON DELETE CASCADE,
  type          text NOT NULL CHECK (type IN (
                  'device-added', 'device-revoked', 'device-left', 'pairing-rejected', 'pairing-expired',
                  'recovery-created', 'recovery-changed', 'recovery-used', 'recovery-reset',
                  'key-rotated', 'condo-reenrolled', 'restore-applied')),
  via_recovery  boolean NOT NULL DEFAULT false,
  actor_device  uuid,
  target_device uuid,
  occurred_on   date NOT NULL DEFAULT current_date
);
CREATE INDEX security_events_by_condo ON security_events (condo_id, id);
CREATE INDEX security_events_by_day ON security_events (condo_id, occurred_on, type);

-- Privilégios mínimos da API sobre o que ela não deve reescrever (portaria_app existe em produção, via deploy/roles.sql;
-- em desenvolvimento e nos testes com PGlite o papel pode não existir). Os eventos de segurança são só de acréscimo
-- para a API; o expurgo de 365 dias fica para um passo com o dono do schema (ainda não implementado).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_app') THEN
    REVOKE UPDATE, DELETE ON security_events FROM portaria_app;
    REVOKE ALL ON schema_migrations FROM portaria_app;
  END IF;
END
$$;
