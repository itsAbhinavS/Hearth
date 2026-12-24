// Watch-together sync under bad conditions: a host and up to four guests, each a
// SyncController, joined in a star by a fake network with delay, jitter, lost
// messages and dropouts, each with its own (skewed) clock. Time is simulated, so
// minutes run in milliseconds.
//   npm test

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({ api: {}, on: () => Promise.resolve(() => {}) }));

import { HIGH_WATER, SyncController, type Transport } from "./sync";
import type { MovieInfo } from "./api";

const MOVIE: MovieInfo = { id: "a".repeat(64), title: "Ember", duration: 600, size: 1, status: "ready", progress: 1, hasThumb: false };
const OTHER: MovieInfo = { ...MOVIE, id: "b".repeat(64), title: "Northern Lights" };
const NAMES = ["Meera", "Riya", "Kabir", "Anu"];

/** Small seeded random, so a failing run can be replayed. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

type Link = {
  latency: number; // ms, one way
  jitter: number; // extra ms, random
  loss: number; // 0..1, messages lost
  up: boolean;
};

/** Keys for each side's player state: "host", then "guest" for the first guest, then "g1".."g3". */
const sideKey = (i: number) => (i === 0 ? "guest" : `g${i}`);

function room({
  skew = 5000,
  skews,
  seed = 1,
  link: l = {},
  guests: n = 1,
}: { skew?: number; skews?: number[]; seed?: number; link?: Partial<Link>; guests?: number } = {}) {
  const random = rng(seed);
  // Each guest has their own connection to the host.
  const links: Link[] = Array.from({ length: n }, () => ({ latency: 40, jitter: 0, loss: 0, up: true, ...l }));
  const ids = NAMES.slice(0, n).map((x) => `id-${x.toLowerCase()}`);
  let hostInbox: ((m: never) => void) | null = null;
  const guestInbox: (((m: never) => void) | null)[] = ids.map(() => null);
  // A QUIC stream keeps order, so each direction of each link delivers in the order sent.
  const lastAt = new Map<string, number>();
  let sent = 0;
  let lost = 0;
  let inFlight = 0;

  function deliver(link: Link, key: string, msg: unknown, to: () => ((m: never) => void) | null) {
    sent++;
    if (!link.up || random() < link.loss) {
      lost++;
      return;
    }
    const copy = JSON.parse(JSON.stringify(msg));
    const at = Math.max(lastAt.get(key) ?? 0, Date.now() + link.latency + random() * link.jitter);
    lastAt.set(key, at);
    inFlight++;
    setTimeout(() => {
      inFlight--;
      to()?.(copy as never);
    }, at - Date.now());
  }

  // Like the Rust side: the host's messages go to every guest, or to one when \`to\`
  // is set; a guest's go to the host, stamped with who sent them.
  const hostTransport: Transport = {
    send: (msg) => {
      const { to, ...rest } = msg as { to?: string };
      ids.forEach((id, i) => {
        if (!left[i] && (to === undefined || to === id)) deliver(links[i], `down${i}`, { ...rest, from: "id-host" }, () => guestInbox[i]);
      });
      return Promise.resolve();
    },
    listen: (cb) => {
      hostInbox = cb;
      return Promise.resolve(() => {});
    },
  };
  const guestTransport = (i: number): Transport => ({
    send: (msg) => {
      if (!left[i]) deliver(links[i], `up${i}`, { ...(msg as object), from: ids[i] }, () => hostInbox);
      return Promise.resolve();
    },
    listen: (cb) => {
      guestInbox[i] = cb;
      return Promise.resolve(() => {});
    },
  });

  // What the host's app knows about each guest (Rust tells it: online / reconnecting / left).
  const seen = ids.map(() => ({ online: true, away: false }));
  const left = ids.map(() => false);
  const host = new SyncController(
    "host",
    "Abhinav",
    () => ids.flatMap((id, i) => (left[i] ? [] : [{ id, name: NAMES[i], ...seen[i] }])),
    hostTransport,
    () => Date.now(),
  );
  const guests = ids.map((_, i) => new SyncController("guest", NAMES[i], () => [], guestTransport(i), () => Date.now() + (skews?.[i] ?? skew)));
  host.start();
  guests.forEach((g) => g.start());

  // Each side's player: in the player for the room's video, with this much buffered.
  const buffered: Record<string, number> = { host: 1e9 };
  const inPlayer: Record<string, boolean> = { host: true };
  ids.forEach((_, i) => {
    buffered[sideKey(i)] = 1e9;
    inPlayer[sideKey(i)] = true;
  });
  const players = setInterval(() => {
    const sides: [string, SyncController][] = [["host", host], ...guests.map((g, i) => [sideKey(i), g] as [string, SyncController])];
    for (const [side, c] of sides) {
      const id = c.model.movieId;
      c.setLocal({ inPlayer: inPlayer[side] && !!id, movieId: id, ahead: buffered[side], progress: 1 });
    }
  }, 250);

  return {
    host,
    guest: guests[0],
    guests,
    ids,
    link: links[0],
    links,
    guestSeen: seen[0],
    seen,
    left,
    buffered,
    inPlayer,
    /** Guest \`i\`'s network goes (both sides notice, as the Rust side tells them) or comes back. */
    drop(i: number, down: boolean) {
      links[i].up = !down;
      seen[i].online = !down;
      seen[i].away = down;
      guests[i].setLinkDown(down, "Abhinav");
    },
    /** Guest \`i\` leaves the room for good. */
    leave(i: number) {
      left[i] = true;
      guests[i].stop();
    },
    stats: () => ({ sent, lost }),
    inFlight: () => inFlight,
    stop() {
      clearInterval(players);
      host.stop();
      guests.forEach((g) => g.stop());
    },
  };
}

/**
 * Everyone still in the room agrees on what's on, whether it plays, and where
 * (within `tol` seconds), checked at a moment when no message is on its way.
 */
async function expectInSync(r: ReturnType<typeof room>, tol = 0.15) {
  for (let i = 0; i < 200 && r.inFlight() > 0; i++) await run(5);
  expect(r.inFlight()).toBe(0);
  const h = r.host.model;
  r.guests.forEach((guest, i) => {
    if (r.left[i] || !r.links[i].up) return; // away: checked once they are back
    const g = guest.model;
    expect(g.movieId).toBe(h.movieId);
    expect(g.playing).toBe(h.playing);
    expect(g.waiting).toBe(h.waiting);
    expect(g.seq).toBe(h.seq);
    expect(Math.abs(r.host.target() - guest.target())).toBeLessThan(tol);
  });
}

const run = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("watching together", () => {
  it("guest follows the host's clock even when its own clock is 5 s off", async () => {
    const r = room({ skew: 5000, link: { latency: 60, jitter: 30 } });
    await run(4000); // a few pings to learn the clock difference
    r.host.open(MOVIE);
    await run(10_000);
    await expectInSync(r);
    expect(r.host.model.playing).toBe(true);
    expect(r.host.target()).toBeGreaterThan(9);
    r.stop();
  });

  it("guest's play/pause/seek go through the host and land on both", async () => {
    const r = room();
    await run(2000);
    r.guest.open(MOVIE);
    await run(3000);
    expect(r.host.model.movieId).toBe(MOVIE.id);
    r.guest.pause();
    await run(500);
    expect(r.host.model.playing).toBe(false);
    r.guest.seek(120);
    await run(500);
    expect(r.host.target()).toBeCloseTo(120, 1);
    r.guest.play();
    await run(5000);
    await expectInSync(r);
    expect(r.host.target()).toBeGreaterThan(124);
    r.stop();
  });

  it("both press play/pause at the same instant, many times: they always end up agreeing", async () => {
    const r = room({ link: { latency: 80, jitter: 60 }, seed: 7 });
    await run(3000);
    r.host.open(MOVIE);
    await run(2000);
    const random = rng(99);
    for (let i = 0; i < 200; i++) {
      // Random clicks from both, sometimes in the very same millisecond.
      const who = random() < 0.5 ? r.host : r.guest;
      const what = random();
      if (what < 0.4) who.pause();
      else if (what < 0.8) who.play();
      else who.seek(random() * 500);
      if (random() < 0.3) (who === r.host ? r.guest : r.host).pause();
      await run(Math.floor(random() * 120));
    }
    await run(3000);
    await expectInSync(r);
    r.stop();
  });

  it("dragging the seek bar fast ends on the last position", async () => {
    const r = room({ link: { latency: 50, jitter: 40 } });
    await run(2000);
    r.host.open(MOVIE);
    await run(1000);
    r.host.pause();
    for (let p = 0; p <= 300; p += 6) {
      r.guest.seek(p);
      await run(16);
    }
    await run(2000);
    expect(r.host.target()).toBeCloseTo(300, 1);
    await expectInSync(r);
    r.stop();
  });

  it("host and guest pick different videos at the same moment: one wins, both agree", async () => {
    const r = room({ link: { latency: 100 } });
    await run(2000);
    r.host.open(MOVIE);
    r.guest.open(OTHER);
    await run(3000);
    expect([MOVIE.id, OTHER.id]).toContain(r.host.model.movieId);
    await expectInSync(r);
    r.stop();
  });

  it("a slow download pauses both, then resumes both once there's enough", async () => {
    const r = room();
    await run(2000);
    r.host.open(MOVIE);
    await run(2000);
    r.buffered.guest = 1; // guest's download falls behind
    await run(1000);
    expect(r.host.model.waiting).toBe(true);
    expect(r.host.model.waitReason).toBe("loading");
    expect(r.host.model.waitName).toBe("Meera");
    const frozen = r.host.target();
    await run(5000);
    expect(r.host.target()).toBeCloseTo(frozen, 3); // nobody runs ahead while waiting
    await expectInSync(r);
    r.buffered.guest = HIGH_WATER - 1; // not enough yet
    await run(1000);
    expect(r.host.model.waiting).toBe(true);
    r.buffered.guest = HIGH_WATER + 5;
    await run(1000);
    expect(r.host.model.waiting).toBe(false);
    await run(3000);
    await expectInSync(r);
    r.stop();
  });

  it("lost messages: still converges, because the host keeps re-sending the state", async () => {
    const r = room({ link: { latency: 70, jitter: 50, loss: 0.3 }, seed: 3 });
    await run(4000);
    r.host.open(MOVIE);
    for (let i = 0; i < 20; i++) {
      if (i % 2) r.guest.pause();
      else r.host.play();
      await run(300);
    }
    r.link.loss = 0;
    await run(5000);
    expect(r.stats().lost).toBeGreaterThan(5);
    await expectInSync(r);
    r.stop();
  });
});

describe("connection drops", () => {
  it("guest drops out mid-video: both hold, then carry on together when it's back", async () => {
    const r = room();
    await run(2000);
    r.host.open(MOVIE);
    await run(10_000);
    await expectInSync(r);

    // The network goes. Rust notices within 8 s on both sides.
    r.link.up = false;
    await run(8000);
    r.guestSeen.online = false;
    r.guestSeen.away = true;
    r.guest.setLinkDown(true, "Abhinav");
    await run(1000);
    expect(r.host.model.waiting).toBe(true);
    expect(r.host.model.waitReason).toBe("reconnecting");
    expect(r.guest.model.waiting).toBe(true);
    const hostAt = r.host.target();
    const guestAt = r.guest.target();
    await run(20_000);
    // Neither side moved on while apart.
    expect(r.host.target()).toBeCloseTo(hostAt, 3);
    expect(r.guest.target()).toBeCloseTo(guestAt, 3);

    // Back. Rust says so; the guest reports in, the host resumes both.
    r.link.up = true;
    r.guestSeen.online = true;
    r.guestSeen.away = false;
    r.guest.setLinkDown(false, "Abhinav");
    await run(3000);
    expect(r.host.model.waiting).toBe(false);
    await expectInSync(r);
    r.stop();
  });

  it("host carries on alone ('Start without Meera'), and the guest rejoins the right spot", async () => {
    const r = room();
    await run(2000);
    r.host.open(MOVIE);
    await run(3000);
    r.link.up = false;
    r.guestSeen.online = false;
    r.guestSeen.away = true;
    r.guest.setLinkDown(true, "Abhinav");
    await run(1000);
    expect(r.host.model.waitReason).toBe("reconnecting");
    r.host.continueSolo();
    await run(1000);
    expect(r.host.model.waiting).toBe(false);
    const before = r.host.target();
    await run(30_000);
    expect(r.host.target()).toBeGreaterThan(before + 29);

    r.link.up = true;
    r.guestSeen.online = true;
    r.guestSeen.away = false;
    r.guest.setLinkDown(false, "Abhinav");
    await run(3000);
    await expectInSync(r);
    expect(r.host.model.solo).toBe(false); // back to waiting for each other
    r.stop();
  });

  it("guest closes the player: host waits for them; 'Start without' lets the host go on", async () => {
    const r = room();
    await run(2000);
    r.host.open(MOVIE);
    await run(3000);
    r.inPlayer.guest = false;
    await run(4000);
    expect(r.host.model.waiting).toBe(true);
    expect(r.host.model.waitReason).toBe("absent");
    r.host.continueSolo();
    await run(2000);
    expect(r.host.model.waiting).toBe(false);
    r.inPlayer.guest = true; // they open it again
    await run(2000);
    expect(r.host.model.solo).toBe(false);
    await expectInSync(r);
    r.stop();
  });

  it("host stops the video: the guest's model empties too", async () => {
    const r = room();
    await run(2000);
    r.host.open(MOVIE);
    await run(2000);
    r.host.stopMovie();
    await run(1000);
    expect(r.guest.model.movieId).toBeNull();
    await expectInSync(r);
    r.stop();
  });

  it("an old state arriving late never rolls the guest back", async () => {
    const r = room({ link: { latency: 30 } });
    await run(2000);
    r.host.open(MOVIE);
    await run(1000);
    const old = { ...r.guest.model, playing: false, seq: r.guest.model.seq - 1 };
    // @ts-expect-error reaching into the guest's inbox like a delayed message would
    r.guest.receive({ type: "state", model: old });
    expect(r.guest.model.playing).toBe(true);
    r.stop();
  });
});

describe("a room with several guests", () => {
  it("four guests with different clocks all land on the host's time", async () => {
    const r = room({ guests: 4, skews: [-7000, 3000, 9000, 0], link: { latency: 80, jitter: 40 } });
    await run(4000);
    r.guests[2].open(MOVIE);
    await run(10_000);
    await expectInSync(r);
    expect(r.host.model.openedBy).toBe("Kabir");
    expect(r.host.target()).toBeGreaterThan(9);
    r.stop();
  });

  it("everyone clicks at once, over and over: all five end up agreeing", async () => {
    const r = room({ guests: 4, link: { latency: 90, jitter: 70 }, seed: 11 });
    await run(3000);
    r.host.open(MOVIE);
    await run(2000);
    const random = rng(5);
    const everyone = [r.host, ...r.guests];
    for (let i = 0; i < 200; i++) {
      // Several people in the very same millisecond.
      for (const c of everyone) {
        if (random() < 0.35) {
          const x = random();
          if (x < 0.4) c.pause();
          else if (x < 0.8) c.play();
          else c.seek(random() * 500);
        }
      }
      await run(Math.floor(random() * 150));
    }
    await run(3000);
    await expectInSync(r);
    r.stop();
  });

  it("one guest drops: everyone holds; 'Start without Riya' carries on; Riya rejoins in step", async () => {
    const r = room({ guests: 3 });
    await run(2000);
    r.host.open(MOVIE);
    await run(5000);
    r.drop(1, true);
    await run(1000);
    expect(r.host.model.waiting).toBe(true);
    expect(r.host.model.waitReason).toBe("reconnecting");
    expect(r.host.model.waitName).toBe("Riya");
    expect(r.host.model.waitId).toBe(r.ids[1]);
    // The others are held too, at the same spot.
    await expectInSync(r);
    expect(r.guests[0].model.waiting).toBe(true);

    r.host.continueSolo();
    await run(1000);
    expect(r.host.model.waiting).toBe(false);
    expect(r.host.model.solo).toBe(true);
    const before = r.host.target();
    await run(20_000);
    expect(r.host.target()).toBeGreaterThan(before + 19);
    // Meera and Kabir watched along the whole time.
    await expectInSync(r);

    r.drop(1, false);
    await run(3000);
    expect(r.host.model.solo).toBe(false);
    await expectInSync(r);
    expect(Math.abs(r.guests[1].target() - r.host.target())).toBeLessThan(0.15);
    r.stop();
  });

  it("two guests loading slowly: waits for both, names one at a time, resumes when both are ready", async () => {
    const r = room({ guests: 3 });
    await run(2000);
    r.host.open(MOVIE);
    await run(3000);
    r.buffered.guest = 1;
    r.buffered.g2 = 1;
    await run(1000);
    expect(r.host.model.waitReason).toBe("loading");
    const first = r.host.model.waitName;
    expect(["Meera", "Kabir"]).toContain(first);
    // The named person stays the same while they're still loading (no flicker).
    for (let i = 0; i < 8; i++) {
      await run(250);
      expect(r.host.model.waitName).toBe(first);
    }
    // They're ready; now the other one is named.
    if (first === "Meera") r.buffered.guest = 1e9;
    else r.buffered.g2 = 1e9;
    await run(1000);
    expect(r.host.model.waiting).toBe(true);
    expect(r.host.model.waitName).toBe(first === "Meera" ? "Kabir" : "Meera");
    r.buffered.guest = 1e9;
    r.buffered.g2 = 1e9;
    await run(1000);
    expect(r.host.model.waiting).toBe(false);
    await expectInSync(r);
    r.stop();
  });

  it("someone leaving the room while everyone waits for them lets the rest carry on", async () => {
    const r = room({ guests: 2 });
    await run(2000);
    r.host.open(MOVIE);
    await run(2000);
    r.buffered.g1 = 0;
    await run(1000);
    expect(r.host.model.waitName).toBe("Riya");
    r.leave(1);
    await run(1000);
    expect(r.host.model.waiting).toBe(false);
    await expectInSync(r);
    r.stop();
  });

  it("a guest who joins late picks up the video at the right spot", async () => {
    const r = room({ guests: 2 });
    r.left[1] = true; // Riya isn't here yet
    await run(2000);
    r.host.open(MOVIE);
    await run(30_000);
    r.left[1] = false; // she joins: her app starts getting the host's state
    await run(3000);
    await expectInSync(r);
    expect(r.guests[1].target()).toBeGreaterThan(30);
    r.stop();
  });

  it("only the right guest takes a ping reply, so each learns its own clock", async () => {
    const r = room({ guests: 3, skews: [-12_000, 0, 12_000], link: { latency: 30 } });
    await run(8000);
    r.host.open(MOVIE);
    await run(5000);
    for (const g of r.guests) expect(Math.abs(g.hostNow() - Date.now())).toBeLessThan(50);
    await expectInSync(r, 0.08);
    r.stop();
  });
});

describe("fuzz", () => {
  // Random rooms (1 to 4 guests), random networks per guest, random clicking from
  // everyone, random dropouts and slow downloads. Whatever happens, once the
  // network behaves again everyone must agree.
  // FUZZ_SEEDS=300 npm test for a longer run.
  const seeds = Number((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.FUZZ_SEEDS ?? 40);
  for (let seed = 1; seed <= seeds; seed++) {
    it(`random session #${seed}`, async () => {
      const random = rng(seed * 7919);
      const n = 1 + Math.floor(random() * 4);
      const r = room({
        seed,
        guests: n,
        skews: Array.from({ length: n }, () => Math.floor((random() - 0.5) * 20_000)),
        link: { latency: 10 + random() * 200, jitter: random() * 150, loss: random() < 0.5 ? 0 : random() * 0.4 },
      });
      for (const l of r.links) l.latency = 10 + random() * 200;
      await run(3000);
      const movies = [MOVIE, OTHER];
      const everyone = [r.host, ...r.guests];
      const until: number[] = r.guests.map(() => 0); // dropped until this time
      for (let i = 0; i < 150; i++) {
        const who = everyone[Math.floor(random() * everyone.length)];
        const g = Math.floor(random() * n);
        const x = random();
        if (x < 0.25) who.play();
        else if (x < 0.5) who.pause();
        else if (x < 0.7) who.seek(random() * 590);
        else if (x < 0.78) who.open(movies[Math.floor(random() * 2)]);
        else if (x < 0.8 && who === r.host) r.host.stopMovie();
        else if (x < 0.85) r.buffered[sideKey(g)] = random() < 0.5 ? 0.5 : 1e9;
        else if (x < 0.88 && until[g] === 0) {
          // A dropout on one guest's network for a while; the others carry on.
          r.drop(g, true);
          until[g] = Date.now() + 1000 + random() * 20_000;
        } else if (x < 0.9 && who === r.host && r.host.model.waiting) r.host.continueSolo();
        await run(Math.floor(random() * 400));
        r.guests.forEach((_, k) => {
          if (until[k] && Date.now() > until[k]) {
            r.drop(k, false);
            until[k] = 0;
          }
        });
      }
      // Calm network, everyone back and with the video ready.
      r.guests.forEach((_, k) => {
        if (until[k]) r.drop(k, false);
        r.buffered[sideKey(k)] = 1e9;
      });
      for (const l of r.links) {
        l.loss = 0;
        l.jitter = 0;
      }
      await run(6000);
      if ((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.FUZZ_DEBUG)
        console.log(JSON.stringify({ n, host: r.host.model, guests: r.guests.map((g) => g.model), links: r.links, seen: r.seen }, null, 1));
      await expectInSync(r, 0.25);
      r.stop();
    });
  }
});
