// The profile photo on the phone (lot avatar): pick → centred square ≤ 512 px → JPEG/WebP ≤ 150 KB → bucket « avatars »
// (supabase/saas-17.sql) → profile.avatar. Nothing half-saved: the profile changes only after the upload succeeded.
// Before saas-17 runs the upload fails (« Bucket not found ») and a plain line says photos are not available yet.
import { supabase } from "./supabase";
import { getState, sweepAvatarFolder, toast, updateProfile } from "./store";
import { track } from "./track";
import { t } from "./i18n";
import * as A from "./avatar";

/** Can this person change the photo now? (read at render and again at tap time) */
export const myAvatarGate = (): A.Gate => {
  const s = getState();
  return A.avatarGate({ configured: !!supabase, authReady: s.authReady, signedIn: !!s.session, online: typeof navigator === "undefined" || navigator.onLine !== false });
};

const UNREADABLE = () => t("Cette image ne peut pas être lue. Choisissez une photo JPEG ou PNG.");
const TOO_BIG = () => t("Cette photo est trop lourde. Choisissez-en une autre.");
const MESSAGES: Record<A.AvatarFail, () => string> = {
  missing: () => t("La photo de profil n'est pas encore disponible. Réessayez plus tard."),
  network: () => t("Il faut une connexion pour changer la photo."),
  too_big: TOO_BIG,
  type: UNREADABLE,
  other: () => t("La photo n'a pas pu être enregistrée. Réessayez."),
};

/** Decodes a picture: img.decode(), with the onload fallback (Safari rejects decode() on big images while onload works) */
function decodeImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    let done = false;
    const ok = () => {
      if (done) return;
      done = true;
      resolve(img);
    };
    const ko = () => {
      if (done) return;
      done = true;
      reject(new Error("type"));
    };
    img.onload = () => (img.naturalWidth ? ok() : ko());
    img.onerror = ko;
    img.decoding = "async";
    img.src = url;
    img.decode?.().then(() => (img.naturalWidth ? ok() : undefined), () => undefined);
  });
}

const toBlob = (c: HTMLCanvasElement, type: string, q: number) =>
  new Promise<Blob | null>((resolve) => {
    try {
      c.toBlob((b) => resolve(b), type, q);
    } catch {
      resolve(null); // a tainted or unsupported canvas
    }
  });

/** Does this browser's canvas really encode WebP (Safari answers PNG)? */
let webpOk: boolean | null = null;
async function canWebp(): Promise<boolean> {
  if (webpOk !== null) return webpOk;
  const c = document.createElement("canvas");
  c.width = c.height = 2;
  const b = await toBlob(c, "image/webp", 0.8);
  c.width = 0;
  return (webpOk = b?.type === "image/webp");
}

/** The centred square of the picture, ≤ 512 px, as JPEG (or WebP when the canvas really encodes it), ≤ 150 KB.
 *  Throws Error("type") (unreadable) or Error("too_big"). EXIF orientation is applied by drawImage. */
export async function squareImage(file: File): Promise<Blob> {
  if (!A.isReadableType(file.type)) throw new Error("type");
  if (file.size > A.AVATAR_MAX_INPUT) throw new Error("too_big");
  const url = URL.createObjectURL(file);
  const canvases: HTMLCanvasElement[] = [];
  try {
    const img = await decodeImage(url);
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (w * h > A.AVATAR_MAX_PIXELS) throw new Error("too_big");
    const crop = A.squareCrop(w, h);
    if (!crop) throw new Error("type");
    // ONE canvas from the big picture, then the big bitmap is released at once
    const base = document.createElement("canvas");
    canvases.push(base);
    base.width = base.height = crop.out;
    const ctx = base.getContext("2d");
    if (!ctx) throw new Error("type");
    ctx.fillStyle = A.AVATAR_BG; // transparent PNG / GIF: over the bubble's dark base (JPEG has no alpha)
    ctx.fillRect(0, 0, crop.out, crop.out);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, crop.sx, crop.sy, crop.side, crop.side, 0, 0, crop.out, crop.out);
    img.src = "";
    URL.revokeObjectURL(url);
    const type = (await canWebp()) ? "image/webp" : "image/jpeg";
    // the smaller fallback sides are drawn from the 512 canvas, never from the source again
    const sized = new Map<number, HTMLCanvasElement>([[crop.out, base]]);
    const at = (side: number) => {
      let c = sized.get(side);
      if (!c) {
        c = document.createElement("canvas");
        canvases.push(c);
        c.width = c.height = side;
        const x = c.getContext("2d");
        if (!x) return null;
        x.imageSmoothingEnabled = true;
        x.imageSmoothingQuality = "high";
        x.drawImage(base, 0, 0, side, side);
        sized.set(side, c);
      }
      return c;
    };
    const blob = await A.encodeUnder(async (side, q) => {
      const c = at(side);
      if (!c) return null;
      const b = await toBlob(c, type, q);
      return b && A.extOf(b.type) ? b : null;
    }, crop.out);
    if (!blob) throw new Error("type");
    return blob;
  } finally {
    URL.revokeObjectURL(url);
    for (const c of canvases) c.width = c.height = 0; // iOS keeps canvas memory until resized
  }
}

const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const uidNow = () => getState().session?.user.id || null;

/** Removes an old photo file, best effort: only one of this account's folder, never the current one. A removal that
 *  fails (connection lost, server error) leaves the file to the folder sweep (store.ts sweepAvatarFolder), which runs at
 *  the next launch and before the next upload. */
async function dropOld(uid: string, oldPath: string | null | undefined, keep: string | null) {
  if (!supabase || !oldPath || !A.isOwnPath(uid, oldPath) || oldPath === keep) return;
  // the merged profile may still point at it (another device's change pulled meanwhile)
  if (A.readAvatar(getState().profile)?.path === oldPath) return;
  try {
    const { error } = await supabase.storage.from(A.AVATAR_BUCKET).remove([oldPath]);
    if (error) return; // left to the sweep
  } catch {
    /* left to the sweep */
  }
}

/** The whole change; returns null, or the plain error line to show */
export async function setAvatar(file: File): Promise<string | null> {
  const gate = myAvatarGate();
  if (gate === "offline") return t("Il faut une connexion pour changer la photo.");
  if (gate !== "ok" || !supabase) return t("Connectez-vous pour ajouter une photo");
  const uid = uidNow();
  if (!uid || !A.UID_RE.test(uid)) return t("Connectez-vous pour ajouter une photo");
  if (file.size > A.AVATAR_MAX_INPUT) return TOO_BIG();
  let blob: Blob;
  try {
    blob = await squareImage(file);
  } catch (e) {
    return (e as Error).message === "too_big" ? TOO_BIG() : UNREADABLE();
  }
  const ext = A.extOf(blob.type);
  if (!ext) return UNREADABLE();
  const path = A.avatarPath(uid, A.randomName(randomBytes), ext);
  // old files left behind are removed first, so the folder stays under its cap (supabase/saas-17.sql)
  await sweepAvatarFolder();
  let failure: A.AvatarFail | null = null;
  try {
    const { error } = await supabase.storage.from(A.AVATAR_BUCKET).upload(path, blob, { contentType: blob.type, cacheControl: A.AVATAR_CACHE, upsert: false });
    if (error) failure = A.failOf(error as { message?: string; statusCode?: string | number; status?: number });
  } catch (e) {
    failure = A.failOf(e as { message?: string });
  }
  // nothing else changes when the upload failed (profile untouched)
  if (failure) return MESSAGES[failure]();
  // signed out, or another account, during the upload: the new file is removed, the profile untouched
  if (uidNow() !== uid) {
    void supabase.storage.from(A.AVATAR_BUCKET).remove([path]).catch(() => undefined);
    return t("La photo n'a pas pu être enregistrée. Réessayez.");
  }
  const old = A.readAvatar(getState().profile);
  updateProfile(A.setPatch(path, Date.now(), old));
  track("avatar_set", old?.path ? "replace" : "first");
  await dropOld(uid, old?.path, path);
  toast(t("Photo de profil enregistrée"));
  return null;
}

/** Removes the photo (the initial shows again); returns null, or the plain error line to show */
export async function removeAvatar(): Promise<string | null> {
  const gate = myAvatarGate();
  if (gate === "offline") return t("Il faut une connexion pour retirer la photo.");
  if (gate !== "ok" || !supabase) return t("Connectez-vous pour ajouter une photo");
  const uid = uidNow();
  const old = A.readAvatar(getState().profile);
  if (!uid || !old?.path) return null;
  updateProfile(A.removePatch(Date.now(), old));
  track("avatar_removed");
  await dropOld(uid, old.path, null);
  toast(t("Photo de profil retirée"));
  return null;
}
