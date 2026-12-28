// Avatars from DiceBear (https://www.dicebear.com), drawn on this computer: nothing is
// fetched. Only these five styles from its "For kids" collection, all CC0 1.0 by DiceBear.
// An avatar is saved and sent as "style:seed"; everyone draws the same picture from it.
// "" means the first letter of the name, the default. The Rust side checks the same
// list (clean_avatar in net.rs), so keep the two in step.
// The lite entry skips the schema checks (about half the library): the styles are the
// files below and the seed is checked by SEED, so there is nothing from outside to check.
import { Avatar, Style } from "@dicebear/core/lite";
import bears from "@dicebear/styles/bears.json";
import cats from "@dicebear/styles/cats.json";
import dogs from "@dicebear/styles/dogs.json";
import jonnaKids from "@dicebear/styles/jonna-kids.json";
import sprouts from "@dicebear/styles/sprouts.json";

export const AVATAR_STYLES = [
  { id: "bears", label: "Bears", def: bears },
  { id: "cats", label: "Cats", def: cats },
  { id: "dogs", label: "Dogs", def: dogs },
  { id: "jonna-kids", label: "Kids", def: jonnaKids },
  { id: "sprouts", label: "Sprouts", def: sprouts },
] as const;

export type AvatarStyleId = (typeof AVATAR_STYLES)[number]["id"];

const SEED = /^[A-Za-z0-9_-]{1,24}$/;
const styles = new Map<string, Style>();
const drawn = new Map<string, string>();

export function parseAvatar(avatar: string | null | undefined): { style: AvatarStyleId; seed: string } | null {
  if (!avatar) return null;
  const i = avatar.indexOf(":");
  if (i < 0) return null;
  const style = avatar.slice(0, i);
  const seed = avatar.slice(i + 1);
  if (!AVATAR_STYLES.some((s) => s.id === style) || !SEED.test(seed)) return null;
  return { style: style as AvatarStyleId, seed };
}

/** The picture as a data URI, or null for "show the letter". Cached: each is drawn once. */
export function avatarUri(avatar: string | null | undefined): string | null {
  const p = parseAvatar(avatar);
  if (!p) return null;
  const key = `${p.style}:${p.seed}`;
  const hit = drawn.get(key);
  if (hit) return hit;
  try {
    let style = styles.get(p.style);
    if (!style) {
      const def = AVATAR_STYLES.find((s) => s.id === p.style)!.def;
      style = new Style<unknown>(def);
      styles.set(p.style, style);
    }
    const uri = new Avatar(style, { seed: p.seed }).toDataUri();
    drawn.set(key, uri);
    return uri;
  } catch (e) {
    console.warn("avatar", key, e);
    return null;
  }
}

// Drawing takes 5-50 ms each, so a panel full of them is drawn a few at a time
// between frames instead of freezing the window while it opens.
const queue: { avatar: string; done: (uri: string | null) => void }[] = [];
let draining = false;
function drain() {
  const start = performance.now();
  while (queue.length && performance.now() - start < 12) {
    const job = queue.shift()!;
    job.done(avatarUri(job.avatar));
  }
  if (queue.length) setTimeout(drain, 0);
  else draining = false;
}

/** Like avatarUri, but never blocks: drawn in the background, in order. */
export function avatarUriLater(avatar: string): Promise<string | null> {
  const hit = drawn.get(avatar);
  if (hit) return Promise.resolve(hit);
  return new Promise((done) => {
    queue.push({ avatar, done });
    if (!draining) {
      draining = true;
      setTimeout(drain, 0);
    }
  });
}

export function randomSeed(): string {
  const a = new Uint8Array(6);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => (b % 36).toString(36)).join("");
}

