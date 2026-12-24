# Guia de operação

Para quem opera o servidor (o "suporte"). A instalação está em `docs/deploy-vps.md`; os comandos de suporte, em `docs/suporte-cli.md`. Este guia é a **rotina**: o que fazer e quando. Quem opera lê todos os dados de todos os condomínios (ver "Texto honesto" no `README.md`): trabalhe como quem tem essa responsabilidade.

Comandos a partir de `server/deploy/` na VPS, com `SUPPORT_OPERATOR` e o alias `sup` do `docs/suporte-cli.md`.

## Rotina

| Quando | O que | Como |
|---|---|---|
| Todo dia (automático) | Backup cifrado | serviço `backup`, 03:00 UTC, 7 diários e 4 semanais (até 30 dias) |
| Todo dia (automático) | Expurgo | cron do host: `docker compose run --rm -T support expurgar --por expurgo-diario` (`docs/deploy-vps.md`, item 9) |
| Toda semana | Conferir saúde | `docker compose ps` (tudo `healthy`), `curl https://SEU_DOMINIO/healthz`, e o `.dump.age` mais novo em `backups/daily` com menos de 26 h |
| Toda semana | Cópia externa | conferir que os `.dump.age` novos chegaram ao destino (se usa `offsite`) |
| Todo mês | Auditoria | verificar as cadeias e anotar a cabeça fora da VPS (abaixo) |
| Todo mês | Atualizar imagens | checklist de `server/README.md`, seção "Atualização das imagens" |
| Todo trimestre | Restauração de teste | `docs/deploy-vps.md`, item 10, com **as duas** chaves privadas |
| Sob pedido | Titular, fim de contrato, troca de síndico | `docs/suporte-cli.md` |

## Backups

- Dumps sempre cifrados com `age`. A chave privada **não** está na VPS e existe em 2 cópias, em lugares separados. Perder as duas é perder a restauração.
- O dump feito antes de cada restauração também é cifrado (`backups/pre-restauracao-*.dump.age`, 7 dias).
- Cópias ficam até 30 dias, **inclusive a cópia externa**: configure no destino a exclusão após 30 dias (`docs/deploy-vps.md`, item 9). Registro apagado continua nelas até sair da retenção: diga esse prazo a quem pedir exclusão.
- O volume do Postgres fica em claro se o provedor não cifrar o disco. Pergunte ao provedor e trate snapshots dele como dados sensíveis.

## Restauração

Roteiro e comandos em `docs/deploy-vps.md`, item 10 (e `server/README.md`, "Restaurar"). Em incidente real, use o **caminho B** (a chave nunca chega à VPS). Depois de restaurar: `/healthz` verde, entrar com o síndico, `auditoria verificar --condo todas` e registrar a operação (abaixo). As sessões antigas caem sozinhas.

## Atualização

1. Imagens: checklist mensal do `server/README.md`. Postgres 17 para 18 exige dump e restauração.
2. Aplicação: `git pull`, `docker compose up -d --build`, `docker compose --profile support build support`. As migrations rodam sozinhas e são registradas com checksum.
3. Confirme `/healthz`, `docker compose ps` e uma entrada real (síndico de teste). Se algo der errado, restaure o último dump.
4. Aparelhos antigos que abrirem a versão nova apagam sozinhos o cache e os dados locais da versão anterior (S1); não há ação do suporte.

## Expurgo

`expurgar` roda todo dia e apaga: encomendas baixadas depois do prazo do condomínio (`retention_days`, padrão 180), com eventos e assinaturas; pendentes nunca; auditoria depois de 365 dias; sessões e convites vencidos. Confira o `expurgo.log` na semana: linha ausente significa cron parado. Apagar não é imediato no disco: tuplas mortas até o VACUUM e cópias por até 30 dias.

## Verificação da auditoria

```sh
sup auditoria verificar --condo todas --por "$SUPPORT_OPERATOR"     # código 1 se alguma cadeia estiver inconsistente
sup auditoria --condo instalacao --por "$SUPPORT_OPERATOR"          # mostra a cabeça (linha e últimos 16 caracteres do hash)
```

Anote a cabeça da cadeia da instalação (data, linha, hash) **fora da VPS**, todo mês: é o que revela uma cadeia refeita. Cadeia inconsistente é incidente (abaixo). A auditoria protege contra erro e dá transparência ao síndico; não protege contra operador mal-intencionado.

## Atendimento a titulares (LGPD)

1. O titular (morador ou porteiro) pede ao **síndico**, que é o controlador. O suporte só age por instrução **registrada** do síndico, com referência sem dado pessoal (`--pedido`).
2. Confirmar o que existe: `titular consultar`. Entregar: `titular exportar` (cifrado, por canal seguro ao síndico, que confere a identidade). Corrigir ou excluir: `titular anonimizar`, `titular excluir`, `excluir-registro`, todos com confirmação dupla.
3. Prazo de resposta: combine com o síndico (a lei fala em prazo curto; a regulamentação da ANPD define os detalhes). Registre data do pedido e da resposta.
4. Informe que cópias de segurança guardam o dado por até 30 dias.
5. A administração do condomínio já apaga telefones, desativa moradores e corrige nomes pela própria tela; o suporte entra no que ela não alcança.

## Plano de incidente

Suspeita de vazamento, acesso indevido, cadeia de auditoria inconsistente, VPS ou laptop de suporte comprometido, perda da chave privada de backup:

1. **Conter (primeiras horas):** se a VPS pode estar comprometida, `docker compose stop caddy` (tira do ar), troque as chaves SSH e as senhas em `secrets/`. Se foi o laptop, revogue a chave FIDO2 na VPS. Não apague nada: preserve logs e a cadeia de auditoria.
2. **Avaliar:** quais condomínios, quais dados (nomes, assinaturas, telefones, hashes de senha), desde quando. A trilha de `audit_log` e `package_events` ajuda; os logs do servidor não têm IP nem dado pessoal.
3. **Restaurar em limpo se preciso:** VPS nova, dump anterior ao incidente pelo caminho B, senhas novas.
4. **Derrubar sessões e senhas:** redefina as senhas da equipe afetada (senha provisória, 72 h; derruba as sessões).
5. **Comunicar:** o síndico de cada condomínio afetado (controlador) imediatamente e por escrito. Cabe ao controlador comunicar a ANPD e os titulares em prazo razoável (a regulamentação da ANPD indica 3 dias úteis para incidente que possa causar dano relevante); o operador entrega os fatos para isso.
6. **Registrar:** data e hora, o que se sabe, o que foi feito, quem foi avisado e quando. Revise a causa e o que muda.

Perdeu uma cópia da chave de backup: gere par novo, troque `age-recipients.txt`, descarte os dumps antigos quando houver novos. Perdeu as duas: faça um dump novo agora, com chave nova, e guarde as duas cópias.

## Registro das operações de tratamento (LGPD, art. 37)

Mantenha um arquivo (fora do repositório) por condomínio, atualizado a cada mudança. Modelo:

| Campo | Conteúdo |
|---|---|
| Controlador | condomínio, representante (síndico), contato |
| Operador | quem opera o servidor e o suporte, contato |
| Suboperador | provedor da VPS (país do datacenter), provedor da cópia externa, se houver |
| Finalidade | registrar recebimento e retirada de encomendas na portaria |
| Base legal | execução da gestão condominial / legítimo interesse; telefones por consentimento |
| Titulares | moradores, porteiros e demais da equipe |
| Dados | apto, bloco, nome na etiqueta (opcional), código, quem retirou, assinatura, telefones opcionais; da equipe: nome, usuário, hash da senha, trilha de ações; tentativas de login que falharam (usuário digitado e prefixo de rede /24 ou /64, por 1 dia) |
| Compartilhamento | nenhum além dos suboperadores acima |
| Retenção | encomendas baixadas: `retention_days`; telefones: até apagar; auditoria: 365 dias; backups: 30 dias, cópia externa também 30 dias (configurada no destino) |
| Segurança | resumo do `README.md` (senhas com scrypt, RLS, backups cifrados, SSH FIDO2) |
| Transferência internacional | sim ou não, e onde |
| Histórico | data, mudança, quem fez |

Cada operação de suporte já fica no `audit_log`; o registro acima é a descrição do tratamento, não substitui a auditoria.
