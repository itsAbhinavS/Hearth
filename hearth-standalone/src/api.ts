import { invoke } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";

/** A video: one of yours (played straight from its file), or someone else's in the room
 * (streamed from their file, nothing downloaded). */
export type MovieInfo = {
  id: string;
  title: string;
  size: number;
  duration: number;
  /** "missing": your file was moved, deleted or changed since you added it. */
  status: "ready" | "missing";
  hasThumb: boolean;
  mine: boolean;
  /** Whose it is, for someone else's video. */
  ownerName: string;
  /** Where your file is. */
  path: string;
};

/** A remembered person, as last checked. */
export type PartnerStatus = { id: string; name: string; avatar: string; online: boolean; hosting: boolean; busy: boolean };

/** Your name and avatar ("style:seed", or "" for the first letter; see avatar.ts). */
export type Profile = { name: string | null; avatar: string | null };

/** Someone in the room. */
export type Member = { id: string; name: string; avatar: string; host: boolean; online: boolean; reconnecting: boolean; slot: number };
export type Members = { members: Member[]; you: string; max: number };

export type BufferStatus = { ahead: number };

/** The automatic updater (src-tauri/src/update.rs). */
export type UpdateStatus = {
  phase: "checking" | "current" | "offline" | "available" | "downloading" | "paused" | "verifying" | "ready" | "installing" | "failed";
  current: string;
  version: string | null;
  notes: string;
  downloaded: number;
  total: number;
  speed: number;
  error: string | null;
};

export const api = {
  getProfile: () => invoke<Profile>("get_profile"),
  setProfile: (name: string, avatar: string) => invoke<void>("set_profile", { name, avatar }),
  streamBase: () => invoke<string>("stream_base"),
  library: () => invoke<MovieInfo[]>("library_list"),
  /** Adds a video where it is (nothing is copied), under `title` (empty: the file's name). */
  importMovie: (path: string, title: string, duration: number, poster: string) =>
    invoke<MovieInfo>("library_import", { path, title, duration, poster }),
  /** The add-a-video pop-up's first look: the file's name, size and a local address to play it from. */
  previewMovie: (path: string) => invoke<{ title: string; size: number; url: string }>("library_preview", { path }),
  /** Forgets one of your videos. The file stays where it is. */
  deleteMovie: (id: string) => invoke<void>("library_delete", { id }),
  /** Opens a room and returns its invite. */
  hostStart: () => invoke<string>("host_start"),
  hostAnswer: (id: number, accept: boolean, remember: boolean) => invoke<void>("host_answer", { id, accept, remember }),
  join: (invite: string) => invoke<{ hostName: string }>("join_session", { invite }),
  joinPartner: (id: string) => invoke<{ hostName: string }>("join_partner", { id }),
  partnersList: () => invoke<{ id: string; name: string; added: number }[]>("partners_list"),
  partnersStatus: () => invoke<PartnerStatus[]>("partners_status"),
  partnerForget: (id: string) => invoke<void>("partner_forget", { id }),
  leave: () => invoke<void>("leave_session"),
  roomMembers: () => invoke<Members>("room_members"),
  /** Everyone's videos in the room. */
  roomVideos: () => invoke<MovieInfo[]>("room_videos"),
  bufferStatus: (id: string, position: number) => invoke<BufferStatus>("buffer_status", { id, position }),
  sendSync: (data: unknown) => invoke<void>("send_sync", { data }),
  voiceSend: (frame: number[]) => invoke<void>("voice_send", { frame }),
  updateStatus: () => invoke<UpdateStatus>("update_status"),
  updateCheck: () => invoke<void>("update_check"),
};

export function on<T>(event: string, cb: (payload: T) => void): Promise<UnlistenFn> {
  return listen<T>(event, (e) => cb(e.payload));
}

/** Errors that only mean "the user cancelled or started something else". */
export function isCancelled(e: unknown): boolean {
  return errText(e) === "Cancelled.";
}

export function errText(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
}
