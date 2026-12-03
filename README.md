# First Person Tales

A local, single-player AI roleplaying game powered by [Venice.ai](https://venice.ai/). You write what your character says and does; the narrator continues the story. History stays visible and editable, saves stay on your machine, and every AI request is triggered explicitly by you.

https://github.com/user-attachments/assets/ffa6d899-64c5-498a-baee-725c57dade1e

*70 seconds, recorded in real time: first launch, the stored key, `[OOC: …]`, the narrator's reply, and image generation. [Direct link](assets/demo.mp4) if the player does not load.*

![First Person Tales start screen](assets/screenshot-main.webp)

## Requirements

- **Node.js 20+** — [nodejs.org](https://nodejs.org/).
- A **[Venice API key](https://venice.ai/settings/api)** with API credits (billed separately from a Venice chat subscription).
- Tested on Windows; macOS and Linux work via native keychains (or via `VENICE_API_KEY` on headless/WSL setups).

## Quick start

### 1. Install and launch

```powershell
npm install
npm start
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). The first run builds the app; press `Ctrl+C` in the terminal to stop.

### 2. Connect Venice

1. Open **Settings**, paste your API key, and click **Refresh models**.
2. Pick a narrator model and an image model (defaults: `glm-5-3-flash-uncensored` and `krea-2-turbo`), then click **Save**.

The key is stored in your system credential manager. After refreshing, each model picker displays Venice's pricing, privacy mode, and limits on hover.

<details>
<summary>See Settings</summary>

![Settings: Venice connection, narrator parameters, and models](assets/screenshot-settings.webp)

</details>

### 3. Begin a story

Play as the included character **Rowan**, or write your own in **Character**. **World** is optional — leave it empty, write a setting, or enter a short seed and click **Expand idea** to generate a setting guide.

Write an opening action and click **Send**:

```text
I wake beside a dying campfire at the edge of an unfamiliar forest.
I check my satchel and listen for movement between the trees.
```

Use `[OOC: ...]` for out-of-character instructions to the narrator:

```text
[OOC: Let's imagine that our character Rowan isekai'd into a sci-fi world as a crew member aboard a spaceship.]
```

If **World** is already filled in, you can simply send `[OOC: start the scenario]`.

![Rowan wakes aboard the CSS Meridian after an OOC instruction](assets/screenshot-narration.webp)

## Playing

| Control | What it does |
| --- | --- |
| **Send / Stop** | Continue the story or cancel an in-progress request. |
| **Improve** | Rewrite your draft before sending. |
| **Edit / Resend / Regenerate** | Modify a turn or generate a new branch (replaces everything after that point). |
| **Translate** | Translate a narrator message into the language set in Settings. |
| **Summarize context / Undo summary** | Manually condense what is sent to the AI without altering your visible history. |
| **Export / Import** | Save or restore history, character, and world as JSON (Markdown export is read-only). |
| **New game** | Clears the current story and its images. |

> **No hidden requests:** There are no automatic summaries, background jobs, or silent retries. Every AI action is initiated by you and may consume Venice API credits.

### Character, world, and scenes

- **Character & World** are saved in `prompts.local.yaml` (up to 10,000 and 30,000 characters respectively) and sent with narrator, summary, and image-prompt requests.
- **Illustrating a scene:** Click **Image** on any narrator message, describe the moment, review/edit the generated prompt, and confirm. You can pick from 12 visual styles in **Settings → Media → Image style** (default: **None**).

![A generated spaceship scene attached to a narrator message](assets/screenshot-image-generation.webp)

## Narrator parameters

**Settings → Narrator parameters** sends custom sampling fields directly to Venice as written (numbers, booleans, arrays, or strings).

| Parameter | Default | Purpose |
| --- | --- | --- |
| `temperature` | `1` | Controls randomness (higher = more varied, lower = more predictable). |
| `top_p` | `0.95` | Nucleus sampling threshold. |
| `max_completion_tokens` | `8000` | Total output budget per reply, including reasoning tokens. |

You can add any model-supported parameter (e.g. `presence_penalty`, `frequency_penalty`) via **Add parameter**. The app does not validate custom parameters against specific models.

## Saves and privacy

| Location | Contents |
| --- | --- |
| `data/` | Active story, settings, generated images, and pre-import backups. |
| `prompts.local.yaml` | Character and world descriptions. |
| System credential manager | Venice API key (or set `VENICE_API_KEY` env var to override). |

- **JSON saves** include history, translations, summary state, character, and world — never images, settings, or API keys.
- **Importing** creates a text-only backup in `data/backups/` first, then replaces the active game and deletes its images. For a full backup (including images), copy `data/` and `prompts.local.yaml` while the app is stopped.
- **Local only:** Do not expose the server to your local network or the internet.

## Updating

Stop the app, back up `data/` and `prompts.local.yaml`, update the source files, and rebuild:

```powershell
npm install
npm run build
npm start
```

## Troubleshooting

- **HTTP 401 / 402 or no models:** Check your API key, API access, and Venice credit balance, then click **Refresh models**.
- **Replies cut off early:** Increase `max_completion_tokens` in **Settings → Narrator parameters** (reasoning tokens count toward this limit).
- **Cannot save API key (Linux/WSL):** Ensure a Secret Service keychain (GNOME Keyring / KDE Wallet) is unlocked, or set the `VENICE_API_KEY` environment variable.

## Project status

Feature-complete and maintained at a low pace. Issues and pull requests are not actively monitored. The codebase was built with heavy AI assistance; the author is responsible for the architecture, prompts, design philosophy, and testing.

## For developers

Run `npm run dev` for live reload at [http://127.0.0.1:5173](http://127.0.0.1:5173).

```powershell
npm test      # Uses provider stubs and in-memory credentials (no paid API calls)
npm run check # Svelte & TypeScript checks
npm run build # Production build used by npm start
```

Built with SvelteKit, Svelte 5, TypeScript, and the Venice API. See [PHILOSOPHY.md](PHILOSOPHY.md) for design principles.

## License

[MIT](LICENSE)