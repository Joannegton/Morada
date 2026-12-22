-- Cadastro idempotente: o código `enroll` consumido guarda o condomínio que criou, para que a repetição do mesmo
-- pedido (resposta perdida) só valha para esse condomínio. Coluna nova: os privilégios da tabela continuam valendo.
ALTER TABLE cli_codes ADD COLUMN used_by_condo uuid;
