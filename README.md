<div align="center">

# copilot-relay

**Use Claude Code and Codex with the models in your GitHub Copilot subscription.**

[![CI](https://img.shields.io/github/actions/workflow/status/D0n9X1n/copilot-relay/ci.yml?branch=main&logo=githubactions&logoColor=white&label=CI)](https://github.com/D0n9X1n/copilot-relay/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/copilot-relay?logo=npm)](https://www.npmjs.com/package/copilot-relay) [![npm downloads](https://img.shields.io/npm/dm/copilot-relay?logo=npm&label=downloads)](https://www.npmjs.com/package/copilot-relay) [![GitHub release](https://img.shields.io/github/v/release/D0n9X1n/copilot-relay?logo=github)](https://github.com/D0n9X1n/copilot-relay/releases/latest)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org/) [![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](tsconfig.json) [![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)](wiki/README.md) [![License: MIT](https://img.shields.io/github/license/D0n9X1n/copilot-relay?color=blue)](LICENSE)

**[Quick start](#quick-start)** · **[Everyday commands](#everyday-commands)** · **[Wiki](https://github.com/D0n9X1n/copilot-relay/wiki)** · **[中文](wiki/README.md)**

<img src=".github/assets/models.svg" alt="copilot-relay models: each Copilot model with its price, colored from green for the cheapest to red for the dearest, its context window, and the order of the selected models (illustrative catalog)" width="760">

</div>

```mermaid
flowchart LR
  A[Claude Code<br/>Codex] -- "Anthropic / OpenAI API" --> R[copilot-relay<br/>127.0.0.1:4142] -- "your Copilot seat" --> C[GitHub Copilot]
```

## Features

- **Claude Code, unchanged** — Messages API with streaming and tool calls; Codex CLI and app too, with no ChatGPT sign-in ([Codex](wiki/EN-Codex.md) · [中文](wiki/ZH-Codex.md)).
- **One ordered model allowlist** — client requests must name an exact selected ID under `models:` or get HTTP 400; no alias or default fallback. The first is the setup/preflight default. Fresh installs select `gpt-6.2-astra`, then `claude-opus-5.5`. Context limits come from Copilot’s catalog ([Models](wiki/EN-Models.md) · [中文](wiki/ZH-Models.md)).
- **See what each model costs** — `copilot-relay models` lists chat models with their reported prices, from green for the cheapest to red for the dearest.
- **Full advertised capacity** — discovered context and output limits, with no silent trimming of your input.
- **WebSearch that fits the conversation** — relay-managed search, then an answer that can still use your tools.
- **Prompt-cache report** — measured hit rates per model and route; a selected model with no measurements shows an unknown rate, not a miss.
- **Diagnose offline** — `captureFailures: true` (default) retains failed/uncertain requests; debug retains all. Bodies are unredacted, even while temporarily stored ([privacy and replay limits](wiki/EN-Logging-Troubleshooting.md) · [中文](wiki/ZH-Logging-Troubleshooting.md)).
- **Runs anywhere** — foreground or as a login service on macOS, Windows and Linux; set `apiKey` before binding beyond loopback.

## Quick start

You need **Node.js 22+**, **Claude Code**, and a GitHub account with Copilot access to the models you pick.

```sh
npm install -g copilot-relay
copilot-relay launch claude   # try one session; signs in first, changes no Claude Code settings
```

To keep using it, save the settings and leave the relay running:

```sh
copilot-relay setup claude-code-cli   # explicitly configure this client
copilot-relay start    # serve in the foreground; never writes client settings
```

Then run `claude` in a **second terminal** and enter `/model`. After applying settings, follow the client’s Wiki link to load or finish setup ([client instructions](wiki/EN-Models.md) · [中文](wiki/ZH-Models.md)). Use `copilot-relay models select` to review the order, then save it alone or apply it to clients.
Settings live in `~/.copilot-relay/config.yaml`. If you already have a two-model configuration, start or confirm setup as usual: the relay backs up the original before upgrading it ([backup and restore](wiki/EN-Configuration.md) · [中文](wiki/ZH-Configuration.md)). Behind a proxy, set `upstreamProxy` to its URL, or `env`, before you sign in. `copilot-relay auth` signs in without starting anything. `status` asks npm once a day for a newer version; `updateCheck: false` turns that off. On macOS and Linux with Node 26.1 or later, `youngGenerationMiB` (default `4`) caps V8's young generation to keep resident memory down ([details](wiki/EN-Configuration.md#memory-young-generation-size) · [中文](wiki/ZH-Configuration.md#内存新生代大小)).

## Everyday commands

| Command | What it shows |
| --- | --- |
| `copilot-relay status` | Relay health and a fresh check of the clients you picked; `--deep` also sends one real request through the relay |
| `copilot-relay models` | Chat model prices and context windows (`--all` includes non-chat entries); `models sol fast` searches IDs and display names |
| `copilot-relay models --deep --model claude-opus-5.5` | Tests one model end to end (**consumes Copilot usage**) |
| `copilot-relay cache` | Prompt-cache hit rate per model; `--hourly`, `--daily`, `--timeline`, `--since 6h`, `--json` |
| `copilot-relay logs` | Follows the local log from its last ten lines; `--errors` shows only errors, `--request <id>` one request |
| `copilot-relay usage` | Your Copilot plan and quota left, straight from GitHub |
| `copilot-relay stop` | Stops the relay when you are done |

Tab completion: `eval "$(copilot-relay completion zsh)"` in `~/.zshrc`. Every command and option is in [Commands](wiki/EN-Commands.md).

## Go further

**[Open the Wiki](https://github.com/D0n9X1n/copilot-relay/wiki)** · **[English / 中文](wiki/README.md)**

- [Configure models and deep checks](wiki/EN-Configuration.md) · [中文](wiki/ZH-Configuration.md)
- [Run in the background](wiki/EN-Background.md) · [中文](wiki/ZH-Background.md)
- [GitHub Copilot app](wiki/EN-Copilot-App.md) · [Prompt caching](wiki/EN-Prompt-Caching.md) · [Troubleshoot](wiki/EN-Logging-Troubleshooting.md) · [Architecture](wiki/EN-Architecture.md) · [Contribute](wiki/EN-Development.md)

**Personal use only.** All forwarded usage runs on your own Copilot seat and limits; never let another person use your relay
([why](wiki/EN-Configuration.md#personal-use-only) · [中文](wiki/ZH-Configuration.md#仅限个人使用)).
Unofficial research project; not affiliated with GitHub, Anthropic or OpenAI. Upstream services and
compatibility can change; model and tool support are not guaranteed (see the Wiki). [MIT licensed](LICENSE).
