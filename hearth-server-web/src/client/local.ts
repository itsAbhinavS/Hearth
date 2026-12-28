// Your own videos in Hearth web. Nothing is uploaded: the browser keeps a note of each
// video (name, size, length, thumbnail) in IndexedDB and reads the file itself only
// when someone is watching.
//
// A web page can't keep a file path. Chrome and Edge can keep a handle to the file
// instead (File System Access API): after a reload the video is still listed and one
// click ("Allow") opens it again. Other browsers forget the file on reload; the video
// stays listed and asks for the file once more.

import { cleanText, randomId, VideoMeta } from "../shared/protocol";

export type LocalVideo = VideoMeta & {
  thumb: string;
  added: number;
  fileName: string;
  lastModified: number;
  handle?: FileSystemFileHandle;
};

/** ready: playable now. locked: Chrome/Edge needs a click to open the file again. missing: pick the file again. */
export type LocalStatus = "ready" | "locked" | "missing";

const VIDEO_EXT = ["mp4", "m4v", "webm", "mkv", "mov", "ogv"];

type Picker = (o: unknown) => Promise<FileSystemFileHandle[]>;
type Permissive = FileSystemFileHandle & {
  queryPermission?: (o: { mode: "read" }) => Promise<PermissionState>;
  requestPermission?: (o: { mode: "read" }) => Promise<PermissionState>;
};

// ---------------------------------------------------------------- IndexedDB

function db(): Promise<IDBDatabase> {
  return new Promise((done, fail) => {
    const req = indexedDB.open("hearth", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("videos", { keyPath: "id" });
    req.onsuccess = () => done(req.result);
    req.onerror = () => fail(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise((done, fail) => {
    const r = fn(d.transaction("videos", mode).objectStore("videos"));
    r.onsuccess = () => done(r.result);
    r.onerror = () => fail(r.error);
  });
}

// ---------------------------------------------------------------- the library

export class LocalLibrary {
  list: LocalVideo[] = [];
  private files = new Map<string, File>();
  private subs = new Set<() => void>();

  subscribe(fn: () => void) {
    this.subs.add(fn);
    return () => {
      this.subs.delete(fn);
    };
  }

  private changed() {
    this.subs.forEach((fn) => fn());
  }

  async load() {
    try {
      this.list = ((await tx("readonly", (s) => s.getAll())) as LocalVideo[]).sort((a, b) => b.added - a.added);
    } catch {
      this.list = []; // private mode or storage blocked: start empty
    }
    for (const v of this.list) {
      const h = v.handle as Permissive | undefined;
      if (h?.queryPermission && (await h.queryPermission({ mode: "read" })) === "granted") await this.open(v);
    }
    this.changed();
  }

  status(id: string): LocalStatus {
    if (this.files.has(id)) return "ready";
    return this.list.find((v) => v.id === id)?.handle ? "locked" : "missing";
  }

  file(id: string) {
    return this.files.get(id);
  }

  /** Videos others can watch right now. */
  available(): (VideoMeta & { thumb: string })[] {
    return this.list.filter((v) => this.files.has(v.id)).map(({ id, title, size, duration, type, thumb }) => ({ id, title, size, duration, type, thumb }));
  }

  /** Opens a remembered file; false if it changed or is gone. */
  private async open(v: LocalVideo): Promise<boolean> {
    try {
      const f = await v.handle!.getFile();
      if (f.size !== v.size) return false;
      this.files.set(v.id, f);
      return true;
    } catch {
      return false;
    }
  }

  /** Chrome/Edge: asks to open a remembered file again. Must run inside a click. */
  async unlock(id: string): Promise<boolean> {
    const v = this.list.find((x) => x.id === id);
    const h = v?.handle as Permissive | undefined;
    if (!v || !h?.requestPermission) return false;
    const ok = (await h.requestPermission({ mode: "read" })) === "granted" && (await this.open(v));
    this.changed();
    return ok;
  }

  /** A picked file for a listed video: accepted if it's the same size. */
  async relink(id: string, file: File, handle?: FileSystemFileHandle): Promise<boolean> {
    const v = this.list.find((x) => x.id === id);
    if (!v || file.size !== v.size) return false;
    this.files.set(id, file);
    if (handle) {
      v.handle = handle;
      await this.save(v);
    }
    this.changed();
    return true;
  }

  /** The listed video this file already is, if any. */
  same(file: File): LocalVideo | undefined {
    return this.list.find((v) => v.size === file.size && v.fileName === file.name && v.lastModified === file.lastModified);
  }

  async add(file: File, title: string, info: Inspected, handle?: FileSystemFileHandle): Promise<LocalVideo> {
    const old = this.same(file);
    const v: LocalVideo = {
      id: old?.id ?? randomId(8),
      title: cleanText(title, 120) || info.title,
      size: file.size,
      duration: info.duration,
      type: info.type,
      thumb: info.thumb,
      added: Date.now(),
      fileName: file.name,
      lastModified: file.lastModified,
      handle: handle ?? old?.handle,
    };
    this.list = [v, ...this.list.filter((x) => x.id !== v.id)];
    this.files.set(v.id, file);
    await this.save(v);
    this.changed();
    return v;
  }

  /** Off the list. The file on this computer isn't touched. */
  async remove(id: string) {
    this.list = this.list.filter((v) => v.id !== id);
    this.files.delete(id);
    try {
      await tx("readwrite", (s) => s.delete(id));
    } catch {
      /* storage blocked */
    }
    this.changed();
  }

  private async save(v: LocalVideo) {
    try {
      await tx("readwrite", (s) => s.put(v));
    } catch {
      // Some browsers can't store file handles; keep the rest.
      try {
        await tx("readwrite", (s) => s.put({ ...v, handle: undefined }));
      } catch {
        /* storage blocked: the video lasts until the page closes */
      }
    }
  }
}

// ---------------------------------------------------------------- picking and checking

export type Picked = { file: File; handle?: FileSystemFileHandle };

export function isVideoFile(f: File) {
  const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
  return f.type.startsWith("video/") || VIDEO_EXT.includes(ext);
}

/**
 * Asks for video files. Chrome and Edge use their own picker, which lets Hearth open
 * the files again after a reload; other browsers the plain file input. Call it straight
 * from a click: browsers only open a picker for one.
 */
export function pickFiles(multiple: boolean): Promise<Picked[]> {
  const picker = (window as unknown as { showOpenFilePicker?: Picker }).showOpenFilePicker;
  if (picker) {
    return picker({
      multiple,
      excludeAcceptAllOption: false,
      types: [{ description: "Videos", accept: { "video/*": VIDEO_EXT.map((e) => "." + e) } }],
    }).then(
      (handles) => Promise.all(handles.map(async (h) => ({ file: await h.getFile(), handle: h }))),
      () => [], // closed without picking
    );
  }
  return new Promise((done) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ["video/*", ...VIDEO_EXT.map((e) => "." + e)].join(",");
    input.multiple = multiple;
    input.onchange = () => done([...(input.files ?? [])].map((file) => ({ file })));
    input.addEventListener("cancel", () => done([]));
    input.click();
  });
}

/** Files dropped on the page, with handles where the browser gives them. */
export async function dropped(dt: DataTransfer): Promise<Picked[]> {
  const items = [...dt.items].filter((i) => i.kind === "file");
  const out: Picked[] = [];
  for (const item of items) {
    const getHandle = (item as DataTransferItem & { getAsFileSystemHandle?: () => Promise<FileSystemHandle | null> }).getAsFileSystemHandle;
    let handle: FileSystemFileHandle | undefined;
    if (getHandle) {
      try {
        const h = await getHandle.call(item);
        if (h && h.kind === "file") handle = h as FileSystemFileHandle;
      } catch {
        /* no handle */
      }
    }
    const file = handle ? await handle.getFile() : item.getAsFile();
    if (file) out.push({ file, handle });
  }
  return out;
}

export type Inspected = { title: string; duration: number; thumb: string; type: string };

export function titleOf(name: string) {
  return cleanText(name.replace(/\.[^.]+$/, "").replace(/[._]+/g, " "), 120) || "Video";
}

function typeOf(f: File) {
  if (f.type) return f.type;
  const ext = f.name.split(".").pop()?.toLowerCase();
  return ext === "webm" ? "video/webm" : ext === "mkv" ? "video/x-matroska" : ext === "mov" ? "video/quicktime" : "video/mp4";
}

/**
 * Checks this browser can play the video and gets its length and a thumbnail. A video
 * Hearth web can't play is refused here, before anyone else sees it.
 */
export async function inspect(file: File): Promise<Inspected> {
  const url = URL.createObjectURL(file);
  const v = document.createElement("video");
  v.muted = true;
  v.preload = "metadata";
  v.playsInline = true;
  try {
    v.src = url;
    const ok = await once(v, "loadedmetadata", 15000);
    if (!ok || !v.videoWidth) {
      throw new Error("This video can't play in a browser. MP4 (H.264) or WebM videos work everywhere.");
    }
    const duration = isFinite(v.duration) ? v.duration : 0;
    // A frame a little way in: the very first one is often black.
    v.currentTime = duration ? Math.min(duration * 0.1, 30) : 0;
    await once(v, "seeked", 8000);
    const w = 480;
    const h = Math.round((w * v.videoHeight) / v.videoWidth) || 270;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    let thumb = "";
    try {
      c.getContext("2d")!.drawImage(v, 0, 0, w, h);
      thumb = c.toDataURL("image/jpeg", 0.72);
    } catch {
      thumb = "";
    }
    return { title: titleOf(file.name), duration, thumb, type: typeOf(file) };
  } finally {
    v.removeAttribute("src");
    v.load();
    URL.revokeObjectURL(url);
  }
}

function once(el: HTMLVideoElement, event: string, ms: number): Promise<boolean> {
  return new Promise((done) => {
    const t = window.setTimeout(() => finish(false), ms);
    const ok = () => finish(true);
    const bad = () => finish(false);
    function finish(r: boolean) {
      clearTimeout(t);
      el.removeEventListener(event, ok);
      el.removeEventListener("error", bad);
      done(r);
    }
    el.addEventListener(event, ok);
    el.addEventListener("error", bad);
  });
}
