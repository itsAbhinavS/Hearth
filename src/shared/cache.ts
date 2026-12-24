/** Keeps the most recently used values up to a total size in bytes. */
export class ByteCache<V extends { byteLength: number }> {
  private map = new Map<string, V>();
  private bytes = 0;

  constructor(private limit: number) {}

  get size() {
    return this.bytes;
  }

  has(key: string) {
    return this.map.has(key);
  }

  get(key: string): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      // Most recently used goes last.
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  set(key: string, v: V) {
    const old = this.map.get(key);
    if (old) {
      this.bytes -= old.byteLength;
      this.map.delete(key);
    }
    this.map.set(key, v);
    this.bytes += v.byteLength;
    for (const [k, x] of this.map) {
      if (this.bytes <= this.limit) break;
      this.map.delete(k);
      this.bytes -= x.byteLength;
    }
  }

  /** Drops every key starting with `prefix` (a video that's gone). */
  dropPrefix(prefix: string) {
    for (const [k, x] of this.map) {
      if (k.startsWith(prefix)) {
        this.map.delete(k);
        this.bytes -= x.byteLength;
      }
    }
  }

  clear() {
    this.map.clear();
    this.bytes = 0;
  }
}
