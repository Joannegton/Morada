-- ID-039: `POST /v1/recovery/open` entrega o blob (M embrulhado) a quem tem o código sem consumi-lo. Cada abertura bem-sucedida
-- deixa um evento de segurança `recovery-opened` (sem diário), para a tela Segurança mostrar a consulta.
ALTER TABLE security_events DROP CONSTRAINT security_events_type_check;
ALTER TABLE security_events ADD CONSTRAINT security_events_type_check CHECK (type IN (
  'device-added', 'device-revoked', 'device-left', 'pairing-rejected', 'pairing-expired',
  'recovery-created', 'recovery-changed', 'recovery-used', 'recovery-reset', 'recovery-opened',
  'key-rotated', 'condo-reenrolled', 'restore-applied'));
