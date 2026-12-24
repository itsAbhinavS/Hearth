/**
 * The web build's stand-in for every Tauri module the UI imports (see vite.config.ts:
 * "@tauri-apps/api/core", "/event", "/window", "/webview" and "@tauri-apps/plugin-dialog"
 * all resolve here). The UI code stays the same as on the desktop.
 *
 * There is no Rust core in the browser, so `invoke` answers the few commands the web
 * version needs itself: the profile (kept in localStorage), an empty library, nobody
 * remembered, no update. Anything else (hosting, joining, adding videos…) is refused
 * with a plain message, and the web UI never offers those buttons anyway.
 */

export type UnlistenFn = () => void;
type Event<T> = { event: string; id: number; payload: T };

const PROFILE_KEY = "hearth-web-profile";

export const NOT_ON_WEB = "This isn't available in the web version yet. Get the Hearth app for Windows to use it.";

type Profile = { name: string | null; avatar: string | null };

function readProfile(): Profile {
  try {
    const p = JSON.parse(localStorage.getItem(PROFILE_KEY) ?? "null");
    if (p && typeof p === "object") {
      return { name: typeof p.name === "string" ? p.name : null, avatar: typeof p.avatar === "string" ? p.avatar : null };
    }
  } catch {
    // Unreadable or blocked storage: start fresh.
  }
  return { name: null, avatar: null };
}

/** Same limits as the desktop core (profile.rs): trimmed, one line, at most 32 characters. */
function cleanName(name: unknown): string {
  return String(name ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32);
}

const handlers: Record<string, (args: Record<string, unknown>) => unknown> = {
  get_profile: () => readProfile(),
  set_profile: ({ name, avatar }) => {
    const clean = cleanName(name);
    if (!clean) throw "Please enter a name.";
    try {
      localStorage.setItem(PROFILE_KEY, JSON.stringify({ name: clean, avatar: typeof avatar === "string" ? avatar : "" }));
    } catch {
      throw "Your browser blocked saving the name. Allow site data for this page and try again.";
    }
  },
  stream_base: () => "",
  library_list: () => [],
  remote_library: () => [],
  partners_list: () => [],
  partners_status: () => [],
  partner_forget: () => undefined,
  leave_session: () => undefined,
  ffmpeg_status: () => false,
  update_status: () => ({
    phase: "current",
    current: "web",
    version: null,
    notes: "",
    downloaded: 0,
    total: 0,
    speed: 0,
    error: null,
  }),
  update_check: () => undefined,
};

export async function invoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const handler = handlers[cmd];
  if (!handler) throw NOT_ON_WEB;
  return handler(args) as T;
}

/** Nothing in the browser emits Hearth's core events. */
export async function listen<T>(_event: string, _cb: (e: Event<T>) => void): Promise<UnlistenFn> {
  return () => {};
}

const noop = async () => {};
const unlisten = async (): Promise<UnlistenFn> => () => {};

/** No window to drive: the page is the window. */
export function getCurrentWindow() {
  return {
    minimize: noop,
    toggleMaximize: noop,
    close: noop,
    isMaximized: async () => false,
    onResized: unlisten,
    onFocusChanged: unlisten,
  };
}

/** Files can't be dropped into the web version yet. */
export function getCurrentWebview() {
  return { onDragDropEvent: unlisten };
}

/** No file dialog on the web. */
export async function open(): Promise<null> {
  return null;
}
