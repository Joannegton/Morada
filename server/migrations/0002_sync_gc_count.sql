-- ID-033: contador de registros por condomínio (cota de 300 mil sem count(*)) e índice do GC de tombstones.
-- records_count é mantido pelo push e pelo GC, sempre sob o FOR UPDATE do condomínio.
ALTER TABLE condos ADD COLUMN records_count bigint NOT NULL DEFAULT 0 CHECK (records_count >= 0);
UPDATE condos c SET records_count = (SELECT count(*) FROM records r WHERE r.condo_id = c.id);

-- Só tombstones: o GC varre por data de exclusão sem tocar nos registros vivos.
CREATE INDEX records_gc ON records (deleted_on, condo_id) WHERE deleted;
