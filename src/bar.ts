// The bar along the bottom of the window: the profiles and their names.
//   click        use that profile
//   double click rename it (also F2, or the pencil on the active one)
//   ×            delete the active one, after confirming

import "./style.css";
import { invoke } from "@tauri-apps/api/core";
import { watchProfiles, type Profile, type Snapshot } from "./profiles";

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el as T;
}

const tabsEl = $<HTMLElement>("tabs");
const addBtn = $<HTMLButtonElement>("btn-new-profile");
const noteEl = $<HTMLElement>("bar-note");

const LOCKED_NOTE = "Session running. Press Settings in the panel to change profiles.";
const MAX_NAME = 60;

let snapshot: Snapshot | null = null;
/** The profile being renamed or confirmed for deletion, if any. */
let editing: { id: string; mode: "rename" | "delete" } | null = null;
let errorTimer = 0;
/** One element per profile, reused between renders so a double click survives one. */
const tabs = new Map<string, HTMLElement>();
let shownActive = "";

function button(label: string, className: string, title: string, onClick: () => void): HTMLButtonElement {
  const el = document.createElement("button");
  el.type = "button";
  el.className = className;
  el.textContent = label;
  el.title = title;
  el.setAttribute("aria-label", title);
  el.addEventListener("click", onClick);
  return el;
}

function showNote(): void {
  window.clearTimeout(errorTimer);
  const text = snapshot?.warning ?? (snapshot?.locked ? LOCKED_NOTE : "");
  noteEl.textContent = text;
  noteEl.title = text;
  noteEl.classList.toggle("error", Boolean(snapshot?.warning));
}

function showError(err: unknown): void {
  window.clearTimeout(errorTimer);
  noteEl.textContent = String(err);
  noteEl.title = String(err);
  noteEl.classList.add("error");
  errorTimer = window.setTimeout(showNote, 6000);
}

async function call(command: string, args?: Record<string, unknown>): Promise<void> {
  try {
    await invoke(command, args);
  } catch (err) {
    showError(err);
  }
}

function startEditing(id: string, mode: "rename" | "delete"): void {
  editing = { id, mode };
  render();
}

function stopEditing(focusId?: string): void {
  editing = null;
  render();
  if (focusId) tabs.get(focusId)?.querySelector<HTMLButtonElement>(".tab-name")?.focus();
}

function renameField(tab: HTMLElement, profile: Profile): void {
  const input = document.createElement("input");
  input.type = "text";
  input.className = "tab-input";
  input.maxLength = MAX_NAME;
  input.value = profile.name;
  input.setAttribute("aria-label", "Profile name");
  let done = false;
  const finish = (save: boolean, refocus: boolean) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (save && name && name !== profile.name) void call("rename_profile", { id: profile.id, name });
    stopEditing(refocus ? profile.id : undefined);
  };
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return; // Enter that finishes an input method composition
    if (e.key === "Enter") finish(true, true);
    else if (e.key === "Escape") finish(false, true);
  });
  input.addEventListener("blur", () => finish(true, false));
  tab.replaceChildren(input);
  input.focus();
  input.select();
}

function deleteQuestion(tab: HTMLElement, profile: Profile): void {
  const text = document.createElement("span");
  text.className = "tab-question";
  const keys = profile.apis.length;
  text.textContent = `Delete “${profile.name}”${keys ? ` and its ${keys} saved key${keys > 1 ? "s" : ""}` : ""}?`;
  const yes = button("Delete", "btn danger small", "Delete this profile", () => {
    stopEditing();
    void call("delete_profile", { id: profile.id });
  });
  const no = button("Cancel", "btn ghost small", "Keep this profile", () => stopEditing(profile.id));
  tab.replaceChildren(text, yes, no);
  no.focus();
}

function fillTab(tab: HTMLElement, profile: Profile, s: Snapshot): void {
  const active = profile.id === s.activeId;
  tab.classList.toggle("active", active);

  // Keep the name button itself, for the double click.
  let name = tab.querySelector<HTMLButtonElement>(".tab-name");
  if (!name) {
    name = document.createElement("button");
    name.type = "button";
    name.className = "tab-name";
    name.append(document.createElement("span"), document.createElement("span"));
    name.addEventListener("click", () => {
      if (snapshot && !snapshot.locked && snapshot.activeId !== profile.id) {
        void call("select_profile", { id: profile.id });
      }
    });
    name.addEventListener("dblclick", () => startEditing(profile.id, "rename"));
    name.addEventListener("keydown", (e) => {
      if (e.key === "F2") startEditing(profile.id, "rename");
    });
    tab.replaceChildren(name);
  }
  const [label, count] = name.children;
  label.className = "tab-label";
  label.textContent = profile.name;
  count.className = "tab-count";
  count.textContent = String(profile.apis.length);
  name.title = `${profile.name}: ${profile.apis.length} API${profile.apis.length === 1 ? "" : "s"}. Double-click to rename.`;
  name.setAttribute("aria-pressed", String(active));
  // Not `disabled`: renaming stays possible during a session.
  name.setAttribute("aria-disabled", String(s.locked && !active));

  while (name.nextSibling) name.nextSibling.remove();
  if (active) {
    tab.append(button("✎", "tab-tool", "Rename profile", () => startEditing(profile.id, "rename")));
    if (!s.locked && s.profiles.length > 1) {
      tab.append(button("×", "tab-tool", "Delete profile", () => startEditing(profile.id, "delete")));
    }
  }
}

function render(): void {
  const s = snapshot;
  if (!s) return;
  if (editing && !s.profiles.some((p) => p.id === editing?.id)) editing = null;
  if (editing?.mode === "delete" && s.locked) editing = null;

  for (const [id, tab] of tabs) {
    if (!s.profiles.some((p) => p.id === id)) {
      tab.remove();
      tabs.delete(id);
    }
  }
  s.profiles.forEach((profile, i) => {
    let tab = tabs.get(profile.id);
    if (!tab) {
      tab = document.createElement("div");
      tab.className = "tab";
      tabs.set(profile.id, tab);
    }
    if (tabsEl.children[i] !== tab) tabsEl.insertBefore(tab, tabsEl.children[i] ?? null);
    if (editing?.id === profile.id) {
      // Leave an open editor alone; other changes must not reset what is typed.
      if (tab.dataset.mode !== editing.mode) {
        tab.dataset.mode = editing.mode;
        tab.classList.toggle("active", profile.id === s.activeId);
        (editing.mode === "rename" ? renameField : deleteQuestion)(tab, profile);
        tab.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    } else {
      if (tab.dataset.mode) {
        delete tab.dataset.mode;
        tab.replaceChildren();
      }
      fillTab(tab, profile, s);
    }
  });

  addBtn.disabled = s.locked;
  if (shownActive !== s.activeId) {
    shownActive = s.activeId;
    tabs.get(s.activeId)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

addBtn.addEventListener("click", () => void call("create_profile"));

// A mouse wheel scrolls the profiles sideways.
tabsEl.addEventListener("wheel", (e) => {
  if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
  e.preventDefault();
  tabsEl.scrollLeft += e.deltaY;
}, { passive: false });

watchProfiles((s) => {
  snapshot = s;
  render();
  showNote();
}).catch(showError);
