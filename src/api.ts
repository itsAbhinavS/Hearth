import { invoke } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";

export type MovieInfo = {
  id: string;
  title: string;
  size: number;
  duration: number;
  status: "ready" | "partial" | "missing";
  progress: number;
  hasThumb: boolean;
};

export const api = {
  getProfile: () => invoke<string | null>("get_profile"),
  setProfile: (name: string) => invoke<void>("set_profile", { name }),
  streamBase: () => invoke<string>("stream_base"),
  library: () => invoke<MovieInfo[]>("library_list"),
  importMovie: (path: string) => invoke<MovieInfo>("library_import", { path }),
};

export function on<T>(event: string, cb: (payload: T) => void): Promise<UnlistenFn> {
  return listen<T>(event, (e) => cb(e.payload));
}

export function errText(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
}
