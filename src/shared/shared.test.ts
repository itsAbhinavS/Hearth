// The pieces Hearth Server and Hearth web share: the token, sealing, the MQTT codec,
// video pieces, voice frames, the byte cache and the checks on what the other side sends.
//   npm test

import { describe, expect, it } from "vitest";
import { findToken, newToken, parseToken, seal, tokenKeys, unseal } from "./token";
import { connectPacket, encodeLength, PacketReader, publishPacket, readPublish, subscribePacket } from "./mqtt";
import { cleanAvatar, cleanMeta, cleanText, cleanThumb, isId, packPiece, packVoice, PIECE, pieceCount, unpackPiece, unpackVoice } from "./protocol";
import { ByteCache } from "./cache";

describe("token", () => {
  it("round-trips and ignores case and spaces", () => {
    for (let k = 0; k < 50; k++) {
      const t = newToken();
      expect(t).toMatch(/^hearth-[a-z2-7]{32}$/);
      const bytes = parseToken(t)!;
      expect(bytes).toHaveLength(20);
      expect(parseToken(` ${t.toUpperCase().replace(/(.{8})/g, "$1 ")} `)).toEqual(bytes);
    }
  });

  it("refuses anything else", () => {
    const t = newToken();
    for (const bad of ["", "hearth-", t.slice(0, -1), t + "a", t.replace("hearth-", "heart-"), t.slice(0, -1) + "1", "hearth-" + "8".repeat(32)]) {
      expect(parseToken(bad)).toBeNull();
    }
  });

  it("is found inside a pasted message", () => {
    const t = newToken();
    expect(findToken(`Join me tonight: ${t} see you`)).toBe(t);
    expect(findToken(`  ${t.toUpperCase()}\n`)).toBe(t);
    expect(findToken("no token here")).toBeNull();
  });

  it("gives both sides the same topic and key, and other tokens other ones", async () => {
    const t = newToken();
    const a = await tokenKeys(parseToken(t)!);
    const b = await tokenKeys(parseToken(t)!);
    const c = await tokenKeys(parseToken(newToken())!);
    expect(a.topic).toBe(b.topic);
    expect(a.topic).toMatch(/^hearth\/v1\/[0-9a-f]{32}$/);
    expect(a.topic).not.toBe(c.topic);
    expect(a.topic).not.toContain(t.slice(7, 20));
    const sealed = await seal(a.key, { kind: "offer", sdp: "v=0" });
    expect(await unseal(b.key, sealed)).toEqual({ kind: "offer", sdp: "v=0" });
    expect(await unseal(c.key, sealed)).toBeNull();
  });

  it("refuses sealed bytes that were changed or cut", async () => {
    const { key } = await tokenKeys(parseToken(newToken())!);
    const sealed = await seal(key, { n: 1 });
    const flipped = sealed.slice();
    flipped[flipped.length - 1] ^= 1;
    expect(await unseal(key, flipped)).toBeNull();
    expect(await unseal(key, sealed.slice(0, 20))).toBeNull();
    expect(await unseal(key, new Uint8Array(0))).toBeNull();
  });
});

describe("mqtt", () => {
  it("encodes remaining lengths like the spec's examples", () => {
    expect(encodeLength(0)).toEqual([0]);
    expect(encodeLength(127)).toEqual([0x7f]);
    expect(encodeLength(128)).toEqual([0x80, 0x01]);
    expect(encodeLength(16383)).toEqual([0xff, 0x7f]);
    expect(encodeLength(16384)).toEqual([0x80, 0x80, 0x01]);
    expect(encodeLength(268435455)).toEqual([0xff, 0xff, 0xff, 0x7f]);
  });

  it("builds connect and subscribe packets", () => {
    const c = connectPacket("abc");
    expect(c[0]).toBe(0x10);
    expect(Array.from(c.subarray(2, 8))).toEqual([0, 4, 77, 81, 84, 84]); // "MQTT"
    expect(c[8]).toBe(4); // level 3.1.1
    const s = subscribePacket(7, "t/x");
    expect(Array.from(s)).toEqual([0x82, 8, 0, 7, 0, 3, 116, 47, 120, 0]);
  });

  it("reads packets split across and joined within messages", () => {
    const big = new Uint8Array(70_000).map((_, i) => i & 255);
    const stream = new Uint8Array([...publishPacket("a/b", new Uint8Array([1, 2, 3])), ...publishPacket("hearth/x", big), 0xd0, 0]);
    for (const cut of [3, 7, 100, 4096, 69_999, stream.length]) {
      const r = new PacketReader();
      const got: { type: number; body: Uint8Array }[] = [];
      for (let o = 0; o < stream.length; o += cut) got.push(...r.push(stream.slice(o, o + cut)));
      expect(got.map((p) => p.type)).toEqual([0x30, 0x30, 0xd0]);
      const one = readPublish(got[0].type, got[0].body)!;
      expect(one.topic).toBe("a/b");
      expect(Array.from(one.payload)).toEqual([1, 2, 3]);
      const two = readPublish(got[1].type, got[1].body)!;
      expect(two.topic).toBe("hearth/x");
      expect(two.payload).toEqual(big);
    }
  });

  it("reads a packet that arrives a byte at a time", () => {
    const pkt = publishPacket("a/b", new Uint8Array(300).fill(5));
    const r = new PacketReader();
    const got = [...pkt].flatMap((b) => r.push(new Uint8Array([b])));
    expect(got).toHaveLength(1);
    expect(readPublish(got[0].type, got[0].body)!.payload).toEqual(new Uint8Array(300).fill(5));
  });

  it("skips the packet id of a QoS 1 publish", () => {
    const body = new Uint8Array([0, 1, 116, 0, 9, 42]);
    expect(Array.from(readPublish(0x32, body)!.payload)).toEqual([42]);
    expect(readPublish(0x90, body)).toBeNull();
  });
});

describe("pieces and voice", () => {
  it("pack and unpack", () => {
    const data = new Uint8Array(PIECE).map((_, i) => (i * 7) & 255);
    const p = unpackPiece(packPiece(4_000_000_000, 123_456, data))!;
    expect(p.n).toBe(4_000_000_000);
    expect(p.i).toBe(123_456);
    expect(p.data).toEqual(data);
    expect(unpackPiece(new ArrayBuffer(5))).toBeNull();
    expect(unpackPiece(new Uint8Array(12).fill(2).buffer)).toBeNull();
    expect(pieceCount(0)).toBe(0);
    expect(pieceCount(1)).toBe(1);
    expect(pieceCount(PIECE)).toBe(1);
    expect(pieceCount(PIECE + 1)).toBe(2);
  });

  it("voice frames keep the speaker", () => {
    const v = unpackVoice(packVoice("a1b2c3d4e5f60708", new Uint8Array([9, 8, 7, 6])))!;
    expect(v.from).toBe("a1b2c3d4e5f60708");
    expect(Array.from(v.frame)).toEqual([9, 8, 7, 6]);
    expect(unpackVoice(new Uint8Array([20, 1, 2]).buffer)).toBeNull();
  });
});

describe("cache", () => {
  it("drops the least recently used past its size", () => {
    const c = new ByteCache<Uint8Array>(300);
    c.set("a", new Uint8Array(100));
    c.set("b", new Uint8Array(100));
    c.set("c", new Uint8Array(100));
    c.get("a"); // a is now the newest
    c.set("d", new Uint8Array(100));
    expect(c.has("b")).toBe(false);
    expect(c.has("a") && c.has("c") && c.has("d")).toBe(true);
    expect(c.size).toBe(300);
    c.set("a", new Uint8Array(50));
    expect(c.size).toBe(250);
    c.dropPrefix("c");
    expect(c.has("c")).toBe(false);
    expect(c.size).toBe(150);
    c.clear();
    expect(c.size).toBe(0);
  });
});

describe("checks on what the other side sends", () => {
  it("cleans names, avatars, ids and thumbnails", () => {
    expect(cleanText("  Meera\n\t K ", 32)).toBe("Meera K");
    expect(cleanText("x".repeat(50), 32)).toHaveLength(32);
    expect(cleanText(undefined, 10)).toBe("");
    expect(cleanAvatar("cats:Riya")).toBe("cats:Riya");
    expect(cleanAvatar("robots:x")).toBe("");
    expect(cleanAvatar("cats:<script>")).toBe("");
    expect(isId("0123abcd")).toBe(true);
    expect(isId("0123ABCD")).toBe(false);
    expect(isId("short")).toBe(false);
    expect(cleanThumb("data:image/jpeg;base64,AAAA")).toBe("data:image/jpeg;base64,AAAA");
    expect(cleanThumb("javascript:alert(1)")).toBe("");
    expect(cleanThumb("data:image/jpeg;base64," + "A".repeat(300_000))).toBe("");
  });

  it("accepts only sane video descriptions", () => {
    const good = { id: "0123abcd0123abcd", title: " Ember ", size: 1000, duration: 61.5, type: "video/mp4" };
    expect(cleanMeta(good)).toEqual({ ...good, title: "Ember" });
    expect(cleanMeta({ ...good, type: "text/html" })!.type).toBe("video/mp4");
    expect(cleanMeta({ ...good, title: "" })!.title).toBe("Video");
    for (const bad of [null, 5, { ...good, id: "../x" }, { ...good, size: -1 }, { ...good, size: 1.5 }, { ...good, duration: NaN }, { ...good, duration: Infinity }]) {
      expect(cleanMeta(bad)).toBeNull();
    }
  });
});
