# @valorbrain/connect

Instalador do cliente para o ValorBrain hospedado: conecta um harness de CLI ao
MCP e grava os artefatos que o engine mandar (o engine é a fonte única — mudou o
contrato no servidor, o próximo run instala).

```bash
npx -y @valorbrain/connect@latest                            # detecta, autoriza no navegador, conecta tudo
npx -y @valorbrain/connect@latest --harness kiro             # um harness
npx -y @valorbrain/connect@latest --token vbm_xxx            # com um token que você já tem (sem navegador)
npx -y @valorbrain/connect@latest --token vbm_xxx --dry-run  # mostra o plano
npx -y @valorbrain/connect@latest --harness codex --mcp-only # só MCP + instruções, sem hooks
npx -y @valorbrain/connect@latest --harness codex --profile full  # todas as ferramentas (o padrão novo são 15)
npx -y @valorbrain/connect@latest --status                   # o que está instalado (e o modo)
npx -y @valorbrain/connect@latest --remove                   # desfaz (o que fica no disco: abaixo)
npx -y @valorbrain/connect@latest --harness codex --prompt off       # não envia o prompt (só muda a escolha)
npx -y @valorbrain/connect@latest --harness gemini-cli --checkpoint off  # sem checkpoint (só muda a escolha)
```

Flag que esta versão não conhece não derruba a instalação: o connect avisa no
stderr (`warning: ignoring unknown flag(s): …`) e segue. Até a 0.8.1 ela era
ignorada em silêncio — `--mcp-only` na 0.8.1 fazia a instalação completa.

Sem Node.js instalado, o app serve um instalador de uma linha que confere o
Node 18+ antes (no Windows, oferece instalar a LTS com o winget):

```powershell
irm https://valorbrain.valor.digital/install.ps1 | iex      # Windows (PowerShell)
```

```bash
curl -fsSL https://valorbrain.valor.digital/install.sh | sh  # macOS e Linux
```

## De onde vem o token

Só tokens MCP (`vbm_…`) são aceitos; uma chave REST (`vb_agent_…`, `vb_…`)
em `--token` ou `VALORBRAIN_MCP_TOKEN` para o instalador com uma mensagem que
diz onde achar o token certo. A ordem:

1. `--token vbm_…`
2. `VALORBRAIN_MCP_TOKEN`
3. `VALORBRAIN_TOKEN` (depreciada, com aviso; só vale se for `vbm_` — qualquer
   outra coisa é a chave REST e é ignorada aqui)
4. o `mcp_token` que `npx -y @valorbrain/cli init --agent` gravou em
   `~/.valorbrain/config.json` — para os agentes que ainda não têm token salvo
   neste computador (os já conectados mantêm o seu; `--relogin` troca todos, inclusive o que o `init --agent` criou)
5. sem nada disso, o login pelo navegador (abaixo)

Um token passado em `--token` fica no histórico do terminal e pode ficar no log
do npm (`~/.npm/_logs`). O login pelo navegador não deixa nenhum dos dois.

## O que o `--remove` deixa no disco

O `--remove` tira a entrada MCP, as instruções, os hooks e a credencial em
`~/.valorbrain/connect.json`. Ficam:

- as cópias `.valorbrain-bak` dos arquivos que o connect mudou, com
  `vbm_<YOUR_TOKEN>` no lugar do token. Até a 0.17.1 a cópia da configuração
  ficava com o token inteiro: rodar o `--remove` de novo limpa as que sobraram;
- `~/.valorbrain/connect-state.json`, o estado do instalador, sem token;
- o que não é do connect: o `~/.valorbrain/config.json` do `@valorbrain/cli`, que
  guarda o token do `init --agent`, o histórico do terminal e os logs do npm.

O `--remove` **não revoga o token**. Para encerrar o acesso, revogue em
[Settings → MCP Tokens](https://valorbrain.valor.digital/settings/mcp-tokens).
Isso para todos os agentes que usam o mesmo token.

## Onde o instalador escreve

Os caminhos vêm do manifesto do servidor e só podem cair dentro da sua home ou
do projeto atual (`--scope workspace`). Caminho com `..` ou absoluto fora dessas
duas raízes é recusado e aparece como erro no plano — nada é escrito nele.

## Manifesto assinado (0.8)

Antes de escrever qualquer arquivo — instalação, `--remove`, `--status` e o
self-heal — o connect confere a assinatura ed25519 do manifesto de
`/setup/artifacts` com a chave pública embutida em `manifest-signature.mjs`.
Manifesto sem assinatura, assinado por outra chave, alterado depois de assinado,
de outro harness ou com data a mais de 7 dias do relógio da máquina é recusado
e nada é escrito. A mesma chave pública está em
`https://valorbrain-api.valor.digital/setup/manifest-keys`.

Engine próprio (self-hosted): gere a chave do engine
(`VALORBRAIN_MANIFEST_SIGNING_KEY_FILE`, ver `docs/guides/harness-integration.md`
no engine) e confie nela aqui com
`VALORBRAIN_MANIFEST_PUBLIC_KEYS=<chave pública em base64>` (várias, separadas
por vírgula). Não há como desligar a verificação.

## Quais ferramentas: `--profile team|full` (0.17)

Instalação nova (o harness ainda não tem a entrada `valorbrain`) aponta o MCP
para `/mcp?profile=team`: as 15 ferramentas do dia a dia (contexto, busca,
fatos, gravar, tarefas, o time). Com as 36 do `/mcp` e as instruções delas, o
Sonnet 5.5 deixou de usar as skills do próprio cliente (0 de 15 execuções;
13 de 15 com o perfil team). O bloco de instruções que vai junto cita só as
ferramentas desse endereço. Os hooks são os mesmos nos dois endereços, e o que
eles entregam só cita ferramentas que os dois têm (`memory_used` aparece como
"se você tiver").

- Quem já tem a entrada continua no endereço dela: re-run, `--relogin`,
  `--mcp-only` e upgrade pedem ao engine o manifesto do perfil que está no
  disco. O self-heal nunca mexe na entrada.
- O self-heal roda a versão que o engine fixou para os hooks: a 0.17.2, desde
  31/12/2026. Da 0.17 em diante ele pede o manifesto do perfil da entrada, e uma
  mudança de contrato regrava as instruções com o texto desse perfil. A 0.16.2,
  fixada antes, pedia o manifesto sem perfil: se ela regravou as instruções de
  uma entrada `/mcp?profile=team`, o texto completo fica até a próxima mudança de
  contrato ou até você rodar o connect de novo. Da 0.17.3 em diante o self-heal
  troca sozinho as instruções que são do outro perfil.
- Arquivo de configuração que existe mas não dá para ler (JSON com comentário,
  por exemplo) conta como instalação existente de endereço desconhecido: o
  connect grava as instruções completas, que servem aos dois endereços, diz
  qual arquivo não leu e que `--profile team` (ou `full`) escolhe. O connect
  não traz leitor de JSONC: o mesmo arquivo já era recusado na hora de gravar a
  entrada MCP.
- `--profile full` grava (ou troca para) o `/mcp` com o contrato completo;
  `--profile team` volta. Outro valor sai com código 2.
- `--status` mostra o perfil na linha do MCP (`team: short list, runs every tool` / `full: every
  tool`); `--remove` tira a entrada e as instruções dos dois.
- O Hermes fica sempre no `/mcp`: o plugin de memória dele cita ferramentas que
  o perfil team não lista.
- Engine anterior ao perfil (sem `profile=team` em `/setup/artifacts`) responde
  o manifesto completo; o connect instala esse e diz que o engine só serve o
  conjunto completo.

## Só MCP, sem hooks (0.9)

`--mcp-only` grava a entrada do servidor MCP e o bloco de instruções (texto
local), e nenhum hook: nada é enviado a cada turno; o agente chega à memória
pelas ferramentas MCP quando decide usá-las.

- Num harness que já tinha hooks, `--mcp-only` tira as nossas entradas (as de
  outras ferramentas no mesmo arquivo ficam). Hook que você editou à mão segue
  a regra de [arquivo editado à mão](#arquivo-editado-à-mão): sem ninguém no
  terminal ele fica — e continua enviando; o instalador diz isso e o `--status`
  também. `--mcp-only --force` tira.
- O modo fica em `~/.valorbrain/connect.json` (`mode: "mcp-only"` na entrada
  do harness, junto com o token, que nenhum hook lê) e aparece em `--status`
  (`mode: mcp-only …` / `mode: hooks`).
- Rodar de novo **sem** `--mcp-only` instala os hooks e apaga o registro do
  modo. O self-heal nunca traz hooks de volta sozinho — sem hooks ele nem roda,
  então o bloco de instruções só se atualiza quando você roda o instalador.
- Harness sem hooks no manifesto (OMP, Hermes): a flag não muda nada. O plugin
  de memória do Hermes continua instalado e envia o prompt de cada turno; ali o
  que desliga isso é `--prompt off`.
- `--remove` vence `--mcp-only`.
- Também aceita `--mcp-only=true|1|yes|on` (e `=false|0|no|off`, instalação
  normal); outro valor sai com código 2 — nunca vira instalação completa.
- Junto com `--prompt`, `--transcript` ou `--checkpoint`, que só gravam a
  escolha e saem, o `--mcp-only` não é aplicado: o connect avisa no stderr e
  você roda a instalação com `--mcp-only` separada.

## Arquivo editado à mão

O connect lembra o que escreveu em cada arquivo que gerencia
(`~/.valorbrain/connect-state.json`, campo `written`: o hash do bloco
`valorbrain`, das nossas entradas de hook ou do arquivo inteiro quando ele é
nosso). Se você mudou essa parte:

- o **self-heal** (rodado pelos hooks) não regrava: escreve uma linha no stderr
  e em `~/.valorbrain/connect.log` e deixa o arquivo como está;
- **rodar o instalador** mostra o diff e pergunta antes de sobrescrever; sem
  ninguém no terminal (CI, saída em pipe) mantém a sua versão. `--force`
  sobrescreve sem perguntar.

Instalações anteriores à 0.8 não têm registro: a primeira escrita da 0.8
registra o estado e daí em diante a proteção vale.

## Saindo dos hooks self-hosted (0.10)

Numa máquina que rodava os hooks do engine local (`valorbrain hook …`,
`/usr/local/libexec/valorbrain-hook-env hook …`, `vbhook …`, `clawmem hook …`),
a **instalação explícita** troca esses hooks pelos hospedados, nos mesmos
arquivos que ela escreve:

- O plano lista o que sai, por exemplo
  `replaces 8 self-hosted ValorBrain hook(s): context-surfacing, …`, e o
  `--dry-run` mostra a mesma lista sem escrever nada. A cópia
  `.valorbrain-bak` permite desfazer.
- Hooks de terceiros no mesmo arquivo (rtk, codedb, herdr…) ficam, mesmo
  quando dividem o grupo com um hook self-hosted.
- No Kiro, o `~/.kiro/hooks/valorbrain.json` self-hosted é substituído inteiro.
  Com `--kiro-engine=legacy`, ele é apagado (com backup) ao lado do agent
  config, para não virar um segundo loader.
- Entradas nossas editadas à mão seguem a regra de edição manual: sem
  confirmação, o arquivo inteiro fica como está.

O **self-heal nunca remove hooks self-hosted**. Se ele encontra hooks
hospedados e self-hosted no mesmo arquivo, escreve uma linha por heal em
`~/.valorbrain/connect.log` com os nomes e o comando que resolve
(`npx -y @valorbrain/connect --harness <id>`). Um arquivo de hooks só
self-hosted não é tocado pelo heal nem apagado por `--remove`/`--mcp-only`.

## Contexto por projeto (experimental)

Para dizer de qual projeto é uma pasta, rode nela:

```bash
npx -y @valorbrain/connect@latest --project meu-app
```

O nome vai junto com cada prompt digitado nessa pasta ou dentro dela, e o motor
dá prioridade aos fatos desse projeto. O caminho da pasta não sai da máquina.
`--project off` tira. O comando grava em `projects`, no arquivo descrito abaixo,
e não mexe no resto dele. Da 0.16.2 à 0.17.2 o comando gravava num lugar que o
hook não lia; a 0.17.3 aproveita o que ficou lá.

O mesmo arquivo reduz fatos de outras áreas. Para experimentar, crie `~/.valorbrain/context-focus.json` na sua conta.
Use caminhos absolutos e termos específicos de pelo menos quatro caracteres.

```json
{
  "projects": [
    { "root": "/work/atlas", "topics": ["atlas", "atlasweb"] }
  ]
}
```

Vale para prompts que informam o diretório de trabalho em `cwd`. Em projetos
aninhados, o caminho mais específico prevalece. O cliente procura uma chave
do projeto no bloco de fatos datados. Quando encontra, pode reduzir fatos de
outras áreas a referências com chave e data. Consulte `keyed_facts_as_of`
para recuperar o valor completo. A seleção por palavras pode errar em mudanças
de assunto. Para voltar ao texto integral, remova o arquivo ou defina
`VALORBRAIN_CONTEXT_FOCUS=off` no ambiente do harness.

A abertura de sessão, os outros blocos de memória e o conteúdo armazenado
no servidor permanecem intactos. O perfil e os contadores ficam na máquina; o
único dado opcional enviado ao servidor é um slug explícito em `"project"` (ou
`VALORBRAIN_PROJECT`), validado sem caminhos locais, para priorizar fatos do
projeto no motor antes do corte de 8.000 caracteres.
No estado de cada sessão em `~/.valorbrain/state/hooks/`, `focusStats` acumula
prompts com contexto, prompts compactados, referências e comprimentos antes
e depois em unidades UTF-16. Esses totais expiram com a sessão e não medem
tokens, custos nem a qualidade das respostas.

### Retomar uma tarefa em outro cliente

Se quiser sugerir uma tarefa compartilhada, inclua `resume` no projeto.

```json
{
  "root": "/work/atlas",
  "topics": ["atlas"],
  "resume": {
    "topic": "orion",
    "session": "rollout-7",
    "harnesses": ["codex", "claude-code"]
  }
}
```

Em “Pode continuar Orion”, os clientes selecionados recebem uma referência
local a `task_state` com o nome da sessão. Escolha um identificador que possa
ser mostrado aos modelos e contas desses clientes. A referência aparece uma
vez por sessão identificada, quando há contexto. O hook não busca, copia ou
executa a tarefa. Confira o objetivo e o escopo do registro na conta em uso.
O servidor precisa oferecer `ledger_only` para a leitura sem metas. Em versões
anteriores, use `action="read"` com `session`.

Ao citar o assunto alternativo, o cliente preserva os fatos por extenso.
Se um fato reduzido reaparecer com texto ou data diferente no próximo contexto
elegível, o novo valor também fica por extenso. Para comparar, o cliente mantém
no estado local até 32 pares de assinaturas HMAC truncadas por sessão, vinculadas
à credencial, ao diretório e à sessão. O texto e as chaves dos fatos não fazem
parte desses pares. A comparação recomeça na abertura de sessão.

Os contadores adicionais são `changed` (referências alteradas), `revisited`
(referências idênticas com correspondência direta no pedido seguinte) e
`resumeHints` (sugestões de retomada). Uma nova menção é um sinal para revisão.
Ela não prova erro e não gera ticket automático. O total depois da seleção
inclui a sugestão de retomada e pode superar o original.

## O que sai da sua máquina

Página completa, por harness: <https://docs.valorbrain.com.br/docs/concepts/what-leaves-your-machine>.

- **Prompt de cada turno** (até 8.000 caracteres, para buscar memória
  relevante): ligado por padrão. Desliga por harness com
  `npx -y @valorbrain/connect --harness <id> --prompt off` (grava
  `send_prompt: false` na entrada do harness em `~/.valorbrain/connect.json`;
  `--prompt on` volta), ou na máquina inteira com `VALORBRAIN_SEND_PROMPT=off` no
  ambiente do harness. Desligado, o hook do prompt não faz chamada nenhuma; o
  contexto de início de sessão e o checkpoint continuam.
- **Checkpoint de memória** (o hook de Stop, a cada poucos turnos, pede ao
  agente um registro curto pelo MCP): ligado por padrão. Desliga por harness com
  `npx -y @valorbrain/connect --harness <id> --checkpoint off` (grava
  `checkpoint: false` na entrada do harness; `--checkpoint on` volta), ou na
  máquina inteira com `VALORBRAIN_CHECKPOINT=off` — que vence o arquivo nos dois
  sentidos (`VALORBRAIN_CHECKPOINT=on` religa). No Gemini CLI a variável vale
  também, menos num runner do GitHub (veja "Gemini CLI e o ambiente dos hooks"
  abaixo); ali só o arquivo vale.
  No Codex, o checkpoint pode verificar localmente os últimos 256 KiB do
  arquivo da sessão para reconhecer uma gravação confirmada no turno.
  Essa verificação não envia o conteúdo. Desligar explicitamente o transcript
  ou o checkpoint também desativa a verificação local.
- **Envio do transcript da sessão**: só com opt-in, desligado por padrão. Liga por
  harness com `npx -y @valorbrain/connect --harness <id> --transcript on`
  (grava `send_transcript: true`; `--transcript off` desliga), ou na máquina
  inteira com `VALORBRAIN_SEND_TRANSCRIPT=on|off`, que vence o arquivo nos dois
  sentidos.
  - **Hermes:** o plugin de memória envia o transcript aos hooks de extração.
  - **Hook de Stop** (Claude Code, Codex, Gemini CLI, Cursor, Kiro, Grok e
    OpenCode): envia o arquivo de transcript da sessão para
    `/api/v1/hooks/run` (`episode-extractor`, que cria o documento da conversa
    e os episódios, e depois `decision-extractor`). A primeira vez é depois de
    3 turnos concluídos; depois disso, só quando o arquivo cresceu e no máximo
    a cada 10 min por sessão. Turnos que só continuam um bloqueio
    (`stop_hook_active`) não enviam.
  - Onde o hook acha o arquivo:

    | Harness | Arquivo |
    | --- | --- |
    | Claude Code | `transcript_path` do payload |
    | Grok | `transcriptPath` do payload |
    | Codex | `transcript_path` (o rollout em `~/.codex/sessions`) |
    | Gemini CLI | `transcript_path` (`~/.gemini/tmp/<projeto>/chats/session-*.jsonl`) |
    | Cursor | `transcript_path` ou `CURSOR_TRANSCRIPT_PATH`; sem eles, pelo `conversation_id` em `~/.cursor/projects/<workspace>/agent-transcripts/` |
    | Kiro | o payload não traz caminho: pelo `session_id` em `~/.kiro/sessions/` (`<hash>/sess_*/messages.jsonl` no Kiro CLI 3.0/`--v3`, `cli/<id>.jsonl` no motor legado) |
    | OpenCode | o JSONL que o plugin grava em `~/.valorbrain/state/opencode/` |

  - Só a sessão principal de uma pessoa envia. Ficam de fora:
    - Claude Code via SDK ou `-p`, e toda sessão que o Claude Code marca como
      sem ninguém (`CLAUDE_CODE_SESSION_ATTENDED=0`: também sessões em segundo
      plano e um claude aberto por outro). Com `=1`, o envio leva
      `sessionAttended: "1"` para o engine.
    - `codex exec` (é o que o SDK do Codex roda), `codex mcp-server`, clientes
      SDK do app-server e threads de sub-agente: o hook lê a linha
      `session_meta` do rollout (`source`, `originator`).
    - `gemini -p`, Gemini com a pergunta na linha de comando e Gemini em CI
      (`CI=true`), a mesma regra de "headless" do Gemini; sessões de
      sub-agente (`kind: "subagent"`). Num runner do GitHub o Gemini não passa
      `CI` aos hooks; ali vale só a checagem da linha de comando.
    - `kiro-cli chat --no-interactive`; no motor legado, as sessões que um
      cliente ACP abriu (`session_created_reason: "subagent"`).
    - `cursor-agent -p`, e turnos do Cursor ou do OpenCode que não terminaram
      como `completed`.
    - Gemini, Kiro e Cursor não dizem no payload que a execução é
      não interativa: o hook olha a linha de comando do processo do harness
      com `ps` (Linux e macOS). No Windows essa checagem não existe e só vale
      o mínimo de 3 turnos.
  - O envio roda em segundo plano e o hook não espera por ele. O limite é de
    8 MiB: um arquivo maior manda o final. Um transcript em JSON de arquivo
    único (Gemini CLI antigo) acima disso não é cortado e não é enviado.
  - Falhas viram uma linha em `~/.valorbrain/connect.log`, nunca o conteúdo.
    Depois de 401/403/413 o envio pausa 6 h; depois de 429, 30 min.
  - **Hooks de extração ligados à mão** (`decision-extractor`,
    `episode-extractor`, `handoff-generator`, `feedback-loop`,
    `precompact-extract`, `staleness-check` no comando do hook). Ligar um
    desses hooks já é o opt-in: com a chave sem valor, ele envia o transcript,
    como na 0.9. Um **off explícito** (`--transcript off` ou
    `VALORBRAIN_SEND_TRANSCRIPT=off`) vence: o transcript não é lido nem
    enviado, e os hooks que só leem o transcript nem são chamados. O
    `staleness-check` roda sem ele.

## Login pelo navegador (0.6)

Sem `--token`, o instalador faz o device flow (RFC 8628) com o app:

1. pede um código em `POST /api/v1/cli/device/code` com `client: "connect"`,
   os harnesses que encontrou e o nome do computador;
2. abre `https://valorbrain.valor.digital/cli/link?code=XXXX-XXXX` (no Windows
   `explorer.exe`, no macOS `open`, no Linux `xdg-open`; no WSL, o navegador do
   Windows). Em CI, por SSH sem display ou com `--no-browser`
   (`VALORBRAIN_NO_BROWSER=1`), só imprime o link;
3. a pessoa confere o código e autoriza. Quem ainda não tem conta cria no
   caminho e volta para a mesma página;
4. o app cria **um token MCP por computador**, seu, usado por todos os agentes
   que autorizou (cada um continua se identificando pelo `X-ValorBrain-Harness`)
   e revogável em Configurações → Tokens MCP, e entrega uma única vez em
   `POST /api/v1/cli/device/token`, sob cada harness.

`--app URL` (ou `VALORBRAIN_APP_URL`) aponta para outro app (staging). O engine
de cada harness passa a ser o do app que autorizou, salvo `--api` ou
`VALORBRAIN_API_URL`.

## Harnesses

`antigravity`, `claude-code`, `kiro`, `opencode`, `codex`, `grok`, `gemini-cli`,
`cursor`, `devin`, `omp` e `hermes`.

Para cada um, o instalador escreve:

- **MCP server entry** no config do harness (o cliente recebe as tools);
- **instruções/regras** no arquivo que o harness lê (bloco gerenciado, sem
  sobrescrever o arquivo do cliente);
- **hooks** quando o harness tem sistema de hook com caminho hospedado.

### Kiro: um engine, um arquivo (VAL-224)

O kiro-cli carrega hooks de exatamente um lugar, conforme o engine da sessão —
nunca dos dois:

- **V3** (`kiro-cli --v3`; default do Kiro CLI 3.0) carrega o arquivo standalone
  `~/.kiro/hooks/valorbrain.json` — é o default do instalador, e os hooks
  disparam sem nenhuma configuração de agente (o log do engine registra
  `v2 hooks loaded N standalone hooks from .kiro/hooks/`).
- **Legado** (kiro-cli 2.x sem `--v3`) só dispara hooks do agent config
  (`--kiro-engine=legacy` grava `~/.kiro/agents/valorbrain.json`), e só quando
  a sessão roda o agente (`kiro-cli chat --agent valorbrain` ou
  `kiro-cli agent set-default valorbrain`).

Instalar um modo remove os arquivos do outro (só os nossos): com os dois
ativos, uma sessão V3 rodando o agente dispara cada evento duas vezes. O
self-heal mantém o modo instalado e nunca cria arquivo em diretório de
projeto — o cwd de um hook é o projeto do agente.

## Upgrade a partir da 0.5.1 (VAL-224)

Quem instalou com a 0.5.1 e usa o V3 (`kiro-cli --v3` / Kiro CLI 3.0) **sem
agente** não tem hook disparando — e o self-heal roda *dentro* do hook, então
não chega até essa pessoa. **Rode o instalador de novo**:

```bash
npx -y @valorbrain/connect@latest --token vbm_… --harness kiro
```

Isso instala o arquivo standalone em `~/.kiro/hooks/valorbrain.json` e remove
os agent configs da 0.5.1 (em `$HOME` e no projeto em que rodar).

**Onde houver disparo duplo** (standalone em `$HOME` + agent config da 0.5.1
em um projeto — cada evento sai 2x nas sessões V3 com `--agent valorbrain`),
rode o instalador **também dentro de cada projeto afetado**: a poda do modo é
por diretório.

## Notas de release 0.5.2

- **Opt-in legado é registro.** `--kiro-engine=legacy` grava
  `kiro_engine: "legacy"` na entrada do harness em
  `~/.valorbrain/connect.json` — é o único sinal de modo que o self-heal
  respeita (a 0.5.1 gravava agent config no diretório em que rodava —
  `kiroWantsWorkspace(null)` → cwd, o que cai em `$HOME` quando o install roda
  a partir de `~` — então a existência do arquivo nunca significou opt-in).
  O install v3 limpa o campo.
- **Depois que o install v3 poda o agent config do projeto** (verificado ao
  vivo, kiro-cli 2.20.1):
  - `kiro-cli agent list` não lista mais `valorbrain`;
  - `kiro-cli agent set-default valorbrain` → erro limpo: `No agent with name
    valorbrain found`;
  - `kiro-cli chat --agent valorbrain` → **não é falha dura**: aviso
    `agent "valorbrain" not found, using "kiro_default"` e segue com o
    default — os hooks continuam pelo standalone nas sessões V3.
- Quem precisa do agente de volta (engine legado, ou preferência pessoal):
  `npx -y @valorbrain/connect --token vbm_… --harness kiro
  --kiro-engine=legacy` (global) ou com `--scope=workspace` dentro do
  projeto — o install recria o agent config e registra o opt-in, e o heal
  passa a manter esse modo sem tocar no standalone de ninguém.

### Hooks (protocolo v2, ADR-058)

Desde a 0.5.0 os hooks cobrem três momentos (e, desde a 0.14.0, um quarto: o
início de um subagente). Nenhum deles roda LLM do ValorBrain nem envia
transcript (exceto com `--transcript on`, acima):

| momento | o que faz |
|---|---|
| `session-start` | contexto da sessão (`POST /api/v1/hooks/cue`) |
| `prompt` | contexto do prompt (mesmo endpoint) |
| `stop` | a cada alguns turnos, um **checkpoint de memória** |
| `subagent-start` | Claude Code e Codex: ao nascer, o subagente recebe um bloco curto de tamanho fixo (ledger do pai com a linha `origin`, decisões do assunto, como gravar); sem recall, falha abre |

O checkpoint chega pelo mecanismo de continuação do próprio harness:

| harness | mecanismo |
|---|---|
| Claude, Devin | `hookSpecificOutput.additionalContext` no `Stop` (aparece como "Stop hook feedback", não como erro; Claude Code exige ≥ 2.1.163) |
| Antigravity | `decision:continue` |
| Codex, Kiro, Grok | `decision:block` |
| Gemini | `deny` |
| Cursor | `followup_message` |

O modelo do harness revisa o trabalho e grava via MCP o que for durável, ou
não grava nada.

No Claude Code, o checkpoint exige a versão 2.1.163 ou mais nova, a primeira
em que o `Stop` aceita `additionalContext`. Uma versão anterior descarta a saída
sem aviso e perde o checkpoint daquele turno; o resto do hook não muda. O hook
não sabe a versão do Claude Code (ela não vem no payload nem no ambiente), por
isso não há fallback para `decision:block`. Atualize o Claude Code
(`claude update`).

- **Credencial fora da linha de comando, uma por harness.** O instalador grava
  `~/.valorbrain/connect.json` (0600) com uma entrada por harness, e cada hook
  lê só a sua. Dois harnesses podem ser de tenants diferentes. O token não
  aparece em `ps`, em `/hooks` nem nos logs do harness, e os backups saem em
  0600.
- **Dialeto pelo payload.** O Grok carrega `~/.cursor/hooks.json` e o Cursor
  carrega o `~/.claude/settings.json`. Por isso o cliente identifica quem
  chamou pelos campos do evento, não pelo arquivo.
- **Sem loop e sem invadir automação.** O cliente respeita `stop_hook_active` /
  `stopHookActive`. Onde não existe flag (Kiro, Cursor), uma marca `awaiting`
  própria cobre o caso. Os limites padrão são intervalo mínimo de 10 min, 3
  turnos (ou 8 min de trabalho em pelo menos 2 turnos) e no máximo 6
  checkpoints por sessão, e a política vem do servidor. **Nunca há checkpoint
  no primeiro turno**, então `claude -p`, SDK e `codex exec` terminam com a
  saída deles. Claude Code via SDK nunca recebe checkpoint.
- **Gravação já confirmada no Codex.** Ao encerrar um turno com o checkpoint ativo, o
  cliente confere localmente até os últimos 256 KiB do arquivo de sessão do
  Codex. Uma gravação concluída pelo MCP do ValorBrain no mesmo turno reinicia
  a contagem sem abrir outra rodada. Essa verificação não envia nem grava o
  conteúdo lido. Uma declaração `memory_used` sozinha, uma falha, outra ação
  após a gravação ou um registro insuficiente mantêm a consulta normal ao
  motor. A opção de envio de transcript continua independente.
- **Engine antigo.** Se o engine não tem `/api/v1/hooks/cue`, o contexto vem
  de `memory_prepare` e o checkpoint usa o texto embutido.
- **Migração automática.** Um hook v1 (com `--token=`) rodando a 0.5 grava a
  entrada daquele harness e reescreve os hooks para v2 no próximo self-heal.
  Entrada existente com outro token não é sobrescrita, e token vindo de env não
  é persistido. O Codex não migra sozinho, porque comando novo exige re-trust
  em `/hooks`; basta reinstalar.

Estado local por sessão em `~/.valorbrain/state/hooks/` (apagado após 7 dias).
Para desligar o checkpoint de um harness, `--checkpoint off` (fica em
`connect.json` e vale em qualquer harness); numa máquina inteira,
`VALORBRAIN_CHECKPOINT=off` no ambiente do harness, que vence o arquivo. A
mesma variável no engine desliga para todos.

**Gemini CLI e o ambiente dos hooks.** O Gemini CLI (0.43) passa aos hooks o
ambiente do próprio processo, mais as variáveis `GEMINI_*`. Ele só filtra esse
ambiente em dois casos: com `security.environmentVariableRedaction.enabled:
true` no `settings.json` do Gemini (saem nomes de segredo, como
`VALORBRAIN_TOKEN`, e os listados em `blocked`) e num runner do GitHub
(`GITHUB_SHA` ou `SURFACE=Github`: só passa uma lista curta, como `PATH` e
`HOME`, e os listados em `allowed`). Então `VALORBRAIN_SEND_PROMPT`,
`VALORBRAIN_CHECKPOINT` e `VALORBRAIN_SEND_TRANSCRIPT` valem no Gemini como nos
outros harnesses, menos num runner do GitHub, onde também `CI` e
`GITHUB_ACTIONS` não chegam ao hook. As chaves salvas em `connect.json`
(`--prompt`, `--checkpoint`, `--transcript`) valem sempre.

### Hooks que se atualizam sozinhos (0.11)

A partir da 0.11, todo hook roda o mesmo comando, para sempre:

```
node "/home/você/.valorbrain/bin/connect/launcher.mjs" hook prompt --harness=claude-code
```

Sem versão e sem `||` no comando: ele funciona em sh, cmd e nas duas
PowerShells, inclusive no Windows. Uma atualização nunca muda um arquivo de
configuração do harness, então o Codex não pede um novo trust e o Claude Code
não precisa recarregar hooks.

- **Como funciona.** O `launcher.mjs` lê `current.json`
  (`{version, integrity, data_scope, installed_at}`) e roda
  `./<versão>/hook.mjs` (no `heal`, roda o `index.mjs`). O launcher usa só
  módulos nativos do node.
  - Cada `<versão>/` é uma cópia completa do pacote e roda com node ou Bun, sem
    `npm install`. O `yaml` só é carregado quando a instalação mescla o config
    do Hermes.
  - De `~/.valorbrain` até o arquivo que roda, tudo precisa ser seu e não
    gravável por grupo nem por outros. Instalação e heal tiram essa permissão
    de escrita de `~/.valorbrain` e `bin/` e deixam `connect/` em 0700. O
    launcher confere essa cadeia a cada execução e recusa, com uma linha no
    stderr, uma pasta que seja symlink, de outro usuário ou gravável por
    outros: num host com várias pessoas, ninguém troca `connect/` pelo seu.
  - Pasta com sticky bit (1777, como um `$HOME` em /tmp) não é recusada pelos
    bits de escrita: lá ninguém renomeia nem apaga o que é seu.
  - **O `$HOME`** (a pasta que contém o `.valorbrain` real) nunca é alterado.
    - **Na instalação**, com a pessoa presente, um `$HOME` de outro usuário
      ou gravável por todos (o+w, sem sticky) é recusado, e o hook fica em
      npx. Gravável pelo grupo (0775/2775) é aceito.
    - **Depois de instalado, isso nunca desliga os hooks.** O launcher só
      registra o problema uma vez em `connect.log`. O heal mantém a versão em
      uso e não passa para uma versão nova enquanto o `$HOME` estiver gravável
      por todos (também registrado uma vez).
  - **Windows:** lá não há uid nem bits de modo (as permissões são ACLs), então
    só os testes de tipo e de symlink rodam. A proteção vem das ACLs do perfil
    do usuário.
  - Se faltar `current.json` ou a pasta, ele escreve uma linha no stderr,
    devolve a resposta vazia do harness e sai com 0.
- **De onde vem uma versão.** O engine assina o manifesto
  (`client=launcher`) com a versão fixada, o tarball do npm e o sha512 dele.
  - O heal baixa o tarball, confere o sha512 antes de abrir qualquer coisa,
    descompacta numa pasta temporária (com um leitor de tar próprio, que nunca
    extrai link, caminho absoluto ou `..`) e renomeia para `<versão>/`. Por
    fim troca o `current.json` (tmp + rename) e, se a versão nova trouxer um
    `launcher.mjs` diferente, troca também o launcher, no mesmo caminho.
  - Sem npx em nenhum ponto. Nunca roda tag, faixa de versões, versão anterior
    à 0.11.0 nem nada cujo sha512 não confira.
- **Quando atualiza.** Sempre em segundo plano, sem atrasar o hook:
  - a cada 6 h (`lastHealAt` em `~/.valorbrain/connect-state.json`);
  - na hora, quando a resposta do engine (`client_pin`) diz que a versão
    fixada mudou. Isso acontece uma vez por versão nova, por harness.
- **Nunca coleta mais sem você.** Cada harness guarda em `connect.json` o
  `consented_scope`, o nível de coleta que você aceitou ao instalar.
  - Uma versão cujo `data_scope` passe disso não é aplicada: o heal escreve uma
    linha em `connect.log`, o `--status` mostra "update held" e o engine é
    avisado pelo cabeçalho `X-ValorBrain-Client-State: blocked-scope=<n>`.
  - Rodar o instalador de novo é como você aceita o nível novo.
- **Codex.** A troca para o comando do launcher é a última mudança de comando,
  e o heal não a faz sozinho: um comando novo exige confiar de novo em
  `/hooks`. Enquanto isso, o engine recebe `needs-reinstall`. Rode
  `npx -y @valorbrain/connect --harness codex` uma vez e confie no comando.
- **omp e Hermes.** A ponte do omp e o plugin do Hermes chamam
  `launcher.mjs heal --harness=omp|hermes`, que atualiza os arquivos deles
  pelo manifesto assinado, com as mesmas regras de edição manual. O plugin do
  Hermes não precisa de token para isso.
- **Quem é quem.** Toda chamada ao engine (cue, hooks/run, envio de
  transcript, registro do runtime) leva estes cabeçalhos:
  - `X-ValorBrain-Client: connect/<versão>`;
  - `X-ValorBrain-Harness`;
  - `X-ValorBrain-Install`, um id aleatório por harness, guardado em
    `connect.json` (`install_id`), sem hostname nem caminho.

  Assim o engine vê a versão que de fato roda, não só a declarada na
  instalação.
- **Tipo de execução (ADR-084).** Quando o harness diz que a sessão não é de
  uma pessoa, os hooks mandam `X-Run-Kind` no cue, no hooks/run e na chamada
  MCP de fallback, e o engine tira essa saída do feed dos outros agentes. Com
  o mesmo vocabulário do engine (`runKindFromSignals`): `routine` para Claude
  Code não assistido (`CLAUDE_CODE_SESSION_ATTENDED=0`, ou sem esse sinal
  `CLAUDE_CODE_ENTRYPOINT` `sdk-*`/`mcp`); `run_mode`/`mode` `print` ou `json`
  no payload (omp); `agent_context` `cron` ou `session_source` `oneshot`,
  `cron`, `batch`, `kanban` ou `api` (Hermes); rollout de `codex exec`/SDK;
  `gemini -p` ou CI, `kiro-cli --no-interactive`, `cursor-agent -p`.
  `pipeline` para `session_source` `webhook`. Subagent, flush, tool e a2a não
  mandam nada (são pedaços de outra execução), nem a sessão interativa (o
  engine entende `conversation`). `VALORBRAIN_RUN_KIND` (`conversation`,
  `routine` ou `pipeline`) sempre vence. `VALORBRAIN_SOURCE_AGENT` (persona
  explícita), `VALORBRAIN_AGENT_LANE`, `VALORBRAIN_REQUESTED_BY` (até 120
  caracteres) e `VALORBRAIN_AGENT_TEAM` saem como `X-Source-Agent`,
  `X-Agent-Lane`, `X-Requested-By` e `X-Agent-Team`, em qualquer escrita (bytes
  UTF-8); valor com caractere invisível não sai. A config MCP gravada na
  instalação não leva nenhum deles.
- **Vindo da 0.10.** O primeiro heal da 0.11 troca o comando dos hooks (uma
  vez) por todos os harnesses, menos o Codex, e grava `install_id` e
  `consented_scope: 1` em cada entrada de `connect.json`. Se a ponte do omp ou o
  plugin do Hermes já tinham um id próprio, ele é reaproveitado.
- **Limpeza.** Uma versão que nada roda é apagada 24 h depois. O `--remove`
  apaga o launcher quando nenhum harness o usa mais. O `--status` mostra o
  launcher, a versão que ele roda, a versão fixada e se há atualização retida.
- `VALORBRAIN_HOOK_CLIENT=npx` mantém o comando npx.

```bash
npm test   # node --test, sem dependências além do yaml
```

### Hermes

O Hermes recebe três coisas:

1. `mcp_servers.valorbrain` + `memory.provider: valorbrain` em
   `~/.hermes/config.yaml` (merge por chave — o resto do arquivo, incluindo
   comentários, é preservado);
2. `env.VALORBRAIN_ENGINE_URL` + `env.VALORBRAIN_API_TOKEN` no mesmo arquivo,
   para o MemoryProvider funcionar sem binário local: tools, registro/declaração
   **e os hooks de ciclo de vida** (bootstrap e contexto por turno rodam no
   engine via `POST /api/v1/hooks/run`; a extração de Stop/PreCompact precisa do
   transcript da sessão e só roda com `--transcript on`; só injeção local —
   postcompact/pretool/curator — não tem equivalente hospedado);
3. o plugin MemoryProvider em `~/.hermes/plugins/valorbrain/__init__.py`.

Depois, ative o provider:

```bash
hermes memory setup   # escolha valorbrain
# ou: memory.provider: valorbrain em ~/.hermes/config.yaml
```

O plugin declara a versão do contrato no engine — é o que faz o harness aparecer
identificado (com data de adoção) na cobertura do dashboard. Como ele não tem
arquivo de regras, o `--status` lê `_CONTRACT_VERSION` do próprio
`__init__.py` (procurar o marker `valorbrain-contract` ali dava falso negativo).

## MCP client (stdio)

Para clientes que falam MCP via stdio em vez de config de arquivo, o proxy é o
da CLI (`@valorbrain/connect` é o instalador; `valorbrain-connect mcp` só
repassa para ele). Usa o `mcp_token` salvo por `npx -y @valorbrain/cli init
--agent`, ou `VALORBRAIN_MCP_TOKEN` / `--token vbm_…`:

```json
{
  "mcpServers": {
    "valorbrain": {
      "command": "npx",
      "args": ["-y", "@valorbrain/cli", "mcp"]
    }
  }
}
```

## Requisitos

Node 18+. Uma dependência (`yaml`) para mesclar o config do Hermes com
segurança.
