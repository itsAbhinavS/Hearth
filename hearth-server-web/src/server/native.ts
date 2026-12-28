// Hearth Server's few calls into Rust (src-tauri/src/lib.rs). Outside the app (the
// server screen opened in a browser tab while developing) they quietly do nothing.

import type { UnlistenFn } from "@tauri-apps/api/event";

const inApp = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!inApp) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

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

export const native = {
  inApp,
  updateStatus: () => invoke<UpdateStatus>("update_status"),
  updateCheck: () => invoke<void>("update_check"),
  /**
   * running: keeps this PC awake, and starts the server again after an update restart.
   * busy: someone is connected, so an update waits until they've gone.
   */
  serverState: (running: boolean, busy: boolean) => invoke<void>("server_state", { running, busy }),
  /** True once, right after Hearth restarted itself for an update while the server was on. */
  takeResume: () => invoke<boolean>("take_resume").then((r) => !!r),
  /** True where the page's WebRTC comes from Rust (Linux). */
  nativeRtc: () => invoke<boolean>("native_rtc").then((r) => !!r),
  /** Set by automated tests only (HEARTH_TEST_REPORT). */
  testMode: () => invoke<boolean>("test_mode").then((r) => !!r),
  testReport: (text: string) => invoke<void>("test_report", { text }),
  /** Opens Hearth web in the default browser. */
  openWeb: () => invoke<void>("open_web"),
};

export async function onUpdate(cb: (s: UpdateStatus) => void): Promise<UnlistenFn> {
  if (!inApp) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<UpdateStatus>("update", (e) => cb(e.payload));
}
