// Simulation of the lot « avatar » (photo de profil + initiale redessinée), Dec 2026.
// Run from the repo:  node scripts/avatar-sim.mjs
// Nothing leaves this computer: the pure rules (src/lib/avatar.ts) are imported as they are, the rest is read from the
// files (upload flow, store merge, screens, CSS, saas-17.sql). Exits with code 1 when a check fails.
import { readFileSync, readdirSync } from "node:fs";
import { execSync } from "node:child_process";

const ROOT = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), "utf8");
let failed = 0;
let passed = 0;
const check = (ok, what) => {
  if (ok) passed++;
  else failed++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
};
const section = (s) => console.log(`\n${s}`);
const throws = (f) => {
  try {
    f();
    return false;
  } catch {
    return true;
  }
};
/** SQL without its comments */
const code = (sql) => sql.split("\n").map((l) => l.replace(/--.*$/, "")).join("\n");
/** code without its // comments */
const noComments = (src) => src.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");

const A = await import("../src/lib/avatar.ts");
const UID = "0b7c4e7a-1f2d-4c3b-9a8e-123456789abc";
const UID2 = "9f9f9f9f-0000-4000-8000-aaaaaaaaaaaa";
const NAME = "k3j9x0q2m7v1b8n4c6z5";

// ---------------------------------------------------------------- 1. the square
section("1 · Centred square, never upscaled");
{
  const a = A.squareCrop(4032, 3024);
  check(a && a.side === 3024 && a.sx === 504 && a.sy === 0 && a.out === 512, "4032×3024 (iPhone landscape) → side 3024 from x 504, drawn at 512");
  const b = A.squareCrop(1080, 1920);
  check(b && b.side === 1080 && b.sx === 0 && b.sy === 420 && b.out === 512, "1080×1920 (portrait) → side 1080 from y 420");
  const c = A.squareCrop(300, 300);
  check(c && c.out === 300 && c.sx === 0 && c.sy === 0, "300×300 → kept at 300 (no upscale)");
  check(A.squareCrop(1, 1)?.out === 1, "1×1 accepted");
  check(A.squareCrop(0, 100) === null && A.squareCrop(NaN, 10) === null && A.squareCrop(10, Infinity) === null, "0, NaN, Infinity → null");
  const d = A.squareCrop(1001.7, 600.2);
  check(d && Number.isInteger(d.sx) && Number.isInteger(d.sy) && d.side === 600 && d.sx === 200, "fractional sizes floored (whole pixels)");
}

// ---------------------------------------------------------------- 2. the size
section("2 · Encoding under 150 KB");
{
  const tries = [];
  const fake = (k) => async (side, q) => {
    tries.push([side, q]);
    return { size: Math.round(side * side * q * k), type: "image/jpeg" };
  };
  tries.length = 0;
  const b1 = await A.encodeUnder(fake(0.5), 512);
  check(b1 && b1.size <= 150000 && tries.length === 1 && tries[0][1] === 0.84, "a light photo: the first quality (0.84) is enough");
  tries.length = 0;
  const b2 = await A.encodeUnder(fake(1.0), 512);
  check(b2 && b2.size <= 150000 && tries.every(([s]) => s === 512) && tries.at(-1)[1] < 0.84, "a heavier one: quality steps down at 512");
  tries.length = 0;
  const b3 = await A.encodeUnder(fake(1.4), 512);
  check(b3 && b3.size <= 150000 && tries.some(([s]) => s === 384) && tries.findIndex(([s]) => s === 384) === A.QUALITIES.length, "still too big at 512 × every quality → 384 tried next");
  tries.length = 0;
  const b4 = await A.encodeUnder(fake(100), 512);
  check(b4 === null && tries.length === A.QUALITIES.length * 3, "nothing fits → null after 512, 384, 256 × every quality");
  tries.length = 0;
  await A.encodeUnder(fake(100), 300);
  check(tries.every(([s]) => s <= 300) && tries.some(([s]) => s === 256) && !tries.some(([s]) => s === 384), "never a side larger than the picture (300 → 300, 256)");
  check(A.AVATAR_MAX_BYTES === 150000 && A.AVATAR_PX === 512, "targets: 512 px, 150 KB");
  check(A.extOf("image/jpeg") === "jpg" && A.extOf("image/webp") === "webp" && A.extOf("image/png") === null && A.extOf("") === null, "JPEG → jpg, WebP → webp, PNG / unknown → never uploaded");
  check(!A.isReadableType("image/svg+xml") && A.isReadableType("image/heic") && A.isReadableType(""), "SVG refused before decoding; HEIC / unknown left to the decoder");
}

// ---------------------------------------------------------------- 3. paths
section("3 · Paths: <user id>/<random>.jpg");
{
  check(A.avatarPath(UID, NAME, "jpg") === `${UID}/${NAME}.jpg` && A.avatarPath(UID, NAME, "webp") === `${UID}/${NAME}.webp`, "uid folder + random name + extension");
  check(throws(() => A.avatarPath("not-a-uid", NAME, "jpg")) && throws(() => A.avatarPath(UID, "../etc", "jpg")) && throws(() => A.avatarPath(UID, "a/b" + NAME, "jpg")) && throws(() => A.avatarPath(UID, NAME.toUpperCase(), "jpg")) && throws(() => A.avatarPath(UID, NAME, "png")), "bad uid, '..', '/', upper case, png → refused");
  let n = 0;
  const bytes = (k) => Uint8Array.from({ length: k }, () => (n = (n * 1103515245 + 12345) % 2 ** 31) % 256);
  const r1 = A.randomName(bytes);
  const r2 = A.randomName(bytes);
  check(/^[a-z0-9]{20}$/.test(r1) && /^[a-z0-9]{20}$/.test(r2) && r1 !== r2, "random names: 20 [a-z0-9], a new one each time");
  const real = A.randomName((k) => globalThis.crypto.getRandomValues(new Uint8Array(k)));
  check(/^[a-z0-9]{20}$/.test(real) && A.PATH_RE.test(A.avatarPath(UID, real, "jpg")), "with crypto: a valid path");
  check(A.isOwnPath(UID, `${UID}/${NAME}.jpg`) && !A.isOwnPath(UID2, `${UID}/${NAME}.jpg`) && !A.isOwnPath(null, `${UID}/${NAME}.jpg`) && !A.isOwnPath(UID, 42), "isOwnPath: only this account's folder");
}

// ---------------------------------------------------------------- 4. the profile field
section("4 · The profile field and its merge between devices");
{
  const p1 = A.setPatch(`${UID}/${NAME}.jpg`, 1000, null);
  check(p1.avatar.path === `${UID}/${NAME}.jpg` && p1.avatar.at === 1000, "setPatch: { avatar: { path, at } }");
  const r1 = A.removePatch(2000, p1.avatar);
  check(r1.avatar.path === null && r1.avatar.at === 2000, "removePatch: a tombstone { path: null, at }");
  check(A.setPatch(`${UID}/${NAME}.jpg`, 500, { path: null, at: 900 }).avatar.at === 901, "clock behind: at = old.at + 1 (a change always wins over the one it replaces)");
  check(A.readAvatar({ avatar: `${UID}/${NAME}.jpg` }) === null && A.readAvatar({ avatar: { path: `${UID}/${NAME}.jpg` } }) === null && A.readAvatar({ avatar: { path: "x/../y.jpg", at: 5 } }) === null && A.readAvatar({ avatar: [1] }) === null && A.readAvatar(null) === null, "readAvatar: strings, missing at, bad paths, foreign shapes → null");
  check(A.readAvatar({ avatar: { path: null, at: 3 } })?.path === null && A.readAvatar({ avatar: { path: `${UID}/${NAME}.webp`, at: 3 } })?.at === 3, "readAvatar: a tombstone and a photo are read");
  const photo = { path: `${UID}/${NAME}.jpg`, at: 10 };
  const newer = { path: `${UID}/zzzzzzzzzzzzzzzzzzzz.jpg`, at: 20 };
  const tomb = { path: null, at: 15 };
  check(A.mergeAvatar(photo, newer) === newer && A.mergeAvatar(newer, photo) === newer, "the newer at wins, both ways");
  check(A.mergeAvatar(photo, tomb) === tomb && A.mergeAvatar(newer, tomb) === newer, "a removal beats an older photo, a newer photo beats an older removal");
  check(A.mergeAvatar(photo, null) === photo && A.mergeAvatar(null, photo) === photo && A.mergeAvatar(null, null) === null, "a profile without the field (older app) never erases a known photo");
  check(A.sameAvatar(photo, { ...photo }) && !A.sameAvatar(photo, newer) && A.sameAvatar(null, null), "sameAvatar");
  const store = noComments(read("src/lib/store.ts"));
  const pull = store.slice(store.indexOf("async function pullProfile"), store.indexOf("const HIDDEN_OPS"));
  const push = store.slice(store.indexOf('if (op.t === "profile")'), store.indexOf('if (op.t === "trip")'));
  check(/decidePull\(state\.profile, \(data\?\.data \|\| null\) as Profile \| null, uid, HIDDEN_OPS\)/.test(pull) && /if \(next\) setProfile\(next\)/.test(pull) && /if \(push\) enqueue\(\{ t: "profile" \}\)/.test(pull), "store pullProfile applies decidePull as it is (run below)");
  check(/mergeBeforePush\(state\.profile, \(cur\?\.data \|\| null\) as Profile \| null, HIDDEN_OPS\)/.test(push) && push.indexOf("mergeBeforePush") < push.indexOf('from("profiles").upsert'), "store profile push applies mergeBeforePush before the upsert (run below)");
}

// ---------------------------------------------------------------- 4a. the pull and push decisions, run
section("4a · Profile pull / push decisions, run with the real tripLife helpers");
{
  const L = await import("../src/lib/tripLife.ts");
  const H = { log: L.hiddenLog, merge: L.mergeHidden, same: L.sameHidden };
  const P1 = `${UID}/${NAME}.jpg`;
  const P2 = `${UID}/zzzzzzzzzzzzzzzzzzzz.webp`;
  // an older app saved the profile later, without the avatar field: the photo is kept here and pushed back
  let r = A.decidePull({ uid: UID, updatedAt: 100, name: "A", avatar: { path: P1, at: 90 } }, { updatedAt: 200, name: "B" }, UID, H);
  check(r.next?.name === "B" && r.next?.avatar?.path === P1 && r.push === true, "older app wiped the field remotely (newer save): other fields taken, photo kept, pushed back");
  // remote tombstone newer than local photo, remote save newer
  r = A.decidePull({ uid: UID, updatedAt: 100, avatar: { path: P1, at: 90 } }, { updatedAt: 200, avatar: { path: null, at: 150 } }, UID, H);
  check(r.next?.avatar?.path === null && r.next?.avatar?.at === 150 && r.push === false, "a remote removal beats an older local photo, nothing to push");
  // remote tombstone newer by at, but local profile newer by updatedAt
  r = A.decidePull({ uid: UID, updatedAt: 300, name: "local", avatar: { path: P1, at: 90 } }, { updatedAt: 200, name: "remote", avatar: { path: null, at: 150 } }, UID, H);
  check(r.next?.name === "local" && r.next?.avatar?.path === null && r.push === true, "local newer by updatedAt, remote newer by at: local fields, remote removal, pushed");
  // local newer by updatedAt AND by at
  r = A.decidePull({ uid: UID, updatedAt: 300, avatar: { path: P2, at: 250 } }, { updatedAt: 200, avatar: { path: P1, at: 90 } }, UID, H);
  check(r.next === null && r.push === true, "local newer on both: kept as is, pushed");
  // remote newer by updatedAt, local newer by at (clock skew: the other phone's clock is ahead)
  r = A.decidePull({ uid: UID, updatedAt: 100, avatar: { path: P2, at: 500 } }, { updatedAt: 9_000, name: "skew", avatar: { path: P1, at: 400 } }, UID, H);
  check(r.next?.name === "skew" && r.next?.avatar?.path === P2 && r.push === true, "clock skew: remote save wins the profile, the photo with the larger at survives, repaired on the server");
  // equal: nothing
  r = A.decidePull({ uid: UID, updatedAt: 100, avatar: { path: P1, at: 90 } }, { updatedAt: 100, avatar: { path: P1, at: 90 } }, UID, H);
  check(r.next?.avatar?.path === P1 && r.push === false, "the same profile: nothing pushed");
  // no remote at all, local edited
  r = A.decidePull({ uid: UID, updatedAt: 100, avatar: { path: P1, at: 90 } }, null, UID, H);
  check(r.next === null && r.push === true, "no profile on the server yet: this one is pushed");
  // never edited locally, no remote
  r = A.decidePull({ uid: UID }, null, UID, H);
  check(r.next === null && r.push === false, "nothing anywhere: nothing happens");
  // removed trips still merged entry by entry with the photo
  r = A.decidePull({ uid: UID, updatedAt: 100, hiddenTrips: { t1: 50 } }, { updatedAt: 200, hiddenTrips: { t2: 60 }, avatar: { path: P1, at: 10 } }, UID, H);
  check(r.next?.hiddenTrips?.t1 === 50 && r.next?.hiddenTrips?.t2 === 60 && r.next?.avatar?.path === P1 && r.push === true, "removed trips merged entry by entry alongside the photo");
  // a corrupt remote avatar never replaces a valid local one
  r = A.decidePull({ uid: UID, updatedAt: 100, avatar: { path: P1, at: 90 } }, { updatedAt: 200, avatar: { path: "evil/../x.jpg", at: 9e15 } }, UID, H);
  check(r.next?.avatar?.path === P1 && r.push === true, "a malformed remote field is ignored (the valid photo kept and pushed back)");
  // push merge
  let m = A.mergeBeforePush({ updatedAt: 300, name: "x", avatar: { path: P1, at: 90 } }, { avatar: { path: null, at: 150 } }, H);
  check(m?.avatar?.path === null && m?.name === "x", "before a save: a newer removal on the server is taken (never brought back)");
  m = A.mergeBeforePush({ updatedAt: 300, avatar: { path: P2, at: 250 } }, { avatar: { path: P1, at: 90 } }, H);
  check(m === null, "before a save: this device's newer photo kept, nothing to merge");
  m = A.mergeBeforePush({ updatedAt: 300 }, { avatar: { path: P1, at: 90 }, hiddenTrips: { t: 5 } }, H);
  check(m?.avatar?.path === P1 && m?.hiddenTrips?.t === 5, "before a save: a photo set on another device (this one has no field) is kept");
}

// ---------------------------------------------------------------- 4d. the folder sweep
section("4d · Old files swept from one's own folder");
{
  const DAY = A.SWEEP_GRACE_MS;
  const now = Date.parse("2026-12-03T12:00:00Z");
  const iso = (ms) => new Date(ms).toISOString();
  const cur = { path: `${UID}/${NAME}.jpg`, at: now - 3 * DAY };
  const files = [
    { name: `${NAME}.jpg`, created_at: iso(now - 3 * DAY - 5) }, // current
    { name: "aaaaaaaaaaaaaaaaaaaa.jpg", created_at: iso(now - 10 * DAY) }, // old, left behind
    { name: "bbbbbbbbbbbbbbbbbbbb.webp", created_at: iso(now - 2 * DAY) }, // after the current photo: another device's newer one
    { name: "cccccccccccccccccccc.jpg", created_at: iso(now - 3600e3) }, // an hour old
    { name: "../dddddddddddddddddddd.jpg", created_at: iso(now - 10 * DAY) }, // not of this folder's shape
    { name: "eeeeeeeeeeeeeeeeeeee.jpg" }, // unknown age
    { name: ".emptyFolderPlaceholder", created_at: iso(now - 10 * DAY) },
  ];
  const t1 = A.sweepTargets(UID, files, cur, now);
  check(t1.length === 1 && t1[0] === `${UID}/aaaaaaaaaaaaaaaaaaaa.jpg`, "only the old file no profile uses: never the current one, a newer one, a young one, a foreign name, an unknown age");
  const t2 = A.sweepTargets(UID, files, { path: null, at: now - DAY - 10 }, now);
  check(t2.includes(`${UID}/${NAME}.jpg`) && t2.includes(`${UID}/aaaaaaaaaaaaaaaaaaaa.jpg`) && !t2.includes(`${UID}/cccccccccccccccccccc.jpg`), "after a removal: the removed photo and older files go, files younger than a day stay");
  const t3 = A.sweepTargets(UID, files, null, now);
  check(t3.length === 3 && !t3.includes(`${UID}/cccccccccccccccccccc.jpg`), "no photo field: files older than a day go");
  check(A.AVATAR_FOLDER_CAP === 10 && DAY === 86_400_000, "folder cap 10, one day of grace");
  const store = noComments(read("src/lib/store.ts"));
  const sw = store.slice(store.indexOf("export async function sweepAvatarFolder"));
  check(/sweepTargets\(uid, data, readAvatar\(state\.profile\), Date\.now\(\)\)/.test(sw) && /state\.session\?\.user\.id !== uid\) return/.test(sw) && /sweptFor === uid \|\| !current/.test(sw), "store sweep: own folder, re-read after listing, once per launch when a photo field exists");
  check(/void sweepAvatarFolder\(true\)/.test(store.slice(store.indexOf("async function pullProfile"))), "the sweep runs after the profile pull");
}

// ---------------------------------------------------------------- 4b. the picture on the phone
section("4b · Decoding, crop and encoding guards (avatarUpload.ts)");
const up = read("src/lib/avatarUpload.ts");
const upc = noComments(up);
{
  check(/isReadableType\(file\.type\)/.test(upc) && /AVATAR_MAX_INPUT/.test(upc) && /AVATAR_MAX_PIXELS/.test(upc), "SVG refused, > 40 MB refused before decoding, > 100 MP refused after reading the size");
  check(upc.indexOf("fillRect") > 0 && upc.indexOf("fillRect") < upc.indexOf("ctx.drawImage(img"), "transparent pictures: the dark base filled before drawing");
  check(/img\.decode\?\.\(\)/.test(upc) && /img\.onload/.test(upc), "img.decode() with the onload fallback");
  check(/revokeObjectURL/.test(upc) && /img\.src = ""/.test(upc) && /c\.width = c\.height = 0/.test(upc), "big bitmap released, object URL revoked, canvases emptied");
  check(/x\.drawImage\(base, 0, 0, side, side\)/.test(upc), "smaller fallback sides drawn from the 512 canvas, not from the source");
  check(/imageSmoothingQuality = "high"/.test(upc) && /canWebp/.test(upc) && /b\?\.type === "image\/webp"/.test(upc), "high-quality resize; WebP only when the canvas really encodes it");
  check(/cacheControl: A\.AVATAR_CACHE/.test(upc) && A.AVATAR_CACHE === "604800" && /upsert: false/.test(upc), "cacheControl 7 days, upsert: false (a new name every time)");
}

// ---------------------------------------------------------------- 4c. service worker
section("4c · The service worker never touches avatars");
{
  const sw = read("public/sw.js");
  const m = sw.match(/PHOTO_URL\s*=\s*(\/.*\/[a-z]*);/);
  const re = m ? eval(m[1]) : null;
  const url = `https://ifugaqjneprbtigvegeb.supabase.co/storage/v1/object/public/avatars/${UID}/${NAME}.jpg`;
  check(!!re && !re.test(url), "PHOTO_URL does not match an /avatars/ URL (HTTP cache only)");
}

// ---------------------------------------------------------------- 5. URL
section("5 · The public URL (only this account's own folder)");
{
  const base = "https://abc.supabase.co";
  const prof = { avatar: { path: `${UID}/${NAME}.jpg`, at: 9 } };
  check(A.avatarUrl(base, prof, UID) === `${base}/storage/v1/object/public/avatars/${UID}/${NAME}.jpg`, "exact public URL");
  check(A.avatarUrl(base + "/", prof, UID) === `${base}/storage/v1/object/public/avatars/${UID}/${NAME}.jpg`, "trailing slash of the base ignored");
  check(A.avatarUrl(base, {}, UID) === null && A.avatarUrl(base, { avatar: { path: null, at: 9 } }, UID) === null, "no field / removed → null (the initial)");
  check(A.avatarUrl(base, prof, UID2) === null && A.avatarUrl(base, prof, null) === null, "another account's path, or signed out → null");
  check(A.avatarUrl(base, { avatar: { path: `${UID}/../x.jpg`, at: 9 } }, UID) === null && A.avatarUrl(base, { avatar: { path: `${UID}/${NAME}.png`, at: 9 } }, UID) === null, "../ or a non jpg/webp name → null");
}

// ---------------------------------------------------------------- 6. initial
section("6 · The letter");
{
  check(A.initialOf("élodie") === "É" && A.initialOf("  marc") === "M" && A.initialOf("", "zoe@x.fr") === "Z" && A.initialOf("") === "" && A.initialOf(null, undefined) === "", "é → É, spaces trimmed, e-mail when no name, \"\" (the person mark) when nothing");
  check(A.initialOf("ßara") === "S" && A.initialOf("ǆemal") === "Ǆ" && A.initialOf("e\u0301lise") === "E\u0301", "one grapheme after upper-casing (ß → S, not SS); a combining accent kept");
  check(A.isPictograph("😀") && A.isPictograph("👩‍👩‍👧") && A.isPictograph("🇫🇷") && !A.isPictograph("A") && !A.isPictograph("É") && !A.isPictograph("7") && !A.isPictograph("李"), "emoji detected (centred by its line box), letters / digits / CJK not");
  const face = noComments(read("src/components/v3/Avatar.tsx"));
  check(/isPictograph\(letter\) \? " is-pic"/.test(face) && /className="av-who"/.test(face), "AvatarFace: is-pic for emoji, a person mark when there is no letter");
  check(A.initialOf("😀ana") === "😀" && A.initialOf("李雷") === "李" && A.initialOf("👩‍👩‍👧x") === "👩‍👩‍👧", "a whole emoji / grapheme, non-Latin letters");
}

// ---------------------------------------------------------------- 7. gate
section("7 · Who may change the photo now");
{
  const g = (o) => A.avatarGate({ configured: true, authReady: true, signedIn: true, online: true, ...o });
  check(g({ configured: false, signedIn: false }) === "unavailable" && g({ configured: false }) === "unavailable", "no server configured (« Sur cet appareil ») → nothing shown");
  check(g({ signedIn: false, authReady: false }) === "wait", "session still being read → wait (actions disabled)");
  check(g({ signedIn: false }) === "signin" && g({ signedIn: false, online: false }) === "signin", "no account → invite to sign in (no upload)");
  check(g({ online: false }) === "offline", "offline → says it needs a connection");
  check(g({}) === "ok", "signed in and online → ok");
  check(/gate === "offline"\) return t\("Il faut une connexion pour changer la photo\."\)/.test(upc) && /gate === "offline"\) return t\("Il faut une connexion pour retirer la photo\."\)/.test(upc), "set and remove refuse offline with a plain line");
  check(/gate !== "ok" \|\| !supabase\) return t\("Connectez-vous pour ajouter une photo"\)/.test(upc), "no account: no upload");
}

// ---------------------------------------------------------------- 8. errors
section("8 · Storage errors → plain lines");
{
  check(A.failOf({ message: "Bucket not found", statusCode: "404" }) === "missing" && A.failOf({ status: 404 }) === "missing", "before saas-17 (Bucket not found / 404) → « pas encore disponible »");
  check(A.failOf({ name: "TypeError", message: "Failed to fetch" }) === "network" && A.failOf({ message: "Load failed" }) === "network", "network down → needs a connection");
  check(A.failOf({ statusCode: 413, message: "Payload too large" }) === "too_big" && A.failOf({ message: "The object exceeded the maximum allowed size" }) === "too_big", "too big");
  check(A.failOf({ message: "mime type image/png is not supported" }) === "type" && A.failOf({ message: "something" }) === "other" && A.failOf(null) === "other", "type / anything else");
  check(/La photo de profil n'est pas encore disponible\. Réessayez plus tard\./.test(up), "the « not available yet » line exists");
}

// ---------------------------------------------------------------- 9. saas-17
section("9 · supabase/saas-17.sql");
{
  const sql = code(read("supabase/saas-17.sql"));
  check(/'public\.event_names'::regclass/.test(sql) && /trips_guard_deleted/.test(sql) && /Lancez d''abord supabase\/saas-16\.sql, puis ce fichier\./.test(sql), "requires saas-16 (event_names + trips_guard_deleted), French message");
  check(/insert into storage\.buckets[\s\S]*'avatars', 'avatars', true, 1048576, array\['image\/jpeg', 'image\/webp'\]\)[\s\S]*on conflict \(id\) do update/.test(sql), "bucket avatars: public, 1 MB, JPEG + WebP only, safe to run twice");
  const pols = [...sql.matchAll(/create policy "([^"]+)" on storage\.objects for (\w+) to (\w+)([\s\S]*?);/g)];
  check(pols.length === 4 && ["select", "insert", "update", "delete"].every((c) => pols.some((p) => p[2] === c)), "4 policies: select, insert, update, delete");
  check(pols.every((p) => p[3] === "authenticated" && /bucket_id = 'avatars'/.test(p[4]) && /\(storage\.foldername\(name\)\)\[1\] = \(select auth\.uid\(\)\)::text/.test(p[4])), "each: to authenticated, bucket avatars, folder = auth.uid()");
  check(!/\bto (anon|public)\b/.test(sql), "none to anon / public");
  check(pols.every((p) => new RegExp(`drop policy if exists "${p[1]}" on storage\\.objects;\\s*create policy "${p[1]}"`).test(sql)), "drop policy if exists before each create");
  check(/array_length\(storage\.foldername\(name\), 1\) = 1/.test(pols.find((p) => p[2] === "insert")[4]) && /storage\.extension\(name\)\) in \('jpg', 'webp'\)/.test(sql), "insert: one folder level, jpg / webp only");
  check(/raise exception 'Un bucket « avatars » privé existe déjà/.test(sql) && /select public into b from storage\.buckets where id = 'avatars'/.test(sql), "guard: an existing PRIVATE « avatars » bucket stops the file (never made public)");
  check(/name !~ '\^\[0-9a-f\]\{8\}/.test(sql) && /contient déjà des fichiers d''un autre usage/.test(sql), "guard: files of another shape in the bucket stop the file");
  check(/coalesce\(qual, ''\) ilike '%avatars%' or coalesce\(with_check, ''\) ilike '%avatars%'/.test(sql) && /policyname not in \('avatars owner read', 'avatars owner insert', 'avatars owner update', 'avatars owner delete'\)/.test(sql) && /D''autres règles touchent déjà le bucket « avatars »/.test(sql), "guard: any other rule mentioning avatars stops the file, named in the message");
  const iGuard = sql.indexOf("Un bucket « avatars » privé");
  check(iGuard > 0 && iGuard < sql.indexOf("insert into storage.buckets") && iGuard < sql.indexOf("create policy"), "the guards run before the bucket and the rules");
  check(/public\.my_avatar_files\(\) < 10/.test(pols.find((p) => p[2] === "insert")[4]) && /create or replace function public\.my_avatar_files\(\) returns integer\s*language plpgsql stable security invoker set search_path = ''/.test(sql) && /grant execute on function public\.my_avatar_files\(\) to authenticated/.test(sql) && /revoke all on function public\.my_avatar_files\(\) from public, anon/.test(sql), "insert: 10 files at most per folder, counted by an invoker plpgsql function (no self-referencing rule)");
  check(!pols.some((p) => /from storage\.objects/.test(p[4])), "no rule selects from storage.objects itself (infinite recursion)");
  check(/storage\.extension\(name\)\) in \('jpg', 'webp'\)/.test(pols.find((p) => p[2] === "update")[4].split("with check")[1] || ""), "update: the same jpg / webp check on the new name");
  check(/qual ilike '%avatars%' or with_check ilike '%avatars%'/.test(read("supabase/saas-17.sql")), "closing check lists EVERY rule mentioning avatars");
  check(/insert into public\.event_names \(name, lot\) values\s*\('avatar_set', 'avatar'\),\s*\('avatar_removed', 'avatar'\)\s*on conflict \(name\) do nothing/.test(sql), "event_names: avatar_set, avatar_removed (lot avatar)");
}

// ---------------------------------------------------------------- 10. wiring
section("10 · Wiring");
{
  const track = read("src/lib/track.ts");
  const apiTrack = read("api/track.ts");
  check(/"avatar_set" \| "avatar_removed"/.test(track) && /"avatar_set", "avatar_removed"/.test(apiTrack), "Step type and api/track.ts STEP_NAMES have both names");
  const set = upc.slice(upc.indexOf("export async function setAvatar"), upc.indexOf("export async function removeAvatar"));
  const iUp = set.indexOf(".upload(path");
  const iFail = set.indexOf("if (failure) return");
  check(iUp > 0 && iFail > iUp && set.indexOf("updateProfile(") > iFail && set.indexOf('track("avatar_set"') > iFail, "profile changed and avatar_set sent only after a successful upload (nothing half-saved)");
  check(set.indexOf("dropOld(") > set.indexOf("updateProfile(") && /uidNow\(\) !== uid/.test(set), "old file removed only after the profile; account changed during upload → new file removed");
  const rem = upc.slice(upc.indexOf("export async function removeAvatar"));
  check(rem.indexOf("dropOld(") > rem.indexOf("updateProfile(A.removePatch") && /track\("avatar_removed"\)/.test(rem), "removal: tombstone, avatar_removed, then the file");
  const drop = upc.slice(upc.indexOf("async function dropOld"), upc.indexOf("export async function setAvatar"));
  check(set.indexOf("await sweepAvatarFolder()") > 0 && set.indexOf("await sweepAvatarFolder()") < iUp, "the folder is swept before each upload (stays under its cap)");
  check(/const \{ error \} = await supabase\.storage\.from\(A\.AVATAR_BUCKET\)\.remove\(\[oldPath\]\)/.test(drop) && /if \(error\) return/.test(drop), "old file removal reads its result (a failure is left to the sweep)");
  check(/isOwnPath\(uid, oldPath\)/.test(drop) && /oldPath === keep/.test(drop) && /readAvatar\(getState\(\)\.profile\)\?\.path === oldPath/.test(drop), "old file: own folder only, never the new one, never one the profile still uses");
  const trips = read("src/components/v3/Trips.tsx");
  const acc = read("src/components/v3/AccountScreen.tsx");
  const wiz = read("src/components/v3/CreateWizard.tsx");
  const inv = read("src/components/v3/InviteTravellers.tsx");
  const conc = read("src/components/v3/Concierge.tsx");
  check(/useMyAvatar\(\)/.test(trips) && /"v3-av ac-av av"/.test(trips) && /<AvatarFace letter=\{initial\} src=\{avatarSrc\} \/>/.test(trips) && /aria-label=\{t\("Mon compte"\)\}/.test(trips), "Mes voyages « Mon compte »: photo or letter, aria-label kept");
  check(/useMyAvatar\(\)/.test(acc) && /"ac-mono av"/.test(acc) && /aria-label=\{t\("Changer la photo de profil"\)\}/.test(acc) && /accept="image\/\*"/.test(acc), "account header: the 64 px button with aria-label, image/* picker");
  check(/const me = useMyAvatar\(\)/.test(wiz) && /"ini av" \+ \(me\.src/.test(wiz) && /<span className="ini av" aria-hidden="true"><AvatarFace letter=\{initialOf\(p\)\} \/>/.test(wiz), "wizard: own chip with photo, others' letters in the new design");
  check((inv.match(/className="inv-ini av"/g) || []).length === 3 && !/className="inv-ini"/.test(inv) && /className="ini av"/.test(conc), "InviteTravellers (3) and Concierge bubbles use the new design (letters only)");
  const face = read("src/components/v3/Avatar.tsx");
  check(/alt=""/.test(face) && /object|av-img/.test(face), "photo decorative: alt=\"\"");
  const pro = read("src/lib/pro.ts");
  const del = pro.slice(pro.indexOf("export async function deleteMyAccount"), pro.indexOf("export type AiRow"));
  check(/from\("avatars"\)\.list\(uid/.test(del) && del.indexOf('from("avatars")') < del.indexOf('rpc("delete_my_account")'), "account deletion empties avatars/<uid>/ first (best effort)");
}

// ---------------------------------------------------------------- 11. CSS
section("11 · The bubble's CSS");
{
  const css = read("src/styles/avatar.css");
  const c = css.replace(/\/\*[\s\S]*?\*\//g, "");
  check(/\.av-l\s*\{[^}]*text-box: trim-both cap alphabetic/.test(c), "the letter's cap height is centred (text-box: trim-both cap alphabetic)");
  check(/@supports not \(text-box: trim-both cap alphabetic\)\s*\{\s*\.av-l \{ transform: translateY\(-0\.14em\); \}/.test(c), "fallback: the measured −0.14 em");
  const proRules = [...c.matchAll(/([^{}]*is-pro[^{}]*)\{([^}]*)\}/g)];
  check(proRules.length >= 2 && proRules.every((r) => !/--gold|gold/.test(r[2])) && /--pro\b/.test(c) && /--pro-ink/.test(c), "Pro: blue tokens --pro / --pro-ink, never gold");
  const noFocus = c.replace(/[^{}]*focus-visible[^{}]*\{[^}]*\}/g, "");
  check(!/--gold/.test(noFocus) && !/@keyframes/.test(c) && !/\bglow\b/.test(c), "no gold (except the app's existing keyboard focus ring), no keyframes, no glow");
  check(/\.ac-mono-wrap:has\(\.ac-mono-btn:focus-visible\)::after\s*\{[^}]*z-index: 3/.test(c) && /\.ac-mono-wrap:has\(\.ac-mono-btn\.is-pro:focus-visible\)::after \{ border-color: var\(--pro/.test(c) && /\.ac-mono-cam \{[^}]*z-index: 2/.test(c), "avatar focus ring drawn above the camera badge (Pro: blue)");
  check(/\.ac-photo-b \{ min-height: 44px; margin-block: -9px/.test(c) && /\.ac-photo-b:focus-visible > span \{ outline:/.test(c), "photo actions: 44 px touch height in 26 px of layout, focus ring hugging the words");
  check(/\.av-l\.is-pic \{ text-box: normal; transform: translate\(0\.06em, -0\.07em\)/.test(c) && /\.av-who \{/.test(c), "emoji untrimmed (its measured 0.06 em / -0.07 em nudge); the person mark styled");
  const shadows = [...c.matchAll(/box-shadow:([^;]+);/g)].map((m) => m[1].trim());
  check(shadows.length > 0 && shadows.every((s) => /^inset 0 1px 0 var\(--av-hi\)$/.test(s)), "only the 1 px inset highlight as a shadow");
  check(/prefers-reduced-motion: reduce/.test(c) && /:root\[data-theme="light"\]/.test(c) && /object-fit: cover/.test(c), "reduced motion, light tokens present (ORBES Trips has no light mode yet: not verified), photo object-fit: cover");
  check(/\.v3-av\.av, \.ac-mono\.av, \.cr-person \.ini\.av, \.inv-ini\.av/.test(c) && !/^\s*\.(v3-av|ac-mono|inv-ini|ini)\s*\{/m.test(c), "every bubble rule carries .av (nothing else that uses those classes changes)");
}

// ---------------------------------------------------------------- 12. English
section("12 · Texts · English for every t(\"…\") of this lot");
{
  const EN = {};
  for (const f of readdirSync(new URL("src/i18n/en/", ROOT))) Object.assign(EN, (await import(new URL(`src/i18n/en/${f}`, ROOT))).default);
  const found = new Set();
  const scan = (txt) => {
    for (const m of txt.matchAll(/\bt\("((?:[^"\\]|\\.)*)"/g)) found.add(JSON.parse(`"${m[1]}"`));
  };
  for (const f of ["src/lib/avatarUpload.ts", "src/components/v3/Avatar.tsx", "src/components/v3/AccountScreen.tsx"]) scan(read(f));
  try {
    const diff = execSync("git diff 7f9075e -- src", { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "ignore"] });
    scan(diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).join("\n"));
  } catch {
    /* the files above are checked anyway */
  }
  const lot = ["Changer la photo de profil", "Ajouter une photo", "Changer la photo", "Retirer la photo", "Envoi de la photo…", "Retrait…", "Photo de profil enregistrée", "Photo de profil retirée", "Connectez-vous pour ajouter une photo", "Il faut une connexion pour changer la photo.", "Il faut une connexion pour retirer la photo.", "Cette image ne peut pas être lue. Choisissez une photo JPEG ou PNG.", "Cette photo est trop lourde. Choisissez-en une autre.", "La photo de profil n'est pas encore disponible. Réessayez plus tard.", "La photo n'a pas pu être enregistrée. Réessayez."];
  const missing = [...found].filter((k) => !(k in EN));
  check(lot.every((k) => found.has(k)) && missing.length === 0, `${found.size} texts, the lot's 15 each with its English${missing.length ? ` — missing: ${missing.join(" | ")}` : ""}`);
}

// ---------------------------------------------------------------- 13. the face and the header
section("13 · AvatarFace and the header's behaviour");
{
  const face = noComments(read("src/components/v3/Avatar.tsx"));
  check(/useState<string \| null>\(null\)/.test(face) && /loaded === src/.test(face) && /failed !== src/.test(face), "state keyed by src (a new photo starts hidden again; a failed one falls back to the letter)");
  check(/img\?\.complete && img\.naturalWidth/.test(face) && /is-now/.test(face), "already cached: shown at once, no fade");
  check(face.indexOf('"av-l"') > 0 && face.indexOf('"av-l"') < face.indexOf("<img") && face.indexOf('"av-who"') < face.indexOf("<img"), "the letter (or person mark) is always under the photo (loading / failed)");
  const acc = noComments(read("src/components/v3/AccountScreen.tsx"));
  check(/const canAct = gate === "ok" \|\| gate === "offline" \|\| gate === "wait"/.test(acc) && /disabled=\{!!busy \|\| gate === "wait"\}/.test(acc), "header button kept offline and while the session loads (never swapped while focused)");
  check(/focusAdd\.current = true/.test(acc) && /addBtn\.current\?\.focus\(\)/.test(acc), "after « Retirer la photo » focus moves to « Ajouter une photo »");
  check(/pickedFrom\.current = from/.test(acc) && /focusAfter\.current = e \? "err" : "ok"/.test(acc) && /from === "avatar" \? avatarBtn\.current : how === "ok" \? changeBtn\.current : changeBtn\.current \|\| addBtn\.current/.test(acc) && /ref=\{avatarBtn\}/.test(acc) && /ref=\{changeBtn\}/.test(acc), "after an upload focus returns to the control that started it (« Changer la photo » after a text button)");
  check(/role="status"/.test(acc) && /className="ac-err ac-photo-err" role="alert"/.test(acc) && /file\.current\.value = ""/.test(acc), "busy line role=status, error role=alert, the same file can be picked again");
  check(/\?auth=signin/.test(acc) && /gate === "signin"/.test(acc), "no account: the existing sign-in entry");
}

console.log(`\n${passed} ok, ${failed} failed`);
if (failed) process.exit(1);
