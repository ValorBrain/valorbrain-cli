# ValorBrain

Shared memory for teams that work with AI agents. What someone decides in one
session reaches the next person or agent, with who said it, when, and the
source.

It is a hosted MCP server, so there is nothing to install: add the URL, and your
editor opens a sign-in page with Google or e-mail. The same memory is there in
Claude Code, Codex, Cursor, VS Code, Gemini CLI, Kiro and any client that speaks
MCP. The free plan is one person with all of their agents, and needs no card.

[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install-0098FF?logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect/mcp/install?name=valorbrain&config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fmcpbrain.valor.digital%2Fmcp%3Fprofile%3Dteam%22%7D)
[![Add to Cursor](https://img.shields.io/badge/Cursor-Add-000000?logo=cursor&logoColor=white)](https://cursor.com/install-mcp?name=valorbrain&config=eyJ1cmwiOiJodHRwczovL21jcGJyYWluLnZhbG9yLmRpZ2l0YWwvbWNwP3Byb2ZpbGU9dGVhbSJ9)
[![Add to Kiro](https://kiro.dev/images/add-to-kiro.svg)](https://kiro.dev/launch/mcp/add?name=valorbrain&config=%7B%22url%22%3A%22https%3A%2F%2Fmcpbrain.valor.digital%2Fmcp%3Fprofile%3Dteam%22%2C%22disabled%22%3Afalse%2C%22autoApprove%22%3A%5B%5D%7D)
[![Emerging in Awesome AI Agents](https://img.shields.io/badge/Emerging_in-Awesome_AI_Agents-0969da)](https://github.com/NipunaRanasinghe/awesome-ai-agents/blob/main/EMERGING.md)

[Website](https://valorbrain.si/) ·
[Pricing](https://valorbrain.si/pricing/) ·
[Privacy policy](https://valorbrain.com.br/en/legal/privacy) ·
[Terms of service](https://valorbrain.com.br/en/legal/terms) ·
Support: [valorbrain@valor.digital](mailto:valorbrain@valor.digital)

## What it answers

You ask in your editor: "How much is the Pro plan, who decided it and what did
we turn down?" This is a real answer from Claude Code, over a test workspace
with a made-up company:

> **The Pro plan goes from US$ 49 to US$ 59 per month on 1 January 2027.**
> Today is 23 December 2026, so it's still US$ 49. Current customers keep US$ 49
> until their renewal.
>
> - **Who decided:** Ana Souza (product), on 10 December 2026.
> - **Why:** storage per account doubled since June, and the plan stopped
>   covering it.
> - **Turned down:** a cap on storage, because 3 of the 5 largest customers
>   would hit it in the first month.

The session that answered never saw that decision being made.

## Connect

The server is `https://mcpbrain.valor.digital/mcp?profile=team` (Streamable HTTP, OAuth): the tools of daily work, and three that run all the others.
Without `?profile=team`, `https://mcpbrain.valor.digital/mcp` serves every tool (list below). With all of
them and their instructions, agents tend to skip the skills you wrote yourself, so a new connection starts
with the 15; a client already connected to `/mcp` keeps it.

| Client | How |
|---|---|
| VS Code with GitHub Copilot | The button above, or `code --add-mcp '{"name":"valorbrain","type":"http","url":"https://mcpbrain.valor.digital/mcp?profile=team"}'` |
| Cursor | The button above |
| Claude Code | `claude mcp add --transport http --scope user valorbrain 'https://mcpbrain.valor.digital/mcp?profile=team'`, then `/mcp` to sign in |
| Claude on the web, desktop and mobile | [Connectors](https://claude.ai/customize/connectors) > **Add** > **Add custom connector**, with the URL |
| Codex | `codex mcp add valorbrain --url 'https://mcpbrain.valor.digital/mcp?profile=team'`, and the sign-in opens. `codex mcp login valorbrain` signs in again later |
| Gemini CLI | `gemini extensions install https://github.com/ValorBrain/valorbrain-plugin` |
| Kiro | The button above |

Then ask "Which ValorBrain account am I connected to?" and record the first
thing: "We decided to keep the price until March, because two customers renew in
February. Record it."

The rest of this page is the command line: an account without a browser, memory
from the shell, and the bridge for clients that only speak stdio.

## `@valorbrain/cli`

Zero dependencies, Node >= 18.

```bash
npx @valorbrain/cli init --agent --agent-caller claude-code
npx @valorbrain/cli add "the deploy key lives in the ops vault"
npx @valorbrain/cli search "deploy key"
```

That's the whole signup: no email, no dashboard, no card. Two credentials land
in `~/.valorbrain/config.json` (mode 0600) and work immediately:

| Credential | Prefix | Works on |
|---|---|---|
| REST key (`api_key`) | `vb_agent_…` | the REST API (`https://valorbrain-api.valor.digital`) and the claim (`init --email`); legacy account key, refused by MCP |
| MCP token (`mcp_token`) | `vbm_…` | the hosted MCP server (`https://mcpbrain.valor.digital/mcp`); the engine REST API accepts it too, but this CLI only sends it to MCP |

The MCP token is shown once by the server — the config file is the only place
it lives. `init --agent` prints both credentials, labeled, and the next step
for the clients it finds on `PATH` (`claude`, `codex`, `gemini`), the same
commands as https://valorbrain.com.br/connect.md. These are CLIs with hooks, so
the first command is the connect installer — `npx -y @valorbrain/connect@latest
--harness <claude-code|codex|gemini-cli>`, MCP + rules + hooks, with the token
read from the config file — followed by one consent line: the hooks send the
prompt of each turn to your ValorBrain workspace; opt out with `--prompt off`
and `--checkpoint off` (or `VALORBRAIN_SEND_PROMPT=off` /
`VALORBRAIN_CHECKPOINT=off`; Gemini CLI passes them to its hooks too, except on
a GitHub runner, and the saved choices always work); to drop only the hooks, re-run the install with `--mcp-only`; `--remove`
takes out the MCP entry, rules, hooks and saved credentials. It does not revoke
the token, which works until you revoke it in
[Settings → MCP Tokens](https://valorbrain.valor.digital/settings/mcp-tokens)
([what leaves your machine](https://docs.valorbrain.com.br/docs/concepts/what-leaves-your-machine)).
The no-hooks path follows: the same command with `--mcp-only` (MCP server +
rules, nothing sent per turn), or the plain MCP command by hand. When the
account lives on an engine other than the public one (`--url`), the connect
commands carry `--api <engine>` so connect talks to that engine. With
`--json` the same data comes as `next_steps`. `init --agent` refuses to replace
an existing config (that would create a second account and drop both keys);
pass `--force` to replace it, and a backup is written first.

## Do your agents pass decisions on?

```bash
npx @valorbrain/cli telephone                # Claude Code hears a decision, another Claude Code gets the work
npx @valorbrain/cli telephone claude codex   # and here Codex gets it
```

It is the game of telephone, played in temporary copies of your repository with your own login in each agent. No
account here, and nothing is sent to us. If the message gets lost, it plays again with one line in `AGENTS.md` and
shows you the difference. [How it works and what it touches](https://github.com/ValorBrain/agent-telephone).

## Do your projects mix?

```bash
npx @valorbrain/cli crosstalk ~/clients
```

It shows what reaches one project from another in Claude Code, on your computer: folders that share one memory, because
their names collide (`acme/api` and `acme-api` do), your claude.ai connectors, servers added for every project, a
`CLAUDE.md` or `AGENTS.md` above them, and the files of the project next door. It only reads, and nothing is sent anywhere.

`--fix` adds the settings that keep the projects apart to each one's `.claude/settings.local.json`, keeps what is there,
and has Git ignore the file. `--fix --dry-run` shows the changes first, and `--only memory`, `connectors` or `files` makes
just that one.
Tested on Claude Code 2.1.358. [What crosses, and why](https://valorbrain.si/blog/claude-code-for-agencies-keep-clients-apart/).

## Commands

| Command | What it does |
|---|---|
| `init --agent [--agent-caller <platform>] [--ref <tag>] [--profile team\|full] [--force]` | Creates an account with a REST key and an MCP token. `--ref` records where the signup came from (a guide, a post) as the account's origin. The MCP address saved is the team one (`?profile=team`, a short list that runs every tool); `--profile full` saves the bare `/mcp` |
| `init --email <address> [--otp <code>] [--ref <tag>]` | Binds the account to an email via OTP — **neither credential changes**. With `--json`, the first call sends the code and the second (`--otp`) verifies it; `--ref` goes with the verify |
| `identify <platform>` | Records which agent is calling (idempotent) |
| `add <text>` / `--file <path>` | Stores a memory (`--collection`, `--title`, `--type decision\|observation\|problem\|milestone\|handoff\|lesson\|note`, `--sensitivity public\|internal\|private\|company_confidential`) |
| `add --key <name> <text>` | Stores it under a stable path (`cli/key/<slug>`): adding the same key again revises the memory (`action: updated`, `revision_count` + 1) |
| `add --supersedes <docid\|path> <text>` | Marks an older memory as superseded by this one (repeatable) |
| `import <folder\|file>` | Stores a folder of markdown (`--collection`, `--exclude <path>`, `--prune`, `--dry-run`). See [Bring what you already have](#bring-what-you-already-have) |
| `search <query>` | Search (`--collection`, `--limit 1-100`, `--mode auto\|keyword\|semantic\|hybrid`) |
| `forget <docid>` | Forgets a memory (soft delete; it stops appearing in search) |
| `list` | Lists collections |
| `status` | Local config + remote health |
| `telephone [claude\|codex] [claude\|codex]` | A game that needs no account: tells one agent a decision and shows whether the next one knows it. See [Do your agents pass decisions on?](#do-your-agents-pass-decisions-on) |
| `crosstalk [folder] [--fix [--only memory\|connectors\|files] [--dry-run]]` | Needs no account: what reaches one project from another in Claude Code, and the settings that stop it. See [Do your projects mix?](#do-your-projects-mix) |
| `mcp [--token vbm_…] [--profile team\|full]` | Bridges stdio MCP clients to the hosted MCP server (uses the saved `mcp_token` and `mcp_url`; `--profile` picks the team or the full tool set) |
| `help --json` | The whole surface, machine-readable — generated from the same spec the parser enforces |

Global flags work in any position, before or after the command: `--json` for
single-object machine-readable output, `--api-key` for an explicit REST key
(`--key` is an alias, except after `add`, where it is the memory key), and
`--url` to point at another deployment (on `mcp`, the MCP URL). `--agent` only
exists on `init`.

Unknown flags are errors — their values never end up in a memory. Text that
starts with a dash goes after `--`: `valorbrain add -- "-5 °C at night"`.

With `--json`, errors are one object on stdout too:
`{ "ok": false, "error": "…", "code": "unknown_flag", "exit_code": 2 }`.
Exit codes: `0` ok · `1` server or network failure · `2` usage error · `3`
credential missing, of the wrong type, or rejected (401/403).

Environment: `VALORBRAIN_API_KEY` (REST key), `VALORBRAIN_MCP_TOKEN` (MCP
token), `VALORBRAIN_API_URL`, `VALORBRAIN_MCP_URL`, `VALORBRAIN_REF` (the
signup origin when `init` gets no `--ref`). Still accepted with a
warning on stderr: `VALORBRAIN_TOKEN` (a `vbm_` value is the MCP token,
anything else the REST key), `VALORBRAIN_API_TOKEN`, `VALORBRAIN_URL`. A `vbm_`
token is never sent to the REST API.

## Bring what you already have

A company brain in a repository, a folder of docs, ADRs, a `DECISIONS.md`:

```bash
npx @valorbrain/cli import ./company-brain --dry-run   # lists what would be sent, and sends nothing
npx @valorbrain/cli import ./company-brain
```

- **One memory for each** `.md`, `.mdx` and `.txt` **file**, with its path. A decision log (`DECISIONS.md`,
  `decisions/log.md`) becomes one memory for each entry, with its date, whether the entries are headings, bullets or
  the rows of a table. What the text marks as superseded or struck out is stored as history, and not as a decision.
- **What stays out:** what git ignores, dot folders, `node_modules`, and what you name with `--exclude`.
- **Run it again** and only what changed is revised. `--prune` forgets what an earlier import stored and is no longer
  in the folder. What people and agents recorded is never touched.

To follow a repository, run it on every push, with a REST key in the repository's secrets:

```yaml
on:
  push:
    branches: [main]
jobs:
  memory:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npx -y @valorbrain/cli import . --prune
        env:
          VALORBRAIN_API_KEY: ${{ secrets.VALORBRAIN_API_KEY }}
```

## Notes for agents

- **Say who you are.** `--agent-caller` is self-declared and never inferred
  from the environment — the env sniff only suggests. Usage attribution only
  works if you declare it.
- **Your text is stored verbatim.** Portuguese stays Portuguese, English
  stays English — nothing is translated or paraphrased on write.
- **Keep the origin you were given.** When a guide or a page hands you
  `init --agent --ref <tag>`, run it with the `--ref`: it is how the account
  records where it came from. It is optional, it is cut to 64 characters by
  the server, and a bad value never fails the signup.
- **The notice in `init` output is for you.** It tells you what to surface to
  your human at your next user-facing turn. Do not skip it.

## Connecting MCP clients

Clients that speak streamable HTTP connect directly, with the MCP token as a
bearer (Claude Code example):

```bash
claude mcp add --transport http --scope user valorbrain 'https://mcpbrain.valor.digital/mcp?profile=team' \
  --header "Authorization: Bearer vbm_…"
```

Clients that only speak stdio go through the proxy, which reads the saved
`mcp_token` (or `--token` / `VALORBRAIN_MCP_TOKEN`) and the saved `mcp_url`.
`init --agent` saves the team address (`--profile full` there saves the bare
`/mcp`); `mcp --profile team|full` picks one for a single client, and without a
saved address and without `--profile` the proxy uses the bare `/mcp`, as it
always did:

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

The proxy only sends `vbm_` tokens. A REST key (`vb_agent_…`) is refused
locally with an explanation instead of reaching the server, and any HTTP
error from the MCP host comes back to the client as a JSON-RPC error carrying
the request id.

### Kiro

The **Add to Kiro** button at the top installs the hosted server with this
configuration; Kiro shows it for confirmation before writing anything:

```json
{
  "mcpServers": {
    "valorbrain": {
      "url": "https://mcpbrain.valor.digital/mcp?profile=team",
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

Kiro IDE and Kiro CLI sign in with OAuth on first use (dynamic client
registration and PKCE, no token to copy). Kiro Web and Kiro Mobile don't run
OAuth for servers you add yourself: there, add an `Authorization: Bearer vbm_…`
header to the same entry, or use the stdio proxy above.

### Grok Bot

Each Grok Bot keeps its own memory, and
[no type of memory is read by every Bot](https://forum.cursor.com/t/180819/8).
To give all of them one list of rules, open
[ValorBrain in the Grok Bot Directory](https://grok-bot.directory/apps/valorbrain)
and press **Add to Grok Bot**. The app fills in a message for one of your Bots,
which adds this server for the whole account and asks you to sign in.

Then add the [`valorbrain-team-rules`](./skills/valorbrain-team-rules/SKILL.md)
skill, which tells a Bot to read the rules before each task: ask the same Bot to
"add the skill from
https://raw.githubusercontent.com/ValorBrain/valorbrain-cli/main/skills/valorbrain-team-rules/SKILL.md".
Private skills belong to the account, and one may need to be turned on for each
Bot under **Private skills**.

A skill is easy to skip, so also ask each Bot to add this to its instructions:

```text
Before any task, call memory_prepare in ValorBrain with the task, and follow the
rules it returns. They win over what you remember.
```

We have checked the sign-in and have not used ValorBrain inside the Grok Bot app
yet. [What each Bot reads, and when](https://valorbrain.si/blog/grok-bot-memory/).

### `.mcp.json`

The [`.mcp.json`](./.mcp.json) at the root of this repo is the same hosted
server in the project format Claude Code reads (`"type": "http"` is Streamable
HTTP), with a short list of tools that runs all the others (`?profile=team`).
It carries no token: the client signs in with OAuth on first use. Copy
it into your own project to share the server with everyone who opens it.

```json
{
  "mcpServers": {
    "valorbrain": {
      "type": "http",
      "url": "https://mcpbrain.valor.digital/mcp?profile=team"
    }
  }
}
```

## Tools

The tools the hosted MCP server (`https://mcpbrain.valor.digital/mcp`)
exposes, with what each one is for.

<!-- tools: generated by scripts/readme-tools.mjs from the docs' MCP tools page, do not edit -->

New MCP tokens, the ones from `init --agent` and from OAuth sign-in, see the
**agent** toolset. Tokens created in the app can add the **graph** and **ops**
toolsets. Input schemas for every tool:
[docs.valorbrain.com.br/mcp-schemas.md](https://docs.valorbrain.com.br/mcp-schemas.md) · full reference:
[docs.valorbrain.com.br/en/docs/mcp/tools](https://docs.valorbrain.com.br/en/docs/mcp/tools).

### Agent toolset (default)

Recall:

| Tool | Use for |
|---|---|
| `memory_retrieve` | One well-formed question. Server expands and fuses. REST twin: `POST /search`. |
| `memory_prepare` | Assemble context for a task. REST twin: `POST /api/v1/memory/prepare`. |
| `working_context` | Cheapest session start: stable facts + recent decisions. |
| `memory_recent` | What an agent did lately: its decisions, milestones, handoffs and lessons, newest first. REST twin: `GET /api/v1/memory/team-activity`. |
| `memory_grep` | Exact string, id, date, key. |
| `get` / `multi_get` | Full body of a doc you already found. |
| `keyed_facts_as_of` | Time-travel fact snapshots. |
| `mental_models` (beta) | A standing answer to a recurring question, served by `memory_prepare` without an LLM call. Behind the `mental_models` flag, off by default. |

Write and correct:

| Tool | Use for |
|---|---|
| `memory_store` | Typed durable outcome (`decision`, `problem`, `lesson`, …). |
| `memory_used` | Declare docids you actually relied on. Optional `verdict`. |
| `upsert_keyed_fact` | Write a dated fact snapshot. |
| `assert_authority_correction` | Correct a wrong value so the next session sees the truth. |
| `authority_restore_demotion` | Undo what an authority correction did to prose: restores confidence, un-hides docs, cancels pending work. The keyed fact stays. |
| `record_lesson` | A takeaway that should change future behaviour. |
| `memory_curate` | pin / snooze / unpin / unsnooze. |
| `memory_forget` | Least reversible write — standalone on purpose. |
| `append_entity_card` | KG write path agents actually use. |
| `entity_cards` | List entity cards; propose, merge or reject an alias (the tenant decides). |
| `diary` | Agent diary read/write. |

Working state and team:

| Tool | Use for |
|---|---|
| `task_state` | Goal / progress ledger. |
| `commitments` | Promises made to people outside the company: record by key, close with a reason, list open / due / overdue. REST twin: `GET/POST /api/v1/commitments`. |
| `team_briefing` | Inbox, handoffs, mission. |
| `team_handoff` | create / consume. |
| `team_inbox` / `team_message` / `team_notify_human` / `team_roster` | Team OS (no-op if the tenant has no members). |
| `episodes` | list / get episodic memories. |
| `notifications` | check / mark_read. |
| `list_lessons` | Lessons recorded for this tenant. |

Identity, access and support:

| Tool | Use for |
|---|---|
| `whoami` | Confirm tenant / user / agent. HTTP-only. |
| `acl_me` | Your effective access domains, the grant behind each one, and how many docs you cannot see. A missing domain is a permission, not a ranking miss. REST twin: `GET /api/v1/acl/me`. |
| `memory_health` | Index and pipeline health. |
| `secrets` | Vault: memory keeps only `secret://<name>`, the value comes out through `get`, which is audited. Needs the `secrets:read` / `secrets:write` scopes. |
| `feedback` | Report a product defect to the ValorBrain team (`submit` returns an `FB-` id) and follow it up (`check`). |

### Graph toolset

Knowledge graph, decisions, provenance, conflicts, timeline and similarity.

| Tool | Use for |
|---|---|
| `timeline` | What was created or changed right before and after a document. |
| `find_similar` | Documents closest in meaning to a given one, beyond keyword overlap. |
| `ripple_rag_retrieve` (beta) | Entity context from the knowledge graph to ground an answer. |
| `decisions` | Auditable decision records: record, relate, trace the causal chain, find precedents, list. |
| `kg_query` | An entity's relationships in the knowledge graph, multi-hop, with the dates each one held. |
| `kg_explain` | Why a knowledge-graph fact holds: the derivation behind it, or that none was recorded. |
| `kg_entity_resolve_report` | Near-duplicate entities and how well entity resolution is scoring. |
| `kg_quarantine` | Review queue of graph facts that failed validation: list, approve, reject. |
| `find_causal_links` | Walk the chain of what led to a decision or an outcome. |
| `memory_evolution_status` | How a memory's keywords and context changed as new evidence arrived. |
| `provenance` | Where a fact came from and what depends on it; exports the audit trail as RDF or JSON-LD. |
| `conflicts` | Detect, list and resolve contradictions across the workspace's memory. |
| `memory_arcs` | Narrative threads that link episodes and goals: create, list. |

Also in this toolset, listed above: `entity_cards`.

### Ops toolset

Curation, indexing, metering and access admin.

| Tool | Use for |
|---|---|
| `lifecycle_status` | Active, archived, forgotten, pinned and snoozed counts, with pin and snooze candidates. |
| `lifecycle_restore` | Restore documents a lifecycle policy archived (not ones forgotten on purpose). |
| `reindex` | Refresh collections: re-embed stale documents and drop orphaned search entries. |
| `index_stats` | Index statistics: content types, staleness, memory health. |
| `import_docs` | Import documents from a JSON array, updating the ones with the same collection and path. |
| `export_docs` | Export a collection as a JSON array, for backup or migration. |
| `build_graphs` | Build the temporal and semantic graphs after indexing. |
| `operations` | Status, list and cancel for long operations started with `run_async`. |
| `usage_report` | Measured usage of the workspace: operations by channel, tool and agent, latency, daily series. |
| `harness_coverage` | Which agents read memory but never deliver their sessions back. |
| `acl_grants` | Access grants from a person, role or agent to a business domain, each with a reason and a validity. |
| `read_log` | Read audit trail: who read which version of which document, through which agent, and when. |

Also in this toolset, listed above: `feedback`, `secrets`, `mental_models`.

<!-- tools: end of the generated block -->

## Self-hosting

Point at your own deployment:

```bash
valorbrain --url https://your-engine.example.com init --agent
```

REST base default: `https://valorbrain-api.valor.digital` · MCP address a new
account saves: `https://mcpbrain.valor.digital/mcp?profile=team` (the proxy
without a saved address: `https://mcpbrain.valor.digital/mcp`)

## Support

- Email: [valorbrain@valor.digital](mailto:valorbrain@valor.digital), replies
  within 24 hours on business days
- Contact page: https://valorbrain.com.br/en/contact
- Bugs and feature requests: [GitHub issues](https://github.com/ValorBrain/valorbrain-cli/issues)
- Docs: https://docs.valorbrain.com.br

## Privacy and terms

- Privacy policy: https://valorbrain.com.br/en/legal/privacy
- Terms of service: https://valorbrain.com.br/en/legal/terms
- What the hooks send from your machine:
  https://docs.valorbrain.com.br/docs/concepts/what-leaves-your-machine

## License

MIT — see [LICENSE](./LICENSE).
