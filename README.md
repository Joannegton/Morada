# Morada — Portaria Encomendas

App web (PWA) para a portaria registrar encomendas lendo o código da etiqueta, avisar os moradores e dar baixa com **assinatura na tela**. Substitui o caderno. Os dados ficam num **servidor central** (API própria + Postgres numa VPS); o app é o cliente, e login, permissões e isolamento entre condomínios são aplicados no servidor. Desenho: [`docs/arquitetura-servidor-central.md`](docs/arquitetura-servidor-central.md).

## O que faz

- **Receber:** câmera na etiqueta, apto, salvar.
- **Retirar:** busca o apto, confere os pacotes pela etiqueta, nome de quem retira, assinatura, confirma.
- **Na portaria:** pendentes por apto, busca, filtro "Só paradas há 7+ dias", cópia da lista de paradas (sem nome nem código) e aviso ao morador por WhatsApp (telefone opcional).
- **Histórico:** busca por código, apto ou nome; assinatura e trilha de auditoria; corrigir apto, devolver ou cancelar com motivo.
- **Ajustes (por papel):** telefones, lista de aptos, relatório mensal, planilha CSV (nunca leva telefone), equipe e auditoria do condomínio, troca da própria senha.
- **Papéis:** síndico, subsíndico e porteiro; a tela só esconde o que o papel não pode, quem decide é o servidor.

Precisa de internet: sem o servidor o app abre e não grava (decisão da v1).

## Como rodar

Requisitos: Node 24.

```bash
npm install
npm run dev:api    # API local com banco em memória (porta 8787)
npm run dev        # https://<ip-do-pc>:5173; /api vai para a API local (aceite o certificado de teste)
npm test           # testes unitários do app
npm run typecheck
npm run build      # typecheck + dist/
npm run e2e        # Playwright, celular simulado, contra o build e uma API real (PGlite)
cd server && npm install && npm run typecheck && npm test   # servidor
```

A câmera só funciona em HTTPS (ou `localhost`); por isso o `dev` usa certificado autoassinado.

## Deploy e operação

- Subir em produção (VPS, Caddy, Postgres, backups cifrados): [`docs/deploy-vps.md`](docs/deploy-vps.md).
- Rotina (backups, restauração, atualização, expurgo, auditoria, titulares, incidente, registro das operações): [`docs/operacao.md`](docs/operacao.md).
- Suporte por CLI via SSH (síndico, senhas, condomínio, titulares, auditoria): [`docs/suporte-cli.md`](docs/suporte-cli.md).
- Servidor (API, banco, migrations): [`server/README.md`](server/README.md).

No celular da portaria: abrir o endereço no Chrome, menu, **Adicionar à tela inicial**.

## Segurança e LGPD (texto honesto)

- **O servidor e quem o opera leem tudo:** nomes, aptos, códigos, assinaturas e telefones de todos os condomínios. A proteção é controle de acesso e operação (senhas com scrypt, sessão por cookie `__Host-`, permissão e isolamento entre condomínios no servidor com RLS, backups cifrados), não criptografia de ponta a ponta.
- **Auditoria:** protege contra erro e dá transparência (a administração vê as ações de suporte); **não** protege contra um operador mal-intencionado com acesso ao servidor.
- **Papéis (LGPD):** o condomínio é o **controlador**, representado pelo síndico; quem opera o suporte e a hospedagem é o **operador**, com termo com cada condomínio (finalidade, segurança, prazos, incidentes, devolução ou exclusão); o provedor da VPS é **suboperador** e deve constar no aviso aos moradores (preferir datacenter no Brasil; fora dele é transferência internacional, art. 33).
- **Titulares:** moradores e também os **porteiros** e a equipe (nome, usuário e trilha de ações). A administração apaga telefones, desativa moradores e corrige nome de retirada; o suporte, por instrução registrada do síndico, consulta, exporta, anonimiza ou exclui registros e exporta ou apaga o condomínio.
- **Cópias de segurança:** cifradas com `age`, com a chave privada fora da VPS em **2 cópias** separadas; o dump pré-restauração também é cifrado; restauração testada todo trimestre. Mantidas por até 30 dias (7 diárias e 4 semanais); a cópia externa, se houver, também deve ser apagada após 30 dias (configurado no destino). O volume do Postgres fica em claro se o provedor não cifrar o disco.
- **Apagar não é imediato:** o registro apagado permanece em tuplas mortas até o VACUUM, nos arquivos de WAL e nas cópias por até 30 dias.
- **Minimização e retenção:** guarda apto, bloco, nome na etiqueta (opcional), código, quem retirou, assinatura, telefones opcionais e, da equipe, nome, usuário e hash da senha. Sem CPF, RG nem e-mail. Encomendas baixadas saem após o prazo do condomínio (padrão 180 dias; pendentes nunca), telefones até serem apagados, auditoria por 365 dias. Os logs não têm dado pessoal nem corpo de requisição; erros saem só com o código. Para limitar tentativas de login, o banco guarda por 1 dia o usuário digitado e o prefixo de rede (/24 ou /64) de cada tentativa que falhou, e depois apaga.
- **Registro de acessos (Marco Civil, art. 15):** desligado até a confirmação jurídica; o texto de LGPD muda conforme a decisão.
- **Aparelho:** nenhum dado pessoal fica no celular (sem IndexedDB, localStorage nem cache de dados). Versões antigas do app guardavam dados cifrados no aparelho: a versão nova apaga isso sozinha ao abrir.
- **Concentração de risco:** uma invasão da VPS expõe todos os condomínios de uma vez. **Disponibilidade:** sem o servidor, a portaria não registra.
- **Assinatura na tela:** é um registro de retirada (quem, quando, imagem). Não é assinatura digital ICP-Brasil.
- **Planilha CSV:** não é cifrada, trate como documento sensível; células com `= + - @` viram texto.
- **Web:** zero CDN, CSP com `script-src 'self'` e `connect-src 'self'`, sem analytics, sem `innerHTML`.
- **Futuro:** 2FA (TOTP) para síndico, subsíndico e suporte.

### Aviso aos moradores (texto sugerido para o síndico)

"As encomendas da portaria são registradas num sistema hospedado num servidor contratado pelo condomínio, que guarda: apartamento, nome na etiqueta, código da encomenda, nome e assinatura de quem retira e, só com autorização, telefone para avisos. Quem opera o sistema (operador) e o provedor da hospedagem (suboperador: <nome e país>) têm acesso técnico a esses dados. Encomendas baixadas são apagadas após <prazo> dias; cópias de segurança cifradas são mantidas por até 30 dias. Para consultar, corrigir ou apagar seus dados, fale com o síndico. A equipe da portaria também tem nome, usuário e ações registrados."

## Estrutura

```
shared/    regras puras usadas pelo app e pelo servidor (etiqueta, encomenda, CSV, permissões, senha)
src/       app Preact: api/ (fetch), domain/ (só da tela), ui/ (telas)
server/    API Node 24 + Postgres (RLS), migrations, CLI de suporte, deploy (Caddy, backup, restore)
docs/      arquitetura, deploy, operação, CLI de suporte; historico/ guarda o desenho antigo (cofre e sync)
public/    service worker (sem cache de dados) e cabeçalhos de segurança
tests/     Vitest (domínio e cliente); e2e/ Playwright contra o servidor de verdade
```
