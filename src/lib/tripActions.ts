// Renaming, deleting, leaving and hiding a trip (lot trips, Dec 2026) — the rules are in tripLife.ts.
// - Rename: anyone who can edit the trip, at any time (a free trip locked after its validation too: renaming is the one
//   thing the lock allows, so this file never asks for Pro). One field, the title, synced like any field.
// - Delete (its owner): a soft delete written through the normal field merge (every device and every traveller hides
//   it), restorable for 30 days from « Voyages supprimés ». Never a row deleted, never the free AI preparation given back.
// - Leave (a traveller): their own trip_members row; the others keep the trip.
// - Hide (the two code trips): this account's list only (profile.hiddenTrips), synced across its devices.
// Every action reads its guard again when it runs (a role or a trip may have changed since the menu opened).
import { useMemo } from "react";
import { baseTrip, canEditTrip, forgetTripHere, forgetTripNotesHere, getState, onStoreChange, pull, toast, tripHeldHere, updateProfile, updateTrip, useCanEdit, useStore } from "./store";
import { removePerson } from "./share";
import { preparingHere, stopPrepare } from "./draft";
import { deleteOffline, offlineTrip } from "./offline";
import { track } from "./track";
import { supabase } from "./supabase";
import { openHome, openShare } from "../components/v3/nav";
import { t } from "./i18n";
import { CODE_TRIP_IDS, cleanTitle, deletedPatch, hiddenLog, hiddenOf, isCodeTrip, isDeleted, removedList, restorable, restoredPatch, titleProblem, tripActions, TITLE_MAX, type TripEnd } from "./tripLife";

export type Where = "card" | "settings" | "share";

// ---------- messages: in the trip, the app's toasts; on « Mes voyages » (no toaster there), its own notice ----------
type NoticeListener = (msg: string) => void;
const noticeListeners = new Set<NoticeListener>();
let noticeQueue: { msg: string; at: number }[] = [];
/** `home`: the screen is going to « Mes voyages » (the message waits for it, 10 s at most) */
export function notice(msg: string, home = false) {
  if (noticeListeners.size) noticeListeners.forEach((l) => l(msg));
  else if (home) noticeQueue.push({ msg, at: Date.now() });
  else toast(msg);
}
export function onNotice(l: NoticeListener): () => void {
  noticeListeners.add(l);
  const now = Date.now();
  const q = noticeQueue.filter((x) => now - x.at < 10_000);
  noticeQueue = [];
  q.forEach((x) => l(x.msg));
  return () => {
    noticeListeners.delete(l);
  };
}

/** The trip open in the app is gone (deleted, left, removed from the list): « Mes voyages », « Partager » closed */
function leaveTripScreen(id: string) {
  if (getState().tripId !== id) return false;
  openShare(false);
  openHome(true, false);
  return true;
}
/** The offline pack on this phone belongs to this trip: removed (one pack at a time) */
export function forgetOfflineIfFor(id: string) {
  if (offlineTrip() === id) void deleteOffline().catch(() => undefined);
}
const titleOf = (id: string) => baseTrip(id).title;
const ownerOnly = () => new Error(t("Seul le propriétaire du voyage peut faire cela."));

/** The message for a name that cannot be saved, or null */
export function titleError(raw: string): string | null {
  const p = titleProblem(raw);
  return p === "empty" ? t("Donnez un nom au voyage.") : p === "long" ? t("{n} caractères au maximum.", { n: TITLE_MAX }) : null;
}

/** Renames a trip (its title only). Throws the message to show when it cannot. */
export function renameTrip(id: string, raw: string, where: Where) {
  const err = titleError(raw);
  if (err) throw new Error(err);
  const s = getState();
  // the same rule as the menu (useCanEdit)
  const canEdit = canEditTrip(id);
  if (!tripActions({ id, role: s.roles[id], member: s.member === true, canEdit }).rename || isDeleted(s.trips[id])) throw new Error(t("Vous ne pouvez pas modifier ce voyage."));
  const title = cleanTitle(raw);
  if (title === titleOf(id)) return;
  // exactly one field: the subtitle and the short code of the map's top bar stay as they are
  updateTrip(id, { title });
  track("trip_renamed", where, id);
  notice(t("Voyage renommé"));
}

const deletedHere = new Set<string>();
/** Deletes a trip for everyone (its owner only): hidden on every device, restorable for 30 days */
export async function deleteTrip(id: string, where: Where): Promise<void> {
  const s = getState();
  if (isCodeTrip(id) || s.roles[id] !== "owner") throw ownerOnly();
  if (isDeleted(s.trips[id])) return;
  deletedHere.add(id);
  track("trip_deleted", where, id);
  updateTrip(id, deletedPatch(Date.now()));
  if (preparingHere(id)) stopPrepare();
  // its public link closed (at once when online, else at the next start or when the connection comes back; saas-16.sql
  // also closes it on the server when the deletion arrives)
  closeLinkSoon(id);
  forgetOfflineIfFor(id);
  forgetTripHere(id, { drop: false });
  const home = leaveTripScreen(id);
  notice(t("Voyage supprimé. Vous pouvez le restaurer pendant 30 jours."), home);
}

// ---------- the public link of a deleted trip: closed, again until it is (a deletion made offline) ----------
const LINK_KEY = "orbes.linkclose.v1";
const linksToClose = (): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(LINK_KEY) || "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};
const saveLinksToClose = (ids: string[]) => {
  try {
    if (ids.length) localStorage.setItem(LINK_KEY, JSON.stringify(ids));
    else localStorage.removeItem(LINK_KEY);
  } catch {
    /* ignore */
  }
};
function closeLinkSoon(id: string) {
  const ids = linksToClose();
  if (!ids.includes(id)) saveLinksToClose([...ids, id]);
  void closeLinks();
}
let closing = false;
/** Closes the public links still waiting (restoring a trip never reopens its link: it stays in the list until closed) */
async function closeLinks() {
  if (closing || !supabase || !getState().session || (typeof navigator !== "undefined" && navigator.onLine === false)) return;
  closing = true;
  try {
    for (const id of linksToClose()) {
      const { error } = await supabase.rpc("close_trip_link", { p_trip: id });
      // closed, or no longer this account's to close (left, another account signed in): out of the list
      if (!error || error.code === "42501") saveLinksToClose(linksToClose().filter((x) => x !== id));
    }
  } catch {
    /* tried again later */
  } finally {
    closing = false;
  }
}

/** Restores a deleted trip (its owner, within 30 days) */
export function restoreTrip(id: string) {
  const s = getState();
  if (isCodeTrip(id) || s.roles[id] !== "owner") throw ownerOnly();
  if (!restorable(s.trips[id], Date.now())) throw new Error(t("Ce voyage ne peut plus être restauré."));
  deletedHere.delete(id);
  updateTrip(id, restoredPatch());
  track("trip_restored", "deleted", id);
  notice(t("Voyage restauré"));
}

/** Leaves a trip shared with this account (an editor or a reader): the others keep it. Online only. */
export async function leaveTrip(id: string, where: Where): Promise<void> {
  const s = getState();
  const role = s.roles[id];
  const me = s.session?.user.id;
  if (isCodeTrip(id) || (role !== "editor" && role !== "viewer") || !me) throw new Error(t("Vous ne pouvez pas quitter ce voyage."));
  if (!supabase || (typeof navigator !== "undefined" && navigator.onLine === false)) throw new Error(t("Pas de connexion au serveur. Réessayez une fois en ligne."));
  await removePerson(id, me);
  track("trip_left", where, id);
  forgetOfflineIfFor(id);
  forgetTripHere(id, { drop: true });
  const home = leaveTripScreen(id);
  notice(t("Vous avez quitté le voyage"), home);
  void pull();
}

/** Removes a code trip from this account's list (synced to its devices); nothing is deleted anywhere */
export function hideTrip(id: string, where: Where) {
  if (!isCodeTrip(id)) throw new Error(t("Vous ne pouvez pas retirer ce voyage."));
  const profile = getState().profile;
  if (Object.prototype.hasOwnProperty.call(hiddenOf(profile), id)) return;
  // a dated entry (merged entry by entry with the other devices' saves, see tripLife.hiddenLog)
  updateProfile({ hiddenTrips: { ...hiddenLog(profile), [id]: Date.now() } });
  track("trip_hidden", where, id);
  const home = leaveTripScreen(id);
  notice(t("Voyage retiré de votre liste"), home);
}

/** Puts a trip removed from the list back */
export function unhideTrip(id: string) {
  const profile = getState().profile;
  if (!Object.prototype.hasOwnProperty.call(hiddenOf(profile), id)) return;
  // put back at this time (a dated entry, so that an older save of another device cannot remove it again)
  updateProfile({ hiddenTrips: { ...hiddenLog(profile), [id]: -Date.now() } });
  track("trip_restored", "hidden", id);
  notice(t("Voyage remis dans votre liste"));
}

// ---------- trips deleted elsewhere (another device of the owner, or the owner for a traveller) ----------
let watching = false;
/** Called once at start: frees what this phone keeps of deleted trips, and follows the deletions made elsewhere */
export function watchTrips() {
  if (watching) return;
  watching = true;
  let prev = getState().trips;
  const now = Date.now();
  for (const id of Object.keys(prev)) {
    if (!isDeleted(prev[id])) continue;
    // past the 30 days: what only this phone kept of it (« Demander au carnet », the invitation draft) goes too
    if (!restorable(prev[id], now)) forgetTripNotesHere(id);
    // a trip deleted while some of its changes were still waiting: freed now that they could leave (next start)
    if (!tripHeldHere(id)) continue;
    forgetOfflineIfFor(id);
    forgetTripHere(id, { drop: false });
  }
  // the public links of trips deleted offline: closed now, or when the connection comes back
  void closeLinks();
  if (typeof window !== "undefined") window.addEventListener("online", () => void closeLinks());
  let signedIn = !!getState().session;
  onStoreChange(() => {
    // signed in (the session comes after the start): the links still waiting are closed
    if (!signedIn && getState().session) void closeLinks();
    signedIn = !!getState().session;
    const cur = getState().trips;
    if (cur === prev) return;
    const before = prev;
    prev = cur;
    for (const id of Object.keys(cur)) {
      if (!isDeleted(cur[id])) {
        deletedHere.delete(id);
        continue;
      }
      if (isDeleted(before[id]) || deletedHere.has(id)) continue;
      // deleted on another device, or by its owner
      if (preparingHere(id)) stopPrepare();
      forgetOfflineIfFor(id);
      forgetTripHere(id, { drop: false });
      if (!before[id]) continue;
      if (leaveTripScreen(id)) {
        const title = titleOf(id);
        notice(getState().roles[id] === "owner" ? t("«\u00a0{title}\u00a0» a été supprimé sur un autre appareil.", { title }) : t("«\u00a0{title}\u00a0» a été supprimé par son propriétaire.", { title }), true);
      }
    }
  });
}

// ---------- hooks for the screens ----------
/** What this account can do with this trip (« … » menu, « Ce voyage ») */
export function useTripActions(id: string): { rename: boolean; end: TripEnd | null } {
  const signedIn = useStore((s) => !!s.session);
  const role = useStore((s) => s.roles[id]);
  const member = useStore((s) => s.member === true);
  const canEdit = useCanEdit(id);
  return useMemo(() => (signedIn ? tripActions({ id, role, member, canEdit }) : { rename: false, end: null }), [signedIn, id, role, member, canEdit]);
}

export type RemovedTrips = { deleted: { id: string; title: string; deletedAt: number; left: number }[]; hidden: { id: string; title: string; at: number }[] };
/** « Voyages supprimés »: the deleted trips this account can restore, and the trips it removed from its list */
export function useRemovedTrips(): RemovedTrips {
  const trips = useStore((s) => s.trips);
  const roles = useStore((s) => s.roles);
  const hiddenRaw = useStore((s) => s.profile.hiddenTrips);
  const member = useStore((s) => s.member === true);
  const signedIn = useStore((s) => !!s.session);
  return useMemo(() => {
    if (!signedIn) return { deleted: [], hidden: [] };
    const r = removedList({ records: trips, roles, hidden: hiddenOf({ hiddenTrips: hiddenRaw }), codeIds: CODE_TRIP_IDS, member, now: Date.now() });
    return {
      deleted: r.deleted.map((x) => ({ ...x, title: titleOf(x.id) })),
      hidden: r.hidden.map((x) => ({ ...x, title: titleOf(x.id) })),
    };
  }, [trips, roles, hiddenRaw, member, signedIn]);
}
