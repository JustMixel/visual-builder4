# Visual Builder 4 — a 3D GTA script editor for VS Code

### A fork of [sb4-vs-code by NoPressF/JustMixel](https://github.com/JustMixel/sb4-vs-code) (EOS/Mixel)

<img width="1920" height="1080" alt="logoPNG" src="https://github.com/user-attachments/assets/7fa8e4e5-7522-4d58-94c1-87fa8b196148" />

## Description

Visual Builder 4 turns VS Code into a full editor for [Sanny Builder 4](https://sannybuilder.com/) scripts (GTA SA / VC / III). It replaces the classic Sanny Builder editor: compile, decompile and launch the game from VS Code, with real-time syntax coloring, configurable themes and a fully translatable UI.

## Features

- **Compile / Decompile** (`F6` / `F7`) with evidence-based success detection: per-line diagnostics on your real file, rollback of the compiled binary if the build fails, and a virtual tab that shows the compiled output without touching the binary on disk. `F7` reads the source the binary embeds, so you get your comments, typed declarations and named labels back — not the CLI's disassembly.
- **Classic GTA 1.0 scripts inside SBL modes** — the same opcode has different names in the classic interpreter and in SBL (`AudioStream.PerformAction` is opcode `0AAD`, which SBL calls `AudioStream.SetState`), so a classic `.sb` failed with `Unknown directive` in `sa_sbl`/`vc_sbl`. The extension now generates an **additive, per-opcode** alias layer in its own data folder: classic member names resolve to the SBL signature, nothing native is renamed or lost, and anything without an equivalent (properties, `Model`) still reports its normal error.
- **SBL canonical output** — opcode expansion (`F1`) produces SBL-valid lines (`int handle = ...`, `0@, 1@, 2@ = ...`, never `[var ...]`), cycles through the opcode family, and `Tab` fills the `[type]` placeholders one by one.
- **Incremental syntax coloring** — 19 color categories rendered line-by-line (instant even on a 44k-line `main.scm`): opcodes, loops/conditionals keywords, declared variables with types, classes/members, enums, negative numbers and more.
- **Bubble** (`Ctrl+Alt+B`) — a movable per-project scratchpad tab with console-style lines for storing opcodes, variables and snippets; copy/cut/paste line by line, reorder by dragging, click the placeholder to add an empty slot, autosaved, with SBL/Legacy syntax highlighting that follows your active theme.
- **Themes** — import SB4 `.ini` themes or create your own with the **Theme Creator** (live preview). Existing themes are completed automatically with any new color categories. Your themes live in the extension's own data folder, never in the Sanny Builder folder.
- **Translations** — `en`/`es` built in, plus import/export of your own UI language (`.nls`-like catalogs + a settings webview).
- **FXT support** — `.fxt` files open as Windows-1252 (no mojibake on save), with GXT entry diagnostics, next-entry navigation (`Ctrl+Shift+Enter`), corruption recovery and a compile/decompile guard.
- **Sanny Builder Library** (`Ctrl+Alt+L`) — opens the library of the active GTA version in your browser (domain validated).
- **Camera merge** (`Ctrl+Alt+M`) — converts two classic camera groups (`015F`/`0160`) into the CLEO equivalent (`0936`/`0920`).
- **Coordinates & angles** (`Ctrl+Shift+C` / `Ctrl+Shift+E`) — insert the player position/angle, inside class methods (comma separated) or classic opcode style (space separated).
- **Search opcodes** (`Ctrl+Alt+2`), loop-wait diagnostics, autosave of the recent file, open game with Quick Loading (`F8`), build the extension VSIX (`F9`).

## System requirements

- [Sanny Builder 4](https://sannybuilder.com/) installed (points to `sanny.exe`, SBL mode `sa_sbl`).
- VS Code **^1.108.0**.

## Getting started

1. Install the `.vsix` (see [Releases](https://github.com/JustMixel/visual-builder4/releases)) or build it with `F9` from the Extension Development Host.
2. Run **`Select SB4 Folder`** (`Ctrl+Shift+P` → `Select SB4 Folder`) and point to your Sanny Builder 4 installation.
3. Run **`Select GTA Version`** to choose your game mode (e.g. `sa_sbl`).
4. Optional: **`Select Game Folder`** so `F8`, coordinate insertion and IMG-in-use warnings know where your game lives.

## Keyboard shortcuts

| Key | Command |
| --- | --- |
| `F6` | Compile |
| `F7` | Decompile |
| `F1` | Expand / cycle opcode (`{XXXX:}`) |
| `Tab` | Fill next opcode parameter |
| `F8` | Open game (Quick Loading) |
| `F9` | Build extension VSIX |
| `Ctrl+Alt+2` | Search opcodes |
| `Ctrl+Alt+B` | Open Bubble |
| `Ctrl+Alt+M` | Merge camera movement |
| `Ctrl+Alt+L` | Open Sanny Builder Library |
| `Ctrl+Shift+C` | Insert player coordinates |
| `Ctrl+Shift+E` | Insert player angle |
| `Ctrl+Shift+Enter` | Next FXT entry |

All commands are also available through the Command Palette (`Ctrl+Shift+P`, search `SB4`).

## Settings

All settings live under the `sb4.*` namespace (`File ▸ Preferences ▸ Settings`), including:

- `sb4.language` — UI language (`en` default; other languages are imported copies).
- `sb4.colors.enabled` / `sb4.colors.iniPath` — syntax coloring + theme file (themes live in the extension's data folder).
- `sb4.toast.autoDismiss` / `sb4.toast.duration` — auto-hiding info toasts.
- `sb4.autosave.*` — recent-file autosave behavior.
- `sb4.camera.*` — camera merge time and smooth transition defaults.
- `sb4.coords.*` — coordinate/angle precision and process overrides.
- `sb4.openGame.quickLoad` — skip intro videos on `F8` (restored on exit).

## Development

Working on the extension itself:

1. Clone the repo and run `npm install`.
2. Press **`F5`** to open the **Extension Development Host** (a second VS Code window where the extension runs for testing). Reload it with **`Developer: Reload Window`** after each change.
3. Inside the dev host:
   - **`F9`** — runs `npm run compile:release` and packages the VSIX with `vsce`.
   - **`F8`** — quick-loads a game (from the editor before `F5`).
   - **`Ctrl+Alt+2`** — search opcodes inside the dev host.
   - **`Ctrl+Shift+P`** → **`Developer: Toggle Developer Tools`** and watch the Console tab for webview errors.
4. All output goes to the **`sb4-out`** output channel (`View ▸ Output ▸ VB4`).

### Scripts

| Command | What it does |
| --- | --- |
| `npm run compile` | `tsc` + `tsc-alias` (development build to `dist/`) |
| `npm run compile:release` | `tsc -p tsconfig.release.json` + `tsc-alias` (release build) |
| `npm run watch` | `tsc -watch` (dev) |

### Estado del compilador SB

- **Núcleo `src/compiler/core/`**: estable, sin cambios. Pipeline `preprocessor` → `lexer` → `parser` → `codegen` → `writer/formatter` con inferencia de opcodes, llamadas miembro (`Clase.Miembro`), `if/while/repeat`, `DEFINE`, `Alloc`, `var`.
- **Salida**: SBL canónico (sin `[var ...]`, direcciones `{XXXX:}` comentadas).
- **Checks (byte-exacto con Sanny 4.2.0)**:
  - `node src/compiler/harness/verify-decompiler.cjs` — 552 PASS / 0 FAIL
  - `node src/compiler/harness/verify-emit.cjs` — 289 PASS / 0 FAIL
  - `node src/compiler/harness/verify-roundtrip.cjs` — 183 PASS / 0 FAIL
  - `node src/compiler/harness/verify-rejects.cjs` — 39 PASS / 0 FAIL
- **Total**: 1063 checks, 0 fallos. `npm run compile` OK, `src/` y `dist/` sincronizados.
- **Cambios actuales**: solo en extensión/UI (`src/extension.ts`, `src/compiler-tools/`, componentes, managers, providers, i18n, config, `package*.json`). El núcleo del compilador no ha sido modificado.

### Test harnesses (standalone, no VS Code)

Logic that doesn't need the VS Code API is validated with node scripts that use a lightweight `vscode` stub plus the real SB4 data. The harnesses live in a **temp development folder** (they are never part of the repo or the VSIX), and each one is a single standalone `.cjs`. The compiler subproject keeps its own under `src/compiler/harness/` (that tree is git-ignored).

```powershell
# stub VS Code (harness base) — lives in the temp dev folder, alongside the scripts:
$env:NODE_PATH = "C:\Users\<TU USUARIO>\AppData\Local\Temp\opencode\vscode-stub\node_modules"
node sim-sbl-compat.cjs   # classic → SBL alias layer (83 PASS)
node e2e2.cjs              # real compiles with sanny.exe (18 PASS)
node sim-opcode-format.cjs # SBL opcode output format (17 PASS)
node sim-folder-cache.cjs  # folder-scoped cache purge (36 PASS)
node sim-camera-merge.js   # camera merge (prints merged points + "valid: true")
node src/compiler/harness/verify-decompiler.cjs   # own decompiler (552 PASS)
node src/compiler/harness/verify-roundtrip.cjs    # M4 round-trip (183 PASS)
```

> Run them from wherever the harnesses are copied (they reference the real SB4 data by path). They use a minimal `vscode` stub (no VS Code, no `F5`), which is why `NODE_PATH` must point at it: without it they fail with `Cannot find module 'vscode'`.
>
> **Ordering caveat for the SBL pair**: `sim-sbl-compat.cjs` deliberately leaves `data\sa_sbl\mode.xml` and `data\vc_sbl\mode.xml` pristine, and `e2e2.cjs` does not re-apply the alias layer. Run `sim-sbl-compat` → re-apply the layer (`SblClassCompatManager.sync()`) → `e2e2`, or the 10 alias tests fail.
>
> `sanny.exe` is not a reliable oracle: it always exits `0` and, on failure, still writes a 149-byte placeholder binary. The harnesses therefore check the output file, not the exit code.

### Packaging notes

- The extension ships **only the compiled `dist/`** in the VSIX: sources, `tsconfig.*`, `node_modules` and the SB4 folder are excluded via `.vscodeignore` (and `main.txt`, your game script, is git-ignored — it never leaves your machine).
- Themes, imported languages and caches live in the extension's own data folder (`globalStorage`), **never** in the Sanny Builder installation.
- The VSIX is built with `vsce package` (uses `vscode:prepublish` → `compile:release`); the `0.1.0` build produced a ~1.23 MB `visual-builder-4-0.1.0.vsix`. `0.2.0` is the current release line — see [CHANGELOG.md](CHANGELOG.md).

## License

MIT — see [LICENSE](LICENSE). This is an **unofficial** fork, not affiliated with the Sanny Builder 4 developers.

## Acknowledgement

Based on [sb4-vs-code](https://github.com/JustMixel/sb4-vs-code) by EOS/NoPressF — thank you for the original work.
