import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddInput, Api, Hit, Paste, Summary } from "./api";
import { canExportFromKey, createAppState, MAX_BODY_BYTES } from "./state";
import storeSource from "../../crates/nib-core/src/store.rs?raw";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function summary(paste: Paste): Summary {
  return {
    id: paste.id,
    name: paste.enc ? (paste.label ?? `secret ${paste.id}`) : paste.body,
    size: new TextEncoder().encode(paste.body).length,
    createdAt: 1,
    enc: paste.enc,
  };
}

class FakeApi implements Api {
  summaries: Summary[] = [];
  pastes = new Map<string, Paste>();
  hits = new Map<string, Hit[]>();
  getManual = false;
  revealManual = false;
  copyManual = false;
  searchManual = false;
  listError: unknown = null;
  searchError: unknown = null;
  addError: unknown = null;
  updateError: unknown = null;
  removeError: unknown = null;
  copyError: unknown = null;
  exportError: unknown = null;

  pendingGets: Array<{ id: string; d: Deferred<Paste> }> = [];
  pendingReveals: Array<{ id: string; d: Deferred<string> }> = [];
  pendingCopies: Array<{ id: string; d: Deferred<void> }> = [];
  pendingSearches: Array<{ query: string; d: Deferred<Hit[]> }> = [];
  copyCalls: Array<{ id: string; pass: string | null }> = [];
  updateCalls: Array<{ id: string; body: string }> = [];
  searchCalls: string[] = [];

  list(): Promise<Summary[]> {
    if (this.listError !== null) return Promise.reject(this.listError);
    return Promise.resolve(this.summaries);
  }

  get(id: string): Promise<Paste> {
    if (this.getManual) {
      const d = deferred<Paste>();
      this.pendingGets.push({ id, d });
      return d.promise;
    }
    const paste = this.pastes.get(id);
    return paste ? Promise.resolve({ ...paste }) : Promise.reject(`no paste ${id}`);
  }

  reveal(id: string, passphrase: string): Promise<string> {
    if (this.revealManual) {
      const d = deferred<string>();
      this.pendingReveals.push({ id, d });
      return d.promise;
    }
    const paste = this.pastes.get(id);
    if (!paste || paste.body !== passphrase) {
      return Promise.reject(`cannot unlock ${id}`);
    }
    return Promise.resolve(paste.body);
  }

  search(query: string): Promise<Hit[]> {
    this.searchCalls.push(query);
    if (this.searchManual) {
      const d = deferred<Hit[]>();
      this.pendingSearches.push({ query, d });
      return d.promise;
    }
    if (this.searchError !== null) return Promise.reject(this.searchError);
    return Promise.resolve([...(this.hits.get(query) ?? [])]);
  }

  // Keep seeded hit lists truthful as the store changes, like the real FTS.
  private syncHit(paste: Paste): void {
    for (const [q, list] of this.hits) {
      const matches = paste.body.toLowerCase().includes(q.toLowerCase());
      const present = list.some((hit) => hit.id === paste.id);
      if (matches && !present) {
        list.unshift({
          id: paste.id,
          name: paste.body,
          snippet: paste.body,
          enc: paste.enc,
        });
      } else if (!matches && present) {
        this.hits.set(
          q,
          list.filter((hit) => hit.id !== paste.id),
        );
      }
    }
  }

  add(input: AddInput): Promise<string> {
    if (this.addError !== null) return Promise.reject(this.addError);
    const paste: Paste = {
      id: "new1",
      body: input.body,
      enc: input.secret !== null,
      label: input.label,
    };
    this.pastes.set(paste.id, paste);
    this.summaries.unshift(summary(paste));
    this.syncHit(paste);
    return Promise.resolve(paste.id);
  }

  update(id: string, body: string): Promise<void> {
    this.updateCalls.push({ id, body });
    if (this.updateError !== null) return Promise.reject(this.updateError);
    const paste = this.pastes.get(id);
    if (paste) {
      paste.body = body;
      this.syncHit(paste);
    }
    return Promise.resolve();
  }

  remove(id: string): Promise<void> {
    if (this.removeError !== null) return Promise.reject(this.removeError);
    this.pastes.delete(id);
    this.summaries = this.summaries.filter((item) => item.id !== id);
    for (const [q, list] of this.hits) {
      this.hits.set(
        q,
        list.filter((hit) => hit.id !== id),
      );
    }
    return Promise.resolve();
  }

  copy(id: string, passphrase: string | null): Promise<void> {
    this.copyCalls.push({ id, pass: passphrase });
    if (this.copyError !== null) return Promise.reject(this.copyError);
    if (this.copyManual) {
      const d = deferred<void>();
      this.pendingCopies.push({ id, d });
      return d.promise;
    }
    return Promise.resolve();
  }

  export(): Promise<string | null> {
    if (this.exportError !== null) return Promise.reject(this.exportError);
    return Promise.resolve(null);
  }
}

const alpha: Paste = { id: "aaaa", body: "alpha", enc: false, label: null };
const beta: Paste = { id: "bbbb", body: "beta", enc: false, label: null };
const sealed: Paste = {
  id: "cccc",
  body: "cipher",
  enc: true,
  label: "deploy key",
};

function fake(): FakeApi {
  const api = new FakeApi();
  for (const paste of [alpha, beta, sealed]) {
    api.pastes.set(paste.id, paste);
    api.summaries.push(summary(paste));
  }
  return api;
}

function hit(paste: Paste): Hit {
  return { id: paste.id, name: paste.body, snippet: paste.body, enc: paste.enc };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("app state", () => {
  it("discards a get reply that arrives after the selection moved", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();
    expect(state.snapshot().selectedId).toBe("aaaa");

    api.getManual = true;
    const first = state.select("aaaa");
    const second = state.select("bbbb");
    expect(api.pendingGets.map((call) => call.id)).toEqual(["aaaa", "bbbb"]);

    api.pendingGets[1].d.resolve({ ...beta });
    api.pendingGets[0].d.resolve({ ...alpha });
    await Promise.all([first, second]);

    const snap = state.snapshot();
    expect(snap.selectedId).toBe("bbbb");
    expect(snap.paste?.id).toBe("bbbb");
    expect(snap.paste?.body).toBe("beta");
  });

  it("discards a reveal reply that arrives after the selection moved", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();
    await state.select("cccc");
    expect(state.snapshot().paste?.id).toBe("cccc");

    api.revealManual = true;
    state.setLockPass("passphrase");
    const unlocking = state.unlock();
    const switching = state.select("bbbb");
    await switching;

    api.pendingReveals[0].d.resolve("secret text");
    await unlocking;

    const snap = state.snapshot();
    expect(snap.selectedId).toBe("bbbb");
    expect(snap.paste?.id).toBe("bbbb");
    expect(snap.revealed).toBeNull();
  });

  it("applies only the latest unlock reply for the same paste", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();
    await state.select("cccc");

    api.revealManual = true;
    state.setLockPass("wrong");
    const first = state.unlock();
    state.setLockPass("right");
    const second = state.unlock();
    expect(api.pendingReveals.map((call) => call.id)).toEqual(["cccc", "cccc"]);

    api.pendingReveals[1].d.resolve("secret text");
    api.pendingReveals[0].d.reject("cannot unlock cccc");
    await Promise.all([first, second]);

    const snap = state.snapshot();
    expect(snap.revealed).toBe("secret text");
  });

  it("discards a copy reply that arrives after the selection moved", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();

    api.copyManual = true;
    const copying = state.copySelected();
    await state.select("bbbb");
    expect(api.copyCalls[0]?.id).toBe("aaaa");

    api.pendingCopies[0].d.resolve();
    await copying;

    const snap = state.snapshot();
    expect(snap.selectedId).toBe("bbbb");
    expect(snap.paste?.id).toBe("bbbb");
    expect(snap.flash).toBeNull();
  });

  it("never copies while the next paste is still loading", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();

    api.getManual = true;
    const switching = state.select("bbbb");
    await state.copySelected();
    expect(api.copyCalls).toHaveLength(0);

    api.pendingGets[0].d.resolve({ ...beta });
    await switching;
    expect(state.snapshot().paste?.id).toBe("bbbb");
  });

  it("ignores an older search reply after the query changed", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();

    api.searchManual = true;
    const first = state.setQuery("alpha");
    const second = state.setQuery("beta");
    expect(api.pendingSearches.map((call) => call.query)).toEqual([
      "alpha",
      "beta",
    ]);

    api.pendingSearches[1].d.resolve([
      { id: "bbbb", name: "beta", snippet: "beta", enc: false },
    ]);
    api.pendingSearches[0].d.resolve([
      { id: "aaaa", name: "alpha", snippet: "alpha", enc: false },
    ]);
    await Promise.all([first, second]);

    const snap = state.snapshot();
    expect(snap.query).toBe("beta");
    expect(snap.hits.map((hit) => hit.id)).toEqual(["bbbb"]);
    expect(snap.selectedId).toBe("bbbb");
  });

  it("shows a boot failure in the flash state", async () => {
    const api = fake();
    api.listError = "store is locked";

    const state = createAppState(api);
    let renders = 0;
    state.subscribe(() => {
      renders += 1;
    });
    await state.boot();

    expect(renders).toBeGreaterThan(0);
    expect(state.snapshot().flash).toEqual({
      text: "store is locked",
      error: true,
    });
  });

  it("keeps the previous hits when a search fails", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();
    api.hits.set("alpha", [
      { id: "aaaa", name: "alpha", snippet: "alpha", enc: false },
    ]);
    await state.setQuery("alpha");
    expect(state.snapshot().hits.map((hit) => hit.id)).toEqual(["aaaa"]);

    api.searchManual = true;
    const failing = state.setQuery("beta");
    api.pendingSearches[0].d.reject("search failed");
    await failing;

    const snap = state.snapshot();
    expect(snap.query).toBe("beta");
    expect(snap.hits.map((hit) => hit.id)).toEqual(["aaaa"]);
    expect(snap.flash).toEqual({ text: "search failed", error: true });
  });

  it("reports a failed get in the footer and clears the preview", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();

    api.getManual = true;
    const loading = state.select("bbbb");
    api.pendingGets[0].d.reject("no paste bbbb");
    await loading;

    const snap = state.snapshot();
    expect(snap.selectedId).toBe("bbbb");
    expect(snap.paste).toBeNull();
    expect(snap.flash).toEqual({ text: "no paste bbbb", error: true });
  });

  it("reports a wrong passphrase in the footer without moving focus", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();
    await state.select("cccc");

    api.revealManual = true;
    state.setLockPass("wrong");
    const unlocking = state.unlock();
    api.pendingReveals[0].d.reject("cannot unlock cccc");
    await unlocking;

    let snap = state.snapshot();
    expect(snap.revealed).toBeNull();
    expect(snap.focusTarget).toBeNull();
    expect(snap.flash).toEqual({
      text: "cannot unlock cccc",
      error: true,
    });

    vi.advanceTimersByTime(2400);
    snap = state.snapshot();
    expect(snap.flash).toBeNull();
  });

  it("reports save, copy, export and delete failures in the footer", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();

    api.addError = "disk full";
    state.openCompose();
    state.setDraftBody("a new paste");
    await state.saveCompose();
    expect(state.snapshot().flash).toEqual({ text: "disk full", error: true });
    expect(state.snapshot().mode).toBe("compose");

    api.copyError = "clipboard unavailable";
    await state.copySelected();
    expect(state.snapshot().flash).toEqual({
      text: "clipboard unavailable",
      error: true,
    });

    api.exportError = "save dialog failed";
    await state.exportSelected();
    expect(state.snapshot().flash).toEqual({
      text: "save dialog failed",
      error: true,
    });

    api.removeError = "delete failed";
    state.requestDelete("aaaa");
    await state.removeConfirmed("aaaa");
    expect(state.snapshot().flash).toEqual({
      text: "delete failed",
      error: true,
    });
    expect(state.snapshot().confirmDelete).toBe("aaaa");
  });

  it("refuses to seal an edit and stores nothing", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();

    state.openCompose(alpha);
    state.setDraftBody("changed body");
    state.setDraftSeal(true);
    state.setDraftPass("passphrase");
    state.setDraftConfirm("passphrase");
    await state.saveCompose();

    const snap = state.snapshot();
    expect(snap.flash).toEqual({
      text: "cannot seal an edit",
      error: true,
    });
    expect(snap.mode).toBe("compose");
    expect(api.updateCalls).toHaveLength(0);
    expect(api.pastes.get("aaaa")?.body).toBe("alpha");
  });

  it("refuses a paste over the byte limit locally, on both add and update", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();

    // 32,769 two-byte chars: over the limit in bytes, well under it in chars.
    state.openCompose();
    state.setDraftBody("é".repeat(32769));
    await state.saveCompose();
    expect(state.snapshot().flash).toEqual({
      text: "paste is 65538 bytes, the limit is 65536",
      error: true,
    });
    expect(state.snapshot().mode).toBe("compose");
    expect(api.pastes.get("new1")).toBeUndefined();

    state.openCompose(alpha);
    state.setDraftBody("x".repeat(MAX_BODY_BYTES + 1));
    await state.saveCompose();
    expect(api.updateCalls).toHaveLength(0);
    expect(api.pastes.get("aaaa")?.body).toBe("alpha");
  });

  it("saves a paste of exactly the byte limit", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();

    state.openCompose();
    state.setDraftBody("é".repeat(32768)); // 65,536 bytes exactly
    await state.saveCompose();

    const snap = state.snapshot();
    expect(snap.mode).toBe("browse");
    expect(snap.paste?.body).toBe("é".repeat(32768));
    expect(snap.flash).toEqual({ text: "saved new1", error: false });
  });

  it("keeps the ui byte limit in step with nib-core", () => {
    const match = storeSource.match(/MAX_BODY: usize = (\d+) \* (\d+)/);
    expect(match).not.toBeNull();
    expect(MAX_BODY_BYTES).toBe(Number(match![1]) * Number(match![2]));
  });

  it("does not claim a save succeeded when the refresh fails", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();

    api.listError = "cannot list";
    state.openCompose();
    state.setDraftBody("a new paste");
    await state.saveCompose();

    expect(state.snapshot().flash).toEqual({
      text: "cannot list",
      error: true,
    });
  });

  it("deletes the selected hit during a search and selects the next live hit", async () => {
    const api = fake();
    api.hits.set("match", [alpha, beta, sealed].map(hit));
    const state = createAppState(api);
    await state.boot();
    await state.setQuery("match");
    await state.select("bbbb");
    expect(api.searchCalls).toEqual(["match"]);

    state.requestDelete("bbbb");
    await state.removeConfirmed("bbbb");

    const snap = state.snapshot();
    expect(api.searchCalls).toEqual(["match", "match"]);
    expect(snap.hits.map((h) => h.id)).toEqual(["aaaa", "cccc"]);
    expect(snap.hits).toHaveLength(2);
    expect(snap.selectedId).toBe("cccc");
    expect(snap.paste?.id).toBe("cccc");
    expect(snap.flash).toEqual({ text: "deleted bbbb", error: false });
  });

  it("deleting the last hit selects the previous hit, deleting the only hit selects none", async () => {
    const api = fake();
    api.hits.set("match", [alpha, beta].map(hit));
    const state = createAppState(api);
    await state.boot();
    await state.setQuery("match");
    await state.select("bbbb");

    state.requestDelete("bbbb");
    await state.removeConfirmed("bbbb");

    let snap = state.snapshot();
    expect(snap.hits.map((h) => h.id)).toEqual(["aaaa"]);
    expect(snap.hits).toHaveLength(1);
    expect(snap.selectedId).toBe("aaaa");
    expect(snap.paste?.id).toBe("aaaa");
    expect(snap.flash).toEqual({ text: "deleted bbbb", error: false });

    state.requestDelete("aaaa");
    await state.removeConfirmed("aaaa");

    snap = state.snapshot();
    expect(snap.hits).toEqual([]);
    expect(snap.selectedId).toBeNull();
    expect(snap.paste).toBeNull();
    expect(snap.flash).toEqual({ text: "deleted aaaa", error: false });
    expect(api.searchCalls.filter((q) => q === "match")).toHaveLength(3);
  });

  it("selects and previews a saved paste that matches the active search", async () => {
    const api = fake();
    api.hits.set("alpha", [hit(alpha)]);
    const state = createAppState(api);
    await state.boot();
    await state.setQuery("alpha");

    state.openCompose();
    state.setDraftBody("alpha, freshly saved");
    await state.saveCompose();

    const snap = state.snapshot();
    expect(api.searchCalls.filter((q) => q === "alpha")).toHaveLength(2);
    expect(snap.hits.map((h) => h.id)).toContain("new1");
    expect(snap.hits).toHaveLength(2);
    expect(snap.selectedId).toBe("new1");
    expect(snap.paste?.id).toBe("new1");
    expect(snap.paste?.body).toBe("alpha, freshly saved");
    expect(snap.flash).toEqual({ text: "saved new1", error: false });
  });

  it("keeps a valid hit selected when a saved paste does not match the active search", async () => {
    const api = fake();
    api.hits.set("alpha", [hit(alpha)]);
    const state = createAppState(api);
    await state.boot();
    await state.setQuery("alpha");

    state.openCompose();
    state.setDraftBody("nothing searchable here");
    await state.saveCompose();

    const snap = state.snapshot();
    expect(api.searchCalls.filter((q) => q === "alpha")).toHaveLength(2);
    expect(snap.hits.map((h) => h.id)).toEqual(["aaaa"]);
    expect(snap.hits).toHaveLength(1);
    expect(snap.selectedId).toBe("aaaa");
    expect(snap.paste?.id).toBe("aaaa");
    expect(snap.flash).toEqual({ text: "saved new1", error: false });
  });

  it("keeps the previous hits and reports the error when the search rerun fails", async () => {
    const api = fake();
    api.hits.set("match", [alpha, beta].map(hit));
    const state = createAppState(api);
    await state.boot();
    await state.setQuery("match");
    await state.select("bbbb");

    api.searchError = "search failed";
    state.requestDelete("bbbb");
    await state.removeConfirmed("bbbb");

    const snap = state.snapshot();
    expect(snap.hits.map((h) => h.id)).toEqual(["aaaa", "bbbb"]);
    expect(snap.selectedId).toBe("bbbb");
    expect(snap.flash).toEqual({ text: "search failed", error: true });
  });

  it("asks before discarding a non-empty draft and keeps the selection", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();
    await state.select("bbbb");

    state.openCompose();
    state.setDraftBody("half written");
    state.closeCompose();

    let snap = state.snapshot();
    expect(snap.mode).toBe("compose");
    expect(snap.confirmDiscard).toBe(true);
    expect(snap.confirmDelete).toBeNull();
    expect(snap.compose?.body).toBe("half written");
    expect(snap.selectedId).toBe("bbbb");

    state.discardCompose();
    snap = state.snapshot();
    expect(snap.mode).toBe("browse");
    expect(snap.compose).toBeNull();
    expect(snap.confirmDiscard).toBe(false);
    expect(snap.selectedId).toBe("bbbb");
  });

  it("cancels a discard prompt with the draft exactly as it was", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();

    state.openCompose(alpha);
    state.setDraftBody("changed body");
    state.closeCompose();
    expect(state.snapshot().confirmDiscard).toBe(true);

    state.cancelDiscard();
    const snap = state.snapshot();
    expect(snap.mode).toBe("compose");
    expect(snap.confirmDiscard).toBe(false);
    expect(snap.compose).toEqual({
      id: "aaaa",
      body: "changed body",
      ttl: 0,
      seal: false,
      label: "",
      pass: "",
      confirm: "",
    });
    expect(snap.focusTarget).toBe("editor");
  });

  it("closes an empty or whitespace-only composer immediately", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();

    state.openCompose();
    state.closeCompose();
    let snap = state.snapshot();
    expect(snap.mode).toBe("browse");
    expect(snap.compose).toBeNull();
    expect(snap.confirmDiscard).toBe(false);

    state.openCompose();
    state.setDraftBody("  \n\t ");
    state.closeCompose();
    snap = state.snapshot();
    expect(snap.mode).toBe("browse");
    expect(snap.compose).toBeNull();
    expect(snap.confirmDiscard).toBe(false);
  });

  it("does not replace or discard the draft from browse actions while composing", async () => {
    const api = fake();
    const state = createAppState(api);
    await state.boot();
    await state.select("bbbb");

    state.openCompose();
    state.setDraftBody("keep me");

    await state.select("aaaa");
    await state.move(1);
    state.openCompose();
    state.openCompose(alpha);

    const snap = state.snapshot();
    expect(snap.mode).toBe("compose");
    expect(snap.compose?.body).toBe("keep me");
    expect(snap.compose?.id).toBeNull();
    expect(snap.selectedId).toBe("bbbb");
    expect(snap.confirmDiscard).toBe(false);
  });

  it("allows Ctrl+E only from browse with no field focused", () => {
    expect(canExportFromKey("browse", false)).toBe(true);
    expect(canExportFromKey("browse", true)).toBe(false);
    expect(canExportFromKey("compose", false)).toBe(false);
    expect(canExportFromKey("compose", true)).toBe(false);
  });
});
