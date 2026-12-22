-- ID-041: o último `seq` do diário de segurança que este banco já conhece, gravado na MESMA transação do `intent`
-- (journaled). Serve à restauração: um dump com `seq` maior que o do diário é mais novo que ele, então o diário não
-- cobre o dump e a reaplicação seria insegura (restore-journal recusa o modo `journal`).
-- Uma linha só. A API só lê e atualiza (nunca insere nem apaga).
CREATE TABLE journal_state (
  id  boolean PRIMARY KEY DEFAULT true CHECK (id),
  seq bigint NOT NULL DEFAULT 0
);
INSERT INTO journal_state (id, seq) VALUES (true, 0);

-- O `seq` nunca regride, nem por quem tem UPDATE (a API): o trigger é do dono, e a API não consegue desativá-lo.
CREATE FUNCTION journal_state_monotonic() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.seq < OLD.seq THEN
    RAISE EXCEPTION 'journal_state.seq não pode regredir (% -> %)', OLD.seq, NEW.seq;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER journal_state_monotonic BEFORE UPDATE ON journal_state
  FOR EACH ROW EXECUTE FUNCTION journal_state_monotonic();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portaria_app') THEN
    REVOKE INSERT, DELETE ON journal_state FROM portaria_app;
  END IF;
END
$$;
