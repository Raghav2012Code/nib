import type { Api, Hit, Paste, Summary } from "./api";

// Mirrors nib-core's MAX_BODY (crates/nib-core/src/store.rs); a test pins the two together.
export const MAX_BODY_BYTES = 64 * 1024;

export type Compose = {
  id: string | null;
  body: string;
  ttl: number;
  seal: boolean;
  label: string;
  pass: string;
  confirm: string;
};

export type Mode = "browse" | "compose";
type FocusTarget = "editor" | "lock" | null;

export type Snapshot = {
  items: Summary[];
  hits: Hit[];
  query: string;
  selectedId: string | null;
  paste: Paste | null;
  revealed: string | null;
  lockPass: string;
  mode: Mode;
  compose: Compose | null;
  confirmDelete: string | null;
  confirmDiscard: boolean;
  flash: { text: string; error: boolean } | null;
  focusTarget: FocusTarget;
};

export function createAppState(api: Api) {
  let items: Summary[] = [];
  let hits: Hit[] = [];
  let query = "";
  let selectedId: string | null = null;
  let paste: Paste | null = null;
  let revealed: string | null = null;
  let unlockPass: string | null = null;
  let lockPass = "";
  let mode: Mode = "browse";
  let compose: Compose | null = null;
  let confirmDelete: string | null = null;
  let confirmDiscard = false;
  let flashText: { text: string; error: boolean } | null = null;
  let focusTarget: FocusTarget = null;

  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshSeq = 0;
  let searchSeq = 0;
  let viewSeq = 0;
  let revealSeq = 0;
  let copySeq = 0;
  let exportSeq = 0;
  const listeners = new Set<() => void>();

  function snapshot(): Snapshot {
    return {
      items: items.slice(),
      hits: hits.slice(),
      query,
      selectedId,
      paste,
      revealed,
      lockPass,
      mode,
      compose: compose ? { ...compose } : null,
      confirmDelete,
      confirmDiscard,
      flash: flashText ? { ...flashText } : null,
      focusTarget,
    };
  }

  function notify(): void {
    for (const listener of [...listeners]) listener();
  }

  function visibleIds(): string[] {
    return query ? hits.map((hit) => hit.id) : items.map((item) => item.id);
  }

  function flash(text: string, error = false): void {
    flashText = { text, error };
    notify();
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashText = null;
      notify();
    }, 2400);
  }

  function fail(error: unknown): void {
    flash(String(error), true);
  }

  async function loadPaste(): Promise<boolean> {
    const view = ++viewSeq;
    const id = selectedId;
    paste = null;
    revealed = null;
    unlockPass = null;
    lockPass = "";
    if (!id) {
      notify();
      return true;
    }
    try {
      const next = await api.get(id);
      if (view !== viewSeq || selectedId !== id) return false;
      paste = next;
      notify();
      return true;
    } catch (error) {
      if (view !== viewSeq || selectedId !== id) return false;
      fail(error);
      return false;
    }
  }

  async function refresh(keep?: string): Promise<boolean> {
    const seq = ++refreshSeq;
    const oldIndex = visibleIds().indexOf(selectedId ?? "");
    const q = query;
    const qSeq = searchSeq;
    const stale = () =>
      seq !== refreshSeq || qSeq !== searchSeq || q !== query;
    try {
      const all = await api.list();
      if (stale()) return false;
      // Rerun the active search before choosing a selection, so hits never
      // show a deleted paste or miss a just-saved matching one. On failure
      // nothing below runs, so previous hits/selection stay as they were.
      const found = q ? await api.search(q, 20) : null;
      if (stale()) return false;
      items = all;
      hits = found ?? [];
      const ids = visibleIds();
      if (keep && ids.includes(keep)) {
        selectedId = keep;
      } else if (!selectedId || !ids.includes(selectedId)) {
        selectedId = ids.length
          ? ids[Math.min(Math.max(oldIndex, 0), ids.length - 1)]
          : null;
      }
      return await loadPaste();
    } catch (error) {
      if (stale()) return false;
      fail(error);
      return false;
    }
  }

  async function boot(): Promise<void> {
    await refresh();
  }

  async function select(id: string): Promise<void> {
    if (mode === "compose") return;
    if (!visibleIds().some((visible) => visible === id)) return;
    selectedId = id;
    mode = "browse";
    compose = null;
    confirmDelete = null;
    confirmDiscard = false;
    await loadPaste();
  }

  async function move(delta: number): Promise<void> {
    const ids = visibleIds();
    if (!ids.length) return;
    const index = ids.indexOf(selectedId ?? "");
    const next = Math.min(ids.length - 1, Math.max(0, index + delta));
    await select(ids[next]);
  }

  async function setQuery(value: string): Promise<void> {
    const q = value.trim();
    query = q;
    const seq = ++searchSeq;
    if (!q) {
      hits = [];
      const ids = visibleIds();
      if (!ids.some((id) => id === selectedId)) {
        selectedId = ids[0] ?? null;
      }
      await loadPaste();
      return;
    }
    try {
      const found = await api.search(q, 20);
      if (seq !== searchSeq) return;
      hits = found;
      if (!hits.some((hit) => hit.id === selectedId)) {
        selectedId = hits[0]?.id ?? null;
      }
      await loadPaste();
    } catch (error) {
      if (seq !== searchSeq) return;
      fail(error);
    }
  }

  function openCompose(pasteToEdit?: Paste): void {
    if (mode === "compose") return;
    if (pasteToEdit?.enc) {
      flash(`${pasteToEdit.id} is sealed, edit needs its passphrase`, true);
      return;
    }
    mode = "compose";
    confirmDelete = null;
    confirmDiscard = false;
    compose = {
      id: pasteToEdit?.id ?? null,
      body: pasteToEdit?.body ?? "",
      ttl: 0,
      seal: false,
      label: "",
      pass: "",
      confirm: "",
    };
    focusTarget = "editor";
    notify();
  }

  function closeCompose(): void {
    if (!compose) return;
    if (compose.body.trim()) {
      confirmDiscard = true;
      notify();
      return;
    }
    confirmDiscard = false;
    mode = "browse";
    compose = null;
    notify();
  }

  function discardCompose(): void {
    confirmDiscard = false;
    mode = "browse";
    compose = null;
    notify();
  }

  function cancelDiscard(): void {
    confirmDiscard = false;
    focusTarget = "editor";
    notify();
  }

  function setDraftBody(body: string): void {
    if (compose) compose.body = body;
  }

  function setDraftTtl(ttl: number): void {
    if (compose) compose.ttl = ttl;
  }

  function setDraftSeal(seal: boolean): void {
    if (!compose) return;
    compose.seal = seal;
    focusTarget = "editor";
    notify();
  }

  function setDraftLabel(label: string): void {
    if (compose) compose.label = label;
  }

  function setDraftPass(pass: string): void {
    if (compose) compose.pass = pass;
  }

  function setDraftConfirm(confirm: string): void {
    if (compose) compose.confirm = confirm;
  }

  function setLockPass(pass: string): void {
    lockPass = pass;
  }

  async function saveCompose(): Promise<void> {
    if (!compose) return;
    const draft = compose;
    if (draft.id && draft.seal) {
      flash("cannot seal an edit", true);
      return;
    }
    if (!draft.body.trim()) {
      flash("nothing to store", true);
      return;
    }
    const bytes = new TextEncoder().encode(draft.body).length;
    if (bytes > MAX_BODY_BYTES) {
      flash(`paste is ${bytes} bytes, the limit is ${MAX_BODY_BYTES}`, true);
      return;
    }
    if (draft.seal) {
      if (!draft.pass) {
        flash("passphrase required", true);
        return;
      }
      if (draft.pass !== draft.confirm) {
        flash("passphrases differ", true);
        return;
      }
    }
    try {
      if (draft.id) {
        await api.update(draft.id, draft.body);
        if (compose !== draft) return;
        mode = "browse";
        compose = null;
        confirmDiscard = false;
        if (await refresh(draft.id)) flash(`updated ${draft.id}`);
      } else {
        const id = await api.add({
          body: draft.body,
          label: draft.seal ? draft.label.trim() || null : null,
          secret: draft.seal ? draft.pass : null,
          ttlSeconds: draft.ttl > 0 ? draft.ttl : null,
        });
        if (compose !== draft) return;
        mode = "browse";
        compose = null;
        confirmDiscard = false;
        if (await refresh(id)) flash(`saved ${id}`);
      }
    } catch (error) {
      if (compose !== draft) return;
      fail(error);
    }
  }

  async function copySelected(): Promise<void> {
    const source = paste;
    if (!source || source.id !== selectedId) return;
    if (source.enc && revealed === null) {
      focusTarget = "lock";
      notify();
      return;
    }
    const view = viewSeq;
    const id = source.id;
    const pass = unlockPass;
    const seq = ++copySeq;
    try {
      await api.copy(id, pass);
      if (seq !== copySeq || view !== viewSeq || selectedId !== id) return;
      flash(`copied ${id}`);
    } catch (error) {
      if (seq !== copySeq || view !== viewSeq || selectedId !== id) return;
      fail(error);
    }
  }

  async function exportSelected(): Promise<void> {
    const source = paste;
    if (!source || source.id !== selectedId) return;
    if (source.enc && revealed === null) {
      flash("unlock first", true);
      return;
    }
    const view = viewSeq;
    const id = source.id;
    const pass = unlockPass;
    const seq = ++exportSeq;
    try {
      const path = await api.export(id, pass);
      if (seq !== exportSeq || view !== viewSeq || selectedId !== id) return;
      if (path) {
        flash(`exported ${path}`);
      }
    } catch (error) {
      if (seq !== exportSeq || view !== viewSeq || selectedId !== id) return;
      fail(error);
    }
  }

  async function unlock(): Promise<void> {
    const source = paste;
    if (!source || source.id !== selectedId) return;
    const view = viewSeq;
    const id = source.id;
    const pass = lockPass;
    const seq = ++revealSeq;
    try {
      const text = await api.reveal(id, pass);
      if (
        seq !== revealSeq ||
        view !== viewSeq ||
        selectedId !== id ||
        paste?.id !== id
      ) {
        return;
      }
      revealed = text;
      unlockPass = pass;
      flash(`unlocked ${id}`);
    } catch (error) {
      if (
        seq !== revealSeq ||
        view !== viewSeq ||
        selectedId !== id ||
        paste?.id !== id
      ) {
        return;
      }
      fail(error);
    }
  }

  function requestDelete(id: string): void {
    confirmDelete = id;
    notify();
  }

  function cancelDelete(): void {
    confirmDelete = null;
    notify();
  }

  async function removeConfirmed(id: string): Promise<void> {
    try {
      await api.remove(id);
      confirmDelete = null;
      if (await refresh()) flash(`deleted ${id}`);
    } catch (error) {
      fail(error);
    }
  }

  function consumeFocusTarget(): void {
    focusTarget = null;
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return {
    snapshot,
    subscribe,
    boot,
    select,
    move,
    setQuery,
    openCompose,
    closeCompose,
    discardCompose,
    cancelDiscard,
    setDraftBody,
    setDraftTtl,
    setDraftSeal,
    setDraftLabel,
    setDraftPass,
    setDraftConfirm,
    setLockPass,
    saveCompose,
    copySelected,
    exportSelected,
    unlock,
    requestDelete,
    cancelDelete,
    removeConfirmed,
    consumeFocusTarget,
  };
}

export function canExportFromKey(mode: Mode, typing: boolean): boolean {
  return mode === "browse" && !typing;
}

export type AppState = ReturnType<typeof createAppState>;
