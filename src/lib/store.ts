// Single source of truth for everything the user adds in the app.
// - Saved on this device first (localStorage for text, IndexedDB for photo files): works offline.
// - When signed in with an authorised account (Eliot + his father share one space), every change
//   is queued in an outbox and sent to Supabase with automatic retries; other devices get live updates.
// - Place states merge field by field (two people editing different fields never overwrite each other).
// - Data is kept per trip; settings (EUR rate) are shared.
import { useSyncExternalStore } from "react";
import type { RealtimeChannel, Session } from "@supabase/supabase-js";
import { TRIP_BY_ID } from "../data/trip";
import { tripFromRecord, type TripRec } from "./trips";
import type { Trip } from "../data/types";
import { dataUrlToBlob, deletePhotoFile, getPhoto, putPhoto } from "./idb";
import { LEGACY_MARKER, LEGACY_TRIP, hasLegacyData, importLegacy, legacyPhotoList, readLegacyPhoto } from "./legacy";
import { liveTripCached } from "./live";
import { migrationPatches } from "./defs";
import { emptyData, mergePlaceState, uid, type Contact, type Data, type Photo, type Pin, type PlaceDef, type PlaceState, type Settings } from "./model";
import { PHOTO_BUCKET, supabase } from "./supabase";
import { linkVisitor, track } from "./track";
import { tripPro } from "./planRules";
import { t as tr, getLang } from "./i18n";
import { hiddenLog, hiddenOf, mergeHidden, sameHidden, visibleTripIds } from "./tripLife";
import { AVATAR_BUCKET, decidePull, mergeBeforePush, readAvatar, sweepTargets, type HiddenOps } from "./avatar";

const dataKey = (tripId: string) => "orbes.v2." + tripId;
const SETTINGS_KEY = "orbes.settings";
const OUTBOX_KEY = "orbes.outbox.v2";
const TRIP_KEY = "orbes.trip";
const TRIPS_KEY = "orbes.trips.v1";
const PROFILE_KEY = "orbes.profile.v1";
const PHOTOS_MARKER = LEGACY_MARKER + ".photos";

type Op =
  | { t: "place"; trip: string; id: string }
  | { t: "def"; trip: string; id: string }
  | { t: "trip"; trip: string; id: string }
  | { t: "contact"; trip: string; id: string }
  | { t: "contact-del"; trip: string; id: string }
  | { t: "pin"; trip: string; id: string }
  | { t: "pin-del"; trip: string; id: string }
  | { t: "photo"; trip: string; id: string }
  | { t: "photo-del"; trip: string; id: string; path: string }
  | { t: "settings" }
  | { t: "profile" };

export type SyncState = "local" | "idle" | "syncing" | "pending" | "error" | "denied";

interface State {
  tripId: string;
  /** every trip's record (table "trips"), whatever the current trip */
  trips: Record<string, TripRec>;
  /** the signed-in account's profile (table "profiles"): name, how they travel, tastes, pace, budget, language… */
  profile: Profile;
  /** this account's role in each shared trip (owner / editor / viewer); none = the first shared space's trips */
  roles: Record<string, string>;
  data: Data;
  settings: Settings;
  session: Session | null;
  /** null = not checked yet */
  member: boolean | null;
  sync: SyncState;
  /** displayable URL per photo id (object URL from this device, or a signed URL) */
  photoUrls: Record<string, string>;
  /** number of changes waiting to be sent */
  pending: number;
  /** the saved session has been read (until then the app does not know if someone is signed in) */
  authReady: boolean;
  /** last time everything was sent and received (ms) */
  syncedAt: number | null;
  /** the account's plan (supabase/saas-4.sql); null = not known (signed out, or not on the server yet: nothing locked) */
  plan: Plan | null;
  /** the Pro screen is open, and why */
  proAsk: ProReason | null;
}

/** Pro = the paid version (opened by codes for now): see supabase/saas-4.sql */
export type Plan = {
  uid: string; pro: boolean; until: string | null; granted: boolean; admin: boolean; waitlisted: boolean; prepLeft: number; proTrips: string[];
  /** the account's trips that are Pro by a Pass or by their owner (supabase/saas-13.sql; absent before it runs) */
  passes?: Record<string, TripPass>;
};
/** Why a trip is Pro: its Pass (until a date) or its owner's Pro; `by`: the first name of who offers it; `mine`: this account */
export type TripPass = { kind: "pass" | "owner"; until: string | null; by: string | null; mine: boolean };
export type ProReason = "edit" | "prep" | "export" | "info" | "business" | "cap";

// ---------- toasts (queued until the UI subscribes) ----------
type ToastListener = (msg: string) => void;
const toastListeners = new Set<ToastListener>();
const toastQueue: string[] = [];
export function toast(msg: string) {
  if (!toastListeners.size) toastQueue.push(msg);
  else toastListeners.forEach((l) => l(msg));
}
export function onToast(l: ToastListener) {
  toastListeners.add(l);
  toastQueue.splice(0).forEach((m) => l(m));
  return () => {
    toastListeners.delete(l);
  };
}

// ---------- persistence ----------
function readJSON<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function writeJSON(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function normalize(d: Partial<Data> | null): Data {
  const e = emptyData();
  if (!d) return e;
  return {
    places: d.places || {},
    defs: d.defs || {},
    contacts: d.contacts || [],
    pins: d.pins || [],
    // keep metadata only (an early build stored photos inline)
    photos: (d.photos || []).map((p) => ({ id: p.id, placeId: p.placeId, path: p.path, local: p.local, createdAt: p.createdAt, synced: p.synced })),
  };
}

const loadTrip = (tripId: string): Data => normalize(readJSON<Data>(dataKey(tripId)));

/** The old version's inline photos (gz_p_*) can be freed once their copies are referenced in the Guangzhou data */
function freeLegacyPhotoKeys(): boolean {
  try {
    if (!localStorage.getItem(PHOTOS_MARKER)) return false;
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("gz_p_"));
    keys.forEach((k) => localStorage.removeItem(k));
    return keys.length > 0;
  } catch {
    return false;
  }
}

let warnedFull = false;
function saveTrip(tripId: string, d: Data): boolean {
  if (writeJSON(dataKey(tripId), d)) {
    warnedFull = false;
    return true;
  }
  if (freeLegacyPhotoKeys() && writeJSON(dataKey(tripId), d)) return true;
  if (!warnedFull) {
    warnedFull = true;
    toast(tr("Mémoire du navigateur pleine : les dernières modifications ne sont pas enregistrées sur cet appareil"));
  }
  return false;
}

// ---------- trips (table "trips", see trips.ts) ----------
const savedTrips = readJSON<Record<string, TripRec>>(TRIPS_KEY) || {};
const known = (id: string) => !!TRIP_BY_ID[id] || (!!savedTrips[id] && savedTrips[id].deleted !== true);

function initialTrip(): string {
  const fromHash = decodeURIComponent(location.hash.replace(/^#/, ""));
  if (known(fromHash)) return fromHash;
  try {
    const saved = localStorage.getItem(TRIP_KEY);
    if (saved && known(saved)) return saved;
  } catch {
    /* ignore */
  }
  return defaultTripId(Object.keys(TRIP_BY_ID).map((id) => tripFromRecord(id, savedTrips[id], TRIP_BY_ID[id])));
}

/** The trip to open by default: the one in progress, else the next one, else the most recent */
export function defaultTripId(list: Trip[], now = Date.now()): string {
  const t = (iso: string, end = false) => new Date(iso + (end ? "T23:59:00+08:00" : "T00:00:00+08:00")).getTime();
  const current = list.find((x) => now >= t(x.start) && now <= t(x.end, true));
  if (current) return current.id;
  const next = list.filter((x) => t(x.start) > now).sort((a, b) => t(a.start) - t(b.start))[0];
  return (next || [...list].sort((a, b) => b.start.localeCompare(a.start))[0] || { id: Object.keys(TRIP_BY_ID)[0] }).id;
}

// ---------- one-time import of the June 2026 version ----------
let legacyRate: number | undefined;
let legacyUnsaved: Data | null = null; // kept in memory if storage was too full to save it
(function migrateLegacy() {
  if (!hasLegacyData()) return;
  const base = normalize(readJSON<Data>(dataKey(LEGACY_TRIP)));
  const imported = importLegacy();
  legacyRate = imported.eurRate;
  const places: Record<string, PlaceState> = {};
  for (const id of new Set([...Object.keys(imported.data.places), ...Object.keys(base.places)])) {
    places[id] = mergePlaceState(imported.data.places[id], base.places[id]).merged;
  }
  const merged: Data = {
    places,
    defs: base.defs,
    contacts: [...base.contacts, ...imported.data.contacts.filter((c) => !base.contacts.some((x) => x.id === c.id))],
    pins: [...base.pins, ...imported.data.pins.filter((p) => !base.pins.some((x) => x.id === p.id))],
    photos: base.photos,
  };
  if (saveTrip(LEGACY_TRIP, merged)) {
    try {
      localStorage.setItem(LEGACY_MARKER, "1");
    } catch {
      /* ignore */
    }
  } else legacyUnsaved = merged;
})();

const PLAN_KEY = "orbes.plan.v1";
const savedSettings = readJSON<Settings>(SETTINGS_KEY);
const initialSettings: Settings = { eurRate: savedSettings?.eurRate || legacyRate || 7.7 };
const startTrip = initialTrip();
let migrateAtStart = true;

let state: State = {
  tripId: startTrip,
  trips: savedTrips,
  profile: readJSON<Profile>(PROFILE_KEY) || {},
  roles: readJSON<Record<string, string>>("orbes.roles.v1") || {},
  data: startTrip === LEGACY_TRIP && legacyUnsaved ? legacyUnsaved : loadTrip(startTrip),
  settings: initialSettings,
  session: null,
  member: null,
  sync: supabase ? "idle" : "local",
  photoUrls: {},
  pending: 0,
  syncedAt: null,
  authReady: !supabase,
  plan: readJSON<Plan>(PLAN_KEY),
  proAsk: null,
};
let outbox: Op[] = readJSON<Op[]>(OUTBOX_KEY) || [];
state.pending = outbox.length;
// the current trip's places become data at the first start of this version (and catch up at each start)
if (migrateAtStart) {
  migrateAtStart = false;
  queueMicrotask(() => migrate(state.tripId, false));
}
const listeners = new Set<() => void>();

function set(patch: Partial<State>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

/** Change the data of a trip (current or not) and save it. Returns false if it could not be saved on the device. */
function updateTripData(tripId: string, fn: (d: Data) => Data): boolean {
  if (tripId === state.tripId) {
    const data = fn(state.data);
    const ok = saveTrip(tripId, data);
    set({ data });
    return ok;
  }
  return saveTrip(tripId, fn(loadTrip(tripId)));
}
const dataOf = (tripId: string) => (tripId === state.tripId ? state.data : loadTrip(tripId));
const setData = (fn: (d: Data) => Data) => updateTripData(state.tripId, fn);

export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => sel(state),
  );
}
export const getState = () => state;

/** A session is saved on this phone: the app can open on its trips at once (even without network) while it is checked */
export const hasStoredSession = (() => {
  try {
    return !!localStorage.getItem("orbes.auth");
  } catch {
    return false;
  }
})();

/** The trips written in the code belong to the first shared space: shown to its members only (never signed out) */
const codeTripsVisible = () => state.member === true;

const baseCache = new Map<string, { rec: TripRec | undefined; trip: Trip }>();
/** A trip without its places (they come from the places table): its record over the trip of the code */
export function baseTrip(id: string): Trip {
  const rec = state.trips[id];
  const hit = baseCache.get(id);
  if (hit && hit.rec === rec) return hit.trip;
  const trip = tripFromRecord(id, rec, TRIP_BY_ID[id]);
  baseCache.set(id, { rec, trip });
  return trip;
}
/** Trips this person can open: not deleted, the code trips for the shared space's members, minus the trips this
 *  account removed from its list (profile.hiddenTrips, lot trips) */
export function tripIds(): string[] {
  return visibleTripIds({ records: state.trips, codeIds: Object.keys(TRIP_BY_ID), member: codeTripsVisible(), hidden: hiddenOf(state.profile) });
}
let listCache: { key: string; list: Trip[] } | null = null;
/** Trips this person can open (without their places), the most recent first */
export function listTrips(): Trip[] {
  const list = tripIds().map(baseTrip).sort((a, b) => b.start.localeCompare(a.start));
  const key = list.map((t) => t.id + ":" + (state.trips[t.id]?.updatedAt ?? 0)).join("|");
  if (listCache?.key === key) return listCache.list;
  listCache = { key, list };
  return list;
}
export function useTrips(): Trip[] {
  useStore((s) => s.trips);
  useStore((s) => s.session);
  useStore((s) => s.member);
  // a trip removed from this account's list, or put back (lot trips)
  useStore((s) => s.profile.hiddenTrips);
  return listTrips();
}
/** The current trip as used in the app: the programme plus the places added and moved in the app (see live.ts) */
export function useTrip(): Trip {
  const id = useStore((s) => s.tripId);
  const places = useStore((s) => s.data.places);
  const pins = useStore((s) => s.data.pins);
  const defs = useStore((s) => s.data.defs);
  useStore((s) => s.trips[id]);
  return liveTripCached(baseTrip(id), { places, pins, defs });
}
export const currentTrip = (): Trip => liveTripCached(baseTrip(state.tripId), state.data);

export function switchTrip(tripId: string) {
  if (!tripIds().includes(tripId) || tripId === state.tripId) return;
  track("trip_opened", null, tripId);
  try {
    localStorage.setItem(TRIP_KEY, tripId);
  } catch {
    /* ignore */
  }
  try {
    history.replaceState(history.state, "", "#" + tripId);
  } catch {
    /* ignore */
  }
  set({ tripId, data: tripId === LEGACY_TRIP && legacyUnsaved ? legacyUnsaved : loadTrip(tripId) });
  migrate(tripId, false);
  void loadPhotoUrls();
  subscribeRealtime();
  if (canSync()) void pull();
}

// ---------- photos ----------
const objectUrls = new Map<string, string>();
const signedAt = new Map<string, number>();
const SIGNED_TTL = 12 * 3600;

async function loadPhotoUrls() {
  const urls: Record<string, string> = {};
  for (const p of state.data.photos) {
    if (state.photoUrls[p.id] || !p.local) continue;
    try {
      const blob = await getPhoto(p.id);
      if (blob) {
        const u = URL.createObjectURL(blob);
        objectUrls.set(p.id, u);
        urls[p.id] = u;
      }
    } catch {
      /* ignore */
    }
  }
  if (Object.keys(urls).length) set({ photoUrls: { ...state.photoUrls, ...urls } });
  await refreshSignedUrls();
}

/** Moves the old version's photos to IndexedDB. Runs at every start until it fully succeeded. */
async function importLegacyPhotos() {
  const list = legacyPhotoList();
  if (!list.length) return;
  const added: Photo[] = [];
  for (const lp of list) {
    const dataUrl = readLegacyPhoto(lp);
    if (!dataUrl) continue;
    try {
      await putPhoto(lp.id, await dataUrlToBlob(dataUrl));
      added.push({ id: lp.id, placeId: lp.placeId, local: true, createdAt: Date.parse("2026-06-13T00:00:00+08:00") });
    } catch {
      /* keep the old copy, retried next start */
    }
  }
  if (!added.length) return;
  const saved = updateTripData(LEGACY_TRIP, (d) => ({ ...d, photos: [...d.photos, ...added.filter((a) => !d.photos.some((x) => x.id === a.id))] }));
  // the marker (which allows freeing gz_p_* keys) is set only when every photo is referenced in saved data
  const stored = loadTrip(LEGACY_TRIP);
  if (saved && added.length === list.length && list.every((lp) => stored.photos.some((p) => p.id === lp.id))) {
    try {
      localStorage.setItem(PHOTOS_MARKER, "1");
    } catch {
      /* ignore */
    }
  }
  if (saved) added.forEach((p) => enqueue({ t: "photo", trip: LEGACY_TRIP, id: p.id }));
  if (state.tripId === LEGACY_TRIP) void loadPhotoUrls();
}

// ---------- outbox ----------
const sameRow = (a: Op, b: Op) => a.t === b.t && (a.t === "settings" || a.t === "profile" || ("id" in a && "id" in b && a.id === b.id && a.trip === b.trip));

function persistOutbox() {
  writeJSON(OUTBOX_KEY, outbox); // the in-memory outbox stays the source of truth if this fails
  if (state.pending !== outbox.length) set({ pending: outbox.length });
}

/** Changes are always recorded, even signed out, and sent as soon as an authorised session exists */
function enqueue(op: Op) {
  outbox = outbox.filter((o) => !sameRow(o, op));
  if (op.t === "contact-del" || op.t === "pin-del" || op.t === "photo-del") {
    const up = op.t.replace("-del", "");
    outbox = outbox.filter((o) => !(o.t === up && "id" in o && o.trip === op.trip && o.id === op.id));
  }
  outbox.push(op);
  persistOutbox();
  scheduleFlush();
}

// every signed-in account syncs (each one only reaches its own trips: see supabase/saas.sql); the shared
// space's members also share the settings
const canSync = () => Boolean(supabase && state.session && state.member !== null);

let flushTimer: number | undefined;
function scheduleFlush(delay = 500) {
  window.clearTimeout(flushTimer);
  flushTimer = window.setTimeout(() => void flush(), delay);
}

let flushing: Promise<void> | null = null;
let pulling = false;
let flushAfterPull = false;
/** completed op keys during a pull's fetch: the merge must not undo them */
let doneDuringPull: Set<string> | null = null;
const opKey = (o: Op) => ("id" in o ? `${o.t.replace("-del", "")}:${o.id}` : o.t);

function flush(fromPull = false): Promise<void> {
  if (!canSync()) return Promise.resolve();
  if (pulling && !fromPull) {
    flushAfterPull = true;
    return Promise.resolve();
  }
  if (flushing) return flushing;
  flushing = (async () => {
    if (!outbox.length) {
      if (state.sync !== "idle") set({ sync: "idle", syncedAt: Date.now() });
      return;
    }
    set({ sync: "syncing" });
    try {
      while (canSync()) {
        // place records wait (in the outbox) while the "places" table does not exist on the server yet
        const ready = (o: Op) =>
          !(o.t === "def" && defsMissing) &&
          !(o.t === "trip" && tripsMissing) &&
          // the shared space's trips: their changes wait for one of its members (never sent by another account)
          !("trip" in o && TRIP_BY_ID[o.trip] && state.member !== true && !["owner", "editor"].includes(state.roles[o.trip] || ""));
        // a trip's record first: its places, notes and photos need it to exist on the server
        const op = outbox.find((o) => o.t === "trip" && ready(o)) || outbox.find(ready);
        if (!op) break;
        try {
          await run(op);
        } catch (e) {
          // the op stays in the outbox; the other changes keep going
          if (e instanceof DefsMissing) continue;
          // refused for this account (a trip it cannot write): dropped, so it never blocks the other changes
          const err = e as { code?: string; statusCode?: string | number; message?: string };
          if (err?.code === "42501" || String(err?.statusCode) === "403" || /row-level security|permission denied/i.test(err?.message || "")) {
            console.warn("[orbes] change refused for this account, dropped", op, e);
            outbox = outbox.filter((o) => o !== op);
            persistOutbox();
            continue;
          }
          throw e;
        }
        outbox = outbox.filter((o) => o !== op);
        doneDuringPull?.add(opKey(op) + (op.t.endsWith("-del") ? ":del" : ""));
        persistOutbox();
      }
      // changes still waiting (a table not created yet, or the shared space's trips for a member): not "synced"
      if (outbox.length) set({ sync: "pending" });
      else set({ sync: "idle", syncedAt: Date.now() });
    } catch (e) {
      console.warn("[orbes] sync failed, will retry", e);
      set({ sync: navigator.onLine ? "error" : "pending" });
      scheduleFlush(20_000);
    }
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

// storage keys stay plain: an added place's id ("_pin:…") has a colon (programme ids are unchanged by this)
const photoPath = (trip: string, placeId: string, id: string) => `${trip}/${placeId.replace(/[^A-Za-z0-9._-]/g, "_")}/${id}.jpg`;

async function run(op: Op) {
  const sb = supabase!;
  const check = ({ error }: { error: unknown }) => {
    if (error) throw error;
  };
  if (op.t === "settings") {
    // the shared exchange rate belongs to the first shared space; other accounts keep theirs on the phone
    if (!state.member) return;
    check(await sb.from("settings").upsert({ id: 1, eur_rate: state.settings.eurRate }));
    return;
  }
  if (op.t === "profile") {
    const uid = state.session?.user.id;
    // a profile change of another account (signed out since) is never written into this account
    if (!uid || (state.profile.uid && state.profile.uid !== uid)) return;
    // the profile is saved whole: the trips removed from the list on another device (not pulled here yet) are merged in
    // first, entry by entry, so this save never brings back a trip removed elsewhere (lot trips)
    const { data: cur } = await sb.from("profiles").select("data").eq("id", uid).maybeSingle();
    // the profile photo the same way, by its own date: this save never erases nor brings back a photo (lot avatar)
    const merged = mergeBeforePush(state.profile, (cur?.data || null) as Profile | null, HIDDEN_OPS);
    if (merged) setProfile(merged);
    const { error } = await sb.from("profiles").upsert({ id: uid, data: state.profile, updated_at: new Date().toISOString() });
    if (error && !isMissing(error, "profile")) throw error;
    return;
  }
  if (op.t === "trip") {
    const { data: merged, error } = await sb.rpc("upsert_trip", { p_trip: op.id, p_data: state.trips[op.id] || {} });
    if (error) {
      if (isMissing(error, "trip")) {
        tripsMissing = true;
        throw new DefsMissing();
      }
      throw error;
    }
    if (merged) setTrips({ ...state.trips, [op.id]: mergePlaceState(state.trips[op.id] as PlaceState, merged as PlaceState).merged as TripRec });
    return;
  }
  const trip_id = op.trip;
  const d = dataOf(trip_id);
  switch (op.t) {
    case "def": {
      const s = d.defs[op.id] || {};
      const { data: merged, error } = await sb.rpc("upsert_place", { p_trip: trip_id, p_place: op.id, p_data: s });
      if (error) {
        if (isMissing(error, "place")) {
          defsMissing = true;
          throw new DefsMissing();
        }
        throw error;
      }
      if (merged) updateTripData(trip_id, (dd) => ({ ...dd, defs: { ...dd.defs, [op.id]: mergePlaceState(dd.defs[op.id] as PlaceState, merged as PlaceState).merged as PlaceDef } }));
      return;
    }
    case "place": {
      const s = d.places[op.id] || {};
      // server-side field-by-field merge (see supabase/schema.sql → upsert_place_state)
      const { data: merged, error } = await sb.rpc("upsert_place_state", { p_trip: trip_id, p_place: op.id, p_data: s });
      if (error) throw error;
      if (merged) {
        updateTripData(trip_id, (dd) => ({ ...dd, places: { ...dd.places, [op.id]: mergePlaceState(dd.places[op.id], merged as PlaceState).merged } }));
      }
      return;
    }
    case "contact": {
      const c = d.contacts.find((x) => x.id === op.id);
      if (!c) return;
      check(await sb.from("contacts").upsert({ id: c.id, trip_id, place_id: c.placeId, name: c.name, kind: c.kind, value: c.value, message: c.message ?? null, created_at: new Date(c.createdAt).toISOString() }));
      updateTripData(trip_id, (dd) => ({ ...dd, contacts: dd.contacts.map((x) => (x.id === c.id ? { ...x, synced: true } : x)) }));
      return;
    }
    case "contact-del":
      check(await sb.from("contacts").delete().eq("id", op.id));
      return;
    case "pin": {
      const p = d.pins.find((x) => x.id === op.id);
      if (!p) return;
      check(await sb.from("pins").upsert({ id: p.id, trip_id, name: p.name, lat: p.lat, lng: p.lng, note: p.note ?? null, updated_at: new Date(p.updatedAt).toISOString() }));
      updateTripData(trip_id, (dd) => ({ ...dd, pins: dd.pins.map((x) => (x.id === p.id ? { ...x, synced: true } : x)) }));
      return;
    }
    case "pin-del":
      check(await sb.from("pins").delete().eq("id", op.id));
      return;
    case "photo": {
      const ph = d.photos.find((x) => x.id === op.id);
      if (!ph) return;
      const path = ph.path || photoPath(trip_id, ph.placeId, ph.id);
      if (!ph.path) {
        const blob = await getPhoto(ph.id).catch(() => undefined);
        if (!blob) return; // file not on this device: nothing to send
        check(await sb.storage.from(PHOTO_BUCKET).upload(path, blob, { contentType: blob.type || "image/jpeg", upsert: true }));
      }
      check(await sb.from("photos").upsert({ id: ph.id, trip_id, place_id: ph.placeId, path, created_at: new Date(ph.createdAt).toISOString() }));
      updateTripData(trip_id, (dd) => ({ ...dd, photos: dd.photos.map((x) => (x.id === ph.id ? { ...x, path, synced: true } : x)) }));
      return;
    }
    case "photo-del":
      check(await sb.storage.from(PHOTO_BUCKET).remove([op.path]));
      check(await sb.from("photos").delete().eq("id", op.id));
      return;
  }
}

// ---------- pull & merge ----------
let pullAgain = false;
export async function pull() {
  if (!canSync()) return;
  // a trip this account cannot open (the shared space's, seen by another account): nothing to fetch or merge
  if (!tripIds().includes(state.tripId)) {
    void pullTripsOnly();
    return;
  }
  if (pulling) {
    pullAgain = true;
    return;
  }
  pulling = true;
  const sb = supabase!;
  const trip = state.tripId;
  set({ sync: "syncing" });
  try {
    await flush(true);
    doneDuringPull = new Set();
    const [ps, cs, pins, phs, st, pl, tr] = await Promise.all([
      sb.from("place_states").select("place_id,data,updated_at").eq("trip_id", trip),
      sb.from("contacts").select("*").eq("trip_id", trip),
      sb.from("pins").select("*").eq("trip_id", trip),
      sb.from("photos").select("*").eq("trip_id", trip),
      state.member ? sb.from("settings").select("eur_rate").eq("id", 1).maybeSingle() : Promise.resolve({ data: null, error: null }),
      sb.from("places").select("place_id,data,updated_at").eq("trip_id", trip),
      sb.from("trips").select("id,data,updated_at"),
    ]);
    for (const r of [ps, cs, pins, phs, st]) if (r.error) throw r.error;
    // the "places" table not created yet on the server: places stay on this phone and wait
    if (pl.error) {
      if (!isMissing(pl.error, "place")) throw pl.error;
      defsMissing = true;
    } else {
      defsMissing = false;
      placesKnown = true;
    }
    if (state.tripId !== trip) return; // the trip changed meanwhile; the new one pulls on its own

    // changes still waiting in the outbox, or sent while we were fetching, win over the fetched copy
    const tripOps = outbox.filter((o) => "trip" in o && o.trip === trip);
    const pendingUp = new Set(tripOps.filter((o) => !o.t.endsWith("-del")).map(opKey));
    const pendingDel = new Set(tripOps.filter((o) => o.t.endsWith("-del")).map(opKey));
    for (const k of doneDuringPull) {
      if (k.endsWith(":del")) pendingDel.add(k.slice(0, -4));
      else pendingUp.add(k);
    }
    const settingsPending = outbox.some((o) => o.t === "settings") || doneDuringPull.has("settings");
    const toPush: Op[] = [];
    const before = state.data.photos.map((p) => p.id);

    setData((local) => {
      const places: Record<string, PlaceState> = { ...local.places };
      const remoteIds = new Set<string>();
      for (const r of ps.data!) {
        remoteIds.add(r.place_id);
        if (pendingUp.has(`place:${r.place_id}`)) continue;
        const remote = { updatedAt: new Date(r.updated_at).getTime(), ...(r.data as PlaceState) };
        const { merged, localNewer } = mergePlaceState(local.places[r.place_id], remote);
        places[r.place_id] = merged;
        if (localNewer) toPush.push({ t: "place", trip, id: r.place_id });
      }
      for (const id of Object.keys(local.places)) if (!remoteIds.has(id) && !pendingUp.has(`place:${id}`)) toPush.push({ t: "place", trip, id });

      function mergeList<T extends { id: string; synced?: boolean }>(kind: "contact" | "pin" | "photo", remote: T[], localList: T[], localNewer?: (l: T, r: T) => boolean): T[] {
        const out: T[] = [];
        for (const r of remote) {
          if (pendingDel.has(`${kind}:${r.id}`)) continue;
          const l = localList.find((x) => x.id === r.id);
          if (l && pendingUp.has(`${kind}:${r.id}`)) out.push(l);
          else if (l && localNewer?.(l, r)) {
            out.push(l);
            toPush.push({ t: kind, trip, id: r.id });
          } else out.push(l ? ({ ...l, ...r, synced: true } as T) : r);
        }
        for (const l of localList) {
          if (out.some((x) => x.id === l.id) || pendingDel.has(`${kind}:${l.id}`)) continue;
          // never sent (or sent during this fetch) → keep; sent before but gone from the server → deleted elsewhere
          if (!l.synced || pendingUp.has(`${kind}:${l.id}`)) {
            out.push(l);
            if (!l.synced && !pendingUp.has(`${kind}:${l.id}`)) toPush.push({ t: kind, trip, id: l.id });
          }
        }
        return out;
      }

      const contacts = mergeList<Contact>(
        "contact",
        cs.data!.map((r) => ({ id: r.id, placeId: r.place_id, name: r.name, kind: r.kind, value: r.value, message: r.message ?? undefined, createdAt: new Date(r.created_at).getTime(), synced: true })),
        local.contacts,
      );
      const pinList = mergeList<Pin>(
        "pin",
        pins.data!.map((r) => ({ id: r.id, name: r.name, lat: r.lat, lng: r.lng, note: r.note ?? undefined, updatedAt: new Date(r.updated_at).getTime(), synced: true })),
        local.pins,
        (l, r) => l.updatedAt > r.updatedAt,
      );
      const photos = mergeList<Photo>(
        "photo",
        phs.data!.map((r) => ({ id: r.id, placeId: r.place_id, path: r.path, createdAt: new Date(r.created_at).getTime(), synced: true })),
        local.photos,
      );
      // place records (the trip's places), merged field by field like place states
      const defs: Record<string, PlaceDef> = { ...local.defs };
      if (!pl.error) {
        const remoteDefs = new Set<string>();
        for (const r of pl.data!) {
          remoteDefs.add(r.place_id);
          if (pendingUp.has(`def:${r.place_id}`)) continue;
          const remote = { updatedAt: new Date(r.updated_at).getTime(), ...(r.data as PlaceState) };
          const { merged, localNewer } = mergePlaceState(local.defs[r.place_id] as PlaceState, remote);
          defs[r.place_id] = merged as PlaceDef;
          if (localNewer) toPush.push({ t: "def", trip, id: r.place_id });
        }
        for (const id of Object.keys(local.defs)) if (!remoteDefs.has(id) && !pendingUp.has(`def:${id}`)) toPush.push({ t: "def", trip, id });
      }
      return { places, defs, contacts, pins: pinList, photos };
    });

    // photos deleted on another device: free their file and URL here
    const now = new Set(state.data.photos.map((p) => p.id));
    for (const id of before) {
      if (now.has(id)) continue;
      void deletePhotoFile(id).catch(() => undefined);
      const u = objectUrls.get(id);
      if (u) URL.revokeObjectURL(u);
      objectUrls.delete(id);
      signedAt.delete(id);
    }

    if (st.data && !settingsPending) setSettingsLocal({ eurRate: Number(st.data.eur_rate) || state.settings.eurRate });
    else if (!st.data && !settingsPending && state.member) toPush.push({ t: "settings" });
    void pullProfile();

    // every trip this person can open (records merged field by field); a failed read never stops the sync
    if (tr.error) {
      if (isMissing(tr.error, "trip")) tripsMissing = true;
      else console.warn("[orbes] trips read failed", tr.error);
    } else {
      tripsMissing = false;
      tripsKnown = true;
      const merged: Record<string, TripRec> = { ...state.trips };
      let changed = false;
      for (const r of tr.data!) {
        if (pendingUp.has(`trip:${r.id}`) || outbox.some((o) => o.t === "trip" && o.id === r.id)) continue;
        const remote = { updatedAt: new Date(r.updated_at).getTime(), ...(r.data as PlaceState) };
        const { merged: m, localNewer } = mergePlaceState(state.trips[r.id] as PlaceState, remote);
        // the same record stays the same object: nothing is rebuilt for an unchanged trip
        if (JSON.stringify(m) !== JSON.stringify(state.trips[r.id])) {
          merged[r.id] = m as TripRec;
          changed = true;
        }
        if (localNewer) toPush.push({ t: "trip", trip: r.id, id: r.id });
      }
      // a trip the server no longer returns (left, removed by its owner, deleted): gone from this phone too,
      // unless it was just created here and not sent yet; the first shared space's trips stay for its members
      const onServer = new Set((tr.data || []).map((r) => r.id));
      for (const id of Object.keys(merged)) {
        if (onServer.has(id) || outbox.some((o) => o.t === "trip" && o.id === id) || (TRIP_BY_ID[id] && state.member === true)) continue;
        delete merged[id];
        changed = true;
      }
      if (changed) setTrips(merged);
    }
    toPush.forEach(enqueue);
    // what the other phone (maybe still on the previous version) changed, copied into the place records
    migrate(trip, true);
    void joinInvitations();
    subscribePlaces();
    await loadPhotoUrls();
    if (!outbox.length) set({ sync: "idle", syncedAt: Date.now() });
  } catch (e) {
    console.warn("[orbes] pull failed", e);
    set({ sync: navigator.onLine ? "error" : "pending" });
  } finally {
    pulling = false;
    doneDuringPull = null;
    if (flushAfterPull) {
      flushAfterPull = false;
      scheduleFlush(0);
    }
    if (pullAgain) {
      pullAgain = false;
      void pull();
    }
  }
}

async function refreshSignedUrls() {
  if (!canSync()) return;
  const nowS = Date.now() / 1000;
  // drop signed URLs that expire within the hour
  const urls = { ...state.photoUrls };
  for (const [id, t] of signedAt) {
    if (nowS - t > SIGNED_TTL - 3600) {
      delete urls[id];
      signedAt.delete(id);
    }
  }
  const need = state.data.photos.filter((p) => p.path && !urls[p.id]);
  if (!need.length) {
    if (Object.keys(urls).length !== Object.keys(state.photoUrls).length) set({ photoUrls: urls });
    return;
  }
  const { data, error } = await supabase!.storage.from(PHOTO_BUCKET).createSignedUrls(need.map((p) => p.path!), SIGNED_TTL);
  if (error || !data) return;
  data.forEach((r, i) => {
    if (r.signedUrl) {
      urls[need[i].id] = r.signedUrl;
      signedAt.set(need[i].id, nowS);
    }
  });
  set({ photoUrls: urls });
}

// ---------- live updates between devices (Eliot + his father) ----------
let channel: RealtimeChannel | null = null;
let liveTimer: number | undefined;
function subscribeRealtime() {
  if (channel) {
    void supabase?.removeChannel(channel);
    channel = null;
  }
  if (!canSync()) return;
  const trip = state.tripId;
  const onChange = () => {
    window.clearTimeout(liveTimer);
    liveTimer = window.setTimeout(() => void pull(), 1200);
  };
  const ch = supabase!.channel("orbes-" + trip);
  for (const table of ["place_states", "contacts", "pins", "photos"]) {
    ch.on("postgres_changes", { event: "INSERT", schema: "public", table, filter: `trip_id=eq.${trip}` }, onChange);
    ch.on("postgres_changes", { event: "UPDATE", schema: "public", table, filter: `trip_id=eq.${trip}` }, onChange);
    // DELETE events cannot be filtered (the old row only carries its primary key)
    ch.on("postgres_changes", { event: "DELETE", schema: "public", table }, onChange);
  }
  ch.on("postgres_changes", { event: "*", schema: "public", table: "settings" }, onChange);
  ch.subscribe();
  channel = ch;
  subscribePlaces();
}

// the "places" table has its own channel, opened only once it exists on the server: a table missing from
// a channel could stop the live updates of everything else
let placesChannel: RealtimeChannel | null = null;
let placesChannelTrip = "";
let placesChannelTrips = false;
function subscribePlaces() {
  const withTrips = tripsKnown && !tripsMissing;
  // reopened when the trips table appears (SQL run while the app was open)
  if (placesChannel && (placesChannelTrip !== state.tripId || !canSync() || defsMissing || placesChannelTrips !== withTrips)) {
    void supabase?.removeChannel(placesChannel);
    placesChannel = null;
  }
  if (placesChannel || !canSync() || defsMissing || !placesKnown) return;
  const trip = state.tripId;
  const ch = supabase!.channel("orbes-places-" + trip);
  const onChange = () => {
    window.clearTimeout(liveTimer);
    liveTimer = window.setTimeout(() => void pull(), 1200);
  };
  ch.on("postgres_changes", { event: "*", schema: "public", table: "places", filter: `trip_id=eq.${trip}` }, onChange);
  // trips this person can open (a trip renamed or re-dated on the other phone)
  if (withTrips) ch.on("postgres_changes", { event: "*", schema: "public", table: "trips" }, onChange);
  ch.subscribe();
  placesChannel = ch;
  placesChannelTrip = trip;
  placesChannelTrips = withTrips;
}

// ---------- auth ----------
let memberRetry: number | undefined;
let memberDelay = 15_000;
let checking = false;
async function checkMembership() {
  if (!supabase || !state.session || checking) return;
  checking = true;
  window.clearTimeout(memberRetry);
  set({ sync: "syncing" });
  try {
    const { data, error } = await supabase.rpc("is_member");
    if (error) throw error;
    memberDelay = 15_000;
    // the profile first: an account that already did its onboarding on another phone never sees it again
    if (!data) await pullProfile().catch(() => undefined);
    // outside the first shared space = an ORBES Trips account with its own trips
    set({ member: Boolean(data), sync: "idle" });
    void joinInvitations();
    subscribeRealtime();
    void pull();
  } catch (e) {
    console.warn("[orbes] membership check failed, will retry", e);
    set({ member: null, sync: navigator.onLine ? "error" : "pending" });
    memberRetry = window.setTimeout(() => void checkMembership(), memberDelay);
    memberDelay = Math.min(memberDelay * 2, 5 * 60_000);
  } finally {
    checking = false;
  }
}
const retryMembership = () => {
  if (state.session && state.member === null) void checkMembership();
};

// ---------- one account per phone at a time ----------
const ACCOUNT_KEY = "orbes.account";
/**
 * Another account signs in on this phone: what the previous account left here (its trips, notes, places,
 * profile, unsent changes) is cleared, so the new account never sees it and nothing is sent under its name.
 * The first sign-in on a phone (no account noted yet) keeps everything: that is the phone's owner.
 */
function adoptAccount(uid: string) {
  let prev: string | null = null;
  try {
    prev = localStorage.getItem(ACCOUNT_KEY);
    localStorage.setItem(ACCOUNT_KEY, uid);
  } catch {
    return;
  }
  if (!prev || prev === uid) return;
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith("orbes.v2.") || k === OUTBOX_KEY || k === TRIPS_KEY || k === PROFILE_KEY || k.startsWith("orbes.ask.") || k.startsWith("orbes.wizard") || k === "orbes.roles.v1" || k === PLAN_KEY) localStorage.removeItem(k);
  } catch {
    /* ignore */
  }
  outbox = [];
  baseCache.clear();
  set({ trips: {}, profile: {}, roles: {}, data: emptyData(), pending: 0, plan: null });
}

export async function initAuth() {
  void loadPhotoUrls();
  void importLegacyPhotos();
  window.addEventListener("storage", onStorage);
  if (!supabase) return;
  const { data } = await supabase.auth.getSession();
  if (data.session) adoptAccount(data.session.user.id);
  set({ session: data.session, authReady: true });
  if (data.session) await checkMembership();
  supabase.auth.onAuthStateChange((event, session) => {
    const before = state.session?.user.id;
    set({ session });
    if (!session) {
      window.clearTimeout(memberRetry);
      set({ member: null, sync: "idle" });
      subscribeRealtime();
      return;
    }
    if (before !== session.user.id) {
      if (event === "SIGNED_IN") track("sign_in");
      // a sign-up confirmed (here or through the e-mail link in another tab): its « Vérifiez vos e-mails » screen
      // never comes back after a sign-out (AuthBox, orbes.signup)
      try {
        sessionStorage.removeItem("orbes.signup");
      } catch {
        /* ignore */
      }
      adoptAccount(session.user.id);
      set({ member: null });
      void checkMembership();
    } else retryMembership();
  });
  window.addEventListener("online", () => {
    retryMembership();
    scheduleFlush(0);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    retryMembership();
    if (canSync()) void pull();
  });
}

/** Another tab changed the same data: reload it and merge its pending changes */
function onStorage(e: StorageEvent) {
  if (e.key === dataKey(state.tripId)) set({ data: loadTrip(state.tripId) });
  else if (e.key === OUTBOX_KEY && e.newValue) {
    try {
      const theirs = JSON.parse(e.newValue) as Op[];
      const add = theirs.filter((o) => !outbox.some((x) => sameRow(x, o)));
      if (add.length) {
        outbox = [...outbox, ...add];
        set({ pending: outbox.length });
        scheduleFlush();
      }
    } catch {
      /* ignore */
    }
  } else if (e.key === SETTINGS_KEY) {
    const s = readJSON<Settings>(SETTINGS_KEY);
    if (s) set({ settings: s });
  }
}

// coming back to an earlier history entry (closing an overlay with "back") must keep the current trip in the URL
if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    const h = "#" + state.tripId;
    if (location.hash !== h) {
      try {
        history.replaceState(history.state, "", h);
      } catch {
        /* ignore */
      }
    }
  });
}

/** Sign-in link / code by e-mail: no longer offered on the sign-in screen (accounts use a password); kept for other screens */
export async function sendLoginEmail(email: string) {
  if (!supabase) throw new Error("not configured");
  const redirect = window.location.origin + window.location.pathname;
  // the account's language goes with it: the sign-in e-mails are written in it (supabase/email-templates.md)
  const { error } = await supabase.auth.signInWithOtp({ email, options: { emailRedirectTo: redirect, shouldCreateUser: true, data: { lang: getLang() } } });
  if (error) throw error;
}

/** Sign in (or create the account) with Google; comes back to this page signed in */
export async function signInWithGoogle() {
  if (!supabase) throw new Error("not configured");
  const { error } = await supabase.auth.signInWithOAuth({ provider: "google", options: { redirectTo: window.location.origin + window.location.pathname } });
  if (error) throw error;
}

/** Sign in with the account's e-mail + password (no e-mail is sent). */
export async function signInWithPassword(email: string, password: string) {
  if (!supabase) throw new Error("not configured");
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
}

/**
 * Creates an account with an e-mail + password. "signed_in": the account is open (the session arrives through
 * onAuthStateChange); "confirm": the project asks to confirm the address first (an e-mail with a link left);
 * "exists": an account already has this address (Supabase hides it when confirmation is on: no identity returned).
 */
export async function signUpWithPassword(email: string, password: string, meta?: Record<string, unknown>, redirectQuery?: string): Promise<"signed_in" | "confirm" | "exists"> {
  if (!supabase) throw new Error("not configured");
  // redirectQuery: what the confirmation link brings back (e.g. "?copyof=<slug>", the trip to copy)
  const redirect = window.location.origin + window.location.pathname + (redirectQuery || "");
  // the account's language goes with it: the e-mails are written in it (supabase/email-templates.md); meta: what the
  // visitor asked for before having an account (the intent, src/lib/intent.ts)
  const { data, error } = await supabase.auth.signUp({ email, password, options: { data: { ...(meta || {}), lang: getLang() }, emailRedirectTo: redirect } });
  if (error) throw error;
  if (data.session) return "signed_in";
  if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) return "exists";
  return "confirm";
}

/** Sends the confirmation e-mail of a new account again (when the project asks to confirm addresses) */
export async function resendSignupEmail(email: string, redirectQuery?: string) {
  if (!supabase) throw new Error("not configured");
  const { error } = await supabase.auth.resend({ type: "signup", email, options: { emailRedirectTo: window.location.origin + window.location.pathname + (redirectQuery || "") } });
  if (error) throw error;
}

/** "Mot de passe oublié": an e-mail with a link back to this page (?reset=1), where a new password is chosen */
export async function sendPasswordReset(email: string) {
  if (!supabase) throw new Error("not configured");
  const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin + window.location.pathname + "?reset=1" });
  if (error) throw error;
}

/** Sets the signed-in account's password (after a reset link, or a first password for an account made with a link) */
export async function updatePassword(password: string) {
  if (!supabase) throw new Error("not configured");
  const { error } = await supabase.auth.updateUser({ password });
  if (error) throw error;
}

export async function verifyLoginCode(email: string, token: string) {
  if (!supabase) throw new Error("not configured");
  const { error } = await supabase.auth.verifyOtp({ email, token, type: "email" });
  if (error) throw error;
}

/** Signs out on this device. Unsent changes stay in the outbox and are sent at the next sign-in. */
// what stays on the phone after signing out: the device's own settings, never the account's data
const KEEP_ON_SIGN_OUT = new Set(["orbes.lang", "orbes.vid", "orbes.homeZone", "orbes.offline.v1", "orbes.rate.eurcny"]);
/**
 * Signing out: changes still waiting are sent first; if some cannot leave (no network) it stops and says "pending"
 * (`force` then signs out anyway). The account's copy on this phone (trips, notes, photos, drafts) is wiped and the app
 * reopens on the sign-in: without an account nothing of a trip shows. The downloaded map (public tiles) stays.
 */
export async function signOut(force = false): Promise<"pending" | "done"> {
  if (!supabase) return "done";
  await flush().catch(() => undefined);
  if (outbox.length && !force) return "pending";
  await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
  outbox = [];
  try {
    for (const k of Object.keys(localStorage)) if ((k.startsWith("orbes.") && !KEEP_ON_SIGN_OUT.has(k)) || k.startsWith("gz_")) localStorage.removeItem(k);
    for (const k of Object.keys(sessionStorage)) if (k.startsWith("orbes.")) sessionStorage.removeItem(k);
  } catch {
    /* ignore */
  }
  try {
    indexedDB.deleteDatabase("orbes");
  } catch {
    /* ignore */
  }
  location.replace(location.pathname);
  return "done";
}

/** "Se déconnecter" from the app: says what is lost if changes could not be sent (no network), then signs out */
export async function signOutChecked() {
  if ((await signOut()) !== "pending") return;
  const n = outbox.length;
  const msg = n > 1
    ? tr("{n} modifications n'ont pas pu être envoyées (pas de réseau). Si vous vous déconnectez maintenant, elles seront perdues. Se déconnecter quand même ?", { n })
    : tr("Une modification n'a pas pu être envoyée (pas de réseau). Si vous vous déconnectez maintenant, elle sera perdue. Se déconnecter quand même ?");
  if (confirm(msg)) await signOut(true);
}

// ---------- places as data (see defs.ts) ----------
/** true while the server has no "places" table yet (the SQL of supabase/places.sql not run) */
let defsMissing = false;
class DefsMissing extends Error {}
/** the table answered at least once (its live channel can be opened) */
let placesKnown = false;
/** The table / function of `what` ("place": places + upsert_place, "trip": trips + upsert_trip) is not on the server yet */
const isMissing = (e: { code?: string; message?: string }, what: "place" | "trip" | "profile") => {
  const m = e.message || "";
  const names = what === "place" ? /\b(public\.)?(places|upsert_place)\b/i : what === "trip" ? /\b(public\.)?(trips|upsert_trip)\b/i : /\b(public\.)?profiles\b/i;
  return (["PGRST202", "PGRST205", "42P01", "42883"].includes(e.code || "") && (names.test(m) || !m)) || (/could not find|does not exist/i.test(m) && names.test(m));
};
/** true while the server has no "trips" table yet (supabase/saas.sql not run) */
let tripsMissing = false;
let tripsKnown = false;

function setTrips(trips: Record<string, TripRec>) {
  writeJSON(TRIPS_KEY, trips);
  set({ trips });
}

/** Fetches only the list of trips (when the current trip is not one this account can open) */
async function pullTripsOnly() {
  if (!canSync() || !supabase) return;
  const { data, error } = await supabase.from("trips").select("id,data,updated_at");
  if (error) {
    if (isMissing(error, "trip")) tripsMissing = true;
    return;
  }
  tripsMissing = false;
  tripsKnown = true;
  const merged: Record<string, TripRec> = { ...state.trips };
  let changed = false;
  const onServer = new Set((data || []).map((r) => r.id));
  for (const id of Object.keys(merged)) {
    if (onServer.has(id) || outbox.some((o) => o.t === "trip" && o.id === id) || (TRIP_BY_ID[id] && state.member === true)) continue;
    delete merged[id];
    changed = true;
  }
  for (const r of data || []) {
    if (outbox.some((o) => o.t === "trip" && o.id === r.id)) continue;
    const m = mergePlaceState(state.trips[r.id] as PlaceState, { updatedAt: new Date(r.updated_at).getTime(), ...(r.data as PlaceState) }).merged;
    if (JSON.stringify(m) !== JSON.stringify(state.trips[r.id])) {
      merged[r.id] = m as TripRec;
      changed = true;
    }
  }
  if (changed) setTrips(merged);
  void pullProfile();
  scheduleFlush(0);
}

// ---------- shared trips: invitations and roles (supabase/saas-3.sql) ----------
/** Invitations sent to this address become trips; the account's roles are read (readers cannot edit) */
async function joinInvitations() {
  if (!supabase || !state.session) return;
  try {
    const { data: n } = await supabase.rpc("accept_invites");
    const { data: rows } = await supabase.from("trip_members").select("trip_id,role").eq("user_id", state.session.user.id);
    if (rows) {
      const roles: Record<string, string> = Object.fromEntries((rows as { trip_id: string; role: string }[]).map((r) => [r.trip_id, r.role]));
      // a trip created here and not on the server yet (its record still waits in the outbox): still this account's
      for (const o of outbox) if (o.t === "trip" && state.roles[o.id] === "owner" && !(o.id in roles)) roles[o.id] = "owner";
      writeJSON("orbes.roles.v1", roles);
      set({ roles });
    }
    if (Number(n) > 0) {
      toast(Number(n) > 1 ? tr("{n} voyages partagés avec vous ont été ajoutés", { n }) : tr("Un voyage partagé avec vous a été ajouté"));
      void pullTripsOnly();
    }
  } catch {
    /* sharing not available yet on the server: nothing to do */
  }
}
/** This account can change the trip (readers of a shared trip cannot) */
/** This account may change this trip (the same rule on screen and in the actions, e.g. renaming) */
const canEditWith = (id: string, role: string | undefined, member: boolean | null | undefined) =>
  // the first shared space always edits its own trips
  (member === true && !!TRIP_BY_ID[id]) || role !== "viewer";
export const canEditTrip = (id: string) => canEditWith(id, state.roles[id], state.member);
export const useCanEdit = (tripId?: string) => {
  const id = useStore((s) => tripId ?? s.tripId);
  const role = useStore((s) => s.roles[id]);
  const member = useStore((s) => s.member);
  return canEditWith(id, role, member);
};

// ---------- profile (table "profiles") ----------
export type Profile = Record<string, unknown> & { uid?: string; updatedAt?: number };

function setProfile(p: Profile) {
  writeJSON(PROFILE_KEY, p);
  set({ profile: p });
}
/** The signed-in account's profile; the one saved on this phone belongs to whoever signed in last */
async function pullProfile() {
  const uid = state.session?.user.id;
  if (!uid || !supabase) return;
  void pullPlan();
  if (state.profile.uid && state.profile.uid !== uid) setProfile({ uid });
  const { data, error } = await supabase.from("profiles").select("data,updated_at").eq("id", uid).maybeSingle();
  if (error) return;
  // the whole profile by updatedAt; the profile photo by its own date and the removed trips entry by entry, so neither
  // is ever lost or brought back (lot avatar, lot trips): the rule is decidePull (src/lib/avatar.ts, run by avatar-sim)
  const { next, push } = decidePull(state.profile, (data?.data || null) as Profile | null, uid, HIDDEN_OPS);
  if (next) setProfile(next);
  if (push) enqueue({ t: "profile" });
  void sweepAvatarFolder(true);
}
const HIDDEN_OPS: HiddenOps = { log: hiddenLog, merge: mergeHidden, same: sameHidden };
let sweptFor: string | null = null;
/** Removes the old photo files of this account's folder that no profile points at any more (a removal that failed, a
 *  change that lost to another device's newer one): best effort, after the profile is pulled (once per account and
 *  launch, only when the profile has a photo field) and before each upload. Nothing happens before supabase/saas-17.sql. */
export async function sweepAvatarFolder(atLaunch = false): Promise<void> {
  const uid = state.session?.user.id;
  if (!uid || !supabase) return;
  const current = readAvatar(state.profile);
  if (atLaunch && (sweptFor === uid || !current)) return;
  if (atLaunch) sweptFor = uid;
  try {
    const bucket = supabase.storage.from(AVATAR_BUCKET);
    const { data, error } = await bucket.list(uid, { limit: 100 });
    if (error || !data?.length) return;
    // re-read: the profile may have changed during the listing; files of another account are never touched
    if (state.session?.user.id !== uid) return;
    const drop = sweepTargets(uid, data, readAvatar(state.profile), Date.now());
    if (drop.length) await bucket.remove(drop);
  } catch {
    /* the next sweep tries again */
  }
}
/** Changes fields of the profile (onboarding, account) and saves them for every phone of this account */
export function updateProfile(patch: Record<string, unknown>) {
  setProfile({ ...state.profile, ...patch, uid: state.session?.user.id || state.profile.uid, updatedAt: Date.now() });
  enqueue({ t: "profile" });
}

/** A new trip of this account: a random id (the server refuses any other for a new trip); returns its id */
export function createTrip(fields: Record<string, unknown>): string {
  const id = uid();
  // its owner at once, even offline (the server's trigger makes it true): « Supprimer » shows on its card (lot trips)
  const roles = { ...state.roles, [id]: "owner" };
  writeJSON("orbes.roles.v1", roles);
  set({ roles });
  updateTrip(id, fields);
  return id;
}

/** Changes fields of a trip's record (title, dates, hotel, days, flights…), shared with its members */
export function updateTrip(id: string, patch: Record<string, unknown>) {
  const now = Date.now();
  const cur = state.trips[id] || {};
  const fieldsAt = { ...(cur.fieldsAt || {}) };
  // a change always beats the version it was made on, even when that version came from a clock ahead of this phone's
  // (the server's preparation, another phone): else the field merge would keep the older value
  let at = now;
  for (const k of Object.keys(patch)) {
    fieldsAt[k] = Math.max(now, (Number(fieldsAt[k]) || 0) + 1);
    at = Math.max(at, fieldsAt[k]);
  }
  setTrips({ ...state.trips, [id]: { ...cur, ...patch, fieldsAt, updatedAt: Math.max(at, (Number(cur.updatedAt) || 0) + 1) } });
  enqueue({ t: "trip", trip: id, id });
}



/** Brings the trip's place records up to date (first programme, places added before, previous version's changes) */
function migrate(tripId: string, pinsSynced: boolean) {
  if (!tripIds().includes(tripId)) return;
  const base = baseTrip(tripId);
  const patches = migrationPatches(base, dataOf(tripId), pinsSynced);
  const ids = Object.keys(patches);
  if (!ids.length) return;
  updateTripData(tripId, (d) => {
    const defs = { ...d.defs };
    for (const id of ids) defs[id] = mergePlaceState(defs[id] as PlaceState, patches[id] as PlaceState).merged as PlaceDef;
    return { ...d, defs };
  });
  // the trips of the code belong to the first shared space: only its members send their records (an account
  // outside it keeps them on this phone; members' records are also sent by the next sync, see pull)
  if (TRIP_BY_ID[tripId] && state.member !== true && !["owner", "editor"].includes(state.roles[tripId] || "")) return;
  ids.forEach((id) => enqueue({ t: "def", trip: tripId, id }));
}

/** Changes fields of a place's sheet (day, slot, removed, deleted, texts, hours, position…), shared with the other phone */
export function updateDef(id: string, patch: Record<string, unknown>): boolean {
  const trip = state.tripId;
  if (programmeLocked(trip)) {
    requestPro("edit");
    return false;
  }
  const now = Date.now();
  setData((d) => {
    const cur = d.defs[id] || {};
    const fieldsAt = { ...(cur.fieldsAt || {}) };
    for (const k of Object.keys(patch)) fieldsAt[k] = now;
    return { ...d, defs: { ...d.defs, [id]: { ...cur, ...patch, fieldsAt, updatedAt: now } } };
  });
  enqueue({ t: "def", trip, id });
  return true;
}

/** A new place of the trip (added from a search, a link or on the map); returns its id */
export function createPlace(fields: Record<string, unknown>): string {
  const id = uid();
  return updateDef(id, { ...fields, origin: "added", order: 1e12 + Date.now() }) ? id : "";
}

// ---------- actions ----------
export function updatePlace(id: string, patch: Partial<PlaceState>) {
  const trip = state.tripId;
  const now = Date.now();
  setData((d) => {
    const cur = d.places[id] || {};
    const fieldsAt = { ...(cur.fieldsAt || {}) };
    for (const k of Object.keys(patch)) fieldsAt[k] = now;
    return { ...d, places: { ...d.places, [id]: { ...cur, ...patch, fieldsAt, updatedAt: now } } };
  });
  enqueue({ t: "place", trip, id });
}

/** Who is writing (first part of the signed-in e-mail), saved next to notes so the assistant can tell them apart */
export function currentAuthor(): string | undefined {
  const e = state.session?.user?.email;
  return e ? e.split("@")[0] : undefined;
}

/** Free-form shared records (checklist items, insurance, extra info on my places), stored like place states:
 * same offline queue, same field-by-field merge, same live sync. Ids use a prefix ("_check:", "_info:", "_pin:"). */
export function updateRecord(id: string, patch: Record<string, unknown>) {
  updatePlace(id, patch as Partial<PlaceState>);
}

export function addContact(c: Omit<Contact, "id" | "createdAt">) {
  const contact: Contact = { ...c, id: uid(), createdAt: Date.now() };
  setData((d) => ({ ...d, contacts: [...d.contacts, contact] }));
  enqueue({ t: "contact", trip: state.tripId, id: contact.id });
}
export function deleteContact(id: string) {
  setData((d) => ({ ...d, contacts: d.contacts.filter((c) => c.id !== id) }));
  enqueue({ t: "contact-del", trip: state.tripId, id });
}

export function addPin(p: Omit<Pin, "id" | "updatedAt">) {
  const pin: Pin = { ...p, id: uid(), updatedAt: Date.now() };
  setData((d) => ({ ...d, pins: [...d.pins, pin] }));
  enqueue({ t: "pin", trip: state.tripId, id: pin.id });
  return pin;
}
export function updatePin(id: string, patch: Partial<Pin>) {
  setData((d) => ({ ...d, pins: d.pins.map((p) => (p.id === id ? { ...p, ...patch, updatedAt: Date.now() } : p)) }));
  enqueue({ t: "pin", trip: state.tripId, id });
}
export function deletePin(id: string) {
  setData((d) => ({ ...d, pins: d.pins.filter((p) => p.id !== id) }));
  enqueue({ t: "pin-del", trip: state.tripId, id });
}

/** `detail` tells what the photo is for in usage stats (e.g. "receipt" for an expense's receipt, place id "_exp:<id>") */
export async function addPhoto(placeId: string, blob: Blob, detail?: string): Promise<boolean> {
  const trip = state.tripId;
  track("photo_added", detail ?? null, trip);
  const photo: Photo = { id: uid(), placeId, local: true, createdAt: Date.now() };
  try {
    await putPhoto(photo.id, blob);
  } catch {
    toast(tr("Stockage plein : la photo n'a pas été enregistrée"));
    return false;
  }
  const u = URL.createObjectURL(blob);
  objectUrls.set(photo.id, u);
  set({ photoUrls: { ...state.photoUrls, [photo.id]: u } });
  updateTripData(trip, (d) => ({ ...d, photos: [...d.photos, photo] }));
  enqueue({ t: "photo", trip, id: photo.id });
  return true;
}
export function deletePhoto(id: string) {
  const trip = state.tripId;
  const ph = state.data.photos.find((p) => p.id === id);
  setData((d) => ({ ...d, photos: d.photos.filter((p) => p.id !== id) }));
  void deletePhotoFile(id).catch(() => undefined);
  const u = objectUrls.get(id);
  if (u) URL.revokeObjectURL(u);
  objectUrls.delete(id);
  if (ph) enqueue({ t: "photo-del", trip, id, path: ph.path || photoPath(trip, ph.placeId, id) });
}

function setSettingsLocal(s: Settings) {
  writeJSON(SETTINGS_KEY, s);
  set({ settings: s });
}
export function setEurRate(eurRate: number) {
  if (!(eurRate > 0)) return;
  setSettingsLocal({ ...state.settings, eurRate });
  enqueue({ t: "settings" });
}

export function photoSrc(p: Photo): string | undefined {
  return state.photoUrls[p.id];
}

// ---------- Pro (supabase/saas-4.sql) ----------
function setPlan(plan: Plan | null) {
  if (plan) writeJSON(PLAN_KEY, plan);
  else
    try {
      localStorage.removeItem(PLAN_KEY);
    } catch {
      /* ignore */
    }
  set({ plan });
}
/** The account's plan, read at each sync (missing on the server = nothing locked, as before) */
export async function pullPlan() {
  const uid = state.session?.user.id;
  if (!uid || !supabase) return;
  linkVisitor(uid);
  const { data, error } = await supabase.rpc("my_plan");
  if (error) {
    if (["PGRST202", "42883"].includes(error.code || "")) setPlan(null);
    return;
  }
  const d = (data || {}) as Partial<Plan>;
  const plan: Plan = { uid, pro: !!d.pro, until: d.until ?? null, granted: !!d.granted, admin: !!d.admin, waitlisted: !!d.waitlisted, prepLeft: Number(d.prepLeft ?? 1), proTrips: Array.isArray(d.proTrips) ? d.proTrips.map(String) : [] };
  // the Passes as they were known, until they are read again (never a flash of "no Pass")
  const known = state.plan?.uid === uid ? state.plan.passes : undefined;
  setPlan(known ? { ...plan, passes: known } : plan);
  // a free account back from "Créer un compte / Se connecter" on the Pro screen: the offer it had chosen opens again
  if (!plan.pro && pendingOffer()) requestPro("info");
  else if (plan.pro) clearOffer();
  // who offers Pro on a trip (supabase/saas-13.sql): only read for a free account with a Pro trip other than the code
  // trips (a Pro account, a member or an admin never shows it)
  if (plan.pro || !plan.proTrips.some((id) => !TRIP_BY_ID[id])) {
    if (known) setPlan(plan);
    return;
  }
  const passes: Record<string, TripPass> = {};
  try {
    const r = await supabase.rpc("my_trip_passes");
    // missing on the server (before saas-13.sql) or any error: no Pass shown, nothing else changes
    if (!r.error && Array.isArray(r.data))
      for (const x of r.data as Record<string, unknown>[]) {
        if (typeof x?.trip !== "string") continue;
        passes[x.trip] = { kind: x.kind === "pass" ? "pass" : "owner", until: typeof x.until === "string" ? x.until : null, by: typeof x.by === "string" && x.by ? x.by : null, mine: x.mine === true };
      }
  } catch {
    /* no Pass shown */
  }
  if (state.session?.user.id !== uid || state.plan?.uid !== uid) return;
  setPlan({ ...(state.plan as Plan), passes });
}
/** This trip has Pro for this account: its own Pro, a code trip, or the trip's Pro (its owner's Pro or a Pass), for
 *  every traveller of it; unknown = treated as Pro so nothing is blocked by mistake */
export const tripHasPro = (tripId: string) => tripPro(state.plan, tripId, !!TRIP_BY_ID[tripId]);
export const useTripHasPro = (tripId: string) => useStore((s) => tripPro(s.plan, tripId, !!TRIP_BY_ID[tripId]));

// The offer chosen on the Pro screen by someone signed out, kept on this device while they create an account or
// sign in (7 days at most): the Pro screen opens again on it once signed in.
const OFFER_KEY = "orbes.offer";
type Offer = "pass" | "annual" | "business";
export function rememberOffer(sel: Offer) {
  try {
    localStorage.setItem(OFFER_KEY, JSON.stringify({ sel, at: Date.now() }));
  } catch {
    /* ignore */
  }
}
/** The offer remembered, if recent (read only) */
export function pendingOffer(): Offer | null {
  try {
    const o = JSON.parse(localStorage.getItem(OFFER_KEY) || "null") as { sel?: string; at?: number } | null;
    if (!o || !["pass", "annual", "business"].includes(o.sel || "") || !(Number(o.at) > Date.now() - 7 * 864e5)) return null;
    return o.sel as Offer;
  } catch {
    return null;
  }
}
/** Forgets the offer once the Pro screen has shown it */
export function clearOffer() {
  try {
    localStorage.removeItem(OFFER_KEY);
  } catch {
    /* ignore */
  }
}
/** This account has Pro (its own); unknown = treated as Pro so nothing is blocked by mistake */
export const hasPro = () => !state.plan || state.plan.pro;
export const useHasPro = () => useStore((s) => !s.plan || s.plan.pro);
/** A validated trip's programme can no longer change without Pro (the account's, or the trip owner's) */
export function programmeLocked(tripId: string = state.tripId): boolean {
  const p = state.plan;
  if (!p || p.pro || TRIP_BY_ID[tripId] || p.proTrips.includes(tripId)) return false;
  return (state.trips[tripId]?.draft as { status?: string } | undefined)?.status === "done";
}
export const useProgrammeLocked = () => useStore((s) => programmeLocked(s.tripId));
/** Opens the Pro screen (why: a locked programme, the free trip of the month used, exports…) */
export function requestPro(why: ProReason = "info") {
  set({ proAsk: why });
}
export const closePro = () => set({ proAsk: null });
/** Before an action that changes the programme: true (and the Pro screen opens) when it needs Pro */
export function needPro(tripId?: string): boolean {
  if (!programmeLocked(tripId)) return false;
  requestPro("edit");
  return true;
}

// ---------- a trip's life (lot trips, see tripLife.ts / tripActions.ts) ----------
/** Every change of the store (for a watcher outside React: tripActions.watchTrips) */
export function onStoreChange(l: () => void): () => void {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}
/** Changes of this trip's places, notes or photos still wait in the outbox (its copy on this phone holds them; the
 *  record itself lives in the trips list, not in that copy) */
export const tripWaits = (id: string) => outbox.some((o) => o.t !== "trip" && "trip" in o && o.trip === id);
/**
 * A trip deleted, left or gone from this account: what this phone keeps of it is freed — its places, notes and
 * photos already sent (the server keeps them). Only when none of its changes still waits to be sent (else everything
 * stays and the sweep at the next start tries again).
 * `drop` (left): its record, the role and its waiting changes go too (the server would refuse them now), and its
 * « Demander au carnet » history and invitation draft (kept on this phone only) with them. A deleted trip keeps those
 * two while it can be restored (forgetTripNotesHere, once the 30 days are over).
 * Never a trip of the code; never the current trip's data in memory.
 */
export function forgetTripHere(id: string, { drop }: { drop: boolean }) {
  if (TRIP_BY_ID[id]) return;
  if (drop) {
    outbox = outbox.filter((o) => !("trip" in o && o.trip === id));
    persistOutbox();
    if (state.trips[id]) {
      const trips = { ...state.trips };
      delete trips[id];
      setTrips(trips);
    }
    if (id in state.roles) {
      const roles = { ...state.roles };
      delete roles[id];
      writeJSON("orbes.roles.v1", roles);
      set({ roles });
    }
  }
  if (drop) forgetTripNotesHere(id);
  if (tripWaits(id)) return;
  const stored = readJSON<Data>(dataKey(id));
  for (const p of stored?.photos || []) if (p?.id && (p.path || p.synced)) void deletePhotoFile(p.id).catch(() => undefined);
  try {
    localStorage.removeItem(dataKey(id));
  } catch {
    /* ignore */
  }
}
/** What only this phone keeps of a trip (never on the server): its « Demander au carnet » history, its invitation draft */
export function forgetTripNotesHere(id: string) {
  if (TRIP_BY_ID[id]) return;
  try {
    for (const k of ["orbes.ask.v1." + id, "orbes.wizard.invites." + id]) localStorage.removeItem(k);
  } catch {
    /* ignore */
  }
}
/** This phone still holds the places of this trip */
export const tripHeldHere = (id: string) => {
  try {
    return localStorage.getItem(dataKey(id)) != null;
  } catch {
    return false;
  }
};

/** The account is gone (deleted): its unsent changes are dropped, never sent after it */
export function discardPending() {
  outbox = [];
  persistOutbox();
  set({ pending: 0 });
}
