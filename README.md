# LexDictate

LexDictate is an Obsidian desktop plugin for sentence-by-sentence dictation practice. Source text and translation are blurred by default, peeked on hover, and pinned on click. Switching segments clears the reveal state. Progress is saved per note, and the current segment can be located from the editor cursor.

Plugin ID: `lexdictate`.

## Requirements

| Item | Requirement | Notes |
|---|---|---|
| Obsidian | 1.5.0 or later, **desktop only** (Windows / macOS / Linux) | Mobile and Publish are not supported; the vault must be writable |
| Python | 3.9+ with `python` or `python3` on PATH | Used only for speech synthesis |
| edge-tts | `python -m pip install edge-tts` | Synthesizes MP3 on demand; no paid API required |
| Network | Access to the Edge TTS service | Needed on first playback; failures do not affect text display |
| Translation cache | `.ai-cache/` inside the vault | Existing reviewed translations are read directly at no API cost |
| DeepSeek API key | **Optional** | Only used when a sentence has no cached translation |
| Disk | `.ai-cache/lexdictate/audio/` inside the vault must be writable | MP3 cache directory, created automatically |

No Node.js runtime, build step, Zotero installation, or upload to any external server is required.

### Verify the environment

On macOS/Linux, replace `python` with `python3`:

```bash
python --version
python -m pip install edge-tts
python -m edge_tts --list-voices
python -m edge_tts --voice en-US-AvaNeural --text "Hello." --write-media test.mp3
```

A generated `test.mp3` confirms TTS is working. Then set **TTS interpreter path** in the plugin settings to `python`, `python3`, or an absolute path.

## Features

- **Per-sentence audio**: calls local `edge-tts`, detects EN/DE/ZH automatically, adjustable rate; MP3 files are cached in `.ai-cache/lexdictate/audio/`.
- **Dual cards**: source and translation are separate cards with independent reveal states; optional linked reveal.
- **Cursor navigation**: locate a segment from the editor cursor, follow the cursor, or read the current selection aloud.
- **Saved progress**: stores segment index and text anchor per note; resumes automatically on reopen.
- **Translation**: reads reviewed translations from `.ai-cache/` first; calls DeepSeek only when a translation is missing, then caches the result.
- **Markdown cleaning**: links, images, embeds, footnotes, citations and formatting marks are excluded from speech, with source offsets preserved for cursor mapping.

## Installation

### BRAT (recommended)

1. Install and enable the community plugin **BRAT**.
2. In BRAT settings, choose **Add Plugin** and enter: `hollis0v0/obsidian-lexdictate`.
3. Enable **LexDictate** in the plugin list.
4. Restart Obsidian, then press `Ctrl+Shift+D` to open the sidebar.

BRAT reads `manifest.json`, `main.js` and `styles.css` directly from the `main` branch of this repository, so no Release download is needed.

### Manual installation

Download `manifest.json`, `main.js` and `styles.css` from the `main` branch and place them in:

| OS | Plugin folder |
|---|---|
| Windows | `%APPDATA%\obsidian\<vault>\.obsidian\plugins\lexdictate\` |
| macOS | `~/Library/Application Support/obsidian/<vault>/.obsidian/plugins/lexdictate/` |
| Linux | `~/.config/obsidian/<vault>/.obsidian/plugins/lexdictate/` |

Restart Obsidian, enable the plugin under Settings → Community plugins, then click the headphones ribbon icon or press `Ctrl+Shift+D`.

A source archive is attached to the `v1.0.0` Release for reference and local builds.

## Usage

**Quick start**: open a Markdown note → press `Ctrl+Shift+D` → play the current segment → move to the next one → hover or click a card to check the text.

| Action | Effect |
|---|---|
| `Ctrl+Shift+D` | Show / hide the sidebar |
| Play button | Play / stop the current segment |
| Hover a card | Temporarily reveal that card (default 2500 ms) |
| Click a card | Pin the reveal; click again to restore the mask |
| `⇄` | Linked reveal: apply hover/pin to both cards |
| Previous / Next | Move between segments; **all reveal states are cleared on switch** |
| Cursor navigation | Locate or read the segment under the editor cursor |
| Segment index | Jump to any segment |
| Progress | Saved per note; resettable in settings |

The source and translation cards use `blur(6px)` by default. Hovering previews only the hovered card; clicking pins it. Switching segments always resets both cards, and returning to a segment restores the default mask.

Reviewed translations in `.ai-cache/` take priority. DeepSeek is called only for missing translations when an API key is configured. The **Read from existing script** button imports a key from a local `Translation_Exercise_Generator.core.js` file.

## Settings

| Setting | Purpose |
|---|---|
| TTS interpreter path | Python interpreter with `edge-tts` (`python`, `python3`, or absolute path) |
| English / German / Chinese voice | Voice IDs per language; blank means auto-detect |
| Force voice | Override all segments with a single voice ID |
| Speech rate | Percentage offset; negative values slow speech down |
| Hover preview duration | Milliseconds the text stays visible after hover |
| Continuous playback | Automatically advance after playback |
| Follow editor cursor | Switch segments with the cursor without changing saved progress |
| Linked reveal | Hover or pin one card to affect both |
| Minimum segment length | Ignore fragments shorter than this threshold |
| DeepSeek API key | Optional; only for missing translations |

## Development

The plugin is plain CommonJS JavaScript with no build step. After making changes, run:

```bash
node --check main.js
```

Validate changes against real Markdown notes, especially sentence splitting and cursor offsets. The Release page contains the source archive for the current version.

## License

MIT — see [LICENSE](LICENSE).
