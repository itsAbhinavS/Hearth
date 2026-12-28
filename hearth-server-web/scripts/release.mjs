// Signs a Hearth release for the automatic updater (Windows, macOS and Linux).
//
//   node scripts/release.mjs keygen           make the signing key (once, ever)
//   node scripts/release.mjs sign "notes"     sign the installer from `npm run tauri build`,
//                                             plus the Mac and Linux files in release/
//
// The private key lives outside the repo, in ~/.hearth/update-signing-key.pem
// (or HEARTH_UPDATE_SIGNING_KEY). Keep a backup of it somewhere safe: without it
// no installed copy of Hearth will accept another update. Never commit it.
//
// `sign` writes release/latest.json and a copy of the installer. Upload both to a
// new GitHub release tagged v<version>. Every installed Hearth checks
// releases/latest/download/latest.json, and refuses anything not signed by this key.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const keyPath = process.env.HEARTH_UPDATE_SIGNING_KEY || join(homedir(), ".hearth", "update-signing-key.pem");
const repo = "itsAbhinavS/Hearth";

/** The exact bytes the app checks the signature against (update.rs, signed_message). */
export function signedMessage(version, size, sha256, notes) {
  return Buffer.from(`hearth-update/1\n${version}\n${size}\n${sha256}\n${notes}`, "utf8");
}

/** Raw 32-byte public key, as hex, from a key object. */
function publicHex(key) {
  const der = createPublicKey(key).export({ format: "der", type: "spki" });
  return der.subarray(der.length - 32).toString("hex");
}

/** The public key compiled into the app. */
function appPublicKey() {
  const src = readFileSync(join(root, "src-tauri", "src", "update.rs"), "utf8");
  const m = src.match(/pub const PUBLIC_KEY: &str = "([0-9a-f]{64})"/);
  if (!m) throw new Error("PUBLIC_KEY not found in src-tauri/src/update.rs");
  return m[1];
}

function keygen() {
  if (existsSync(keyPath)) {
    console.error(`${keyPath} already exists. Hearth can only have one signing key; not replacing it.`);
    process.exit(1);
  }
  const { privateKey } = generateKeyPairSync("ed25519");
  mkdirSync(dirname(keyPath), { recursive: true });
  writeFileSync(keyPath, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  console.log(`Signing key saved to ${keyPath}. Back it up.`);
  console.log(`Public key (goes in src-tauri/src/update.rs as PUBLIC_KEY):\n${publicHex(privateKey)}`);
}

/** Hashes and signs one file for the updater. */
function signFile(file, version, notes, key) {
  const bytes = readFileSync(file);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const size = statSync(file).size;
  const message = signedMessage(version, size, sha256, notes);
  const signature = sign(null, message, key);
  if (!verify(null, message, createPublicKey(key), signature)) throw new Error("signature didn't verify");
  return { size, sha256, signature: signature.toString("hex") };
}

/**
 * Signs a release. The Windows installer comes from `npm run tauri build` on this
 * PC; the Mac and Linux files from the Desktop workflow's artifacts (GitHub Actions),
 * put in release/ first:
 *   release/Hearth_<v>_universal.app.tar.gz   macOS update (Hearth.app)
 *   release/Hearth_<v>_universal.dmg          macOS download
 *   release/Hearth_<v>_amd64.AppImage         Linux download and update
 * Writes release/latest.json: the Windows installer at the top (what every copy since
 * 0.2.0 reads) and the others under `platforms`.
 */
function signRelease(notes) {
  const conf = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  const version = conf.version;
  const name = `Hearth_${version}_x64-setup.exe`;
  const installer = join(root, "src-tauri", "target", "release", "bundle", "nsis", name);
  if (!existsSync(installer)) throw new Error(`${installer} not found. Run npm run tauri build first.`);

  const key = createPrivateKey(readFileSync(keyPath));
  if (publicHex(key) !== appPublicKey())
    throw new Error("This signing key doesn't match PUBLIC_KEY in update.rs, so installed copies would refuse the update.");

  const out = join(root, "release");
  mkdirSync(out, { recursive: true });
  const url = (file) => `https://github.com/${repo}/releases/download/v${version}/${file}`;
  const manifest = { version, notes, url: url(name), ...signFile(installer, version, notes, key), platforms: {} };
  copyFileSync(installer, join(out, name));
  const upload = [name];

  const others = [
    ["macos", `Hearth_${version}_universal.app.tar.gz`],
    ["linux-x86_64", `Hearth_${version}_amd64.AppImage`],
  ];
  for (const [platform, file] of others) {
    const path = join(out, file);
    if (!existsSync(path)) {
      console.warn(`No ${file} in release/: ${platform} copies won't update to ${version}.`);
      continue;
    }
    manifest.platforms[platform] = { url: url(file), ...signFile(path, version, notes, key) };
    upload.push(file);
  }
  const dmg = `Hearth_${version}_universal.dmg`;
  if (existsSync(join(out, dmg))) upload.push(dmg);
  else console.warn(`No ${dmg} in release/: Mac users would have nothing to download.`);

  writeFileSync(join(out, "latest.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`Signed Hearth ${version} for ${["windows", ...Object.keys(manifest.platforms)].join(", ")}.`);
  console.log(`Upload release/latest.json and ${upload.map((u) => `release/${u}`).join(", ")} to a GitHub release tagged v${version}:`);
  console.log(`https://github.com/${repo}/releases/new?tag=v${version}`);
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "keygen") keygen();
else if (cmd === "sign") signRelease(rest.join(" ").trim());
else {
  console.log('usage: node scripts/release.mjs keygen | sign "what changed"');
  process.exit(cmd ? 1 : 0);
}
