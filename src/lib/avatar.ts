// The profile photo (lot avatar, Dec 2026): pure rules, no imports, so scripts/avatar-sim.mjs runs them as they are.
// The photo is a centred square, at most 512 px, under 150 KB, in the public bucket « avatars » (supabase/saas-17.sql)
// at <user id>/<random>.jpg|webp (a new random name on every change: no stale cache). Its path rides in the profile
// (profile.avatar = { path, at }); a removal is { path: null, at } so it beats an older photo from another device.

export const AVATAR_BUCKET = "avatars";
/** output side (px) */
export const AVATAR_PX = 512;
/** target size, well under the bucket's 1 MB */
export const AVATAR_MAX_BYTES = 150_000;
/** bigger files are refused before decoding */
export const AVATAR_MAX_INPUT = 40 * 1024 * 1024;
/** bigger pictures are refused after reading their size (memory of older phones) */
export const AVATAR_MAX_PIXELS = 100_000_000;
/** fill under transparent pictures (JPEG has no alpha): the bubble's dark base */
export const AVATAR_BG = "#1b1a18";
/** browser / CDN cache of a photo: 7 days (names are unique, a removed photo does not stay cached for a year) */
export const AVATAR_CACHE = "604800";

/** path null = removed (a tombstone, wins by `at`) */
export type AvatarRef = { path: string | null; at: number };

/** SVG may taint the canvas: refused before decoding; "" (type unknown) is allowed, decoding decides */
export const isReadableType = (type: string) => (type || "").toLowerCase() !== "image/svg+xml";

/** The centred square of a w×h picture, and the side it is drawn at (never upscaled); null when degenerate */
export function squareCrop(w: number, h: number): { sx: number; sy: number; side: number; out: number } | null {
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) return null;
  const W = Math.floor(w);
  const H = Math.floor(h);
  const side = Math.min(W, H);
  return { sx: Math.floor((W - side) / 2), sy: Math.floor((H - side) / 2), side, out: Math.min(AVATAR_PX, side) };
}

/** qualities tried in order, then a smaller side if still too big */
export const QUALITIES = [0.84, 0.76, 0.68, 0.6, 0.5];
export const FALLBACK_SIDES = [384, 256];

/** The first encoding at most `max` bytes: side × each quality, then each smaller fallback side × each quality */
export async function encodeUnder(encode: (side: number, q: number) => Promise<Blob | null>, side: number, max = AVATAR_MAX_BYTES): Promise<Blob | null> {
  const sides = [side, ...FALLBACK_SIDES.filter((s) => s < side)];
  for (const s of sides)
    for (const q of QUALITIES) {
      const b = await encode(s, q);
      if (b && b.size > 0 && b.size <= max) return b;
    }
  return null;
}

/** the file extension of an encoded photo (PNG and anything else: never uploaded) */
export const extOf = (type: string): "jpg" | "webp" | null => (type === "image/jpeg" ? "jpg" : type === "image/webp" ? "webp" : null);

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
/** 20 characters [a-z0-9]; `bytes` gives random bytes (crypto.getRandomValues in the app) */
export function randomName(bytes: (n: number) => Uint8Array): string {
  const b = bytes(20);
  let out = "";
  for (let i = 0; i < 20; i++) out += ALPHABET[(b[i] ?? 0) % 36];
  return out;
}

export const UID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const PATH_RE = /^([0-9a-f-]{36})\/([a-z0-9]{12,40})\.(jpg|webp)$/;
/** `<uid>/<name>.<ext>`; throws on a bad uid or name */
export function avatarPath(uid: string, name: string, ext: "jpg" | "webp"): string {
  if (!UID_RE.test(uid)) throw new Error("bad uid");
  if (!/^[a-z0-9]{12,40}$/.test(name)) throw new Error("bad name");
  if (ext !== "jpg" && ext !== "webp") throw new Error("bad ext");
  return `${uid}/${name}.${ext}`;
}
/** a well-formed photo path inside this account's own folder */
export function isOwnPath(uid: string | null | undefined, path: unknown): path is string {
  if (!uid || typeof path !== "string") return false;
  const m = PATH_RE.exec(path);
  return !!m && m[1] === uid;
}

/** The profile's avatar field, or null (missing, or a shape this app does not know) */
export function readAvatar(profile: Record<string, unknown> | null | undefined): AvatarRef | null {
  const a = profile?.avatar as { path?: unknown; at?: unknown } | null | undefined;
  if (!a || typeof a !== "object" || Array.isArray(a)) return null;
  const at = a.at;
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return null;
  if (a.path === null) return { path: null, at };
  if (typeof a.path === "string" && PATH_RE.test(a.path)) return { path: a.path, at };
  return null;
}
/** a change always comes after the one it replaces, even when this phone's clock is behind */
export const nextAt = (old: AvatarRef | null, now: number) => Math.max(now, (old?.at ?? 0) + 1);
export const setPatch = (path: string, now: number, old: AvatarRef | null) => ({ avatar: { path, at: nextAt(old, now) } as AvatarRef });
export const removePatch = (now: number, old: AvatarRef | null) => ({ avatar: { path: null, at: nextAt(old, now) } as AvatarRef });
/** Two devices' avatar fields: the larger `at` wins; a missing field (older app) never erases a known one */
export function mergeAvatar(a: AvatarRef | null, b: AvatarRef | null): AvatarRef | null {
  if (!a) return b;
  if (!b) return a;
  return b.at > a.at ? b : a;
}
export const sameAvatar = (a: AvatarRef | null, b: AvatarRef | null) => (a?.path ?? null) === (b?.path ?? null) && (a?.at ?? 0) === (b?.at ?? 0);

/** The public URL of this account's photo (null = show the initial): only a path of its own folder becomes a URL */
export function avatarUrl(base: string, profile: Record<string, unknown> | null | undefined, uid: string | null | undefined): string | null {
  const a = readAvatar(profile);
  if (!a?.path || !uid || !isOwnPath(uid, a.path)) return null;
  const [folder, file] = a.path.split("/");
  return `${base.replace(/\/+$/, "")}/storage/v1/object/public/${AVATAR_BUCKET}/${encodeURIComponent(folder)}/${encodeURIComponent(file)}`;
}

/** The first grapheme of a string (Intl.Segmenter; code points where it is missing) */
function firstGrapheme(s: string): string | undefined {
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment: (s: string) => Iterable<{ segment: string }> } }).Segmenter;
  if (Seg) {
    for (const g of new Seg(undefined, { granularity: "grapheme" }).segment(s)) return g.segment;
    return undefined;
  }
  return Array.from(s)[0];
}
/** The letter: the first grapheme of the first name given (name, then e-mail), upper-cased, ONE grapheme (ß → S, not SS);
 *  "" when there is none (the bubble then shows a neutral person mark, never a stray dot) */
export function initialOf(...candidates: (string | null | undefined)[]): string {
  for (const c of candidates) {
    const s = (c || "").trim();
    if (!s) continue;
    const first = firstGrapheme(s);
    if (first) return firstGrapheme(first.toLocaleUpperCase()) || first;
  }
  return "";
}
/** An emoji or pictograph (centred by its line box: the cap-height trim is for letters and digits) */
export const isPictograph = (letter: string) => /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(letter);

/** Can this person change the photo now? */
export type Gate = "ok" | "signin" | "offline" | "wait" | "unavailable";
export function avatarGate(o: { configured: boolean; authReady: boolean; signedIn: boolean; online: boolean }): Gate {
  if (!o.configured) return "unavailable";
  if (!o.signedIn) return o.authReady ? "signin" : "wait";
  if (!o.online) return "offline";
  return "ok";
}

/** A storage error → which plain message */
export type AvatarFail = "missing" | "network" | "too_big" | "type" | "other";
export function failOf(e: { message?: string; statusCode?: string | number; status?: number; name?: string } | null | undefined): AvatarFail {
  if (!e) return "other";
  const msg = String(e.message || "");
  const code = Number(e.statusCode ?? e.status ?? 0);
  if (code === 413 || /exceed|too large|maximum allowed size/i.test(msg)) return "too_big";
  if (/mime|invalid.*type/i.test(msg)) return "type";
  if (/bucket not found|not found/i.test(msg) || code === 404) return "missing";
  if (/fetch|network|failed to|load failed/i.test(msg)) return "network";
  return "other";
}

// ---------------------------------------------------------------- profile sync (pure; store.ts applies the result)
type Prof = Record<string, unknown> & { uid?: string; updatedAt?: number };
/** The trips-removed-from-the-list helpers of tripLife.ts, passed in so this file keeps no imports */
export type HiddenOps = {
  log: (p: Record<string, unknown> | null | undefined) => Record<string, number>;
  merge: (a: Record<string, number>, b: Record<string, number>) => Record<string, number>;
  same: (a: Record<string, number>, b: Record<string, number>) => boolean;
};
/** The profile with this photo field (none: no field) */
export function withAvatar<P extends Prof>(p: P, av: AvatarRef | null): P {
  const out = { ...p } as P & { avatar?: AvatarRef };
  if (av) out.avatar = av;
  else delete out.avatar;
  return out;
}
/** The profile with this map of trips removed from the list (none: no field) */
export function withHiddenLog<P extends Prof>(p: P, h: Record<string, number>): P {
  const out = { ...p } as P & { hiddenTrips?: Record<string, number> };
  if (Object.keys(h).length) out.hiddenTrips = h;
  else delete out.hiddenTrips;
  return out;
}
/** What a pull of the saved profile does: `next` = the profile to keep on this device (null: unchanged), `push` = this
 *  device must save it back (it holds something the server lacks). The whole profile follows `updatedAt` (latest save
 *  wins); the photo follows its own `at` and the removed trips their own entries, so neither is ever lost or brought back. */
export function decidePull<P extends Prof>(local: P, raw: P | null, uid: string, h: HiddenOps): { next: P | null; push: boolean } {
  const av = mergeAvatar(readAvatar(local), readAvatar(raw));
  const remote = raw ? withAvatar(raw, av) : null;
  const hid = h.merge(h.log(local), h.log(remote));
  const rAt = remote ? Number(remote.updatedAt) || 0 : 0;
  if (remote && (!local.updatedAt || rAt >= local.updatedAt))
    return { next: withHiddenLog({ ...remote, uid } as P, hid), push: !h.same(hid, h.log(remote)) || !sameAvatar(av, readAvatar(raw)) };
  if (local.updatedAt && (!remote || rAt < local.updatedAt)) {
    const changed = !h.same(hid, h.log(local)) || !sameAvatar(av, readAvatar(local));
    return { next: changed ? withAvatar(withHiddenLog(local, hid), av) : null, push: true };
  }
  return { next: null, push: false };
}
/** Before a save: the server's removed trips and photo merged into this device's profile (null: nothing to merge) */
export function mergeBeforePush<P extends Prof>(local: P, server: P | null, h: HiddenOps): P | null {
  let out: P = local;
  const hid = h.merge(h.log(local), h.log(server));
  if (!h.same(hid, h.log(local))) out = withHiddenLog(out, hid);
  const av = mergeAvatar(readAvatar(local), readAvatar(server));
  if (!sameAvatar(av, readAvatar(local))) out = withAvatar(out, av);
  return out === local ? null : out;
}

// ---------------------------------------------------------------- the folder sweep (old files left behind)
/** files younger than this are never swept (another device may have uploaded one it has not saved in the profile yet;
 *  a day also covers any phone clock error) */
export const SWEEP_GRACE_MS = 24 * 3600 * 1000;
/** at most this many files in a folder (supabase/saas-17.sql refuses the next upload): the sweep runs first */
export const AVATAR_FOLDER_CAP = 10;
/** The files of this account's folder that no profile points at any more: neither the current photo, nor uploaded after
 *  the current photo's date (another device's newer change), nor younger than a day. Names only, of this folder. */
export function sweepTargets(uid: string, files: readonly { name?: unknown; created_at?: unknown }[], current: AvatarRef | null, now: number): string[] {
  const out: string[] = [];
  for (const f of files) {
    if (typeof f?.name !== "string") continue;
    const path = `${uid}/${f.name}`;
    if (!isOwnPath(uid, path) || path === current?.path) continue;
    const made = typeof f.created_at === "string" ? Date.parse(f.created_at) : NaN;
    if (!Number.isFinite(made)) continue; // unknown age: kept
    if (now - made < SWEEP_GRACE_MS) continue;
    if (current && made > current.at) continue;
    out.push(path);
  }
  return out;
}
