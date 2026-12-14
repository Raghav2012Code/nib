import { getCurrentWindow } from "@tauri-apps/api/window";
import { type Api, tauriApi } from "./api";
import {
  canExportFromKey,
  createAppState,
  MAX_BODY_BYTES,
  type AppState,
  type Compose,
  type Snapshot,
} from "./state";

const el = {
  list: document.getElementById("list") as HTMLDivElement,
  preview: document.getElementById("preview") as HTMLElement,
  search: document.getElementById("search") as HTMLInputElement,
  confirm: document.getElementById("confirm") as HTMLElement,
  hintList: document.getElementById("hint-list") as HTMLElement,
  live: document.getElementById("live") as HTMLElement,
  flashSide: document.getElementById("flash-side") as HTMLElement,
  count: document.getElementById("count") as HTMLSpanElement,
};

type Row = {
  id: string;
  text: string;
  meta: string;
  createdAt?: number;
  enc: boolean;
  match?: { before: string; hit: string; after: string };
};

let state: AppState;
let searchTimer: number | undefined;
let ageTimer: number | undefined;
let cachedList: Row[] | null = null;
let cachedEmptyText = "";
let rowById = new Map<string, HTMLButtonElement>();
let renderedSelectedId: string | null = null;

void boot();

async function boot(): Promise<void> {
  try {
    const api = await pickApi();
    state = createAppState(api);
    state.subscribe(render);
    bind();
    await state.boot();
  } finally {
    // Window starts hidden (tauri.conf.json) so its light launch background
    // never shows in dark mode; reveal it only after the first render.
    if ("__TAURI_INTERNALS__" in window) {
      await getCurrentWindow().show();
    }
  }
}

async function pickApi(): Promise<Api> {
  if ("__TAURI_INTERNALS__" in window) {
    return tauriApi;
  }
  if (import.meta.env.DEV) {
    const { mockApi } = await import("./mock");
    return mockApi;
  }
  throw new Error("no tauri ipc");
}

function bind(): void {
  document.addEventListener("keydown", onKey);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopAgeTick();
    } else {
      refreshAges();
      startAgeTick();
    }
  });
  startAgeTick();
  el.search.addEventListener("input", () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => void state.setQuery(el.search.value), 100);
  });
  el.list.addEventListener("click", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLButtonElement>(".row");
    if (!row) return;
    const id = row.dataset.id;
    if (id) void state.select(id);
  });
}

function rows(snap: Snapshot): Row[] {
  if (!snap.query) {
    return snap.items.map((item) => ({
      id: item.id,
      text: item.name,
      meta: ago(item.createdAt),
      createdAt: item.createdAt,
      enc: item.enc,
    }));
  }
  return snap.hits.map((hit) => {
    const item = snap.items.find((entry) => entry.id === hit.id);
    return {
      id: hit.id,
      text: hit.name,
      meta: item ? ago(item.createdAt) : "",
      createdAt: item?.createdAt,
      enc: hit.enc,
      match: splitSnippet(hit.snippet) ?? undefined,
    };
  });
}

function splitSnippet(snippet: string): Row["match"] | null {
  const open = snippet.indexOf("\u0001");
  const close = snippet.indexOf("\u0002");
  if (open < 0 || close < 0) return null;
  return {
    before: snippet.slice(Math.max(0, open - 28), open),
    hit: snippet.slice(open + 1, close),
    after: snippet.slice(close + 1, close + 61),
  };
}

function render(): void {
  if (!state) return;
  const snap = state.snapshot();
  const active = document.activeElement;
  const editorCaret =
    active instanceof HTMLTextAreaElement && active.classList.contains("editor")
      ? {
          start: active.selectionStart,
          end: active.selectionEnd,
          scrollTop: active.scrollTop,
        }
      : null;
  const lockCaret =
    active instanceof HTMLInputElement && active.classList.contains("lock-input")
      ? {
          start: active.selectionStart ?? 0,
          end: active.selectionEnd ?? 0,
          scrollTop: active.scrollTop,
        }
      : null;

  renderList(snap);
  renderPreview(snap);
  renderStatus(snap);
  el.count.textContent = snap.query
    ? `${snap.hits.length} hit${snap.hits.length === 1 ? "" : "s"}`
    : `${snap.items.length} paste${snap.items.length === 1 ? "" : "s"}`;

  if (snap.focusTarget === "editor") {
    const editor = el.preview.querySelector<HTMLTextAreaElement>(".editor");
    editor?.focus();
  }
  if (snap.focusTarget === "lock") {
    const input = el.preview.querySelector<HTMLInputElement>(".lock input");
    input?.focus();
  }

  if (editorCaret && (!snap.focusTarget || snap.focusTarget === "editor")) {
    const editor = el.preview.querySelector<HTMLTextAreaElement>(".editor");
    if (editor) {
      editor.focus();
      editor.setSelectionRange(editorCaret.start, editorCaret.end);
      editor.scrollTop = editorCaret.scrollTop;
    }
  }
  if (lockCaret && (!snap.focusTarget || snap.focusTarget === "lock")) {
    const input = el.preview.querySelector<HTMLInputElement>(".lock input");
    if (input) {
      input.focus();
      input.setSelectionRange(lockCaret.start, lockCaret.end);
      input.scrollTop = lockCaret.scrollTop;
    }
  }
  state.consumeFocusTarget();
}

function renderList(snap: Snapshot): void {
  const list = rows(snap);
  if (!list.length) {
    const text = snap.query ? "no matches" : "nothing stored yet";
    if (cachedList !== null || cachedEmptyText !== text) {
      const empty = node("div", "list-empty");
      empty.textContent = text;
      el.list.replaceChildren(empty);
      cachedList = null;
      cachedEmptyText = text;
      rowById.clear();
      renderedSelectedId = null;
    }
    return;
  }

  // Rebuild rows only when the result set itself changes; a selection-only
  // render reuses the same elements (and the list's scroll position).
  if (!cachedList || !sameRows(cachedList, list)) {
    rowById = new Map(list.map((row) => [row.id, rowNode(row)]));
    el.list.replaceChildren(...rowById.values());
    cachedList = list;
    cachedEmptyText = "";
    renderedSelectedId = null;
  }

  if (renderedSelectedId === snap.selectedId) return;
  rowById.get(renderedSelectedId ?? "")?.removeAttribute("aria-selected");
  const selected = snap.selectedId ? rowById.get(snap.selectedId) : undefined;
  selected?.setAttribute("aria-selected", "true");
  renderedSelectedId = snap.selectedId;
  if (selected) ensureVisible(selected);
}

function sameRows(a: Row[], b: Row[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (row, i) =>
        row.id === b[i].id &&
        row.text === b[i].text &&
        row.meta === b[i].meta &&
        row.enc === b[i].enc &&
        row.match?.before === b[i].match?.before &&
        row.match?.hit === b[i].match?.hit &&
        row.match?.after === b[i].match?.after,
    )
  );
}

function rowNode(row: Row): HTMLButtonElement {
  const button = node("button", "row");
  button.type = "button";
  button.tabIndex = -1;
  button.dataset.id = row.id;
  button.setAttribute("role", "option");

  button.append(node("span", "pid", row.id));

  const label = node("span", "label");
  label.title = row.text;
  if (row.match) {
    label.append(document.createTextNode("…"));
    label.append(document.createTextNode(row.match.before.trimStart()));
    label.append(node("mark", "", row.match.hit));
    label.append(document.createTextNode(row.match.after));
  } else {
    label.textContent = row.text;
  }
  if (row.enc) label.prepend(node("span", "seal", "▪ "));
  const meta = node("span", "meta", row.meta);
  if (row.createdAt !== undefined) meta.dataset.createdAt = String(row.createdAt);
  button.append(label, meta);
  return button;
}

function ensureVisible(row: HTMLButtonElement): void {
  const listRect = el.list.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  if (rowRect.top < listRect.top) {
    el.list.scrollTop -= listRect.top - rowRect.top;
  } else if (rowRect.bottom > listRect.bottom) {
    el.list.scrollTop += rowRect.bottom - listRect.bottom;
  }
}

function renderPreview(snap: Snapshot): void {
  if (snap.mode === "compose" && snap.compose) {
    renderCompose(snap.compose);
    return;
  }
  if (!snap.paste) {
    const empty = node("div", "empty");
    empty.append(node("p", "empty-title", "nothing selected"));
    empty.append(node("p", "empty-hint", "N writes a paste · / searches"));
    el.preview.replaceChildren(empty);
    return;
  }

  const item = snap.items.find((entry) => entry.id === snap.paste!.id);
  const head = node("div", "phead");
  head.append(node("span", "pid", snap.paste.id));
  const sealedText = snap.paste.enc
    ? snap.revealed === null
      ? "sealed"
      : "sealed · unlocked"
    : "";
  const pmeta = node("span", "pmeta");
  const segments: (string | HTMLSpanElement)[] = [];
  if (item) segments.push(fmtSize(item.size), "  ·  ", ageSpan(item.createdAt));
  if (sealedText) {
    if (segments.length) segments.push("  ·  ");
    segments.push(sealedText);
  }
  for (const segment of segments) {
    pmeta.append(
      typeof segment === "string" ? document.createTextNode(segment) : segment,
    );
  }
  head.append(pmeta);
  el.preview.replaceChildren(head);

  if (snap.paste.enc && snap.revealed === null) {
    renderLock(snap);
    return;
  }

  const body = snap.paste.enc ? (snap.revealed ?? "") : snap.paste.body;
  const pre = node("pre", "body");
  pre.textContent = body;
  el.preview.append(pre);
}

function renderLock(snap: Snapshot): void {
  const wrap = node("div", "lock");
  wrap.append(node("p", "lock-title", "sealed paste"));
  wrap.append(
    node(
      "p",
      "lock-hint",
      "The text is encrypted in the store. The passphrase is never saved.",
    ),
  );

  const input = node("input", "lock-input");
  input.type = "password";
  input.placeholder = "passphrase";
  input.setAttribute("aria-label", "passphrase");
  input.value = snap.lockPass;
  input.addEventListener("input", () => {
    state.setLockPass(input.value);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void state.unlock();
    }
  });

  const button = node("button", "lock-button", "Unlock");
  button.type = "button";
  button.addEventListener("click", () => void state.unlock());

  const row = node("div", "lock-row");
  row.append(input, button);
  wrap.append(row);
  el.preview.append(wrap);
}

function renderCompose(draft: Compose): void {
  const head = node("div", "phead");
  head.append(node("span", "pid", draft.id ? `edit ${draft.id}` : "new paste"));

  const save = node("button", "save", "save");
  save.type = "button";
  save.addEventListener("click", () => void state.saveCompose());
  head.append(save);

  const editor = node("textarea", "editor");
  editor.spellcheck = false;
  editor.placeholder = "type or paste text…";
  editor.value = draft.body;

  const count = node("span", "charcount");
  const updateCount = () => {
    const bytes = new TextEncoder().encode(editor.value).length;
    count.textContent = `${bytes} / ${MAX_BODY_BYTES} bytes`;
    count.classList.toggle("danger", bytes >= MAX_BODY_BYTES - 1024);
  };
  updateCount();
  editor.addEventListener("input", () => {
    state.setDraftBody(editor.value);
    updateCount();
  });

  const options = node("div", "options");
  const creating = draft.id === null;

  if (creating) {
    const ttlLabel = node("label", "opt");
    ttlLabel.append(node("span", "opt-label", "expires"));
    const ttl = node("select", "opt-select");
    for (const [value, text] of [
      ["0", "never"],
      ["3600", "in 1 hour"],
      ["86400", "in 1 day"],
      ["604800", "in 7 days"],
    ] as const) {
      const option = node("option", "", text);
      option.value = value;
      ttl.append(option);
    }
    ttl.value = String(draft.ttl);
    ttl.addEventListener("change", () => {
      state.setDraftTtl(Number(ttl.value));
    });
    ttlLabel.append(ttl);

    const sealLabel = node("label", "opt");
    const seal = node("input", "opt-check");
    seal.type = "checkbox";
    seal.checked = draft.seal;
    seal.addEventListener("change", () => {
      state.setDraftSeal(seal.checked);
    });
    sealLabel.append(seal, node("span", "opt-label", "seal"));

    options.append(ttlLabel, sealLabel);
  }

  options.append(count);

  if (creating && draft.seal) {
    const secrets = node("div", "secrets");

    const label = node("input", "opt-text");
    label.placeholder = "label (stays readable)";
    label.setAttribute("aria-label", "label");
    label.value = draft.label;
    label.addEventListener("input", () => {
      state.setDraftLabel(label.value);
    });

    const pass = node("input", "opt-text");
    pass.type = "password";
    pass.placeholder = "passphrase";
    pass.setAttribute("aria-label", "passphrase");
    pass.value = draft.pass;
    pass.addEventListener("input", () => {
      state.setDraftPass(pass.value);
    });

    const again = node("input", "opt-text");
    again.type = "password";
    again.placeholder = "passphrase again";
    again.setAttribute("aria-label", "passphrase again");
    again.value = draft.confirm;
    again.addEventListener("input", () => {
      state.setDraftConfirm(again.value);
    });

    secrets.append(label, pass, again);
    el.preview.replaceChildren(head, editor, options, secrets);
    return;
  }

  el.preview.replaceChildren(head, editor, options);
}

function renderStatus(snap: Snapshot): void {
  const left: HTMLElement[] = [];
  const right: HTMLElement[] = [];

  if (snap.confirmDelete || snap.confirmDiscard) {
    left.push(hint("Enter", "confirm"), hint("Esc", "cancel"));
  } else if (snap.mode === "compose") {
    left.push(hint("Ctrl+Enter", "save"), hint("Esc", "cancel"));
    right.push(node("span", "muted", "one paste, 64 KB at most"));
  } else if (snap.paste?.enc && snap.revealed === null) {
    left.push(hint("type", "passphrase"), hint("Enter", "unlock"));
  } else {
    left.push(
      hint("N", "new"),
      hint("E", "edit"),
      hint("⌫", "delete"),
      hint("Ctrl+E", "export"),
    );
    right.push(hint("↑↓", "move"), hint("Enter", "copy"));
  }

  el.hintList.replaceChildren(...left);
  el.flashSide.replaceChildren(...(snap.flash ? [] : right));
  const confirmText = snap.confirmDelete
    ? `delete ${snap.confirmDelete}?`
    : snap.confirmDiscard
      ? "discard draft?"
      : "";
  announce(el.confirm, confirmText, "danger");
  announce(
    el.live,
    snap.flash?.text ?? "",
    snap.flash ? (snap.flash.error ? "danger" : "ok") : "",
  );
}

// Only touch a live region when its message changes, so an unchanged
// flash or confirmation is not re-announced on every render.
function announce(element: HTMLElement, text: string, cls: string): void {
  if (element.textContent !== text) element.textContent = text;
  if (element.className !== cls) element.className = cls;
}

function hint(key: string, label: string): HTMLElement {
  const wrap = node("span", "hint");
  wrap.append(node("kbd", "", key), document.createTextNode(" " + label));
  return wrap;
}

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = "",
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (cls) element.className = cls;
  if (text !== undefined) element.textContent = text;
  return element;
}

async function onKey(event: KeyboardEvent): Promise<void> {
  if (!state) return;
  const snap = state.snapshot();
  const target = event.target as HTMLElement;
  const typing =
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement;

  if (event.key === "Escape") {
    if (snap.confirmDiscard) {
      state.cancelDiscard();
      return;
    }
    if (snap.mode === "compose") {
      state.closeCompose();
      return;
    }
    if (snap.confirmDelete) {
      state.cancelDelete();
      return;
    }
    if (target === el.search && el.search.value) {
      el.search.value = "";
      void state.setQuery("");
      return;
    }
    if (typing) target.blur();
    return;
  }

  if (snap.mode === "compose") {
    const modEnter = (event.ctrlKey || event.metaKey) && event.key === "Enter";
    if (snap.confirmDiscard) {
      if (event.key === "Enter" && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        state.discardCompose();
      } else if (modEnter) {
        event.preventDefault();
      }
      return;
    }
    if (modEnter) {
      event.preventDefault();
      await state.saveCompose();
    }
    return;
  }

  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "e") {
    event.preventDefault();
    if (canExportFromKey(snap.mode, typing)) await state.exportSelected();
    return;
  }

  if (typing) {
    return;
  }

  if (snap.confirmDelete) {
    if (event.key === "Enter") {
      event.preventDefault();
      await state.removeConfirmed(snap.confirmDelete);
    }
    return;
  }

  switch (event.key) {
    case "/":
      event.preventDefault();
      el.search.focus();
      el.search.select();
      return;
    case "j":
    case "ArrowDown":
      event.preventDefault();
      await state.move(1);
      return;
    case "k":
    case "ArrowUp":
      event.preventDefault();
      await state.move(-1);
      return;
    case "n":
      event.preventDefault();
      state.openCompose();
      return;
    case "e":
      event.preventDefault();
      if (snap.paste) state.openCompose(snap.paste);
      return;
    case "Enter":
      event.preventDefault();
      await state.copySelected();
      return;
    case "Delete":
    case "Backspace":
      if (snap.selectedId) state.requestDelete(snap.selectedId);
      return;
  }
}

function ageSpan(createdAt: number): HTMLSpanElement {
  const span = node("span", "age", ago(createdAt));
  span.dataset.createdAt = String(createdAt);
  return span;
}

function startAgeTick(): void {
  if (ageTimer !== undefined || document.hidden) return;
  ageTimer = window.setInterval(refreshAges, 60_000);
}

function stopAgeTick(): void {
  if (ageTimer === undefined) return;
  window.clearInterval(ageTimer);
  ageTimer = undefined;
}

// Rewrites only the age spans; list, preview, focus and drafts are untouched.
function refreshAges(): void {
  if (document.hidden) return;
  for (const span of document.querySelectorAll<HTMLElement>("[data-created-at]")) {
    const createdAt = Number(span.dataset.createdAt);
    if (!Number.isFinite(createdAt)) continue;
    const next = ago(createdAt);
    if (span.textContent !== next) span.textContent = next;
  }
}

function ago(createdAt: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - createdAt) / 1000));
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
