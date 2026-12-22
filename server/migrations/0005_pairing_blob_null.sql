-- ID-037: o blob do pareamento (M embrulhado com Kp, derivada de S) deixa de existir assim que o pareamento vence ou
-- é entregue e passa a carência; o QR vazado só vale enquanto o blob existir. Por isso a coluna aceita NULL.
-- `synced`: o aparelho já fez push ou pull? A limpeza revoga o aparelho entregue que nunca sincronizou.
ALTER TABLE pairings ALTER COLUMN blob DROP NOT NULL;
ALTER TABLE devices ADD COLUMN synced boolean NOT NULL DEFAULT false;
