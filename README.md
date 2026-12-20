# First Person Tales

A local, single-player AI roleplaying game powered by [Venice.ai](https://venice.ai/). You write what your character says and does; the narrator continues the story. History is editable, saves stay on your machine, and every AI request is triggered explicitly by you.

https://github.com/user-attachments/assets/3d94649e-ebc3-465b-87ad-4287ac984321

*65 seconds in real time: setting up the world, an `[OOC: …]` prompt, the narrator's reply, and image generation.*

## Getting Started

Requires a **[Venice API key](https://venice.ai/settings/api)** with API credits.

### Option 1: Windows Build (Portable)

1. Download `FirstPersonTales-<version>-win-x64.zip` from [Releases](https://github.com/ElunGR/first-person-tales/releases/latest).
2. Extract to any writable folder (e.g., `Documents\FirstPersonTales`).
3. Run `FirstPersonTales.exe`. (Unsigned build: if SmartScreen warns, choose **More info → Run anyway**.)

Runs without Node.js or npm. All data, settings, and the encrypted API key (`data/key.bin`) stay inside this folder — delete the folder and the game, including the key, is gone.

Avoid OneDrive, Dropbox, and Google Drive folders: syncing can lock files while the game writes them.

### Option 2: From Source

Requires **Node.js 22+** (the current Node line; 20 is out of support).

```bash
npm install
npm start
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). The first run builds the app, which takes a few seconds. Press `Ctrl+C` in the terminal to stop.

- **API key storage:** Saved in the OS keychain, entered once in Settings.
- **Headless / fallback:** If no OS keychain is available, pass `VENICE_API_KEY` as an environment variable before running `npm start`.

## Setup

1. Open **Settings**, paste your Venice API key, and click **Refresh models**.
2. Choose a narrator model and an image model (defaults: `glm-5-3-flash-uncensored` and `krea-2-turbo`).
3. Click **Save**.

<details>
<summary>Settings screenshot</summary>

![Settings: Venice connection, narrator parameters, and models](assets/screenshot-settings.webp)

</details>

## Playing

Play as the included character **Rowan** or write your own in **Character**. **World** is optional — leave it blank, write a setting, or enter a short idea and click **Expand idea**.

Write an action and click **Send**, or use `[OOC: ...]` for out-of-character instructions:

```text
[OOC: Let's imagine that our character Rowan isekai'd into a sci-fi world as a crew member aboard a spaceship.]
```

![Rowan wakes aboard the CSS Meridian after an OOC instruction](assets/screenshot-narration.webp)

### Controls

| Control | Action |
| --- | --- |
| **Send / Stop** | Continue the story or cancel an active request. |
| **Improve** | Rewrite your draft before sending. |
| **Edit / Resend / Regenerate** | Edit a turn or branch from it (replaces subsequent turns). |
| **Translate** | Translate a narrator message into your chosen language. |
| **Summarize / Undo summary** | Condense context sent to the AI without changing visible history. |
| **Image** | Generate a scene illustration for any narrator message (12 styles in Settings). |
| **Regenerate image** | Use ↻ on an attached image to replace it from its saved prompt with the model and style currently in Settings. |
| **Export / Import** | Save or restore story, character, and world as JSON (Markdown export is read-only). |
| **New game** | Clear the current story and its images. |

> **Manual by design:** every AI call is triggered by you.

![A generated spaceship scene attached to a narrator message](assets/screenshot-image-generation.webp)

## Narrator Parameters

Configured in **Settings → Narrator parameters** and sent directly to Venice:

| Parameter | Default | Description |
| --- | --- | --- |
| `temperature` | `1` | Randomness (higher = more varied). |
| `top_p` | `0.95` | Nucleus sampling threshold. |
| `max_completion_tokens` | `8000` | Output token limit per reply (includes reasoning tokens). |

Additional model-supported parameters (e.g., `presence_penalty`, `frequency_penalty`) can be added via **Add parameter**.

## Data & Privacy

- `data/` — active story, settings, generated images, backups, and logs.
- `prompts.local.yaml` — character (up to 10,000 chars) and world (up to 30,000 chars).
- **JSON exports** contain text only (no images, settings, or API keys). Importing automatically creates a text backup in `data/backups/`.
- **Clearing data:** Use **Settings → Game data** to clear caches, reset the game, or forget the saved key.
- **Local only:** Do not expose the local server to a network.

## Updating

- **Windows build:** Extract the new zip over the existing folder (`data/` and `prompts.local.yaml` are preserved).
- **From source:** Pull the latest changes, then run `npm install && npm run build && npm start`.

## Troubleshooting

- **HTTP 401 / 402 or empty model list:** Check your Venice API key and credit balance, then click **Refresh models**.
- **Replies cut off early:** Increase `max_completion_tokens` in **Settings → Narrator parameters**.
- **Cannot save API key:** Ensure the game folder is writable (Windows build), or that your OS keychain is unlocked (from source).
- **Moved `data/key.bin` to another PC:** Re-enter the API key in Settings (keys are bound to the Windows user account).

## Known issues

- **Hidden reasoning effort (2.2.0):** after **Refresh models**, for models whose catalog advertises reasoning-effort support, the app silently adds a `reasoning: { effort: ... }` field to narrator requests (choosing `high` when available) and can override a `reasoning` parameter set in **Settings → Narrator parameters**. The choice is kept in an in-memory catalog cache, so the same turn can be sent differently before and after a refresh, affecting latency and token usage. A fix is planned for the next patch release, **2.2.1**, tentatively next week: `reasoning_effort` will become an ordinary editable narrator parameter, and the automatic injection will be removed.

## Development

```bash
npm run dev            # dev server with HMR (http://127.0.0.1:5173)
npm start              # production server (http://127.0.0.1:3000)
npm test               # run tests (mocked providers, no API calls)
npm run check          # Svelte & TypeScript checks
npm run build          # production build
npm run start:electron # run desktop shell from source
npm run dist:win       # build portable Windows zip in release/
```

Built with SvelteKit, Svelte 5, TypeScript, and the Venice API. See [PHILOSOPHY.md](PHILOSOPHY.md)
for design principles, [ARCHITECTURE.md](ARCHITECTURE.md) for how the application is put together,
and [CONTRIBUTING.md](CONTRIBUTING.md) for development and pull-request rules.

## License

[MIT](LICENSE)

Third-party components bundled with the application are attributed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The spell-check dictionary and its notices are
in `build-resources/dictionary/`.
