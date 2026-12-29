# Copilot Agent Fleet

Run independent, resumable GitHub Copilot agents on a bounded pool of actual local OS worker processes. Give each agent its own workspace and persisted conversation state, then move that state to another worker for a follow-up turn.

This is a local process-pool demonstration—not Kubernetes orchestration, container migration, or a kernel/process-memory snapshot system. It uses the official [`@microsoft/copilot-sdk`](https://github.com/github/copilot-sdk), pinned to **2.0.16**, with GitHub Copilot. The SDK includes its runtime; a separate Copilot CLI installation is not required. There is no fake or scripted model mode in the application.

## Requirements

- Node.js **22 LTS or 24 LTS**, version **22.12 or later**, and npm.
- macOS, Linux, or native **Windows 10/11 x64**. Windows does not require WSL, Docker, an Administrator shell, or Developer Mode to run the application.
- GitHub authentication with access to GitHub Copilot, an eligible subscription, and access to the selected model.
- Network access to GitHub Copilot services.

Model availability depends on your account and organization policies. The default model is `auto`, letting Copilot select a model your account can use; request a specific model with `--model ID`. Explicitly requested model IDs are respected, never silently switched to another model. A subscription does **not** mean unlimited usage: billing, premium-request allowances, concurrency limits, and rate limits still apply. The 100-agent preset can generate substantial traffic and billable usage. Start small.

## Install and authenticate

### Native Windows 10/11 x64 (PowerShell)

Install official [Git for Windows](https://gitforwindows.org/), [Node.js 22 LTS or 24 LTS](https://nodejs.org/en/download) (at least 22.12), and [GitHub CLI](https://cli.github.com/). If you use Windows Package Manager, these are the exact package IDs:

```powershell
winget install --exact --id Git.Git
winget install --exact --id OpenJS.NodeJS.LTS
winget install --exact --id GitHub.cli
```

The LTS package follows the current Node.js LTS release; use the official Node.js download if you specifically need 22 LTS or 24 LTS. Installers may request elevation, but running the fleet never requires an Administrator shell. **Close and reopen PowerShell after installation** so it picks up the updated `PATH`.

A short checkout path such as `C:\src\copilot-agent-fleet` is recommended to reduce legacy Windows path-length issues. From a writable checkout parent directory (for example `C:\src`, if writable by your user), run in normal PowerShell:

```powershell
git clone https://github.com/NikhithVasa/copilot-agent-fleet.git
cd copilot-agent-fleet
npm.cmd ci
npm.cmd run build
gh auth login
npm.cmd start -- doctor
npm.cmd start -- run --small
```

Use `npm.cmd` in PowerShell to avoid selecting `npm.ps1`, which the default execution policy may block. No execution-policy change or Administrator shell is needed.

Use the interactive GitHub CLI login rather than putting tokens in command history. Existing token environment variables take precedence over that login, as listed below. The SDK includes the native Windows runtime; **do not install a separate Copilot CLI**. The dashboard is available at `http://127.0.0.1:8174`; press **Ctrl+C** in PowerShell to stop the dashboard and active workers, including their runtime process trees. The small run makes real, potentially billable model calls.

### macOS and Linux

```sh
git clone https://github.com/NikhithVasa/copilot-agent-fleet.git
cd copilot-agent-fleet
npm ci
npm run build
```

Authentication is selected in this order:

1. `COPILOT_GITHUB_TOKEN`
2. `GH_TOKEN`
3. `GITHUB_TOKEN`
4. The token returned by `gh auth token`

You can use an existing GitHub CLI login:

```sh
gh auth login
npm start -- doctor
```

Or supply an appropriate token through the environment without placing it in a command-line argument or source file. In Bash:

```sh
read -r -s -p 'GitHub token: ' COPILOT_GITHUB_TOKEN
printf '\n'
export COPILOT_GITHUB_TOKEN
npm start -- doctor
# When finished with authenticated runs:
unset COPILOT_GITHUB_TOKEN
```

Explicit tokens are passed to the SDK for ephemeral use; the application does not persist credentials. A pre-existing `gh` login is managed separately by GitHub CLI. Never commit tokens. `.env.example` documents the variables; copying it to `.env` does not export them into your shell automatically.

`doctor` checks SDK/authentication and discovers available model metadata without sending an inference request or model prompt. An empty model picker is not proof that the account has no Copilot access: some Copilot Free accounts can return no listed models while `auto` remains usable ([reported behavior](https://github.com/stablyai/orca/pull/66419)). Discovery does not prove that inference will succeed; a live run is a separate, potentially billable operation.

```sh
npm start -- doctor --model auto
```

Authentication success does not guarantee that later model calls will avoid quota, billing, network, or policy errors.

## Run a fleet

```sh
# 3 agents, 2 workers, 1 returning agent: 4 total turns
npm start -- run --small

# Default: 20 agents, 5 workers, 2 returning agents: 22 total turns
npm start -- run

# 100 agents, 20 workers, 10 returning agents: 110 total turns
npm start -- run --fleet

# Explicit sizing and model; exit when the run finishes
npm start -- run --agents 6 --workers 2 --follow-ups 3 --model auto --no-viewer
```

Every agent gets one initial turn. `--follow-ups K` selects K returning agents, each of which gets exactly one additional turn; it is not a per-agent follow-up count. Total turns are therefore agents + follow-ups: 4 for small, 22 for default, and 110 for fleet. Workers bound simultaneous activations; the agent count is not the number of simultaneously active model sessions.

| Option | Default | Meaning |
| --- | --- | --- |
| `--small` | off | 3 agents, 2 workers, 1 returning agent (4 turns total) |
| `--fleet` | off | 100 agents, 20 workers, 10 returning agents (110 turns total) |
| `--agents N` | 20 | Number of independent agents |
| `--workers M` | 5 | Bounded OS worker process pool size |
| `--follow-ups K` | 2 | Total returning agents; one additional turn each |
| `--model ID` | `auto` | Copilot automatic selection, or an explicit model ID available to your account |
| `--timeout SECONDS` | 180 | Timeout for a turn |
| `--root PATH` | `.fleet` | Local persisted run root |
| `--port PORT` | 8174 | Local dashboard port |
| `--no-viewer` | off | Exit at completion rather than keeping the dashboard running |

Use a preset or explicit sizing for predictable configuration. The dashboard is enabled by default at `http://127.0.0.1:8174` and stays running after completion until **Ctrl+C**. Ctrl+C also stops active workers and their runtime process trees. For unattended runs, use `--no-viewer`.

## View persisted results

```sh
# View saved results under the default root
npm start -- view

# Select a particular saved run
npm start -- view --run .fleet/runs/<run-directory>

# Use another root and local dashboard port
npm start -- view --root /path/to/private/fleet-data --port 8175
```

`view` reads persisted local results without model calls. The default local dashboard address is `http://127.0.0.1:8174`. Inspect run status, agent turns, worker assignments, snapshots, and handoff verification results. Viewing is not restarting execution: resumable SDK conversations are used by the orchestrator when moving an agent between its turns; the viewer only displays saved results.

## What moves between workers

Each agent has an isolated workspace with constrained CSV read/save tools and its own Copilot session identity. An activation restores that agent's workspace **and the Copilot on-disk conversation checkpoint**. After a successful turn, those files are snapshotted for the next activation. Follow-ups are assigned to a different worker so that a handoff cannot be explained by leaving the agent resident on its old worker.

The native Copilot runtime starts fresh for each activation. The preservation objective is workspace CSV data plus the SDK's persisted conversation state—not a live process, heap, open file descriptors, kernel state, or an entire host filesystem. Agent isolation is implemented through separate directories, separate sessions, and a constrained tool surface; this is not a distributed storage or transactional failover service.

Built-in/ambient shell tools are disabled: the model receives only the custom CSV save/read tools. A worker does not provide a general shell-execution mode.

The save tool rejects missing or altered signup rows before creating a file, so the model can correct its input within the bounded tool loop. It never silently repairs model output. The orchestrator independently verifies the actual file before checkpointing.

## What the verification demonstrates

A small live run is intended to exercise all of these conditions rather than trusting a model's claim that it remembered something:

- Each of the three initial agents receives its own distinct random batch ID in conversation only; it is not recoverable from the CSV workspace and is never supplied again in the follow-up prompt. The selected returning agent must recall its ID after the handoff.
- Agents write distinct CSV rows, and verification checks the actual persisted rows and worker IDs.
- The orchestrator changes the CSV externally between turns, so an answer based only on the previous conversation is insufficient.
- A follow-up executes on another worker and must combine restored conversation context with the current CSV contents.
- The CSV has `name,day` columns and starts with ten synthetic rows: six Monday entries and one each for Tuesday through Friday. Between turns, the host appends a second distinct Friday row. Expected Monday–Friday totals are **`6 1 1 1 2`**. Verification checks every agent's distinct names and rows, not just totals; the run's persisted results are the evidence for an individual run.

Successful verification supports the specific workspace/conversation handoff exercised by that run. It is not proof of arbitrary agent correctness, indefinite durability, a hostile-code security boundary, or unlimited fleet scale.

### Observed live smoke test

On macOS arm64 with Node.js 22.23.3, the TypeScript build and an authenticated `npm start -- run --small --no-viewer --timeout 120` completed successfully using Copilot `auto`: **4 turns, 1/1 verified handoffs, peak 2/2 workers**. Agent 001 resumed on worker 2 after saving on worker 1, recalled its conversation-only batch ID, and reopened the externally updated CSV to return the required counts. This was real SDK/model execution, not the offline harness.

The 100-agent/20-worker topology is covered by the offline suite; a live 100-agent run is not claimed.

This observed live result is macOS-only. No Windows build, offline-test, or authenticated live-inference result is claimed here; Windows CI jobs below provide offline coverage when they actually run, not live service validation.

## Privacy and security boundary

This application assumes **one trusted local operator**. It is **not a hardened sandbox for hostile code or mutually untrusted tenants**. A process pool is not a container boundary. Use separately configured containers or stronger external isolation for hostile or multi-tenant workloads; this repository does not provision them.

- Run directories contain private prompts, conversation history, workspace data, and checkpoints. Treat the whole run root as sensitive.
- The default `.fleet/` root is gitignored. If you choose another root, keep it outside version control or add your own ignore rule.
- On Windows, keep `.fleet/` (or your chosen run root) in a private user folder and restrict access using Windows folder ACLs. POSIX `chmod` is not a Windows privacy control; a short checkout path alone does not make its contents private.
- Credentials do not belong in run manifests or the dashboard. Do not put secrets in prompts, CSV data, or model-generated text either.
- Keep the dashboard local. Do not expose it through port forwarding, a public proxy, or an untrusted network without adding appropriate access controls.
- Remove persisted runs only when you no longer need their private history or checkpoints; keep any backups private as well.

## Development and offline CI

```sh
npm run dev -- run --small
npm run check
npm run build
npm test
```

The automated tests use explicitly injected deterministic harnesses and run offline. They exercise application behavior without submitting billable Copilot prompts. They are **not proof that live authentication, model access, or SDK conversation restoration has succeeded**. There is no application flag that replaces the real SDK/model with scripted answers.

CI is configured to install from the lockfile, build, and run offline tests on Ubuntu with Node.js 22 and 24, macOS with Node.js 22, and native Windows with Node.js 22 and 24. Windows hosted runners enable Developer Mode **only for symlink regression tests**; this CI-only machine setting is not an application or production runtime requirement. Source checkout uses LF line endings on every runner. CI requires no Copilot secret and intentionally does not run authenticated fleet commands. To validate a real account and service integration, run `doctor`, then a small live fleet yourself and inspect its recorded results.

## Inspiration and license

Inspired by [`agent_substrate_fleet`](https://github.com/Shubhamsaboo/awesome-llm-apps/tree/main/advanced_ai_agents/multi_agent_apps/agent_substrate_fleet), especially the idea of more persistent agents than active workers. This project implements its own local GitHub Copilot process-pool approach; it does not claim Agent Substrate's container or infrastructure capabilities.

Independent project; not affiliated with or endorsed by GitHub, Microsoft, or Agent Substrate. New code is licensed under the [MIT License](LICENSE). Third-party dependencies retain their respective licenses.
