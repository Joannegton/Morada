-- PR 7 (ID-090): o botão "Avisar" deixa um evento `aviso` na trilha da encomenda (quem avisou e quando; nunca o telefone),
-- para que receber -> avisar -> desfazer fique registrado. Só amplia a lista de ações permitidas.
ALTER TABLE package_events DROP CONSTRAINT package_events_action_check;
ALTER TABLE package_events ADD CONSTRAINT package_events_action_check
  CHECK (action IN ('recebido', 'apto_alterado', 'entregue', 'devolvido', 'cancelado', 'reparo', 'aviso'));
