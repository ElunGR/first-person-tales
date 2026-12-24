# Architecture

Technical map of First Person Tales 2.x. Player-facing behavior is in [README.md](README.md);
product principles are in [PHILOSOPHY.md](PHILOSOPHY.md).

## Runtime

One Node process serves one active game: SvelteKit 2, Svelte 5 (runes), strict TypeScript,
adapter-node; the desktop shell is Electron with a CommonJS main process. Runtime dependencies
are only `yaml` and `zod` (server-side). State lives in files under `data/` — no database, no
background work, loopback only.

## Layout

```text
src/routes/              page and API endpoints (+server.ts)
src/lib/server/          session, HTTP boundary, prompts, provider calls, media, import/export
src/lib/frontend/        page controller, API client, formatting, story search
src/lib/components/      Svelte components and modals
electron/                main process, key adapter, window/origin/logging helpers
tests/                   Vitest suite (mocked providers, temporary data)
prompts.yaml             narrator and utility prompt text
prompts.local.yaml       optional character/world descriptions (not in Git)
```

## Request path

1. `hooks.server.ts` enforces the exact local `Origin` and JSON content type for unsafe methods,
   and blocks requests while an import journal is pending.
2. Routes that read a JSON body validate it with Zod. Session mutations run under a shared
   promise mutex; LLM and image operations are cancellable via `DELETE /operations/{id}` (the
   client sends `X-Operation-ID`).
3. `narratorTurn()` snapshots the transcript, applies the turn in memory, makes one completion
   request, then appends the reply and saves; any failure restores the snapshot.
4. Turn responses carry the new message plus the complete state.

## State and persistence

`data/session.json` holds exactly `messages`, `media`, `narrator_start`, `summary_checkpoints`
and `last_narrator_prompt_tokens`. Loading is strict; a rejected file is backed up under
`data/backups/` and the app stays in recovery mode until an explicit reset. Writes go through a
temporary file and atomic replace, validated against the same schema as the loader.

A summary is a visible `kind: "branch"` message plus a checkpoint; `narrator_start` points at the
latest branch. Undo removes that branch and everything after it.

Image records keep the full provider prompt in `source_text` and an optional scene `prompt`;
older records omit `prompt`, and regeneration recovers the scene from `source_text` by removing
one trailing `\n\nStyle: <configured style>` suffix.

| Path | Contents |
|---|---|
| `data/session.json` | Story, summary state, media records, last prompt-token count |
| `data/settings.json` | Models, narrator parameters (plus an internal defaults-version marker), translation language, image style |
| `data/images/` | Generated PNG/JPEG files |
| `data/backups/` | Invalid-save copies and pre-import backups |
| `data/game-import.pending.json` | Undo journal for an in-progress import |
| `data/key.bin` | Desktop API-key ciphertext (`safeStorage`) |
| `data/logs/`, `data/diagnostics.log` | Desktop log and metadata-only failure journal |
| `data/.p/` | Chromium profile |

Export JSON (`version: 2`) contains messages, summaries, token count and descriptions — no
images, settings or keys. Import validates first, writes a pre-import backup and an undo journal,
replaces `session.json` and `prompts.local.yaml`, then removes the journal. An incomplete journal
is restored before startup reads the game; a corrupt one fails closed. Orphan images are removed
after startup, import, reset and destructive edits.

## Prompts and provider

`prompts.yaml` owns the prompt text; `prompts.local.yaml` may override only the character and
world descriptions. `formatPrompt()` is literal placeholder substitution.

`LLMClient` sends one non-streaming completion and never retries it — a timeout leaves a paid
outcome unknown. `veniceRequest()` retries an explicit 429 on any request and 500/503 only on GET
catalog reads; it never retries timeouts or interrupted connections. Narrator parameters are a
name/value dictionary sent to the provider as written; `model`, `messages` and `stream` are
reserved, and the saved dictionary is authoritative, so deleting a default row changes the next
request.

API key order: `VENICE_API_KEY`; packaged desktop `data/key.bin` via Electron `safeStorage`;
source launchers use the OS credential store (`First Person Tales`; the old 1.x entry is never
read). The packaged Linux build refuses the `basic_text` backend. Keys never enter settings,
exports or logs.

Image generation is explicit: an optional prompt rewrite, then one image request. Bytes are
signature-checked and attached to an existing narrator message; if the message disappeared
meanwhile, the file is deleted and the route returns 409. Regeneration replaces the file only
after generation and session save succeed; a failed, cancelled or stale regeneration leaves the
old image untouched.

## HTTP boundary

Unsafe requests require the exact local `Origin`, and a body, when present, must be JSON (some
endpoints accept none). Errors are `{ "detail": ... }`. Endpoints mirror `src/routes/`:

| Area | Endpoints |
|---|---|
| State | `GET /state`, `POST /reset`, `GET /export?format=json\|md`, `POST /import` |
| Turns | `POST /chat`, `PUT`/`DELETE /messages/{i}`, `POST /messages/{i}/resend` and `/regenerate` |
| Summaries | `POST /resummary`, `POST /resummary/undo` |
| Media | `POST /messages/{i}/media/prepare` and `/media`, `POST /media/{id}/regenerate`, `DELETE /media/{id}`, `GET /images/{name}` |
| Utility | `POST /translate`, `/improve`, `/world/expand`, `POST /messages/{i}/translation` |
| Config | `GET`/`PUT /character`, `/world`, `/settings`; `POST /settings/models/refresh` |
| Desktop | `GET`/`POST /desktop`, `DELETE /operations/{id}` |

## Frontend and desktop

`GamePageController` owns client state, editing and busy/abort. Message text is HTML-escaped,
then a few literal markup rules are applied; search is literal and case-insensitive.

`electron/main.cjs` starts the adapter-node handler on a free loopback port, opens one sandboxed
window (no Node integration; external links go to the system browser), holds a single-instance
lock per game folder, and stops the server when the window closes. The portable zip keeps `data/`
beside the executable.

The server has no login token: loopback binding plus the Origin check are the entire trust
boundary — never expose it to a network. Story text, keys and private descriptions are not
written to logs; only an export the player explicitly requests contains the story and
descriptions, never images, settings or keys.
