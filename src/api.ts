// What Hearth web's screens use: your profile, your own videos, the connection to
// Hearth Server, and the sync / voice messages that travel over it.

import { HearthClient } from "./client/client";
import { LocalLibrary } from "./client/local";
import type { Person } from "./shared/protocol";

/** Your own videos (kept by this browser; the files stay on your computer). */
export const local = new LocalLibrary();
/** The connection to Hearth Server. */
export const client = new HearthClient(local);

/** A video card: one of yours, or one in the shared library. */
export type MovieInfo = {
  id: string;
  title: string;
  size: number;
  duration: number;
  /** ready: can play. locked: this browser needs "Allow" for the file. missing: the file, or its owner, isn't here. */
  status: "ready" | "locked" | "missing";
  hasThumb: boolean;
  /** JPEG data URL. */
  thumb?: string;
  /** Who has it (in the shared library). */
  owner?: string;
  ownerName?: string;
  /** It's on this computer. */
  mine?: boolean;
};

/** Someone connected to the server. */
export type Member = Person & { host: boolean };

/** Your name and avatar ("style:seed", or "" for the first letter; see avatar.ts). */
export type Profile = { name: string | null; avatar: string | null };

const PROFILE_KEY = "hearth-web-profile";

function readProfile(): Profile {
  try {
    const p = JSON.parse(localStorage.getItem(PROFILE_KEY) ?? "null");
    if (p && typeof p === "object") return { name: typeof p.name === "string" ? p.name : null, avatar: typeof p.avatar === "string" ? p.avatar : null };
  } catch {
    // Unreadable or blocked storage: start fresh.
  }
  return { name: null, avatar: null };
}

export const api = {
  getProfile: async (): Promise<Profile> => {
    const p = readProfile();
    client.setProfile(p.name ?? "", p.avatar ?? "");
    return p;
  },
  setProfile: async (name: string, avatar: string) => {
    const clean = name.replace(/\s+/g, " ").trim().slice(0, 32);
    if (!clean) throw "Please enter a name.";
    try {
      localStorage.setItem(PROFILE_KEY, JSON.stringify({ name: clean, avatar }));
    } catch {
      throw "Your browser blocked saving the name. Allow site data for this page and try again.";
    }
    client.setProfile(clean, avatar);
  },
  sendSync: async (m: unknown) => client.sendSync(m),
  voiceSend: async (frame: Uint8Array) => client.sendVoice(frame),
};

type Unlisten = () => void;

/** Sync and voice messages from the server. */
export function on<T>(event: "sync" | "voice", cb: (payload: T) => void): Promise<Unlisten> {
  return Promise.resolve(client.on(event, cb as never));
}

export function isCancelled(e: unknown): boolean {
  return errText(e) === "Cancelled.";
}

export function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}
