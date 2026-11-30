// Profiles as the two UI webviews see them (mirrors src-tauri/src/profiles.rs).
// Saved keys never reach this side: only their last four characters do.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface Api { id: string; provider: string; model: string; baseUrl: string; keyHint: string }
export interface Profile { id: string; name: string; apis: Api[] }
export interface Snapshot {
  activeId: string;
  profiles: Profile[];
  /** A session is running: the profile and its APIs cannot be changed. */
  locked: boolean;
  warning: string | null;
}

export function activeProfile(s: Snapshot): Profile | undefined {
  return s.profiles.find((p) => p.id === s.activeId);
}

/** Call `onChange` with the current profiles, and again after every change. */
export async function watchProfiles(onChange: (s: Snapshot) => void): Promise<void> {
  let changed = false;
  await listen<Snapshot>("profiles-changed", (ev) => {
    changed = true;
    onChange(ev.payload);
  });
  const first = await invoke<Snapshot>("get_profiles");
  // A change that arrived in the meantime is newer than this answer.
  if (!changed) onChange(first);
}
