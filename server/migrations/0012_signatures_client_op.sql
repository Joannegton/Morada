-- PR 4 (S21): a retirada também é idempotente por clientOpId. O mesmo id com conteúdo diferente é conflito (409).
-- Colunas novas só no INSERT: o GRANT de portaria_apply_grants() em `signatures` já é da tabela inteira (SELECT, INSERT),
-- então a função não muda.
ALTER TABLE signatures
  ADD COLUMN client_op_id   uuid,
  ADD COLUMN client_op_hash bytea CHECK (length(client_op_hash) = 32),
  ADD CONSTRAINT signatures_client_op UNIQUE (condo_id, client_op_id),
  ADD CONSTRAINT signatures_client_op_pair CHECK ((client_op_id IS NULL) = (client_op_hash IS NULL));
