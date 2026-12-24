# Guia da CLI de suporte (ID-091)

Suporte é por CLI via SSH, sem painel web. Todo comando roda no contêiner `support` (conecta como `portaria_maint`) e segue as regras do S6 e do S7:

- `--por "<operador>"` é **obrigatório** em todo comando, inclusive de leitura. Sem ele o comando recusa (código 2) e não toca no banco.
- Todo comando grava `audit_log` encadeado (`actor_kind='suporte'`), na mesma transação da ação. Leituras gravam a ação `leitura` com o nome do comando. Recusas depois de consultar o banco gravam `recusado` na cadeia da instalação.
- A auditoria protege contra erro e dá transparência; **não** protege contra um operador mal-intencionado com acesso ao servidor.
- Erros mostram só mensagem curta, sem dado pessoal. Erro de banco mostra só o código.
- Senha provisória: sorteada, aparece **uma vez** no stdout de quem rodou, vale 72 h e nunca vai para erro, log nem auditoria.

```sh
cd /home/suporte/portaria/server/deploy
export SUPPORT_OPERATOR=$(id -un)
alias sup='docker compose run --rm -T support'   # -T: sem TTY, para poder usar pipe
```

## Equipe e sessões

| Comando | Efeito |
|---|---|
| `condo criar --nome <nome>` / `condo listar` | cria / lista condomínios |
| `sindico criar --condo <id> --usuario <u> --nome <nome>` | primeiro síndico, com provisória |
| `sindico substituir --condo <id> --usuario <u> [--nome <nome>] [--antigo desativar\|rebaixar]` | novo síndico com provisória; o antigo é desativado (padrão) ou rebaixado a subsíndico; as sessões dele caem. `--nome` só é opcional se a pessoa já existe no condomínio. `sindico trocar` é sinônimo |
| `senha redefinir --usuario <u>` | nova provisória; derruba as sessões da pessoa |
| `usuario desbloquear --usuario <u>` | limpa o bloqueio de login |
| `sessoes derrubar --usuario <u>` ou `--condo <id>` | derruba as sessões de uma pessoa ou do condomínio |

## Condomínio: suspender, exportar, apagar (fim de contrato)

| Comando | Efeito |
|---|---|
| `condo suspender --condo <id>` / `condo reativar --condo <id>` | suspenso: login e sessões recebem 403 |
| `condo exportar --condo <id> [--para <chave age1...>]` | tudo do condomínio em JSON (inclui assinaturas em base64, sem hash de senha) |
| `condo apagar --condo <id> [--sem-exportacao] [--confirmar <código>]` | apaga tudo do condomínio |

**Exportar só sai pelo stdout**, nunca para arquivo na VPS (S6). Com `--para <chave pública age>` a saída é cifrada (age, em memória). Sem `--para` ela vai em claro para o terminal e a CLI avisa: em produção exporte sempre cifrado. A imagem do `support` é um estágio do mesmo Dockerfile da API com o `age` a mais (a `api` não o tem). Construa com `docker compose --profile support build support`. A CLI sonda `age --version` **antes** de ler o banco: sem o binário, recusa com código 2 e nada é lido nem auditado como leitura. O redirecionamento do stdout para arquivo (`> x.age`) só é aceitável depois de cifrado.

Roteiro de fim de contrato:

1. `condo suspender` (ou o contrato acabou e o acesso fecha).
2. `condo exportar` cifrado e entrega ao controlador (síndico) por canal seguro. Só conta a exportação cifrada que o age terminou com sucesso (`exportacao-entregue` com `cifrado=true` na auditoria); em claro não libera o apagamento.
3. Esperar **30 dias** suspenso.
4. `condo apagar --condo <id>`: sem `--confirmar` ele confere as pré-condições (suspenso há 30 dias e exportação **cifrada** entregue depois da suspensão; `--sem-exportacao` dispensa a segunda, fica registrado) e mostra o que apagaria, com um código. Repita com `--confirmar <código>`.
5. A cadeia de auditoria do condomínio some junto. Fica na cadeia da instalação a linha `condo-apagar` (id, contagens e a cabeça da cadeia apagada). Backups antigos ainda têm os dados até saírem da retenção (7 diários e 4 semanais, até 30 dias): informe esse prazo ao controlador.

## Pedidos de titulares (LGPD)

**Quem pede:** o titular pede ao **síndico** (controlador), e o suporte só age por instrução **registrada** do síndico. Todo comando desta seção exige `--pedido "<referência>"` (3 a 80 caracteres: letras, números e `. _ / # -`, sem espaço nem `@`; referência sem dado pessoal: protocolo, data, número do ofício), gravada na auditoria. Quem recebe o resultado é o síndico, que o entrega ao titular depois de conferir a identidade. O suporte não entrega a terceiros.

Sempre com `--condo <id>` e um alvo: `--usuario <u>` (pessoa) ou `--apto <n> [--bloco <b>]`. O apto é normalizado como no app (`0302` vira `302`, bloco em maiúsculas).

| Comando | Efeito |
|---|---|
| `titular consultar ...` | só contagens do que existe (nada de conteúdo) |
| `titular exportar ... [--para <chave age>]` | conteúdo, só stdout ou age. Pessoa: conta, eventos (sem o detalhe), encomendas que recebeu e retiradas que registrou (sem o nome dos destinatários), convites, acessos e ações na auditoria. Apto: encomendas com destinatário, eventos, assinaturas, telefones e **só a quantidade** de moradores (dados de outros moradores não saem) |
| `titular anonimizar --apto <n> [--bloco <b>] [--sem-apto] [--incluir-pendentes] [--contatos]` | nas encomendas **baixadas** do apto: código vira `ANON-<8 primeiros caracteres do id>`, datas ficam só com o dia, apaga nome do destinatário, quem retirou, motivo, detalhe dos eventos e assinaturas |
| `titular excluir --apto <n> [--bloco <b>] [--incluir-pendentes] [--contatos]` | apaga as encomendas baixadas do apto, com eventos e assinaturas |
| `excluir-registro --encomenda <id>` | apaga uma encomenda (S20), com eventos e assinatura |
| `access-log --condo <id> [--desde AAAA-MM-DD]` | IPs de login (S11), até 5000 por vez (acima disso avisa: use `--desde`). Vazio e desligado enquanto `ACCESS_LOG=off`. Também é por instrução do síndico, mas não tem `--pedido` |

**Pseudonimização, não anonimização plena:** sem `--sem-apto` o bloco e o apto continuam na encomenda, então a unidade ainda pode ser ligada a um morador por quem conhece o prédio. Com `--sem-apto` (não combina com `--incluir-pendentes`) bloco e apto também saem (o apto vira `ANON`), e as estatísticas por apto se perdem. Escolha conforme o pedido.

**Backups:** `anonimizar` e `excluir` não alcançam os backups já feitos. Os dados continuam neles até saírem da retenção (7 diários e 4 semanais, até 30 dias); informe esse prazo ao controlador e ao titular.

Critério dos pedidos de apto: **pendentes nunca são tocadas** sem `--incluir-pendentes` (a encomenda ainda precisa ser entregue); telefones só saem com `--contatos`. Moradores e a equipe são desativados pela administração do condomínio, não por estes comandos.

## Confirmação dupla (destrutivos)

`condo apagar`, `titular anonimizar`, `titular excluir` e `excluir-registro`:

1. Rode o comando **sem** `--confirmar`: nada muda; ele mostra o efeito em números e imprime `--confirmar <código>`. O pedido fica na auditoria (só o hash do código).
2. Rode o **mesmo comando** (mesmas opções, mesmo `--por`) com `--confirmar <código>`. O código vale 15 minutos, é de uso único e só serve para aquele alvo e aquelas opções.

O código também amarra o **efeito**: o pedido guarda o hash das contagens mostradas, e se elas mudarem até a confirmação (dado novo no apto, por exemplo) o comando recusa e pede um código novo. Código errado, vencido, reaproveitado ou de outro alvo é recusado. Recusas ficam na cadeia da instalação e, quando `--condo` é um condomínio válido, também na dele.

## Auditoria

| Comando | Efeito |
|---|---|
| `auditoria --condo <id\|instalacao> [--desde <linha\|AAAA-MM-DD>]` | lista as linhas, mostra a cabeça e verifica a cadeia |
| `auditoria verificar --condo <id\|instalacao\|todas>` | só verifica (código 1 se alguma cadeia estiver inconsistente) |
| `expurgar` | expurgo diário (cron) |

A cabeça (linha e últimos 16 caracteres do hash) deve ser anotada fora da VPS de tempos em tempos: é o que permite notar uma cadeia refeita.
