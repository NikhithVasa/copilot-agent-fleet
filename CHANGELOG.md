# Changelog

## Unreleased

### Added

- A GitHub Copilot SDK 2.0.16 fleet with independent agent conversations and a bounded pool of actual local OS worker processes.
- Small (3 agents / 2 workers), default (20 / 5), and fleet (100 / 20) presets, with custom agent, worker, follow-up, model, timeout, and run-root settings.
- Copilot `auto` model selection by default, with an explicit `--model ID` override that is never silently replaced. Model discovery can be empty for some accounts and is not an inference test.
- Isolated CSV workspaces, constrained custom CSV save/read tools with ambient shell tools disabled, and restoration of workspace files plus Copilot on-disk conversation checkpoints between worker activations.
- Cross-worker follow-up verification using a conversation-only batch ID, externally modified CSV data, actual per-agent rows, expected day counts, and worker identities.
- A local dashboard and persisted-results viewer that does not make model calls, plus a model/authentication doctor command that does not send a model prompt.
- Offline automated tests using explicitly injected deterministic harnesses, with CI configured for Ubuntu Node.js 22/24, macOS Node.js 22, and native Windows Node.js 22/24 without Copilot secrets or billable prompts. Windows CI enables Developer Mode only for symlink regression tests and preserves LF source fixtures.
- Native Windows 10/11 x64 support, including process-tree cleanup using `taskkill /PID <pid> /T /F` as the Windows fallback, alongside POSIX process-group cleanup on macOS and Linux.
- Cross-platform filesystem checks for workspace/checkpoint paths and symlink boundaries.
- Atomic metadata replacement tolerates short-lived Windows file locks without removing the previous file; summary updates are serialized asynchronously so dashboard readers can close their handles.
- PowerShell setup with official Git for Windows, Node.js LTS, GitHub CLI authentication, and private run-root guidance using Windows folder ACLs. No WSL, Docker, elevation, Developer Mode, or separately installed Copilot CLI is needed at runtime.
- Runnable setup and usage documentation, security/privacy boundaries, inspiration credit, and MIT licensing for new code.

### Scope

- Uses the SDK's bundled runtime; no separately installed Copilot CLI is required.
- Local process pooling only: no Kubernetes, container migration, kernel snapshots, hostile-code sandboxing, or multi-tenant isolation.
- Automated offline coverage is not a claim of successful live Copilot authentication, model calls, or conversation restoration.
- The recorded successful live smoke test remains macOS-only. Native Windows CI validates offline behavior; authenticated Windows live inference is not claimed.
