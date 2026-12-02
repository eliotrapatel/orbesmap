// A trip's life in « Mes voyages » (lot trips, Dec 2026): renamed by whoever can edit it (a free trip locked after its
// validation too: the title is the one thing the lock allows), deleted by its owner (a soft delete, restorable for
// 30 days), left by a traveller, and — for the two trips written in the code — removed from this account's list only.
// Pure rules, no runtime import: scripts/trips-sim.mjs reads this file directly.

/** The two trips written in the code (src/data/trips/): never deleted, never left, only hidden from one account */
export const CODE_TRIP_IDS = ["sha-2026", "gz-2026"] as const;
export const isCodeTrip = (id: string) => (CODE_TRIP_IDS as readonly string[]).includes(id);

/** A trip's name: at most this many characters (code points, an emoji counts as one) */
export const TITLE_MAX = 80;
/** A deleted trip can be restored by its owner for this many days (after that it simply stays hidden) */
export const RESTORE_DAYS = 30;
const DAY = 864e5;

/** The name as it is saved: control characters become spaces, runs of spaces one space, no space at the ends */
export function cleanTitle(raw: string): string {
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
/** null when the name can be saved; "empty" (nothing but spaces) or "long" (more than TITLE_MAX characters) */
export function titleProblem(raw: string): "empty" | "long" | null {
  const c = cleanTitle(raw);
  if (!c) return "empty";
  if ([...c].length > TITLE_MAX) return "long";
  return null;
}

export type TripRole = "owner" | "editor" | "viewer" | undefined;
export type TripEnd = "delete" | "leave" | "hide";
/**
 * What the « … » menu and « Ce voyage » offer for one trip. The lock of a free validated trip is deliberately not an
 * input: renaming is allowed on it.
 *   code trip         → « Retirer de ma liste » (never deleted nor left), rename when this account can edit it
 *   owner             → « Supprimer », rename
 *   editor            → « Quitter ce voyage », rename
 *   viewer            → « Quitter ce voyage », no rename
 *   role not known yet → no end action (only what is sure), rename when this account can edit it
 */
export function tripActions(o: { id: string; role: TripRole | string | undefined; member: boolean; canEdit: boolean }): { rename: boolean; end: TripEnd | null } {
  if (isCodeTrip(o.id)) return { rename: o.canEdit, end: "hide" };
  if (o.role === "owner") return { rename: true, end: "delete" };
  if (o.role === "editor") return { rename: true, end: "leave" };
  if (o.role === "viewer") return { rename: false, end: "leave" };
  return { rename: o.canEdit, end: null };
}

/** The fields a soft delete writes (through the normal field merge: every device hides the trip) */
export const deletedPatch = (now: number) => ({ deleted: true, deletedAt: now });
/** The fields a restore writes */
export const restoredPatch = () => ({ deleted: false, deletedAt: null });
/** A trip's record (any object: only « deleted » and « deletedAt » are read here) */
type Rec = object | undefined | null;
export const isDeleted = (rec?: Rec) => (rec as { deleted?: unknown } | null | undefined)?.deleted === true;
const deletedAtOf = (rec: Rec) => {
  const at = (rec as { deletedAt?: unknown } | null | undefined)?.deletedAt;
  return typeof at === "number" && Number.isFinite(at) ? at : null;
};
/** Restorable by its owner: deleted, with a date of deletion, less than RESTORE_DAYS ago (no date: never listed) */
export function restorable(rec: Rec, now: number): boolean {
  const at = deletedAtOf(rec);
  return isDeleted(rec) && at != null && now - at < RESTORE_DAYS * DAY;
}
/** Days left to restore it, 1 to RESTORE_DAYS (« encore n jours ») */
export function daysLeft(rec: Rec, now: number): number {
  const at = deletedAtOf(rec);
  if (at == null) return 0;
  return Math.min(RESTORE_DAYS, Math.max(1, Math.ceil((at + RESTORE_DAYS * DAY - now) / DAY)));
}

/** The trips this account removed from its list: trip id → when it was removed (ms) */
export type Hidden = Record<string, number>;
/**
 * profile.hiddenTrips as saved: trip id → a dated entry, `+ms` removed from the list at that time, `-ms` put back at
 * that time. The profile is saved as one object (the latest save wins), so each device merges this map entry by entry
 * before it saves (mergeHidden): a removal or a putting back made on another device is never lost.
 */
export type HiddenLog = Record<string, number>;
/** The whole map, removals and puttings back (read tolerantly: anything that is not a map of numbers gives nothing) */
export function hiddenLog(profile: Record<string, unknown> | null | undefined): HiddenLog {
  const h = profile?.hiddenTrips;
  if (!h || typeof h !== "object" || Array.isArray(h)) return {};
  const out: HiddenLog = {};
  for (const [k, v] of Object.entries(h as Record<string, unknown>)) if (typeof v === "number" && Number.isFinite(v) && v !== 0) out[k] = v;
  return out;
}
/** The trips removed from the list now (the entries put back are left out) */
export function hiddenOf(profile: Record<string, unknown> | null | undefined): Hidden {
  const out: Hidden = {};
  for (const [k, v] of Object.entries(hiddenLog(profile))) if (v > 0) out[k] = v;
  return out;
}
/** Two maps merged entry by entry: the latest action on each trip wins (removed and put back at the same ms: removed) */
export function mergeHidden(a: HiddenLog, b: HiddenLog): HiddenLog {
  const out: HiddenLog = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const cur = out[k];
    if (cur == null || Math.abs(v) > Math.abs(cur) || (Math.abs(v) === Math.abs(cur) && v > cur)) out[k] = v;
  }
  return out;
}
/** The same entries */
export function sameHidden(a: HiddenLog, b: HiddenLog): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => b[k] === a[k]);
}

/** The trips shown in « Mes voyages »: the records not deleted, the code trips for the shared space's members, minus
 *  the ones this account removed from its list */
export function visibleTripIds(o: { records: Record<string, Rec>; codeIds: readonly string[]; member: boolean; hidden: Hidden }): string[] {
  const ids = new Set(Object.keys(o.records).filter((id) => !isDeleted(o.records[id])));
  if (o.member) for (const id of o.codeIds) ids.add(id);
  return [...ids].filter((id) => !Object.prototype.hasOwnProperty.call(o.hidden, id));
}

/** « Voyages supprimés »: the trips this account owns and deleted (restorable, newest first) and the trips it removed
 *  from its list (newest first) */
export function removedList(o: { records: Record<string, Rec>; roles: Record<string, string | undefined>; hidden: Hidden; codeIds: readonly string[]; member: boolean; now: number }): {
  deleted: { id: string; deletedAt: number; left: number }[];
  hidden: { id: string; at: number }[];
} {
  const deleted = Object.keys(o.records)
    .filter((id) => !isCodeTrip(id) && o.roles[id] === "owner" && restorable(o.records[id], o.now))
    .map((id) => ({ id, deletedAt: deletedAtOf(o.records[id])!, left: daysLeft(o.records[id], o.now) }))
    .sort((a, b) => b.deletedAt - a.deletedAt);
  const hidden = Object.entries(o.hidden)
    .filter(([id]) => (o.member && o.codeIds.includes(id)) || (!!o.records[id] && !isDeleted(o.records[id])))
    .map(([id, at]) => ({ id, at }))
    .sort((a, b) => b.at - a.at);
  return { deleted, hidden };
}
