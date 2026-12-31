# valorbrain

The [ValorBrain](https://valorbrain.si/) command line, under its short name.
This package installs [`@valorbrain/cli`](https://www.npmjs.com/package/@valorbrain/cli)
and runs it: same command, same options, same config file.

```bash
npx valorbrain init --agent --agent-caller claude-code   # create an account, no e-mail needed
npx valorbrain add "the deploy key lives in the ops vault"
npx valorbrain search "deploy key"
npx valorbrain help
```

ValorBrain is shared memory for teams that work with AI agents. What someone
decides in one session reaches the next person or agent, with who said it, when,
and the source.

To connect an editor (Claude Code, Codex, Cursor, VS Code, Gemini CLI, Kiro) you
don't need this package: it is a hosted MCP server, and the
[README of the repository](https://github.com/ValorBrain/valorbrain-cli#connect)
has the URL and the command for each one.

## Which packages are ours

| Package | What it is |
|---|---|
| [`@valorbrain/cli`](https://www.npmjs.com/package/@valorbrain/cli) | The command line. All the code is there |
| [`@valorbrain/connect`](https://www.npmjs.com/package/@valorbrain/connect) | Wires an agent on your machine to ValorBrain |
| `valorbrain` | This one: `@valorbrain/cli` by its short name |

All three are published by the npm account `valordigital` from
[ValorBrain/valorbrain-cli](https://github.com/ValorBrain/valorbrain-cli).

## Good to know

- `valorbrain --version` prints the version of `@valorbrain/cli`, which is the
  one that matters.
- Install one of the two globally, not both: they provide the same `valorbrain`
  command.
- This package has no code of its own beyond the line that starts the CLI, and no
  install script.

Support: [valorbrain@valor.digital](mailto:valorbrain@valor.digital). MIT license.
