# Architecture

Technical map of First Person Tales 2.x. Installation and player-facing behavior are in
[README.md](README.md); product principles are in [PHILOSOPHY.md](PHILOSOPHY.md).

## Runtime

One Node process serves one active game. The stack is SvelteKit 2, Svelte 5 (runes), strict
TypeScript and adapter-node; the desktop shell is Electron 44 with a CommonJS main process.
Runtime dependencies are only `yaml` and `zod` (Zod stays on the server). State lives in files under
`data/`; there is no database and no background work.

`scripts/start-local.mjs` forces `HOST=127.0.0.1`, sets `ORIGIN` and `BODY_SIZE_LIMIT=4M`, and builds
the app once if `build/index.js` is absent.

## Layout

```text
src/routes/              page and API endpoints (+server.ts)
src/lib/server/          session, HTTP boundary, prompts, provider calls, media, import/export
src/lib/frontend/        page controller, API client, formatting, story search
src/lib/components/      Svelte components and modals
electron/                main process, key adapter, window/origin/logging helpers
tests/                   Vitest suite
prompts.yaml             narrator and utility prompt text
prompts.local.yaml       optional character/world descriptions (not in Git)
```

## Request path

1. `hooks.server.ts` enforces the exact local `Origin` and JSON content type for unsafe methods,
   adds `X-Request-ID`, and blocks requests while an import journal is pending.
2. A route validates its body with Zod. LLM/image operations can be cancelled through
   `DELETE /operations/{id}` (`X-Operation-ID`); session mutations run under a shared promise mutex.
3. `narratorTurn()` snapshots the transcript, appends the player message in memory, builds the
   narrator context, makes one completion request, then appends and saves the reply. Any failure
   restores the snapshot. Provider prose is length-checked before it can be stored.
4. Response bodies carry the new message plus the complete state; the controller merges unchanged
   records by identity.

## State and persistence

`data/session.json` has exactly five fields: `messages`, `media`, `narrator_start`,
`summary_checkpoints`, `last_narrator_prompt_tokens`. Loading is strict (shape, unique IDs, media and
checkpoint references, cursor chain). A rejected file is backed up under `data/backups/` and the app
stays in recovery mode until an explicit reset.

Image media records keep the full provider prompt in `source_text` and an optional scene `prompt`
without the style suffix. Older records omit `prompt`; regeneration recovers their scene text by
removing one trailing `Style: ...` suffix that matches a configured style.

Writes go through a temporary file and atomic replace; `Session.save()` validates the same schema
the loader uses. A summary is a visible `kind: "branch"` message plus a checkpoint; `narrator_start`
points at the latest branch. Undo removes that branch and every later message.

| Path | Contents |
|---|---|
| `data/session.json` | Story, summary state, media records, last prompt-token count |
| `data/settings.json` | Models, narrator parameters (plus an internal defaults-version marker), translation language, image style |
| `data/images/` | Generated PNG/JPEG files |
| `data/backups/` | Invalid-save copies and pre-import backups |
| `data/game-import.pending.json` | Undo journal for an in-progress import |
| `data/key.bin` | Desktop API-key ciphertext (`safeStorage`) |
| `data/logs/`, `data/diagnostics.log` | Desktop log and metadata-only failure/warning journal |
| `data/.p/` | Chromium profile (cache, dictionaries, renderer state) |

Limits: 50 000 characters per message, 10 000 per character description, 30 000 per world, 10 000
per image prompt (the prepared prompt is truncated to the same limit), 1 000 per image instruction.
API keys never enter settings, exports, or logs.

Export JSON (`version: 2`) contains messages, summaries, token count and descriptions; images,
settings and keys are excluded. Import validates first, writes a pre-import backup and an undo
journal, replaces `session.json` and `prompts.local.yaml`, then removes the journal. An incomplete
journal is restored before startup reads the game; a corrupt or unwritable journal fails closed.
Orphan images are removed after startup, import, reset and destructive edits.

## Prompts and provider

`prompts.yaml` owns the prompt text; `prompts.local.yaml` may override only the character and world
descriptions. Prompts are cached by path, mtime and size. `formatPrompt()` is literal placeholder
substitution; missing placeholders stay as text.

`LLMClient` sends one non-streaming completion. It does not retry completions; a timeout or broken
connection leaves a paid outcome unknown. `finish_reason: length` is reported with the name of the
limit parameter. `veniceRequest()` retries an explicit 429, and 500/503 only for GET reads; it never
retries a timeout or interrupted POST. The model catalog is cached in memory for capabilities and
pricing metadata. Narrator parameters are a free name/value dictionary sent to the provider as
written; `model`, `messages`, and `stream` are reserved. The initial rows are `temperature`, `top_p`,
`max_completion_tokens`, and `reasoning_effort` (`high`). The saved dictionary is authoritative:
changing or deleting any row — including a default row — changes what the next request carries.

API key order: `VENICE_API_KEY`; packaged desktop `data/key.bin` encrypted with Electron
`safeStorage` (Linux `basic_text` refused); source launchers use the OS credential store under
`First Person Tales`. The old 1.x entry is not read.

Image generation is explicit: an optional prompt-rewrite request, then one image request. Bytes are
checked for PNG/JPEG signature and size, written atomically, and attached to an existing narrator
message; if the message disappeared meanwhile, the file is deleted and the route returns 409.
An attached image can be regenerated from its saved scene prompt with the image model and style
currently in Settings. The replacement keeps the media record's id and replaces its file only
after generation and session save succeed; the previous file is then removed. A failed, cancelled
or stale regeneration leaves the old image untouched.

## HTTP boundary

Unsafe requests require the exact local `Origin` and JSON for bodies. Errors are `{ "detail": ... }`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/state` | Messages, media, summary flag, tokens, recovery message |
| POST | `/chat` | Player turn and one narrator reply |
| PUT / DELETE | `/messages/{index}` | Edit a message or truncate from it |
| POST | `/messages/{index}/resend`, `/regenerate` | Rewind and ask the narrator again |
| POST | `/messages/{index}/translation` | Store a translation |
| POST | `/messages/{index}/media/prepare`, `/media` | Prepare and generate an image |
| POST | `/media/{id}/regenerate` | Replace an attached image using current Settings |
| DELETE | `/media/{id}` | Remove an image record |
| POST | `/resummary`, `/resummary/undo`, `/reset` | Summary, undo, new game |
| POST | `/translate`, `/improve`, `/world/expand` | Utility requests |
| GET / PUT | `/character`, `/world` | Descriptions |
| GET / PUT | `/settings` | Settings and key status |
| POST | `/settings/models/refresh` | Venice catalog |
| GET | `/export?format=json\|md` | Save or transcript download |
| POST | `/import` | Import version 2 save |
| GET | `/images/{name}` | Image bytes |
| DELETE | `/operations/{id}` | Cancel an active operation |
| GET / POST | `/desktop` | Desktop info, open folder, clear data |

## Frontend and desktop

`GamePageController` owns messages, media, settings, editing, busy/abort state and the reload latch
after an unresolved import. Message text is HTML-escaped, then a few literal markup rules are
applied. Search is literal, case-insensitive and capped at 2000 matches total.

`electron/main.cjs` starts the adapter-node handler on a free `127.0.0.1` port, sets `ORIGIN` before
importing it, and opens one window. It uses a single-instance lock per game folder, keeps the
Chromium profile in `data/.p`, and stops the server when the window closes. The window has context
isolation and sandboxing, no Node integration, and no packaged DevTools; navigation leaves the local
origin only through the system browser. The portable zip keeps data beside the executable and
includes `LICENSE`, `THIRD_PARTY_NOTICES.md`, `prompts.yaml`, the en-US dictionary with its notices,
and Electron/Chromium license files. Renderer permission requests are denied by default. The
verification-only smoke script lives in `electron/smoke.cjs`, outside the main entry point.

The server has no login token: loopback binding and the Origin check are the trust boundary, so it
must not be exposed to a network. Provider errors are reduced to HTTP categories; story text, keys
and private descriptions are not written to logs or exports.

Tests use mocked providers, temporary data and an in-memory credential store; the commands and
contribution rules are in [CONTRIBUTING.md](CONTRIBUTING.md).
