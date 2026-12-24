-- Fim da sincronização de ponta a ponta (ID-012, substituída pelo servidor central; PR 2b).
-- Eram blobs cifrados que o servidor não lê: não há o que converter. O app antigo só fala com o servidor antigo.
DROP TABLE IF EXISTS pairings, records, security_events, devices, cli_codes, journal_state, sync_condos CASCADE;
DROP FUNCTION IF EXISTS journal_state_monotonic();
