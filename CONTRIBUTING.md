# Contributing

This is a small reference implementation, not a product intended for mass distribution. The
maintainer would rather see the idea used as inspiration for a proper project; larger changes belong
in a fork under the MIT License. Planned maintainer work is limited to bug fixes, Venice.ai API
changes, default-model updates, and occasional prompt and code polish when weak spots turn up. Read
[PHILOSOPHY.md](PHILOSOPHY.md) for product rules and [ARCHITECTURE.md](ARCHITECTURE.md) for the code
map.

## Workflow

Setup and run commands are in [README.md](README.md). A manual API test needs your own Venice key
with a small balance; never commit it or paste it into an issue.

Before opening a change, run:

```bash
npm test
npm run check
npm run build
git diff --check
```

Tests use mocked providers, temporary data and an in-memory credential store. They must never touch
the real OS keychain, send a paid request, or use the real `data/` directory. Add a regression test
for a bug fix or data-handling change; also check the packaged artifact when dependencies or
Electron packaging change.

## Scope

Fixes, Venice API adaptations, model-default updates, occasional prompt and code polish, tests and
documentation fit this repository. Other providers, scenarios, multiple characters/games, background
or automatic AI work, cloud sync, telemetry, monetization, other operating systems and installers
should be forks.

## Rules

- Keep the player in control: no hidden memory, automatic summaries, background generation or
  automatic paid retries.
- Keep the server loopback-only and retain the exact Origin/JSON checks.
- Use the existing atomic-write helpers. Keep `session.json` and JSON export version 2 compatible;
  validate before saving.
- Prompt text belongs to the maintainer. Never copy a personal `prompts.local.yaml` into the
  repository.
- Never log API keys, story text or private descriptions. Packaged builds store the key only in
  `data/key.bin`; source launchers may use the OS credential store.
- TypeScript strict mode and Svelte 5 runes. Server-only code stays under `src/lib/server/`; styling
  stays in `static/style.css`.
- For Electron changes, check `npm run start:electron` and `npm run dist:win`, including data
  actions and restart behavior when possible.
- When bundled runtime dependencies change, update `THIRD_PARTY_NOTICES.md`; keep the dictionary
  notices in `build-resources/dictionary/`.

## Reports and pull requests

For a bug, include the version, OS, minimal reproduction, expected/actual behavior and relevant
non-sensitive log lines; remove keys, story text, personal descriptions and local paths. In a pull
request, describe the change, list the checks run, and mention what you could not test. Do not
include build output, archives, `data/`, local prompts or credentials. Contributions are released
under the [MIT License](LICENSE).
