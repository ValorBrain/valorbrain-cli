# Changelog — @valorbrain/connect

## 0.17.3 — 2026-12-31

- **O `--project` passa a valer.** Ele dizia que tinha gravado o projeto, mas gravava num
  lugar que o hook de prompt não lia, então nada era enviado. Agora o projeto vai junto com
  cada prompt da pasta e das que estão dentro dela. Quem já rodou o `--project` da 0.16.2 à
  0.17.2 não precisa rodar de novo. O que a pessoa escreveu em `projects` no
  `~/.valorbrain/context-focus.json` fica como está.
- Um `context-focus.json` que não é JSON válido não é mais regravado do zero: o `--project`
  diz qual arquivo corrigir e sai com código 2. O `--project off` avisa quando a pasta de
  cima ainda manda o projeto dela.
- **O self-heal troca as instruções que são do outro perfil.** Ele só comparava o número do
  contrato. Uma instalação em `/mcp?profile=team` que recebesse as instruções completas por
  uma versão antiga do connect ficava com elas até o contrato seguinte. Instrução já certa
  não é regravada, e a editada à mão fica como está.
- **O `--remove` diz em qual arquivo o token ficou** quando a configuração não é JSON válido
  e ele não consegue tirar a entrada. A cópia `.valorbrain-bak` desse arquivo também é limpa.
- O `--remove` não cria mais o arquivo de hooks ou de MCP que não existia.

## 0.17.2 — 2026-12-31

- **O `--remove` não deixa mais o token no disco.** Ele tirava a entrada do ValorBrain da
  configuração e guardava o arquivo de antes, com o token inteiro, em `.valorbrain-bak`.
  Acontecia nos 11 agentes. A cópia continua, com `vbm_<YOUR_TOKEN>` no lugar do token.
- **As cópias que já estavam lá também são limpas**: as da instalação, as do self-heal
  (inclusive ao lado do arquivo de verdade, quando a configuração é um link) e as de um
  `--remove` antigo. Quem já removeu com uma versão anterior roda
  `npx -y @valorbrain/connect@latest --remove` de novo. Vale também com `--no-backup`. Se
  uma cópia não puder ser limpa, o connect diz qual e sai com código 1.
- O `--remove` termina dizendo que o token continua valendo e onde revogar. Ele nunca
  revogou: outro agente do computador pode usar o mesmo token.
- O `--remove` não precisa de `--token`, e a ajuda e o README não pedem mais.

## 0.17.1 — 2026-12-27

- **As mensagens não dizem mais "15 tools".** O `/mcp?profile=team` lista 19 ferramentas e
  roda todas as outras por três delas (`tool_help`, `run_read_tool`, `run_write_tool`). O
  `--status` e a instalação dizem isso, sem número. Quem instalou antes de 27/12/2026 e roda
  o connect de novo recebe também as regras novas, que pedem ao agente as skills do
  repositório junto com o `memory_prepare`.

## 0.17.0 — 2026-12-26

- **Instalação nova usa as 15 ferramentas do `/mcp?profile=team`.** Com as 36 do
  `/mcp` e as instruções delas, o Sonnet 5.5 deixou de usar as skills do próprio
  cliente (0 de 15 execuções; 13 de 15 com o perfil team). Num harness sem a
  entrada `valorbrain`, o connect pede ao engine o manifesto `profile=team`: o MCP
  aponta para esse endereço e o bloco de instruções cita só as ferramentas dele.
  Quem já tem a entrada fica no endereço dela em re-run, `--relogin`, `--mcp-only`
  e upgrade. O self-heal desta versão pede o manifesto do perfil da entrada; até o
  engine fixar a 0.17 nos hooks, o heal é da 0.16.2, que não troca nada (hooks e
  plugin iguais nos dois perfis, instruções só com mudança de versão do contrato).
  `--profile full` grava (ou troca para) o `/mcp` completo; `--profile team`
  volta. `--status` mostra o perfil. O Hermes fica no `/mcp`. Um engine que ainda
  não conhece o perfil responde o manifesto completo, e o connect instala esse.
- **Configuração ilegível não vira instalação nova.** Um arquivo que existe mas
  não é JSON (ou YAML) válido, como um `opencode.json` com comentário, fica com as
  instruções completas, e o connect diz qual arquivo não leu e como escolher com
  `--profile`. `--status` mostra "tools unknown".
- **O checkpoint de reserva** (engine sem `/api/v1/hooks/cue`) manda a lição para
  `memory_store` type="lesson" e cita `memory_used` só como "se você tiver".
- `--api` e as credenciais aceitam o endereço do MCP com `?profile=team`: a query
  sai antes de virar a base da API.

## 0.16.4 — 2026-12-25

- **`--relogin` sempre abre o login da pessoa.** Com `VALORBRAIN_MCP_TOKEN` (ou
  um `vbm_` em `VALORBRAIN_TOKEN`) no ambiente, ele regravava esse token em todos
  os agentes e não pedia login nenhum. Agora ignora o token do ambiente e avisa
  que o agente que lê a variável continua com ela. `--relogin` junto com
  `--token` para com erro: são dois pedidos diferentes.

## 0.16.3 — 2026-12-25

- **`--relogin` abre o login mesmo quando um agente criou a conta.** Com um token
  salvo pelo `npx -y @valorbrain/cli init --agent`, o comando usava esse token e
  nunca abria o navegador. Esse token não é de ninguém: o que a pessoa decide fica
  registrado como palavra do agente. Agora `--relogin` ignora o token do CLI, a
  pessoa entra com a conta dela e os agentes do computador passam a usar o token
  dela. Quem conecta com o token do CLI vê a explicação na mesma linha.

## 0.16.2 — 2026-12-14

- **Auto-evolução de regras e hooks sem inanição entre harnesses.** O throttle
  de `self-heal` (6h) agora é por harness (`lastHealByHarness` em
  `connect-state.json`) em vez de um único relógio global da máquina: um
  harness ativo (ex.: Codex ou Claude Code) não impede mais Kiro, Cursor,
  Gemini CLI, OpenCode, Grok, Antigravity, Devin ou Hermes de atualizarem o
  contrato de regras automaticamente. `heal --all` também permite atualizar
  todos os harnesses conectados de uma vez.

- **Vínculo de projeto sem editar JSON (`--project <slug|off>`).**
  `npx @valorbrain/connect --project <slug>` associa o diretório atual ao slug
  validado em `~/.valorbrain/context-focus.json` (0600, preservando `topics` e
  `resume`; `--project off` limpa), sem nunca enviar caminhos locais ao motor.

## 0.16.1 — 2026-12-14

- **Suporte multi-harness para foco de contexto e sessão.** `payloadWorkspace`
  resolve o diretório do projeto em todos os clientes (`workspacePaths[0]` no
  Antigravity, `workspace_roots[0]` no Cursor, `workspaceRoot` no Grok,
  `working_dir`/`workingDir` e variáveis de diretório do cliente), além de
  normalizar aliases em `resume.harnesses` (ex.: `agy` → `antigravity`).

- **Preservação de avisos do engine nos fatos.** `focusPromptFacts` deixa de
  abortar quando o bloco `Keyed facts:` traz linhas `⚠️ Related keys` /
  `⚠️ Tension` ou referências já compactadas pelo servidor, protege qualquer
  fato citado nos avisos contra compactação e mescla referências sem duplicar
  o rodapé.

- **Sinal `project` opt-in e `reset_at` do servidor no Stop.** Permite enviar
  opcionalmente um slug validado de projeto (`profile.project` ou
  `VALORBRAIN_PROJECT`) no evento `prompt` sem enviar caminhos locais
  (`HOSTED_DATA_SCOPE = 1` inalterado), e ancora o timer local do Stop no
  timestamp `reset_at` retornado pelo engine para todos os harnesses.

## 0.16.0 — 2026-12-14

- **Contexto por projeto (experimental).** Um perfil local opcional permite
  reduzir fatos de outras áreas a referências com chave e data nos prompts.
  O estado da sessão registra o volume antes e depois. Fatos resumidos que
  reaparecem com mudanças no pedido seguinte voltam por extenso. O perfil
  pode sugerir um registro compartilhado para retomar uma tarefa específica.

- **Codex.** O hook de encerramento reconhece gravações confirmadas no
  próprio turno, inclusive as chamadas MCP feitas por ferramentas compostas.
  Evita pedir o mesmo checkpoint de novo e preserva o limite de lembretes
  da sessão. Também reconhece o próximo passo confirmado logo após o
  checkpoint da mesma tarefa. A verificação é local e respeita a opção
  explícita de desligar o transcript.

## 0.15.3 — 2026-12-11

- **Sem transcript num palpite, hooks próprios por evento, Devin lido pela linha
  de comando inteira (FB-0542, #68).** Quando a variável do Devin está no
  ambiente e os processos acima do hook não dizem quem roda (Windows, `ps` que
  falhou, só wrappers à vista), o hook não envia transcript sob o opt-in de
  outro harness. O hook importado só fica em silêncio quando o Devin tem um
  hook próprio do ValorBrain para aquele mesmo evento (`--harness=devin`
  exato). O Devin é reconhecido também com espaço no caminho do executável.

## 0.15.2 — 2026-12-11

- **Hook rodado pelo Devin se identifica como Devin (FB-0542, #66).** Um hook
  instalado para outro harness e executado pelo Devin CLI passa a reportar
  `devin`, fica em silêncio quando o Devin já tem os próprios hooks do
  ValorBrain e não envia transcript sob o opt-in de outro harness. Antes, a
  sessão do Devin aparecia no time com o nome do harness dono do hook.

## 0.15.1 — 2026-12-08

- **Reportar a versão instalada pós-heal no `runtimes/register` (FB-0516, #59).**
  Após um self-heal bem-sucedido, o processo `connect` anterior enviava a própria
  versão antiga em `POST /api/v1/runtimes/register`, mantendo `agent_runtimes` e
  `behind_since` desatualizados até o próximo evento de hook. Agora, quando o
  harness roda via launcher (verificado em disco via `current.json`) ou bridges
  `omp`/`hermes`, o registro envia a versão recém-instalada em
  `X-ValorBrain-Client` e `plugin_version` (além de `capabilities.healed_from` e
  `healed_to`).

## 0.15.0 — 2026-12-04

- **Antigravity (`agy`) como harness com hooks (#57).** A detecção passa a
  reconhecer `~/.gemini/config` (Antigravity) e `~/.config/devin` (Devin). O
  `hooks.json` do Antigravity é um mapa nomeado: a instalação grava só o grupo
  `"valorbrain"` (`SessionStart`, `PreInvocation`, `Stop`) e preserva os
  grupos vizinhos (até a 0.14.1 o arquivo era reescrito inteiro e os hooks de
  outras ferramentas sumiam). O cliente de hook ganha o dialeto `antigravity`:
  contexto por `systemMessage`, checkpoint no `Stop` com
  `{"decision":"continue","reason":…}`, saída silenciosa `{}`, chave de sessão
  por `conversationId` e `workspacePaths`, follow-up do `PreInvocation` só a
  partir da segunda invocação (`invocationNum` começa em 0), subagente
  (`rootConversationId` diferente) ignorado e `agy -p|--print|--prompt`
  tratado como headless.
- **Retry de falha transitória do gateway onde repetir é seguro (FB-0477,
  #56).** `hooks/cue` e as chamadas de ferramenta repetem até 2 vezes (200 ms
  e 500 ms, dentro do orçamento total do timeout) em 502, 503, 504, 521, 522,
  524 e queda de conexão. O envio do transcript para `hooks/run`, que roda
  extração no servidor, só repete em 502, 503, 504, 521, 522 e em falha antes
  do envio; 524 e reset depois do envio não repetem, para não pagar a
  extração duas vezes.

## 0.14.1 — 2026-12-03

- **A instalação não reescreve mais o `settings.json` de quem tem "valorbrain"
  no caminho do HOME (FB-0493).** Até a 0.14.0, `planFor` e `managedHash`
  tratavam como "arquivo nosso" (escrito inteiro, apagado inteiro) qualquer
  caminho que contivesse `valorbrain`: um HOME em `/home/valorbrain/` (usuário
  de sistema, perfil do Hermes) ou um repositório em `.../valorbrain/` fazia o
  `~/.claude/settings.json` compartilhado parecer nosso, e a instalação o
  reescrevia inteiro: sumiam o `model`, as permissões e os hooks da pessoa (só
  sobrava o `.valorbrain-bak`). O mesmo teste, em `managedHash`, fazia a
  detecção de edição manual olhar o arquivo todo em vez das nossas entradas.
  Agora `ownsHooksFile(path, raw)` decide pelo nome do arquivo
  (`valorbrain.json`, o do Kiro e do Grok) e pelas entradas dele (todo comando
  é nosso, do connect ou self-hosted; ou o formato v1 do Kiro, uma lista de
  hooks); o caminho acima do arquivo nunca conta. O resto é arquivo
  compartilhado: o merge vale para qualquer caminho e só as entradas nossas
  (`isConnectHookEntry`) são trocadas ou removidas. Um `valorbrain.json` em
  que a pessoa pôs um hook dela também passa a ser mesclado, não substituído.

## 0.14.0 — 2026-12-02

- **Hook `subagent-start` (FB-0427).** Um subagente começa com o contexto
  limpo no Claude Code e no Codex: o que o `session-start` e o `prompt`
  injetaram fica na conversa do pai. O novo comando
  `hook subagent-start --harness=<id>` faz `POST /api/v1/hooks/cue` com
  `event: "subagent_start"`, o `session_id` do **pai**, o `agent_id` e o
  `agent_type` do payload, e imprime o bloco que o motor devolve (o ledger
  aberto do pai com a linha `origin`, 2 a 3 decisões do assunto e a instrução
  de gravar por nome; no máximo 1.500 caracteres, sem recall). Saída por
  harness: Claude Code, `hookSpecificOutput.additionalContext` com
  `hookEventName: "SubagentStart"`; Codex, texto puro no stdout (contexto de
  desenvolvedor do subagente). Os outros harnesses não recebem contexto de um
  início de subagente: não fazem pedido e não imprimem nada.
  Sem estado (nem contagem de turno, nem lock, nem registro de dedupe) e
  fail-open: falha de rede, timeout (o mesmo orçamento de 4 s dos momentos de
  contexto, `VALORBRAIN_HOOK_TIMEOUT_MS` vale) ou erro do motor saem com
  código 0 e sem contexto; o subagente começa do mesmo jeito.
- **O manifesto pede `subagent=1`.** `GET /setup/artifacts` passa a levar
  `&subagent=1` ao lado de `hooks=2`: é o connect dizendo que serve o hook.
  Só então o motor põe o `SubagentStart` no manifesto do Claude Code e do
  Codex; um motor que não conhece o parâmetro o ignora e o manifesto não
  muda. O hook roda a versão fixada pelo manifesto: até o pin do motor chegar
  a esta versão, o `subagent-start` do pin antigo é um no-op (sem saída,
  código 0). Depende do PR do motor que entrega o evento `subagent_start`
  (agentxagi/valorbrain#1443).
- **O token nunca vai ao stderr.** Um token com caractere de controle no meio
  (`\n`, NUL) faz o `fetch` lançar `Headers.append: "Bearer <token>" is an
  invalid header value`, e o hook escrevia a mensagem inteira. Toda linha de
  stderr dos hooks passa agora por `redactToken` (o token inteiro e cada pedaço
  de 8 caracteres ou mais entre caracteres de controle viram `<token>`): vale
  para `session-start`, `prompt`, `subagent-start` e `stop`.
- **O bloco do `subagent-start` sai bem formado.** Se o motor cortar o bloco no
  meio de um emoji, o substituto solto é trocado por U+FFFD (`toWellFormed`,
  Node 20 ou mais; no 18 o bloco sai como veio) em vez de ir ao subagente como
  `\ud83d` solto.

## 0.13.1 — 2026-12-01

- **`grok -p` é run roteirizado.** O `HEADLESS_CLI` ganhou a entrada `grok`:
  o hook acha o processo do Grok Build entre os ancestrais (`grok`, `agent` ou
  `grok-<os>-<arch>`, os nomes com que o instalador do Grok liga o mesmo
  binário) e lê as flags de turno único da 1.0.97: `-p`/`--single`,
  `--prompt-file` e `--prompt-json`. Com isso o `inferRunKind` manda
  `X-Run-Kind: routine` no checkpoint do Stop de um `grok -p`, e o
  `kickTranscriptUpload` não envia o transcript dele, nem quando um job
  retoma a sessão com `-c`/`--resume` e passa do piso de 3 Stops. Antes, um
  `grok -p` era tratado como sessão de uma pessoa. Conferido com o Grok Build
  1.0.97 de verdade: o hook roda como `sh -c <comando>` filho direto do
  processo `grok -p …`, com o argv como foi chamado. Grok interativo continua
  sem run kind. Os contornos `VALORBRAIN_SEND_TRANSCRIPT=off` e
  `VALORBRAIN_RUN_KIND=routine` continuam valendo e vencendo a inferência.
- **`--status --harness hermes` lê a versão do contrato do plugin.** O plugin
  do Hermes não tem arquivo de regras: o contrato fica em `_CONTRACT_VERSION`,
  no próprio `__init__.py`. O `statusFor()` procurava ali o marker
  `valorbrain-contract: vN` e mostrava `○ plugin no valorbrain block` com o
  plugin instalado e no contrato vigente. Agora: versão igual à do manifesto é
  `ok` (`contract v8`), versão antiga é `drift` (`contract v7 (current is
  v8)`), arquivo sem `_CONTRACT_VERSION` é `drift` (`plugin without a contract
  version — reinstall it`) e arquivo ausente segue `missing`. Mesma leitura
  que o `verify()` do adapter do Hermes no engine já fazia.
- **Textos: um token por computador.** Desde 16/10/2026 a aprovação no app
  (`/cli/link`, agentxagi/valorbrain-saas#80) cria um token MCP da pessoa por
  computador, usado por todos os agentes que ela autorizou, e entrega esse
  token sob cada harness. O `--help`, a mensagem depois da aprovação
  (`approved — N agent(s), sharing one token for this computer`), o cabeçalho
  de `login.mjs`, um comentário de `index.mjs` e o README diziam um token por
  agente. Sem mudança de comportamento: a CLI já gravava em cada harness o
  token que o app mandava para ele. O teste do login usa o formato novo do app
  (o mesmo token para os dois harnesses).

## 0.13.0 — 2026-10-16

- **Tipo de execução (ADR-084, D3).** Quando o harness diz que a sessão não é
  de uma pessoa, os hooks mandam `X-Run-Kind` no cue, no `hooks/run` e na
  chamada MCP de fallback, com o vocabulário do engine (`runKindFromSignals`):
  `routine` para Claude Code não assistido ou com entrypoint SDK/MCP, `omp -p`
  e `--mode json`, Hermes `cron`/`oneshot`/`batch`/`kanban`/`api`,
  `codex exec`, `gemini -p` ou CI, `kiro-cli --no-interactive` e
  `cursor-agent -p`; `pipeline` para sessão vinda de webhook. Sessão
  interativa, subagent, flush e tool não mandam nada. `VALORBRAIN_RUN_KIND`
  sempre vence. O engine tira `routine` e `pipeline` do feed dos outros
  agentes.
- **Persona e contrato do harness pelo env (D1).** `VALORBRAIN_SOURCE_AGENT`
  sai como `X-Source-Agent` (persona explícita, vence o harness declarado),
  `VALORBRAIN_AGENT_LANE` como `X-Agent-Lane`, `VALORBRAIN_REQUESTED_BY` (até
  120 caracteres) como `X-Requested-By` e `VALORBRAIN_AGENT_TEAM` como
  `X-Agent-Team`, também no fallback MCP legado. Qualquer escrita chega
  intacta ("João Conceição", "张伟"): o valor vai como bytes UTF-8, que o
  engine decodifica. Valor com caractere invisível (controle, formatação,
  separador de linha) não sai. São só rótulos: tenant, pessoa e autoridade
  continuam vindo do token.
- **Reinstalação preserva a persona da entrada MCP.** Um `X-Source-Agent` que
  a pessoa escreveu na entrada MCP (JSON) sobrevive ao `npx
  @valorbrain/connect`; o token, a URL e o `X-ValorBrain-Harness` vêm do
  manifesto.
- **Docs: o ambiente dos hooks do Gemini CLI.** O README, o `--help` e os
  comentários diziam que o Gemini CLI roda os hooks sem o ambiente. O Gemini
  CLI 0.43 passa o ambiente do processo e só filtra com
  `security.environmentVariableRedaction.enabled` (tira nomes de segredo, como
  `VALORBRAIN_TOKEN`) ou num runner do GitHub (só uma lista curta passa). Então
  `VALORBRAIN_SEND_PROMPT`, `VALORBRAIN_CHECKPOINT` e
  `VALORBRAIN_SEND_TRANSCRIPT` valem no Gemini, menos num runner do GitHub, onde
  também `CI` não chega ao hook. As chaves em `connect.json` valem sempre.
  Nenhuma mudança de comportamento.

## 0.12.1 — 2026-10-14

- **Repair of the hosted MCP auth in codex and grok.** connect ≤ 0.12.0
  wrote `[mcp_servers.valorbrain]` with `url` + `bearer_token`. codex-cli
  0.160.0 refuses the whole `~/.codex/config.toml` at startup with it
  ("bearer_token is not supported for streamable_http"; with a leftover
  `[mcp_servers.valorbrain.env]` also "env is not supported for
  streamable_http"), and grok 1.0.46 never reads the key (handshake "Auth
  required"). The table is rewritten to the key each harness reads, with the
  same token: codex `http_headers = { "Authorization" = "Bearer …" }`, grok
  `headers = { … }`, and a stale `env` subtable is dropped. Nothing else is
  touched: other keys, the codex `[mcp_servers.valorbrain.tools.*]` approvals,
  other servers, a self-hosted table (`command`). The file keeps its mode
  and a `.valorbrain-bak`; a symlinked config stays a symlink.
  - **Install** (`--harness codex|grok`): the repair runs after the merge, so
    an engine that still renders `bearer_token` lands the right shape.
  - **Heal** (the launcher's `heal`, the hook's detached heal): every heal
    repairs both files, whichever harness triggered it, before the manifest
    fetch — codex cannot start with the broken file, so its own hooks never
    fire. An install on 0.12.0 gets 0.12.1 through the pin; the first heal
    0.12.1 runs (at most the 6 h throttle later) repairs.
  - **mergeToml:** a hosted table written over a self-hosted one takes the
    self-hosted `env` subtable with it.
  - **`--status`:** the old shape is `drift`, with the command that fixes it.

## 0.12.0 — 2026-10-14

Publicar só depois do deploy dos leitores de transcript do engine (Codex,
Gemini, Kiro, Cursor): antes deles, o engine recebe esses arquivos e não
extrai nada.

- **Transcript no Stop para Codex, Gemini CLI, Kiro, Cursor e OpenCode.**
  Com `--transcript on`, o hook de Stop desses harnesses envia o transcript da
  sessão como já fazia o do Claude Code e do Grok: mesmas portas (turno
  concluído de verdade, sem continuação de bloqueio, 3 turnos antes do
  primeiro envio, no máximo a cada 10 min com crescimento, 8 envios por
  harness a cada 10 min).
  - **Codex:** o rollout do `transcript_path`. `codex exec` (também o SDK do
    Codex), `codex mcp-server`, clientes SDK do app-server e threads de
    sub-agente não enviam: o hook lê `source`, `thread_source` e
    `originator` da linha `session_meta`. Visto num `codex exec` real
    (codex-cli 0.160.0): o Stop dispara, e o de um sub-agente traz o
    `session_id` do pai com o rollout do filho.
  - **Gemini CLI:** o `transcript_path` do `AfterAgent`. Sessões de
    sub-agente (`kind: "subagent"`) não enviam, e o `AfterAgent` nem dispara
    para elas (0.43.0). `gemini -p`, pergunta na linha de comando e `CI=true`
    não enviam (a regra de headless do próprio Gemini).
  - **Kiro:** o Stop traz só `session_id` e `cwd`. O hook acha o arquivo em
    `~/.kiro/sessions/<sha256(cwd)[:16]>/<sess_…>/messages.jsonl` (Kiro CLI
    3.0/`--v3`) ou `~/.kiro/sessions/cli/<id>.jsonl` (motor legado). Não
    enviam: `kiro-cli chat --no-interactive` e, no legado, as sessões que um
    cliente ACP abriu (`session_created_reason: "subagent"`).
  - **Cursor:** o `transcript_path` (ou `CURSOR_TRANSCRIPT_PATH`), e quando o
    CLI não o manda, pelo `conversation_id` em
    `~/.cursor/projects/<workspace>/agent-transcripts/`. Só `.jsonl`. O
    `stop` só dispara para a conversa principal (sub-agente tem o
    `subagentStop`). `cursor-agent -p` não envia.
  - **OpenCode:** aceita o Stop do plugin hospedado
    (`hook stop --harness=opencode`, JSONL no formato do Claude Code). Só
    turnos com `status: "completed"`.
  - Gemini, Kiro e Cursor não dizem no payload que a execução é não
    interativa: o hook olha a linha de comando do processo do harness, com
    um `ps` (Linux, macOS). No Windows fica só o mínimo de 3 turnos.
  - Um Stop que chega pelo arquivo de hooks de outro harness (o Cursor roda
    o `settings.json` do Claude Code) só envia pelo arquivo do próprio
    harness.
  - Um transcript em JSON de arquivo único (Gemini CLI antigo) acima de
    8 MiB não é cortado e não é enviado.
  - `--transcript on` deixa de avisar "nothing is sent" para esses harnesses.
- **`sessionAttended` do Claude Code.** O Stop lê
  `CLAUDE_CODE_SESSION_ATTENDED`. Com `1`, o envio leva
  `input.sessionAttended: "1"` nas duas chamadas a `/api/v1/hooks/run`, e o
  engine só tira fatos dos turnos digitados por uma pessoa (FB-0205). Com `0`
  (`-p`/SDK, sessão em segundo plano, claude aberto por outro claude) o
  transcript não é enviado, como já era com o SDK. Sem a variável, nada muda.
  Os outros harnesses não têm um sinal equivalente; as execuções sem pessoa
  ficam de fora pelas regras acima.
- **Checkpoint no Claude Code sem "Stop hook error".** O checkpoint de memória
  saía como `{"decision":"block","reason"}`, que o Claude Code mostra como
  `Stop hook error: …` e com o aviso "Stop hook error occurred". Agora, no
  Claude Code, sai em `hookSpecificOutput.additionalContext` com
  `hookEventName` igual ao evento que rodou (`Stop` ou `SubagentStop`). O
  turno continua do mesmo jeito, com a mesma proteção de laço
  (`stop_hook_active`), e o texto aparece como `Stop hook feedback: …`.
  Codex, Kiro e Grok continuam com `decision:block`.
- **Claude Code mínimo para o checkpoint: 2.1.163.** É a primeira versão em
  que o `Stop` aceita `additionalContext` (CHANGELOG do Claude Code, 2.1.163).
  Numa versão anterior, a saída é descartada sem aviso e o checkpoint daquele
  turno se perde. Não há fallback para `decision:block`: o hook não recebe a
  versão do Claude Code, nem no payload nem no ambiente.

## 0.11.1 — 2026-10-14

Pequena, e também é a prova de que uma versão nova chega a todas as
instalações 0.11.0 sem ninguém mexer: só muda `~/.valorbrain/bin/connect/`.

- **Quebra de lock velho sem corrida.** Antes, dois heals que achavam o mesmo
  lock vencido podiam os dois apagar e recriar o lock, e cada um se achava o
  dono.
  - Agora o lock nasce de um hard link de um arquivo que já tem um token
    único. O lock vencido é quebrado com um rename atômico, conferindo que o
    arquivo movido é o mesmo que se viu vencido. Se não for, ele volta para o
    lugar e esse heal desiste.
  - Só quem tem o token solta o lock.
  - Em sistema de arquivos sem hard link (FAT/exFAT, alguns mounts de rede:
    `EPERM`, `ENOTSUP`, `EXDEV`), o lock é criado com `wx` e o token é relido
    para confirmar. As mesmas garantias valem.
- **`$HOME` gravável por todos.** No Linux e no macOS, a instalação (com a
  pessoa presente) recusa um `$HOME` de outro usuário ou gravável por todos
  (o+w sem sticky bit). Gravável pelo grupo (0775/2775) e sticky (1777) são
  aceitos. O connect nunca muda a permissão do `$HOME`.
  - **Uma atualização automática nunca silencia uma instalação que funciona.**
    O launcher só registra um problema no `$HOME` uma vez em `connect.log`,
    nunca recusa por isso. O heal mantém a versão em uso e só deixa de subir
    para uma versão nova enquanto o `$HOME` estiver gravável por todos (uma
    linha no log por versão). Testado com o 0.11.0 publicado instalando num
    `$HOME` 1777 e noutro 0777 e o heal do próprio 0.11.0 trocando para esta
    versão.
  - O launcher confere a pasta real que contém o `.valorbrain` (a partir do
    próprio caminho), não o `homedir()` do ambiente do hook.
  - Pastas com sticky bit não são recusadas pelos bits de escrita, em nenhum
    ponto da cadeia.
  - Um heal já na versão fixada não escreve nada e não checa diretórios.
- O GC apaga sobras `.lock-<v>.own-*` / `.break-*` de um heal que caiu, depois
  da janela de lock vencido.
- **Teste determinístico da corrida no `placeVersion`.** Uma barreira (só para
  teste) faz os dois heals passarem pela checagem "já instalado?" antes de
  qualquer um renomear. Com o lock, um só preenche e a primeira cópia nunca é
  apagada. O mesmo teste falha com o `placeVersion` sem lock da 1ea8d3c.

## 0.11.0 — 2026-10-14

- **Hooks que se atualizam sozinhos.** A instalação pede `client=launcher` e
  grava o mesmo comando em todo hook, para sempre:
  `node "~/.valorbrain/bin/connect/launcher.mjs" hook <evento> --harness=<id>`.
  - O comando não tem versão nem `||`, então funciona no Windows também
    (PowerShell 5.1, cmd).
  - O launcher (só módulos nativos) lê `current.json` e roda a `<versão>/`
    indicada ali, uma cópia completa do pacote que não precisa de
    `npm install`. O `yaml` passou a ser carregado só quando é preciso.
  - Se faltar o arquivo ou a pasta, o launcher escreve uma linha no stderr,
    devolve a resposta vazia e sai com 0.
  - O launcher confere toda a cadeia, de `~/.valorbrain` até o arquivo que
    roda, e recusa symlink, dono diferente ou permissão de escrita para
    grupo/outros. Instalação e heal tiram essa permissão de `~/.valorbrain` e
    `bin/` e deixam `connect/` em 0700. No Windows só valem as checagens de
    tipo e symlink (não há uid nem bits de modo).
- **Atualização sem npx e sem tocar no harness.**
  - O heal baixa o tarball que o manifesto assinado nomeia, confere o sha512
    assinado, descompacta com um leitor de tar próprio numa pasta temporária,
    renomeia e troca o `current.json` (e o `launcher.mjs`, se mudou).
  - O download é cortado em 10 MB: pelo Content-Length antes de ler e, sem
    ele, no meio do stream.
  - Um lock por versão impede que dois heals simultâneos apaguem o que o outro
    instalou. O `current.json` só aponta para uma pasta já completa.
  - Roda a cada 6 h e também na hora em que o engine responde com outro
    `client_pin`, uma vez por versão. Sempre em segundo plano.
  - Nunca roda tag, faixa de versões, versão < 0.11.0 nem sha512 diferente.
  - Os arquivos de configuração dos harnesses não mudam numa troca de versão.
  - O `heal-dispatch` e o `npx … heal` da 0.10 saíram.
- **Escopo de coleta.** Cada harness em `connect.json` ganha
  `consented_scope`. Um manifesto com `data_scope` maior fica retido até a
  pessoa rodar o instalador: o heal escreve uma linha em `connect.log`, grava
  `update_blocked` e o `--status` mostra o motivo.
- **Cabeçalhos em toda chamada ao engine** (cue, hooks/run, envio de
  transcript, `runtimes/register`):
  - `X-ValorBrain-Client: connect/<versão>`;
  - `X-ValorBrain-Harness`;
  - `X-ValorBrain-Install` (`install_id` aleatório por harness em
    `connect.json`);
  - `X-ValorBrain-Client-State` (`blocked-scope=<n>` ou `needs-reinstall`).
- **Migração da 0.10.** O primeiro heal da 0.11 troca o comando dos hooks uma
  vez para todos os harnesses, menos o Codex.
  - O Codex fica como está e informa `needs-reinstall`; quem migra o Codex é
    o instalador rodado por uma pessoa.
  - Toda entrada de `connect.json` ganha `install_id` e `consented_scope: 1`.
    Se a ponte do omp ou o plugin do Hermes já tinham um id, ele é
    reaproveitado.
- **omp e Hermes.** `launcher.mjs heal --harness=omp|hermes` atualiza a ponte
  `.ts` e os arquivos do plugin pelo manifesto assinado, com as regras de
  edição manual. O Hermes faz isso sem token.
- O heal nunca migra os hooks do Codex, nem com mudança de contrato.
- `--transcript on` no omp não diz mais "nothing is sent": a ponte envia.
- `--status` mostra o launcher, a versão em uso, a versão fixada e a
  atualização retida. `--remove` apaga o launcher quando nenhum harness o usa.

## 0.10.1 — 2026-10-14

- **Transcript opt-in no Claude Code e no Grok.** Com `--transcript on`
  (`send_transcript: true` em `connect.json`) ou `VALORBRAIN_SEND_TRANSCRIPT=on`,
  que vence o arquivo nos dois sentidos, o hook de Stop manda o transcript da
  sessão para `/api/v1/hooks/run`: `episode-extractor` (documento da conversa
  em `claude-transcripts` e episódios), depois `decision-extractor`. O padrão
  continua desligado; sem opt-in nada muda.
  - **Quando:** a primeira vez depois de 3 Stops concluídos na sessão. Depois
    disso, só quando o arquivo cresceu e já passaram 10 min desde o último
    envio. Stop que continua um bloqueio (`stop_hook_active`), sessão via SDK e
    o mesmo Stop entregue por dois arquivos não contam.
  - **Limite por harness:** 8 envios por 10 min (16 chamadas, contra o limite de
    40 do engine por token).
  - **Como:** o hook só decide, sob um lock por harness, e dispara
    `transcript-upload` em segundo plano; ele nunca espera o envio. O token não
    vai no argv.
  - **Tamanho:** até 8 MiB. Um arquivo maior manda o final, com as linhas
    cortadas do início trocadas por linhas vazias, para que o cursor de linhas
    do engine não se perca. Os hooks de extração legados também passaram a
    mandar o final, não mais o começo.
  - **Falhas:** uma linha em `connect.log`, sem conteúdo. 401/403/413 pausam o
    envio por 6 h; 429, por 30 min.
  - Codex e Gemini CLI informam um transcript em formatos que o engine não lê,
    e Kiro e Cursor não informam nenhum: nada é enviado por eles. O
    `--transcript on` nesses harnesses avisa isso.
  - **Hooks de extração ligados à mão:** um off explícito (`--transcript off`
    ou `VALORBRAIN_SEND_TRANSCRIPT=off`) agora vence. O transcript não é lido
    nem enviado, e os hooks que só leem o transcript não são chamados. Até a
    0.10.0 esses hooks enviavam o transcript mesmo com o off. Com a chave sem
    valor, eles continuam enviando como na 0.9, porque ligá-los à mão é o
    opt-in.

## 0.10.0 — 2026-10-14

- **Hooks sem npx a cada evento.** A instalação pede ao engine o manifesto
  `client=local` (`/setup/artifacts?…&hooks=2&client=local`), copia `hook.mjs`
  e `manifest-signature.mjs` para `~/.valorbrain/bin/connect/0.10.0/` (pasta
  0700, arquivos 0644, tmp + rename) e grava
  `node "<caminho>" hook <evento> --harness=<id> || npx -y @valorbrain/connect@<pin> hook …`.
  - Medido num servidor Linux: 650–700 ms por evento com npx aquecido, contra
    27–55 ms com o cliente local.
  - Se o arquivo faltar, o npx fixado atende o evento com o mesmo stdin.
  - Windows continua no npx por padrão (o Windows PowerShell 5.1 do Gemini CLI
    não aceita `||`). `VALORBRAIN_HOOK_CLIENT=local|npx` escolhe o modo.
  - Engine que não conhece `client=local`, ou que fixa outra versão, recebe os
    hooks npx como antes.
- **Self-heal fora do caminho do hook.** O cliente local nunca espera o heal.
  Quando ele vence (6 h), o cliente dispara em segundo plano um processo que
  confere a assinatura do manifesto e roda
  `npx -y @valorbrain/connect@<hook_client_version> heal --harness=<id>` (novo
  subcomando `heal`). Nunca roda versão que o manifesto assinado não fixa, nem
  versão anterior à 0.10.0. Pelo npx, o heal continua no processo, como antes.
  - Um hook npx da 0.10 cujo cliente local nunca foi tentado faz o heal no
    primeiro evento, uma vez por versão. É assim que uma instalação 0.9 sai do
    npx depois que o engine fixa a 0.10.
  - Um heal de versão diferente da fixada não escreve nada e passa a vez à
    versão fixada.
- `--status` mostra `client: local <versão>` ou `client: npx <versão>` em cada
  arquivo de hooks.
- Versões locais que nenhum hook usa são apagadas 24 h depois. `--remove`
  apaga na hora quando nenhum harness usa mais a versão.
- `CLIENT_VERSION` e o estado do heal (`connect-state.json`) passaram para o
  `hook.mjs`, que roda sozinho como cliente local.
- **Instalação troca hooks self-hosted pelos hospedados.** `valorbrain hook`,
  `valorbrain-hook-env hook`, `vbhook` e `clawmem hook` saem dos arquivos de
  hooks que a instalação escreve, comando a comando: hooks de terceiros ficam,
  mesmo no mesmo grupo. O plano lista os nomes (também no `--dry-run`) e fica
  o `.valorbrain-bak`.
  - Kiro: o standalone self-hosted é substituído inteiro. Com
    `--kiro-engine=legacy`, é apagado ao lado do agent config.
  - Até a 0.9, a instalação somava 3 hooks hospedados aos 8 self-hosted do
    Claude Code: contexto duas vezes por prompt e os extratores mais o
    checkpoint no Stop.
  - O self-heal nunca remove hooks self-hosted. Se houver hospedados e
    self-hosted no mesmo arquivo, escreve uma linha por heal em `connect.log`
    com o comando que resolve. `--remove` e `--mcp-only` só mexem nas entradas
    do connect.
- `connect-state.json` é gravado com tmp + rename: um leitor concorrente não
  vê mais arquivo pela metade e não perde `written`/`hook_clients`.
  `hook_clients` é guardado por harness e por caminho, então o mesmo harness em
  dois escopos não apaga a versão do outro.
- O heal roda `npx --no-update-notifier --loglevel=warn -y …@<pin> heal`, sem
  os avisos do npm 12. Ele não usa `--prefer-offline`: logo depois de um bump
  de pin, o packument em cache não tem a versão nova e o npm falharia com
  ETARGET.

## 0.9.0 — 2026-10-12

- `--mcp-only`: grava o servidor MCP e o bloco de instruções, sem hooks — nada é
  enviado a cada turno. Num harness que já tinha hooks, tira as nossas entradas.
  O modo fica em `~/.valorbrain/connect.json` (`mode: "mcp-only"`), aparece em
  `--status` e o self-heal nunca traz os hooks de volta; rodar de novo sem a
  flag instala os hooks. Hook nosso editado à mão segue a regra de edição
  manual (sem terminal, fica): aí o instalador e o `--status` dizem que ele
  continua enviando e apontam `--mcp-only --force`. Aceita também
  `--mcp-only=true|1|yes|on` / `=false|0|no|off`; outro valor sai com código 2.
  Junto com `--prompt`/`--transcript`/`--checkpoint` (que só gravam a escolha
  e saem) não é aplicado, e o stderr avisa.
- Flag desconhecida agora gera aviso no stderr
  (`warning: ignoring unknown flag(s): …`) e a instalação segue. Até a 0.8.1
  ela era ignorada em silêncio (`--mcp-only` na 0.8.1 fazia a instalação
  completa). Nunca vira erro: scripts e docs que passam flags novas continuam
  rodando.
- `--checkpoint on|off`: chave salva por harness em `connect.json`
  (`checkpoint`), como `--prompt`. O hook de Stop segue a mesma precedência do
  prompt: `VALORBRAIN_CHECKPOINT` (off|on, agora nos dois sentidos) > arquivo >
  ligado. É o único desligamento local no Gemini CLI, que roda os hooks sem o
  ambiente.

## 0.8.1 — 2026-10-11

- Confia também na chave reserva dos manifestos (kid `740a7527ff9447c2`); o
  `prepublishOnly` recusa publicar com menos de duas chaves.

## 0.8.0 — 2026-10-11

- Manifesto assinado (ed25519) conferido antes de escrever qualquer arquivo;
  arquivo editado à mão nunca é regravado pelo self-heal; `--prompt off` por
  harness.
