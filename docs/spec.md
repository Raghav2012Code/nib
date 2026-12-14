# Nib — design spec

**Status:** implemented in 0.3.0 · **Date:** 2026-12-01

## 1. What it is

Nib is an offline pastebin: one local store for text snippets, reached from a desktop window (Nib). No network, no account, no server. Text in, text out, searchable forever.

**Purpose.** Replace Windows clipboard history as the place text lives. Clipboard history forgets on reboot, cannot be searched, and is a junk drawer. Nib keeps, finds, and orders.

**Users.** You now; a handful of people within weeks; public release in a few months. Windows first.

**Success criteria**

1. A paste written in the window is stored and shows a 4-character ID.
2. Search finds any paste by content, from a cold start, in well under a second at 10,000 pastes.
3. Copying a paste puts back exactly the bytes that went in.
4. The window opens, lists pastes with recognizable names, and shows the selected one without a click.
5. A paste marked secret cannot be read from the database file without its passphrase.
6. Reaching a new paste costs two keystrokes.

**State.** Criteria 1–5 are covered by tests; criterion 2 is designed for (`trigram`, indexed) but unmeasured at 10,000 pastes. Criterion 6 is implemented and the window was exercised by hand.

## 2. Decisions locked

| Question | Answer |
|---|---|
| Reach | Offline. Export to a file; the user sends it. No network in the product. |
| Machines | One machine, one store. No sync. |
| Paste shape | Plain text only. No title, tag, folder, file or image. |
| Size | ≤ 64 KB. Reject larger with a clear error. |
| Lifetime | Lives until deleted. Optional per-paste expiry. |
| Search | Full-text over content with snippets (trigram tokenizer), plus unique-prefix match on ID. |
| Versions | None. Edit replaces. |
| Secrets | Per-paste passphrase; optional plaintext label. |
| Store | One SQLite file, FTS5, WAL. |
| IDs | 4-char lowercase slug, unique-prefix match. |
| GUI | Tauri (Rust core + web UI), two-pane list + preview. |
| Capture in app | In-app only. No tray, no global hotkey. |
| Packaging | One binary over the core; unsigned installer. |
| Toolchain | MSVC (`stable-x86_64-pc-windows-msvc`) plus VS Build Tools. GNU is not used. |
| App UI | Plain HTML/CSS/TS through Vite. No framework. |
| CI | Windows and Ubuntu: `fmt`, `clippy`, `test`. |
| Name | Nib. |
| Look | Terminal-native. |
| Content highlighting | None in v1. Accent applies to chrome only. |

Dropped deliberately, not forgotten: sharing links, sync, tray, hotkeys, the terminal client, tags, versions, syntax highlighting, signed installer, auto-update, per-paste language tags.

## 3. Shape

```
nib/
  Cargo.toml                 workspace
  crates/nib-core/           all logic: store, ids, search, crypto, expiry
  app/src-tauri/             Tauri crate, commands only
  app/src/                   HTML/CSS/TS view
  assets/                    nib-mark.svg, nib-appicon.svg, nib-wordmark.svg
  docs/spec.md               this file
  docs/design/               logo, questionnaire
```

**Rule that keeps the UI honest:** only `nib-core` opens the database. The Tauri commands are thin callers. No SQL, no crypto, no ID logic outside `nib-core`.

## 4. Data

Default location: `%APPDATA%\nib\nib.db` (override with `NIB_DB`, used by tests; an empty or whitespace-only value is treated as unset).

```sql
PRAGMA journal_mode = WAL;
CREATE TABLE pastes (
  id         TEXT PRIMARY KEY,   -- 4-char slug
  body       TEXT NOT NULL,      -- plaintext, or the sealed envelope when enc = 1
  enc        INTEGER NOT NULL DEFAULT 0,
  label      TEXT,               -- clear-text display name; the only thing a secret leaks
  size       INTEGER NOT NULL,   -- plaintext byte length
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER             -- NULL = never
);
CREATE INDEX pastes_created ON pastes (created_at DESC);
CREATE INDEX pastes_expires ON pastes (expires_at);
CREATE VIRTUAL TABLE pastes_fts USING fts5 (id UNINDEXED, body, label, tokenize = 'trigram');
```

- **FTS is a copy table** with an `id` column, written and removed by `nib-core` in the same transaction as the row. It holds the plaintext body of ordinary pastes and the plaintext label of sealed ones; a sealed body and an ordinary paste's label never enter it. `snippet()` therefore reads from the index, not from the store.
- **Trigram tokenizer**, not `unicode61`: content is code, and trigram gives substring matching (`"tokio::spawn"`, `parse_args`) that `unicode61` cannot. Trade-off: queries shorter than 3 characters return nothing, and the index is larger. Revisit if it disappoints.
- **Expiry is lazy.** Every store open first runs `DELETE FROM pastes WHERE expires_at <= ?` plus the matching FTS rows. No background job, no daemon.
- **Migrations:** `PRAGMA user_version` ladder. Version 1 creates the schema above.

### 4.1 IDs

Alphabet `abcdefghjkmnpqrstuvwxyz23456789` (no `i l o 0 1`), 4 characters, random. Collision → retry. Every lookup accepts any unique prefix; an ambiguous prefix is an error listing the candidates; no match is `no paste <input>`.

> shortcut: 4 chars is ~1M IDs. At 70% occupancy (≈700k pastes) ID generation starts retrying; upgrade to 5 chars then, behind `user_version` 2.

### 4.2 Secrets

Sealing is a toggle in the composer that shows a label, a passphrase and a confirmation. An empty passphrase is refused before the core is called. Then:

- salt 16 B random, nonce 24 B random, key = Argon2id(passphrase, salt; m=64 MiB, t=3, p=1)
- sealed = XChaCha20-Poly1305(key, nonce, plaintext, aad = paste id)
- `body` = `nibenc1:` + base64(salt ‖ nonce ‖ sealed), `enc = 1`, `size` = plaintext length
- not inserted into FTS; `label` is stored in the clear and used for the list row

Reading: the preview asks in place, wrong passphrase → `cannot unlock <id>` in the footer. The passphrase is never logged, never written to disk and never echoed back. Because there is no store-wide key, no unlock screen and no keyring are needed.

A sealed paste's `label` is stored in the clear and **is** indexed for search, so a secret can be found by the name you gave it. The body never enters FTS. Without a label, a sealed paste is reachable only by ID and shows as `secret <id>` in lists.

## 5. Core API

```rust
pub struct Store { /* Connection */ }

pub struct AddOptions { pub ttl: Option<Duration>, pub secret: Option<String>, pub label: Option<String> }
pub struct Summary { pub id: String, pub name: String, pub size: u64, pub created_at: i64, pub enc: bool }
pub struct Hit { pub id: String, pub name: String, pub snippet: String, pub enc: bool }

impl Store {
    pub fn open_default() -> Result<Store>;
    pub fn add(&self, body: &str, opts: AddOptions) -> Result<String>;      // id
    pub fn get(&self, id_or_prefix: &str) -> Result<Paste>;                 // sealed if enc
    pub fn reveal(&self, id_or_prefix: &str, passphrase: &str) -> Result<String>; // plaintext
    pub fn list(&self, limit: usize) -> Result<Vec<Summary>>;
    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<Hit>>;
    pub fn update(&self, id_or_prefix: &str, body: &str) -> Result<()>;
    pub fn delete(&self, id_or_prefix: &str) -> Result<()>;
    pub fn is_store_path(&self, candidate: &Path) -> bool;              // export guard
}
```

`name` is derived, never stored: first non-empty line, whitespace collapsed, cut at 80 chars; `untitled` if empty; for secrets, `label` if set, else `<id> (secret)`.

## 6. App

One window, two panes: list left (ID, derived name, age; newest first), preview right (monospace, wraps, selectable, read-only). Search field pinned above the list, full-text, debounced 100 ms.

- `N` new paste → inline composer at the top of the preview pane; `Ctrl+Enter` saves, `Esc` cancels. The composer carries `expires` (never, 1 hour, 1 day, 7 days), a `seal` toggle that reveals label / passphrase / confirm, and a live character count.
- `Enter` copies the selected paste. `E` edits. `Del` asks once in the footer, then deletes. `Ctrl+E` exports through a save dialog and refuses to write over the store. `/` focuses search, `j`/`k` or the arrows move.
- Secret pastes show a locked preview with a passphrase field; nothing is decrypted until it is typed, and the header then reads `sealed · unlocked`.
- Empty store: a one-line hint and the shortcut to add, nothing else.
- Errors appear as a single line in the footer, never a modal.
- The window follows the OS theme through `prefers-color-scheme`; no toggle.
- Commands exposed to the UI: `list_pastes`, `get_paste`, `reveal_paste`, `add_paste`, `update_paste`, `delete_paste`, `search_pastes`, `copy_paste`, `export_paste`. Each is a thin wrapper over `nib-core`; a command opens the store, uses it and drops it, so no connection outlives a call.

## 7. Look

Terminal-native: the window is a terminal that got wider. No cards, no shadows, no gradients, no rounded corners beyond 2px, no illustrations.

| Token | Light | Dark |
|---|---|---|
| `--paper` | `#fbfbfa` | `#141413` |
| `--ink` | `#141413` | `#e8e6e1` |
| `--muted` | `#6b6a66` | `#8f8d87` |
| `--line` | `#e3e2de` | `#2a2a27` |
| `--accent` | `#b4531f` | `#e07a45` |

One accent only, used for the ID, the cursor and focus rings. Type: `JetBrains Mono` with `ui-monospace, Cascadia Code, Consolas` fallback, 13px UI / 13px content, 1.5 line height, 28px list rows, hairline 1px separators, 16/24px padding.

**Logo.** A fountain-pen nib drawn as pixels: steel ramp down the body, slit splitting it into two tines, one ember block at the point. Sources, all in `assets/`: `nib-appicon.svg` (512×512 tile on `#141413`, used for the app icon, the README hero and the README table) and `nib-wordmark.svg` (stroke-drawn `nib`). No badge, no swoosh, no outline, no shadow.

## 8. Packaging

- Local builds use the MSVC toolchain: `rustup default stable-x86_64-pc-windows-msvc`, with VS Build Tools (C++ workload) installed. This is required by `rusqlite`'s bundled SQLite and by Tauri; the GNU target is not supported by Tauri on Windows.
- The Tauri NSIS installer installs the app for the current user, unsigned, and is the only release asset. Expect a SmartScreen warning; the README says so rather than fighting it.
- Windows 10/11 with WebView2 (present on current builds). Code stays portable — no Windows-only APIs in `nib-core` — but macOS and Linux are untested in v1 and unclaimed.

## 9. Testing

- `nib-core`: temp-file SQLite per test. Cases: add→get round-trip byte-exact; 64 KB accepted, 64 KB + 1 rejected; prefix match, ambiguous prefix, missing ID; search finds a substring across lines, ignores secrets; expiry purges on the next open; wrong passphrase fails and leaves the row intact; delete removes the FTS row; migration from empty.
- App: Vitest over a fake API for the window state, including out-of-order replies. The ten interactions in §6 stay a manual checklist; no GUI automation in v1.

## 10. Risks

1. **Tauri toolchain on Windows** (WebView2, Node, Rust all present and cooperating) is the most likely place to lose a day. Proof it builds before any UI work.
2. **Per-paste passphrases make reading a secret a transaction.** Mitigated by labels. If it still stings in daily use, a store-wide key is a `user_version` 2 change, not a rewrite.
3. **Trigram FTS is a judgment call.** If 3-character minimum or index size annoys, `unicode61` plus a prefix column is a schema change, not a redesign.
4. **Unsigned Windows installer** will scare the few people you hand it to. Planned, documented, not fixed.

## 11. Not in v1

Network, sync, sharing, tray, global hotkey, terminal client, tags, titles, folders, versions, syntax highlighting, signed installer, auto-update, i18n, telemetry.
