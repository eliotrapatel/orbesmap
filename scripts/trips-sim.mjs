// Simulation of the lot « trips » (renommer, supprimer, quitter, retirer un voyage), Dec 2026.
// Run from the repo:  node scripts/trips-sim.mjs
// Nothing leaves this computer: the rules are imported as they are, the server's preparation runs on a fake database,
// the rest is read from the files. Exits with code 1 when a check fails.
import { register } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { execSync } from "node:child_process";

// a ".js" under api/ is read from its ".ts" (same loader as scripts/prepare-sim.mjs)
register(
  "data:text/javascript," +
    encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if ((spec.startsWith("./") || spec.startsWith("../")) && spec.endsWith(".js") && ctx.parentURL && ctx.parentURL.includes("/api/")) {
    return next(spec.replace(/\\.js$/, ".ts"), ctx);
  }
  return next(spec, ctx);
}`),
  import.meta.url,
);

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
/** the body of a top-level function / const of a file (from its name to the next top-level declaration) */
const body = (src, start) => {
  const i = src.indexOf(start);
  if (i < 0) return "";
  const rest = src.slice(i + start.length);
  const j = rest.search(/\n(export |function |const |let |type |async function |\/\/ -{4})/);
  let out = start + (j < 0 ? rest : rest.slice(0, j));
  // the doc comment of the next declaration is not part of this one
  for (let k = 0; k < 5; k++) out = out.replace(/\n\s*(\/\*\*[\s\S]*?\*\/|\/\/[^\n]*)?\s*$/, "");
  return out;
};
/** code without its // comments */
const noComments = (src) => src.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
/** SQL without its comments */
const code = (sql) => sql.split("\n").map((l) => l.replace(/--.*$/, "")).join("\n");

const L = await import("../src/lib/tripLife.ts");
const DAY = 864e5;
const NOW = Date.parse("2026-12-02T10:00:00Z");

// ---------------------------------------------------------------- 1. the name
section("1 · Renaming: what a name may be");
{
  check(L.titleProblem("") === "empty" && L.titleProblem("   ") === "empty" && L.titleProblem("\n\t") === "empty" && L.titleProblem("  ") === "empty", "empty, spaces only, tabs and line breaks only: refused (« Donnez un nom au voyage. »)");
  const eighty = "a".repeat(80);
  check(L.titleProblem(eighty) === null && L.titleProblem(eighty + "b") === "long", "80 characters accepted, 81 refused");
  check(L.titleProblem("🇨🇳".repeat(10) + "x".repeat(70)) === "long" && L.titleProblem("✈️".repeat(1) + "y".repeat(78)) === null, "characters counted as code points (an emoji is not 2 UTF-16 units)");
  check(L.titleProblem("  " + eighty + "   ") === null, "spaces at the ends do not count");
  check(L.cleanTitle("  Rome\t\tet\n Naples \u0007 ") === "Rome et Naples", "control characters and runs of spaces cleaned, ends trimmed");
  check(L.cleanTitle("Tokyo · 東京 🍣") === "Tokyo · 東京 🍣", "accents, other scripts and emoji kept as typed");
  check(L.TITLE_MAX === 80 && L.RESTORE_DAYS === 30, "limits: 80 characters, 30 days to restore");
}

// ---------------------------------------------------------------- 2. what each person may do
section("2 · The « … » menu and « Ce voyage », per role");
{
  const a = (o) => L.tripActions({ member: false, canEdit: true, ...o });
  check(JSON.stringify(a({ id: "t1", role: "owner" })) === JSON.stringify({ rename: true, end: "delete" }), "owner: Renommer + Supprimer");
  check(JSON.stringify(a({ id: "t1", role: "editor" })) === JSON.stringify({ rename: true, end: "leave" }), "editor: Renommer + Quitter ce voyage");
  check(JSON.stringify(a({ id: "t1", role: "viewer", canEdit: false })) === JSON.stringify({ rename: false, end: "leave" }), "reader: Quitter ce voyage only (no rename)");
  check(JSON.stringify(a({ id: "sha-2026", role: undefined, member: true })) === JSON.stringify({ rename: true, end: "hide" }), "sha-2026 for a member: Renommer + Retirer de ma liste");
  check(a({ id: "gz-2026", role: "owner", member: true }).end === "hide", "gz-2026: never Supprimer, even with a role");
  check(a({ id: "sha-2026", role: "editor", member: true }).end === "hide", "a code trip is never left either");
  check(JSON.stringify(a({ id: "t9", role: undefined })) === JSON.stringify({ rename: true, end: null }), "role not known yet: no end action (only what is sure)");
}

// ---------------------------------------------------------------- 3. the lock of a free validated trip
section("3 · Lock exception: renaming only");
{
  const acts = read("src/lib/tripActions.ts");
  const ui = read("src/components/v3/TripManage.tsx");
  const life = read("src/lib/tripLife.ts");
  check(!/programmeLocked|draft|status/.test(body(life, "export function tripActions(")), "tripActions never reads the lock: rename stays allowed on a locked free trip");
  const rename = body(acts, "export function renameTrip(");
  check(/updateTrip\(id, \{ title \}\);/.test(rename) && (rename.match(/updateTrip\(/g) || []).length === 1, "renameTrip writes exactly one field: { title }");
  check(!/subtitle|\bcode\b/.test(noComments(rename)), "…never the subtitle nor the map's short code");
  check(!/needPro\(|requestPro\(|programmeLocked\(/.test(acts) && !/needPro\(|requestPro\(|programmeLocked\(/.test(ui), "no needPro / requestPro / programmeLocked in tripActions.ts and TripManage.tsx (delete, restore, hide, leave never open Pro)");
  let base = "";
  try {
    base = execSync("git show 10f0e9c:src/lib/store.ts", { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    base = "";
  }
  const store = read("src/lib/store.ts");
  if (!base) console.log("  (git or commit 10f0e9c unavailable here: the comparison with production is skipped)");
  else {
    for (const f of ["export function programmeLocked(", "export const useProgrammeLocked =", "export function needPro(", "export function requestPro(", "export function updateTrip(", "export function updateDef("])
      check(body(store, f) === body(base, f) && body(base, f).length > 20, `${f.replace(/^export (function|const) /, "").replace(/[(=]\s*$/, "").trim()}: identical to production 10f0e9c`);
  }
  const sql = code(read("supabase/saas-16.sql"));
  check(!/upsert_place|trip_locked|reserve_ai|my_plan|prepared_trips/.test(sql), "saas-16.sql touches neither the lock (upsert_place, trip_locked) nor the plan / AI quota");
}

// ---------------------------------------------------------------- 4. lists
section("4 · Soft delete, hidden trips: what each list shows");
{
  const records = {
    a: { title: "A" },
    b: { title: "B", deleted: true, deletedAt: NOW - 2 * DAY },
    c: { title: "C", deleted: false, deletedAt: null },
    d: { title: "D", deleted: true, deletedAt: NOW - 31 * DAY },
    e: { title: "E", deleted: true },
    f: { title: "F", deleted: true, deletedAt: NOW - 1 * DAY },
    g: { title: "G", deleted: true, deletedAt: NOW - 3 * DAY },
  };
  const codeIds = ["sha-2026", "gz-2026"];
  const vis = (o) => L.visibleTripIds({ records, codeIds, member: false, hidden: {}, ...o }).sort().join(",");
  check(vis({}) === "a,c", "deleted trips hidden, the others (a restored one too) kept");
  check(vis({ member: true }) === "a,c,gz-2026,sha-2026", "the code trips added for the shared space's members");
  check(vis({ member: true, hidden: { "sha-2026": NOW } }) === "a,c,gz-2026", "a trip removed from the list: gone for this account");
  check(vis({ member: false, records: { ...records, "sha-2026": { title: "x" } } }).includes("sha-2026"), "same rule as before for a code trip's record seen by another account");
  check(L.hiddenOf({ hiddenTrips: { "sha-2026": NOW, bad: "x" } })["sha-2026"] === NOW && !("bad" in L.hiddenOf({ hiddenTrips: { bad: "x" } })) && Object.keys(L.hiddenOf({ hiddenTrips: [1] })).length === 0 && Object.keys(L.hiddenOf(null)).length === 0, "hiddenOf reads a damaged profile safely");
  const roles = { a: "owner", b: "owner", d: "owner", e: "owner", f: "owner", g: "editor" };
  const r = L.removedList({ records, roles, hidden: { "gz-2026": NOW - 5, "sha-2026": NOW }, codeIds, member: true, now: NOW });
  check(r.deleted.map((x) => x.id).join(",") === "f,b", "« Voyages supprimés »: the owner's deleted trips within 30 days, newest first");
  check(!r.deleted.some((x) => x.id === "d"), "31 days later: no longer listed (stays hidden, no purge)");
  check(!r.deleted.some((x) => x.id === "e"), "a deletion without its date is never listed");
  check(!r.deleted.some((x) => x.id === "g"), "a trip deleted by its owner is not restorable by an editor");
  check(L.daysLeft({ deleted: true, deletedAt: NOW }, NOW) === 30 && r.deleted[0].left === 29 && r.deleted[1].left === 28 && L.daysLeft({ deleted: true, deletedAt: NOW - 29.5 * DAY }, NOW) === 1, "days left: 30 on the day, 29 the day after, 28 two days after, never 0");
  check(r.hidden.map((x) => x.id).join(",") === "sha-2026,gz-2026", "the trips removed from the list, newest first");
  check(L.removedList({ records, roles, hidden: { "sha-2026": NOW }, codeIds, member: false, now: NOW }).hidden.length === 0, "a hidden code trip is listed only where it would show (members)");
  check(L.restorable({ deleted: true, deletedAt: NOW }, NOW) && !L.restorable({ deleted: false, deletedAt: NOW }, NOW) && !L.restorable({ deleted: "true", deletedAt: NOW }, NOW), "restorable: deleted === true and dated");
  check(JSON.stringify(L.deletedPatch(5)) === '{"deleted":true,"deletedAt":5}' && JSON.stringify(L.restoredPatch()) === '{"deleted":false,"deletedAt":null}', "the fields written: deleted + deletedAt, and back");
}

// ---------------------------------------------------------------- 5. the field merge across devices
section("5 · Field merge: devices and travellers");
{
  const { mergePlaceState } = await import("../src/lib/model.ts");
  // the same stamping as store.updateTrip
  const write = (rec, patch, now) => {
    const fieldsAt = { ...(rec.fieldsAt || {}) };
    let at = now;
    for (const k of Object.keys(patch)) {
      fieldsAt[k] = Math.max(now, (Number(fieldsAt[k]) || 0) + 1);
      at = Math.max(at, fieldsAt[k]);
    }
    return { ...rec, ...patch, fieldsAt, updatedAt: Math.max(at, (Number(rec.updatedAt) || 0) + 1) };
  };
  const base = write({}, { title: "Rome", start: "2027-03-01" }, 1000);
  const a = write(base, L.deletedPatch(2000), 2000);
  const b = write(base, { title: "Rome et Naples" }, 2001);
  const server = mergePlaceState(mergePlaceState(base, a).merged, b).merged;
  check(server.deleted === true && server.title === "Rome et Naples", "the owner deletes on his phone while a traveller renames: both kept (deleted, new name)");
  const restored = write(server, L.restoredPatch(), 3000);
  const after = mergePlaceState(server, restored).merged;
  check(after.deleted === false && after.deletedAt === null && after.title === "Rome et Naples", "a restore after the delete wins");
  const stale = mergePlaceState(after, base).merged;
  check(stale.deleted === false && stale.title === "Rome et Naples", "a device still on the old record cannot undo the restore");
  const staleDel = mergePlaceState(server, base).merged;
  check(staleDel.deleted === true, "…nor undo a delete");
  const renamedLocked = write({ ...base, draft: { status: "done" } }, { title: "Rome 2027" }, 4000);
  check(renamedLocked.title === "Rome 2027" && renamedLocked.draft.status === "done" && Object.keys(renamedLocked.fieldsAt).sort().join(",") === "start,title", "renaming a validated (locked) trip changes the title only, the validation stays");
}

// ---------------------------------------------------------------- 6. the app's wiring
section("6 · Wiring in the app");
{
  const acts = read("src/lib/tripActions.ts");
  const store = read("src/lib/store.ts");
  const del = body(acts, "export async function deleteTrip(");
  check(/isCodeTrip\(id\) \|\| s\.roles\[id\] !== "owner"\) throw/.test(del) && del.indexOf("throw") < del.indexOf("updateTrip("), "deleteTrip: code trips and non-owners refused before any write");
  check(/updateTrip\(id, deletedPatch\(Date\.now\(\)\)\)/.test(del), "deleteTrip: a soft delete through the normal field merge");
  check(/rpc\("close_trip_link", \{ p_trip: id \}\)/.test(del) && /forgetOfflineIfFor\(id\)/.test(del) && /forgetTripHere\(id, \{ drop: false \}\)/.test(del) && /stopPrepare\(\)/.test(del), "deleteTrip: public link closed, offline pack and this phone's copy freed, preparation here stopped");
  check(/openShare\(false\)/.test(body(acts, "function leaveTripScreen(")) && /leaveTripScreen\(id\)/.test(del), "the open trip deleted: « Partager » closed, « Mes voyages » shown");
  check(!/from\("trips"\)\.delete|\.delete\(\)/.test(acts) && !/prepared_trips/.test(acts), "never a trips row deleted, never the free preparation given back (prepared_trips untouched)");
  const leave = body(acts, "export async function leaveTrip(");
  check(/removePerson\(id, me\)/.test(leave) && /forgetTripHere\(id, \{ drop: true \}\)/.test(leave) && leave.indexOf("removePerson") < leave.indexOf("forgetTripHere") && /isCodeTrip\(id\)/.test(leave), "leaveTrip: own row removed first (online), then this phone forgets the trip; code trips refused");
  check(/role !== "editor" && role !== "viewer"/.test(leave), "leaveTrip: only an editor or a reader (never the owner)");
  const hide = body(acts, "export function hideTrip(");
  check(/updateProfile\(\{ hiddenTrips:/.test(hide) && !/updateTrip|forgetTripHere|deleteOffline|forgetOfflineIfFor/.test(hide) && /if \(!isCodeTrip\(id\)\) throw/.test(hide), "hideTrip: code trips only, profile.hiddenTrips only (nothing deleted, the father keeps everything)");
  check(/updateProfile\(\{ hiddenTrips: hidden \}\)/.test(body(acts, "export function unhideTrip(")) && /track\("trip_restored", "hidden", id\)/.test(acts), "unhideTrip puts it back (trip_restored « hidden »)");
  const restore = body(acts, "export function restoreTrip(");
  check(/s\.roles\[id\] !== "owner"/.test(restore) && /restorable\(/.test(restore) && /updateTrip\(id, restoredPatch\(\)\)/.test(restore), "restoreTrip: owner, within 30 days, through the field merge");
  const watch = body(acts, "export function watchTrips(");
  check(/watchTrips\(\);/.test(read("src/main.tsx")), "watchTrips started once from main.tsx");
  check(/supprimé sur un autre appareil/.test(watch) && /supprimé par son propriétaire/.test(watch) && /roles\[id\] === "owner"/.test(watch), "deleted elsewhere: « sur un autre appareil » for its owner, « par son propriétaire » for a traveller");
  check(/deletedHere\.has\(id\)/.test(watch) && /tripHeldHere\(id\)/.test(watch), "…never for a deletion made here; deleted trips still held here freed at start");
  const forget = body(store, "export function forgetTripHere(");
  check(/^export function forgetTripHere\(id: string, \{ drop \}: \{ drop: boolean \}\) \{\n  if \(TRIP_BY_ID\[id\]\) return;/.test(forget), "forgetTripHere never touches a code trip");
  check(forget.indexOf("if (tripWaits(id)) return;") > 0 && forget.indexOf("if (tripWaits(id)) return;") < forget.indexOf("deletePhotoFile") && /"orbes\.ask\.v1\." \+ id/.test(forget) && /"orbes\.wizard\.invites\." \+ id/.test(forget), "…frees photos, « Demander au carnet » history and invitation draft only when no change waits");
  check(/o\.t !== "trip" && "trip" in o && o\.trip === id/.test(store), "…the trip's own record (sent through the outbox) does not hold its copy back");
  check(/roles\[o\.id\] === "owner" && !\(o\.id in roles\)/.test(store) && /const roles = \{ \.\.\.state\.roles, \[id\]: "owner" \};/.test(body(store, "export function createTrip(")), "a trip created here is its owner's at once (« Supprimer » offline too)");
  check(/visibleTripIds\(\{ records: state\.trips, codeIds: Object\.keys\(TRIP_BY_ID\), member: codeTripsVisible\(\), hidden: hiddenOf\(state\.profile\) \}\)/.test(store) && /useStore\(\(s\) => s\.profile\.hiddenTrips\)/.test(store), "every list goes through tripIds() (hidden trips included), re-drawn when the list changes");
  check(/hiddenOf\(getState\(\)\.profile\)/.test(read("src/lib/alerts.ts")) && /hiddenOf\(getState\(\)\.profile\)/.test(read("src/components/v3/AlertsAndInbox.tsx")), "forwarded bookings: hidden trips skipped like deleted ones");
  check(/x\?\.deleted !== true && \(x\?\.draft/.test(read("src/lib/publicTrip.ts")), "a deleted copy never blocks copying that programme again");
  check(/tripIds\(\)\.includes\(trip\) \|\| gone\(\)/.test(read("src/lib/join.ts")) && /if \(!gone\(\)\) \{/.test(read("src/lib/join.ts")), "an invitation to a trip deleted meanwhile: no wait, nothing opens");
  check(/export const offlineTrip = \(\) => status\.trip;/.test(read("src/lib/offline.ts")), "the offline pack says which trip it is for");
  const trips = read("src/components/v3/Trips.tsx");
  check((trips.match(/<RemovedTripsLink \/>/g) || []).length === 2 && (trips.match(/<TmNotice \/>/g) || []).length === 2 && (trips.match(/<TripMore trip=/g) || []).length === 2, "« Mes voyages »: « … » on the hero and every card, « Voyages supprimés » in the list and the empty state");
  const account = read("src/components/Account.tsx");
  check(/<TripNameRow trip=\{trip\} \/>/.test(account) && /<TripEndRow trip=\{trip\} \/>/.test(account), "« Ce voyage »: the name row on top, the way out at the bottom");
}

// ---------------------------------------------------------------- 7. the server
section("7 · Server: a deleted trip is left alone");
{
  const P = await import("../api/prepare.ts");
  const prep = (extra = {}) => ({ draft: { status: "preparing", lease: { by: "server", at: NOW - 7 * 60_000, hold: null } }, ...extra });
  const ids = P.staleRuns([{ id: "ok", data: prep() }, { id: "gone", data: prep({ deleted: true, deletedAt: NOW - 1000 }) }], NOW);
  check(ids.join(",") === "ok", "the cron never restarts a deleted trip's preparation");

  // a small fake database for runUnit / handle / runPhotos
  const fake = (data) => {
    let v = 0;
    const rows = new Map([["t1", { data: structuredClone(data), updatedAt: "r0" }]]);
    const st = { scratch: { run: "run1", user: "u1", ctx: {}, bookings: [{ id: 11, task: "day" }, { id: 12, task: "day" }], spent: {}, attempts: {}, errored: [], only: null, capHit: null, pending: null, inflight: null, notified: null, done: false, at: NOW, v: 1 }, deleted: [], events: [], photos: 0, kicks: 0, ai: 0 };
    const db = {
      async getTrip(id) {
        const r = rows.get(id);
        return r ? { data: structuredClone(r.data), updatedAt: r.updatedAt } : null;
      },
      async patchTrip(id, d, u) {
        const r = rows.get(id);
        if (!r || r.updatedAt !== u) return false;
        rows.set(id, { data: structuredClone(d), updatedAt: `r${++v}` });
        return true;
      },
      async role(_t, user) {
        return user === "u1" ? "owner" : null;
      },
      async getScratch() {
        return structuredClone(st.scratch);
      },
      async writeScratch(_t, s, expect) {
        if (expect && (expect.run !== st.scratch.run || expect.v !== st.scratch.v)) return false;
        st.scratch = structuredClone(s);
        return true;
      },
      async deleteUsage(list) {
        st.deleted.push(...list);
      },
      async event(...a) {
        st.events.push(a);
      },
      async claimPhotos() {
        st.photos++;
        return true;
      },
      listPlaces: async () => [], insertPlace: async () => {}, patchPlace: async () => true, updateUsage: async () => {}, profile: async () => ({}), pushSubs: async () => [], dropPushSub: async () => {}, email: async () => null,
    };
    const deps = {
      db, secret: "s", now: () => NOW, sleep: async () => {}, log: () => {}, schedule: (p) => void Promise.resolve(p).catch(() => {}),
      verify: async (tok) => (tok === "tok-owner" ? "u1" : tok === "tok-other" ? "u2" : null),
      ai: async () => {
        st.ai++;
        throw new Error("no AI in this simulation");
      },
      reserve: async () => ({ refused: "error" }), geocode: async () => null, kick: async () => {
        st.kicks++;
        return true;
      },
      photoIo: {}, kickPhotos: async () => true,
    };
    return { rows, st, deps };
  };

  {
    const w = fake(prep({ deleted: true, deletedAt: NOW - 1000 }));
    const out = await P.runUnit("t1", w.deps);
    const d = w.rows.get("t1").data.draft;
    check(out === "deleted", "a preparation step on a deleted trip: stopped (runUnit → « deleted »)");
    check(d.status === "preparing" && !d.lease && typeof d.error === "string" && d.error.length > 0, "…its draft says it stopped (no lease left: the app never shows it running)");
    check(w.st.scratch.done === true && w.st.deleted.sort().join(",") === "11,12", "…its unused AI requests given back to the day's cap");
    check(w.st.events.length === 0 && w.st.ai === 0 && w.st.kicks === 0, "…no « prep_failed », no AI request, no next step");
  }
  {
    const w = fake(prep());
    w.rows.get("t1").data.draft.lease = { by: "server", at: NOW, hold: "someone" };
    const out = await P.runUnit("t1", w.deps);
    check(out === "busy", "a trip not deleted: unchanged behaviour (busy while another call works)");
  }
  const call = (deps, action, tok = "tok-owner") =>
    P.handle(new Request("https://orbesmap.vercel.app/api/prepare", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok}` }, body: JSON.stringify({ trip: "t1", action }) }), deps);
  {
    const w = fake(prep({ deleted: true, deletedAt: NOW - 1000 }));
    const r1 = await call(w.deps, "start");
    const r2 = await call(w.deps, "photos");
    const r3 = await call(w.deps, "status");
    check(r1.status === 410 && r2.status === 410 && r3.status === 410 && (await r1.json()).error === "deleted", "the app asking for a deleted trip (start, photos, status): 410 « deleted », nothing done");
    check(w.st.photos === 0, "…no photo pass claimed");
    const r4 = await call(w.deps, "start", "tok-other");
    check(r4.status !== 410, "a stranger learns nothing (no 410 without a role)");
  }
  {
    const w = fake({ deleted: true, deletedAt: NOW });
    const out = await P.runPhotos("t1", w.deps);
    check(out === "deleted" && w.st.photos === 0, "the photo pass skips a deleted trip");
  }
  check(/if \(t\.data\.deleted === true\) return false;/.test(read("api/cron.ts")), "cron: no morning message for a deleted trip");
  check(/t\.data\?\.deleted !== true/.test(read("api/inbound.ts")), "a forwarded booking never lands in a deleted trip");
  for (const f of ["src/lib/tripActions.ts", "src/components/v3/TripManage.tsx", "src/lib/tripLife.ts"]) check(!/prepared_trips/.test(read(f)), `${f}: prepared_trips never touched (no refund of the free preparation)`);
}

// ---------------------------------------------------------------- 8. SQL
section("8 · supabase/saas-16.sql");
{
  const raw = read("supabase/saas-16.sql");
  const sql = code(raw);
  const names = ["trip_renamed", "trip_deleted", "trip_restored", "trip_left", "trip_hidden"];
  const ins = /insert into public\.event_names \(name, lot\) values([\s\S]*?)on conflict \(name\) do nothing;/.exec(sql)?.[1] || "";
  check(names.every((n) => ins.includes(`('${n}', 'trips')`)), "the 5 steps inserted into event_names (lot 'trips'), on conflict do nothing");
  check(/to_regclass\('public\.event_names'\)/.test(read("supabase/saas-12.sql")), "…which saas-12's deployed track_event already accepts");
  check(/create or replace function public\.trips_guard_deleted\(\)/.test(sql) && /drop trigger if exists trips_guard_deleted on public\.trips;/.test(sql) && /create trigger trips_guard_deleted before insert or update on public\.trips/.test(sql), "guard: create or replace + drop trigger if exists (re-runnable)");
  const guard = sql.slice(sql.indexOf("create or replace function public.trips_guard_deleted()"), sql.indexOf("drop trigger if exists trips_guard_deleted"));
  check(/if auth\.uid\(\) is null then\s+return new;/.test(guard), "the service key and the SQL editor pass untouched");
  check(/new\.id not in \('sha-2026', 'gz-2026'\)/.test(guard) && /public\.trip_role\(new\.id\) = 'owner'/.test(guard), "only the owner deletes / restores, never sha-2026 nor gz-2026");
  check(/is not distinct from \(old\.data -> 'deleted'\)/.test(guard) && /is not distinct from \(old\.data -> 'deletedAt'\)/.test(guard), "the same values sent again (an editor re-sending the merged record) pass");
  check(/jsonb_set\(new\.data, array\[k\], old\.data -> k, true\)/.test(guard) && /jsonb_set\(new\.data, '\{fieldsAt\}', nfa, true\)/.test(guard), "a refused change is put back, its date in fieldsAt too (the other fields of the write go through)");
  const pub = sql.slice(sql.indexOf("create or replace function public.public_trip"), sql.indexOf("create or replace function public.accept_invites"));
  check(/and coalesce\(t\.data ->> 'deleted', 'false'\) <> 'true';/.test(pub) && /where l\.slug = lower\(p_slug\) and l\.active/.test(pub), "public_trip: a deleted trip's link answers nothing");
  const old6 = read("supabase/saas-6.sql");
  const fieldsOf = (s) => /where k in \('code'[^)]*\)/.exec(s)?.[0];
  check(fieldsOf(pub) === fieldsOf(old6) && /language sql\s+stable\s+security definer/.test(pub) && /grant execute on function public\.public_trip\(text\) to anon, authenticated;/.test(pub), "…same fields, same function kind, same grants as saas-6.sql");
  const acc = sql.slice(sql.indexOf("create or replace function public.accept_invites"));
  check((acc.match(/coalesce\(t\.data ->> 'deleted', 'false'\) = 'true'/g) || []).length === 2, "accept_invites: a deleted trip's invitations neither joined nor removed");
  check(/get diagnostics n = row_count;/.test(acc) && /email_confirmed_at is not null/.test(acc) && /grant execute on function public\.accept_invites\(\) to authenticated;/.test(acc), "…same count, same confirmed-address rule, same grant as saas-3.sql");
  check(!/\bdelete from public\.trips\b|drop table|truncate/i.test(sql), "no purge, nothing dropped");
  check(!/create policy|drop policy|function public\.upsert_trip|function public\.track_event|function public\.invite_preview|function public\.invite_claim/.test(sql), "RLS, upsert_trip, track_event, invite_preview, invite_claim untouched");
}

// ---------------------------------------------------------------- 9. events
section("9 · Events per account");
{
  const track = read("src/lib/track.ts");
  const stepType = /export type Step =([\s\S]*?);\n/.exec(track)[1];
  const names = ["trip_renamed", "trip_deleted", "trip_restored", "trip_left", "trip_hidden"];
  check(names.every((n) => stepType.includes(`"${n}"`)), "the 5 names are steps of src/lib/track.ts");
  const T = await import("../api/track.ts");
  check(names.every((n) => T.STEP_NAMES.has(n)), "…and in api/track.ts STEP_NAMES");
  const acts = read("src/lib/tripActions.ts");
  check(/track\("trip_renamed", where, id\)/.test(acts) && /track\("trip_deleted", where, id\)/.test(acts) && /track\("trip_restored", "deleted", id\)/.test(acts) && /track\("trip_left", where, id\)/.test(acts) && /track\("trip_hidden", where, id\)/.test(acts), "each action records its step, with where it was done");
}

// ---------------------------------------------------------------- 10. in-app confirmations
section("10 · Confirmations inside the app");
{
  for (const f of ["src/components/v3/TripManage.tsx", "src/lib/tripActions.ts", "src/components/v3/ShareTrip.tsx"]) check(!/\b(window\.)?(confirm|prompt)\(/.test(read(f)), `${f}: no window.confirm / prompt`);
  const ui = read("src/components/v3/TripManage.tsx");
  check(/role="dialog" aria-modal="true"/.test(ui) && /useEscape\(onClose\)/.test(ui) && /useEscape\(\(\) => onClose\(true\)\)/.test(ui), "dialogs and menu: role, Escape (and the phone's back)");
  check(/initial=\{cancel\}/.test(ui) && /aria-disabled=\{busy\}/.test(ui), "a confirmation starts on « Annuler » and keeps the focus on a button while it works");
  check(/role="menu"/.test(ui) && /role="menuitem"/.test(ui) && /ArrowDown/.test(ui) && /"Home"/.test(ui) && /"End"/.test(ui), "the menu works with the keyboard (arrows, Home, End)");
  const css = read("src/styles/trips.css");
  check(/\.tm-more \{[^}]*width: 44px; height: 44px;/.test(css) && /\.tm-item \{[^}]*min-height: 44px;/.test(css) && /\.tm-chip \{[^}]*min-height: 44px;/.test(css), "44 px targets (« … », menu items, restore buttons)");
  check(!/glow|radial-gradient|orbit|gold/i.test(css.replace(/\/\*[\s\S]*?\*\//g, "")), "no glow, no orbit, no gold in the new styles");
  check(/<TripLeaveButton trip=\{trip\} \/>/.test(read("src/components/v3/ShareTrip.tsx")), "« Partager »: « Quitter ce voyage » opens the same in-app confirmation");
}

// ---------------------------------------------------------------- 11. English
section("11 · Texts · English for every t(\"…\") of this lot");
{
  const EN = {};
  for (const f of readdirSync(new URL("src/i18n/en/", ROOT))) Object.assign(EN, (await import(new URL(`src/i18n/en/${f}`, ROOT))).default);
  const found = new Set();
  const scan = (txt) => {
    for (const m of txt.matchAll(/\bt\("((?:[^"\\]|\\.)*)"/g)) found.add(JSON.parse(`"${m[1]}"`));
  };
  for (const f of ["src/lib/tripActions.ts", "src/components/v3/TripManage.tsx"]) scan(read(f));
  try {
    const diff = execSync("git diff 10f0e9c -- src", { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "ignore"] });
    scan(diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).join("\n"));
  } catch {
    /* the new files above are checked anyway */
  }
  const missing = [...found].filter((k) => !(k in EN));
  check(found.size >= 40 && missing.length === 0, `${found.size} texts, each with its English${missing.length ? ` — missing: ${missing.join(" | ")}` : ""}`);
}

console.log(`\n${passed} ok, ${failed} failed`);
if (failed) process.exit(1);
