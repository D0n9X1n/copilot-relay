<div align="center">

<img src=".github/assets/logo.svg" alt="copilot-relay logo: a white R drawn as a path that ends at a yellow signal, on teal" width="112">

# copilot-relay

**Use Claude Code and Codex with the models in your GitHub Copilot subscription.**

[![CI](https://img.shields.io/github/actions/workflow/status/D0n9X1n/copilot-relay/ci.yml?branch=main&logo=githubactions&logoColor=white&label=CI)](https://github.com/D0n9X1n/copilot-relay/actions/workflows/ci.yml) [![npm version](https://img.shields.io/npm/v/copilot-relay?logo=npm)](https://www.npmjs.com/package/copilot-relay) [![npm downloads](https://img.shields.io/npm/dm/copilot-relay?logo=npm&label=downloads)](https://www.npmjs.com/package/copilot-relay) [![GitHub release](https://img.shields.io/github/v/release/D0n9X1n/copilot-relay?logo=github)](https://github.com/D0n9X1n/copilot-relay/releases/latest)
[![Node.js](https://img.shields.io/badge/node-%3E%3D26-339933?logo=node.js&logoColor=white)](https://nodejs.org/) [![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](tsconfig.json) [![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)](wiki/README.md) [![License: MIT](https://img.shields.io/github/license/D0n9X1n/copilot-relay?color=blue)](LICENSE)

**[Quick start](#quick-start)** · **[Everyday commands](#everyday-commands)** · **[Wiki](https://github.com/D0n9X1n/copilot-relay/wiki)** · **[中文](wiki/README.md)**

<img src=".github/assets/models.svg" alt="copilot-relay models: each Copilot model with its price, colored from green for the cheapest to red for the dearest, its context window, and the order of the selected models (illustrative catalog)" width="760">

</div>

```mermaid
flowchart LR
  A[Claude Code<br/>Codex] -- "Anthropic / OpenAI API" --> R[copilot-relay<br/>127.0.0.1:4142] -- "your Copilot seat" --> C[GitHub Copilot]
```

## Features

- **Claude Code and Codex, unchanged** — streaming, tool calls and web search, with no Anthropic or OpenAI account ([Codex](wiki/EN-Codex.md) · [中文](wiki/ZH-Codex.md)).
- **Runs by itself** — `start --background` starts the relay at login and after a crash on macOS, Linux and Windows, with nothing to write by hand ([Background](wiki/EN-Background.md) · [中文](wiki/ZH-Background.md)).
- **Survives a bad network** — a request that Copilot never received whole is sent again, up to five times; one it may have received is sent at most twice.
- **Shows what it costs** — list prices per model, then tokens and estimated cost per model, day and session, with an optional daily budget warning.
- **Uses only the models you choose** — an exact ID under `models:`, or HTTP 400. No alias, no silent fallback, and no silent trimming of your input ([Models](wiki/EN-Models.md) · [中文](wiki/ZH-Models.md)).
- **Keeps the prompt cache warm** — and measures it: hit rates per model and route from your own traffic.
- **Explains failures** — `status` shows the last hour's failed requests, and a failed request can be replayed offline. `captureFailures: true` (default) keeps its body on your disk, unredacted ([privacy](wiki/EN-Logging-Troubleshooting.md) · [中文](wiki/ZH-Logging-Troubleshooting.md)).

## Quick start

You need **Node.js 26+**, **Claude Code**, and a GitHub account with Copilot access.

```sh
npm install -g copilot-relay
copilot-relay launch claude   # signs in, then runs one session; changes no Claude Code settings
```

To keep it, save the settings and leave the relay running. Then `claude` alone is enough:

```sh
copilot-relay setup claude-code-cli
copilot-relay start --background   # or `copilot-relay start` in this terminal
```

`/model` in Claude Code lists your models. `copilot-relay models select` changes the list, and `copilot-relay setup` also sets up Codex and the Copilot clients ([client instructions](wiki/EN-Models.md) · [中文](wiki/ZH-Models.md)).

Settings are in `~/.copilot-relay/config.yaml` ([Configuration](wiki/EN-Configuration.md) · [中文](wiki/ZH-Configuration.md)). Behind a proxy, set `upstreamProxy` before you sign in. Set `apiKey` before you let other devices connect. `dailyBudgetUsd` warns when a day's estimated cost passes it. `updateCheck: false` stops `status` from asking npm once a day for a newer version. If a file in an older format is converted, the original is kept as a backup.

## Everyday commands

| Command | What it shows |
| --- | --- |
| `copilot-relay status` | Relay health and a fresh check of the clients you picked; `--deep` also sends one real request through the relay |
| `copilot-relay models` | Chat model prices and context windows (`--all` includes non-chat entries); `models sol fast` searches IDs and display names |
| `copilot-relay models --deep --model claude-opus-5.5` | Tests one model end to end (**consumes Copilot usage**) |
| `copilot-relay cache` | Prompt-cache hit rate per model; `--hourly`, `--daily`, `--timeline`, `--since 6h`, `--json` |
| `copilot-relay logs` | Follows the local log from its last ten lines; `--errors` shows only errors, `--request <id>` one request |
| `copilot-relay usage` | Your Copilot plan and quota left, straight from GitHub; `--by model`, `day` or `session` shows tokens and estimated cost |
| `copilot-relay auth` | Signs in again, or as another account |
| `copilot-relay stop` | Stops the relay, and the background job if there is one |

Tab completion: `eval "$(copilot-relay completion zsh)"` in `~/.zshrc`. Every command and option is in [Commands](wiki/EN-Commands.md).

## Go further

**[Open the Wiki](https://github.com/D0n9X1n/copilot-relay/wiki)** · **[English / 中文](wiki/README.md)**

- [Configure models and deep checks](wiki/EN-Configuration.md) · [中文](wiki/ZH-Configuration.md)
- [GitHub Copilot app](wiki/EN-Copilot-App.md) · [Prompt caching](wiki/EN-Prompt-Caching.md) · [Troubleshoot](wiki/EN-Logging-Troubleshooting.md) · [Architecture](wiki/EN-Architecture.md) · [Contribute](wiki/EN-Development.md)

**Personal use only.** All forwarded usage runs on your own Copilot seat and limits; never let another person use your relay
([why](wiki/EN-Configuration.md#personal-use-only) · [中文](wiki/ZH-Configuration.md#仅限个人使用)).
Unofficial research project; not affiliated with GitHub, Anthropic or OpenAI. Upstream services and
compatibility can change; model and tool support are not guaranteed (see the Wiki). [MIT licensed](LICENSE).
