// Watch-together sync under bad conditions: a host and a guest SyncController
// joined by a fake network with delay, jitter, lost messages and dropouts, each
// with its own (skewed) clock. Time is simulated, so minutes run in milliseconds.
//   npm test

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({ api: {}, on: () => Promise.resolve(() => {}) }));

import { HIGH_WATER, SyncController, type Transport } from "./sync";
import type { MovieInfo } from "./api";

const MOVIE: MovieInfo = { id: "a".repeat(64), title: "Ember", duration: 600, size: 1, status: "ready", progress: 1, hasThumb: false };
const OTHER: MovieInfo = { ...MOVIE, id: "b".repeat(64), title: "Northern Lights" };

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

function room({ skew = 5000, seed = 1, link: l = {} }: { skew?: number; seed?: number; link?: Partial<Link> } = {}) {
  const random = rng(seed);
  const link: Link = { latency: 40, jitter: 0, loss: 0, up: true, ...l };
  const inbox: Record<"host" | "guest", ((m: never) => void) | null> = { host: null, guest: null };
  // A QUIC stream keeps order, so each direction delivers in the order sent.
  const lastAt = { host: 0, guest: 0 };
  let sent = 0;
  let lost = 0;
  let inFlight = 0;

  const transport = (to: "host" | "guest"): Transport => ({
    send: (msg) => {
      sent++;
      if (!link.up || random() < link.loss) {
        lost++;
        return Promise.resolve();
      }
      const copy = JSON.parse(JSON.stringify(msg));
      const at = Math.max(lastAt[to], Date.now() + link.latency + random() * link.jitter);
      lastAt[to] = at;
      inFlight++;
      setTimeout(() => {
        inFlight--;
        inbox[to]?.(copy as never);
      }, at - Date.now());
      return Promise.resolve();
    },
    listen: (cb) => {
      inbox[to === "host" ? "guest" : "host"] = cb;
      return Promise.resolve(() => {});
    },
  });

  // What the host's app knows about the guest (Rust tells it: online / reconnecting).
  const guestSeen = { online: true, away: false };
  const host = new SyncController("host", "Abhinav", () => ({ name: "Meera", ...guestSeen }), transport("guest"), () => Date.now());
  const guest = new SyncController("guest", "Meera", () => ({ name: "Abhinav", online: true }), transport("host"), () => Date.now() + skew);
  host.start();
  guest.start();

  // Each side's player: in the player for the room's video, with this much buffered.
  const buffered = { host: 1e9, guest: 1e9 };
  const inPlayer = { host: true, guest: true };
  const players = setInterval(() => {
    for (const [side, c] of [["host", host], ["guest", guest]] as const) {
      const id = c.model.movieId;
      c.setLocal({ inPlayer: inPlayer[side] && !!id, movieId: id, ahead: buffered[side], progress: 1 });
    }
  }, 250);

  return {
    host,
    guest,
    link,
    guestSeen,
    buffered,
    inPlayer,
    stats: () => ({ sent, lost }),
    inFlight: () => inFlight,
    stop() {
      clearInterval(players);
      host.stop();
      guest.stop();
    },
  };
}

/**
 * Both sides agree on what's on, whether it plays, and where (within `tol` seconds),
 * checked at a moment when no message is on its way.
 */
async function expectInSync(r: ReturnType<typeof room>, tol = 0.15) {
  for (let i = 0; i < 200 && r.inFlight() > 0; i++) await run(5);
  expect(r.inFlight()).toBe(0);
  const h = r.host.model;
  const g = r.guest.model;
  expect(g.movieId).toBe(h.movieId);
  expect(g.playing).toBe(h.playing);
  expect(g.waiting).toBe(h.waiting);
  expect(g.seq).toBe(h.seq);
  expect(Math.abs(r.host.target() - r.guest.target())).toBeLessThan(tol);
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

describe("fuzz", () => {
  // Random networks, random clicking from both sides, random dropouts. Whatever
  // happens, once the network behaves again both sides must agree.
  // FUZZ_SEEDS=300 npm test for a longer run.
  const seeds = Number((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.FUZZ_SEEDS ?? 40);
  for (let seed = 1; seed <= seeds; seed++) {
    it(`random session #${seed}`, async () => {
      const random = rng(seed * 7919);
      const r = room({
        seed,
        skew: Math.floor((random() - 0.5) * 20_000),
        link: { latency: 10 + random() * 200, jitter: random() * 150, loss: random() < 0.5 ? 0 : random() * 0.4 },
      });
      await run(3000);
      const movies = [MOVIE, OTHER];
      for (let i = 0; i < 150; i++) {
        const who = random() < 0.5 ? r.host : r.guest;
        const x = random();
        if (x < 0.25) who.play();
        else if (x < 0.5) who.pause();
        else if (x < 0.7) who.seek(random() * 590);
        else if (x < 0.78) who.open(movies[Math.floor(random() * 2)]);
        else if (x < 0.8 && who === r.host) r.host.stopMovie();
        else if (x < 0.85) r.buffered.guest = random() < 0.5 ? 0.5 : 1e9;
        else if (x < 0.88) {
          // A dropout: the network goes for a while.
          r.link.up = false;
          r.guestSeen.online = false;
          r.guestSeen.away = true;
          r.guest.setLinkDown(true, "Abhinav");
          await run(1000 + random() * 20_000);
          r.link.up = true;
          r.guestSeen.online = true;
          r.guestSeen.away = false;
          r.guest.setLinkDown(false, "Abhinav");
        }
        await run(Math.floor(random() * 400));
      }
      // Calm network, everyone has the video ready.
      r.link.loss = 0;
      r.link.jitter = 0;
      r.buffered.guest = 1e9;
      await run(6000);
      await expectInSync(r, 0.25);
      r.stop();
    });
  }
});
