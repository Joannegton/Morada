-- ID-034: o resultado do pareamento (blob embrulhado para a chave efêmera de B) é marcado como entregue em vez de apagado.
-- O mesmo aparelho reivindicado pode buscar de novo até 1 h depois da primeira entrega; a limpeza apaga depois.
-- Coluna nova: os privilégios da tabela (inclusive os do portaria_app) continuam valendo, e security_events não muda.
ALTER TABLE pairings ADD COLUMN delivered_at timestamptz;
