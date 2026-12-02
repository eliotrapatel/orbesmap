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
  const core = sql.slice(sql.indexOf("insert into public.event_names"), sql.indexOf("create or replace function public.admin_overview()"));
  const admin = sql.slice(sql.indexOf("create or replace function public.admin_overview()"));
  check(core.length > 1000 && !/upsert_place|trip_locked|reserve_ai|my_plan|prepared_trips/.test(core), "saas-16.sql touches neither the lock (upsert_place, trip_locked) nor the plan / AI quota");
  check(!/(insert into|update|delete from)\s+public\.(prepared_trips|pro_grants|ai_usage)/.test(admin), "…its admin readers only count (no write to the plan, the free preparation or the AI use)");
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

// ---------------------------------------------------------------- 5b. the trips removed from the list, across devices
section("5b · « Retirer de ma liste »: the account's devices (the profile is saved whole)");
{
  // the same steps as store.ts: a save merges the server's map first (profile flush), a pull merges both ways
  const server = { profile: { lang: "fr", updatedAt: 1 } };
  const dev = () => ({ profile: structuredClone(server.profile) });
  const withH = (p, h) => {
    const out = { ...p };
    if (Object.keys(h).length) out.hiddenTrips = h;
    else delete out.hiddenTrips;
    return out;
  };
  const save = (d, patch, now) => {
    d.profile = { ...d.profile, ...patch, updatedAt: now };
    const h = L.mergeHidden(L.hiddenLog(d.profile), L.hiddenLog(server.profile));
    if (!L.sameHidden(h, L.hiddenLog(d.profile))) d.profile = withH(d.profile, h);
    server.profile = structuredClone(d.profile);
  };
  const pullP = (d) => {
    const h = L.mergeHidden(L.hiddenLog(d.profile), L.hiddenLog(server.profile));
    if ((server.profile.updatedAt || 0) >= (d.profile.updatedAt || 0)) {
      d.profile = withH({ ...server.profile }, h);
      if (!L.sameHidden(h, L.hiddenLog(server.profile))) server.profile = structuredClone(d.profile);
    } else {
      d.profile = withH(d.profile, h);
      server.profile = structuredClone(d.profile);
    }
  };
  const A = dev();
  const B = dev();
  save(A, { hiddenTrips: { ...L.hiddenLog(A.profile), "sha-2026": 100 } }, 100);
  save(B, { lang: "en" }, 200); // B never pulled A's removal
  check("sha-2026" in L.hiddenOf(server.profile) && server.profile.lang === "en", "phone A removes SHA 2026, phone B (not synced) changes its language: the removal stays, the language too");
  pullP(A);
  pullP(B);
  check("sha-2026" in L.hiddenOf(A.profile) && "sha-2026" in L.hiddenOf(B.profile), "…both phones hide it after their next sync");
  save(A, { hiddenTrips: { ...L.hiddenLog(A.profile), "sha-2026": -300 } }, 300); // put back on A
  const B2 = { profile: { lang: "en", updatedAt: 250, hiddenTrips: { "sha-2026": 100 } } }; // B still sees it removed
  save(B2, { alerts: true }, 400);
  check(!("sha-2026" in L.hiddenOf(server.profile)) && server.profile.alerts === true, "putting it back on A survives B's later save (B still had the older removal)");
  save(B2, { hiddenTrips: { ...L.hiddenLog(B2.profile), "gz-2026": 500 } }, 500);
  pullP(A);
  check(!("sha-2026" in L.hiddenOf(A.profile)) && "gz-2026" in L.hiddenOf(A.profile), "…and a removal made on B after that reaches A");
  check(L.mergeHidden({ x: 5 }, { x: -5 }).x === 5 && L.mergeHidden({ x: -6 }, { x: 5 }).x === -6 && L.mergeHidden({}, { y: -3 }).y === -3, "the latest action on each trip wins (a tie: removed)");
  check(Object.keys(L.hiddenOf({ hiddenTrips: { a: -5, b: 7, c: 0 } })).join() === "b" && L.visibleTripIds({ records: {}, codeIds: ["sha-2026"], member: true, hidden: L.hiddenOf({ hiddenTrips: { "sha-2026": -9 } }) }).includes("sha-2026"), "an entry put back shows the trip again (only removed entries hide)");
  const store = read("src/lib/store.ts");
  const flush = store.slice(store.indexOf('if (op.t === "profile") {'), store.indexOf('if (op.t === "trip") {'));
  // since lot avatar the merge rules live in src/lib/avatar.ts (decidePull / mergeBeforePush, given these helpers) and
  // are run by scripts/avatar-sim.mjs; here: the store uses them with tripLife's own hidden-trips helpers
  const ops = /const HIDDEN_OPS: HiddenOps = \{ log: hiddenLog, merge: mergeHidden, same: sameHidden \}/.test(store);
  check(/select\("data"\)\.eq\("id", uid\)/.test(flush) && ops && /mergeBeforePush\(state\.profile, [\s\S]*?HIDDEN_OPS\)/.test(flush) && flush.indexOf("mergeBeforePush") < flush.indexOf(".upsert("), "store: a profile save merges the server's removals first");
  const pp = body(store, "async function pullProfile(");
  const Av = await import("../src/lib/avatar.ts");
  const H = { log: L.hiddenLog, merge: L.mergeHidden, same: L.sameHidden };
  const pulled = Av.decidePull({ uid: "u", updatedAt: 100, hiddenTrips: { a: 50 } }, { updatedAt: 200, hiddenTrips: { b: 60 } }, "u", H);
  const pushed = Av.mergeBeforePush({ updatedAt: 300, hiddenTrips: { a: 50 } }, { hiddenTrips: { b: 60 } }, H);
  check(ops && /decidePull\(state\.profile, [\s\S]*?HIDDEN_OPS\)/.test(pp) && pulled.next?.hiddenTrips?.a === 50 && pulled.next?.hiddenTrips?.b === 60 && pulled.push && pushed?.hiddenTrips?.a === 50 && pushed?.hiddenTrips?.b === 60, "store: a pull keeps this phone's removals too");
}

// ---------------------------------------------------------------- 6. the app's wiring
section("6 · Wiring in the app");
{
  const acts = read("src/lib/tripActions.ts");
  const store = read("src/lib/store.ts");
  const del = body(acts, "export async function deleteTrip(");
  check(/isCodeTrip\(id\) \|\| s\.roles\[id\] !== "owner"\) throw/.test(del) && del.indexOf("throw") < del.indexOf("updateTrip("), "deleteTrip: code trips and non-owners refused before any write");
  check(/updateTrip\(id, deletedPatch\(Date\.now\(\)\)\)/.test(del), "deleteTrip: a soft delete through the normal field merge");
  check(/closeLinkSoon\(id\)/.test(del) && /rpc\("close_trip_link", \{ p_trip: id \}\)/.test(body(acts, "async function closeLinks(")) && /forgetOfflineIfFor\(id\)/.test(del) && /forgetTripHere\(id, \{ drop: false \}\)/.test(del) && /stopPrepare\(\)/.test(del), "deleteTrip: public link closed, offline pack and this phone's copy freed, preparation here stopped");
  check(/openShare\(false\)/.test(body(acts, "function leaveTripScreen(")) && /leaveTripScreen\(id\)/.test(del), "the open trip deleted: « Partager » closed, « Mes voyages » shown");
  {
    const cl = body(acts, "async function closeLinks(");
    const w = body(acts, "export function watchTrips(");
    check(/saveLinksToClose\(\[\.\.\.ids, id\]\)/.test(body(acts, "function closeLinkSoon(")) && /if \(!error \|\| error\.code === "42501"\) saveLinksToClose/.test(cl), "a deletion made offline: its link waits in a list until it is closed (kept on failure)");
    check(/void closeLinks\(\);/.test(w) && /addEventListener\("online", \(\) => void closeLinks\(\)\)/.test(w) && /if \(!signedIn && getState\(\)\.session\) void closeLinks\(\);/.test(w), "…closed at the next start, when the connection comes back, or when the session arrives");
    check(!/isDeleted|restor/.test(cl), "…even if the trip was restored meanwhile (restoring never reopens a link)");
    const exp = body(read("src/lib/pro.ts"), "export function exportMyData(");
    check(/\.\.\.Object\.keys\(st\.trips\)/.test(exp) && /hiddenOf\(st\.profile\)/.test(exp) && /isCodeTrip\(id\)/.test(exp) && /baseTrip\(id\)/.test(exp), "« Exporter mes données »: deleted trips (still restorable) and trips removed from the list included");
  }
  check(!/from\("trips"\)\.delete|\.delete\(\)/.test(acts) && !/prepared_trips/.test(acts), "never a trips row deleted, never the free preparation given back (prepared_trips untouched)");
  const leave = body(acts, "export async function leaveTrip(");
  check(/removePerson\(id, me\)/.test(leave) && /forgetTripHere\(id, \{ drop: true \}\)/.test(leave) && leave.indexOf("removePerson") < leave.indexOf("forgetTripHere") && /isCodeTrip\(id\)/.test(leave), "leaveTrip: own row removed first (online), then this phone forgets the trip; code trips refused");
  check(/role !== "editor" && role !== "viewer"/.test(leave), "leaveTrip: only an editor or a reader (never the owner)");
  const hide = body(acts, "export function hideTrip(");
  check(/updateProfile\(\{ hiddenTrips:/.test(hide) && !/updateTrip|forgetTripHere|deleteOffline|forgetOfflineIfFor/.test(hide) && /if \(!isCodeTrip\(id\)\) throw/.test(hide), "hideTrip: code trips only, profile.hiddenTrips only (nothing deleted, the father keeps everything)");
  check(/updateProfile\(\{ hiddenTrips: \{ \.\.\.hiddenLog\(profile\), \[id\]: -Date\.now\(\) \} \}\)/.test(body(acts, "export function unhideTrip(")) && /track\("trip_restored", "hidden", id\)/.test(acts), "unhideTrip puts it back (trip_restored « hidden »)");
  const restore = body(acts, "export function restoreTrip(");
  check(/s\.roles\[id\] !== "owner"/.test(restore) && /restorable\(/.test(restore) && /updateTrip\(id, restoredPatch\(\)\)/.test(restore), "restoreTrip: owner, within 30 days, through the field merge");
  const watch = body(acts, "export function watchTrips(");
  check(/watchTrips\(\);/.test(read("src/main.tsx")), "watchTrips started once from main.tsx");
  check(/supprimé sur un autre appareil/.test(watch) && /supprimé par son propriétaire/.test(watch) && /roles\[id\] === "owner"/.test(watch), "deleted elsewhere: « sur un autre appareil » for its owner, « par son propriétaire » for a traveller");
  check(/deletedHere\.has\(id\)/.test(watch) && /tripHeldHere\(id\)/.test(watch), "…never for a deletion made here; deleted trips still held here freed at start");
  const forget = body(store, "export function forgetTripHere(");
  check(/^export function forgetTripHere\(id: string, \{ drop \}: \{ drop: boolean \}\) \{\n  if \(TRIP_BY_ID\[id\]\) return;/.test(forget), "forgetTripHere never touches a code trip");
  check(forget.indexOf("if (tripWaits(id)) return;") > 0 && forget.indexOf("if (tripWaits(id)) return;") < forget.indexOf("deletePhotoFile"), "…frees its places and photos only when no change waits");
  const notes = body(store, "export function forgetTripNotesHere(");
  check(/"orbes\.ask\.v1\." \+ id/.test(notes) && /"orbes\.wizard\.invites\." \+ id/.test(notes) && /if \(drop\) forgetTripNotesHere\(id\);/.test(forget) && !/orbes\.ask/.test(forget), "« Demander au carnet » history and invitation draft: gone when the trip is left, kept while a deleted trip can be restored");
  check(/if \(!restorable\(prev\[id\], now\)\) forgetTripNotesHere\(id\);/.test(watch), "…and freed at the start after the 30 days");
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
    // another call still holds a fresh lease and has request 12 in flight when the trip is deleted
    const w = fake(prep({ deleted: true, deletedAt: NOW - 1000 }));
    w.rows.get("t1").data.draft.lease = { by: "server", at: NOW, hold: "someone" };
    w.st.scratch.inflight = 12;
    const out = await P.runUnit("t1", w.deps);
    check(out === "deleted" && w.st.deleted.join(",") === "11" && w.st.scratch.done === true, "…a request still in flight keeps its usage row (its real cost is written into it after): only the unused one is given back");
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
  {
    // the app's side of the 410: never « the server is down » (which would prepare the trip on the phone)
    const draft = read("src/lib/draft.ts");
    const ask = body(draft, "async function askServer(");
    check(/if \(res\.status === 410\) return \{ kind: "refused", message: t\("Ce voyage a été supprimé\."\), pro: false \};/.test(ask) && ask.indexOf("410") < ask.lastIndexOf('return { kind: "down" };'), "the app hears 410 as a refusal: no preparation on the phone instead");
    check(/if \(a\.kind === "refused"\) \{[\s\S]*?return "stop";/.test(body(draft, "async function startServer(")), "…startServer stops there (« local » only when the server cannot be reached)");
    check(/\.deleted === true\) return;/.test(body(draft, "async function prepareHere(")), "…and the phone's own run never starts on a deleted trip");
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
  const acc = sql.slice(sql.indexOf("create or replace function public.accept_invites"), sql.indexOf("create or replace function public.admin_overview()"));
  check((acc.match(/coalesce\(t\.data ->> 'deleted', 'false'\) = 'true'/g) || []).length === 2, "accept_invites: a deleted trip's invitations neither joined nor removed");
  check(/get diagnostics n = row_count;/.test(acc) && /email_confirmed_at is not null/.test(acc) && /grant execute on function public\.accept_invites\(\) to authenticated;/.test(acc), "…same count, same confirmed-address rule, same grant as saas-3.sql");
  check(!/\bdelete from public\.trips\b|drop table|truncate/i.test(sql), "no purge, nothing dropped");
  check(!/create policy|drop policy|function public\.track_event|function public\.invite_preview|function public\.invite_claim/.test(sql), "RLS, track_event, invite_preview, invite_claim untouched");
  // upsert_trip: the same as saas.sql, except that it answers the row as saved (after the trigger)
  const fn = (src) => {
    const i = src.indexOf("create or replace function public.upsert_trip(p_trip text, p_data jsonb)");
    return i < 0 ? "" : src.slice(i, src.indexOf("\n$$;", i));
  };
  const norm = (x) => x.replace(/;/g, "").replace(/\s+/g, " ").trim();
  const newUp = fn(sql);
  const oldUp = fn(code(read("supabase/saas.sql")));
  check((sql.match(/create or replace function public\.upsert_trip\(/g) || []).length === 1 && (newUp.match(/returning data into saved;/g) || []).length === 2 && (newUp.match(/if found then return saved; end if;/g) || []).length === 2, "upsert_trip answers the row as saved (insert and update), so a change put back by the trigger reaches the device that sent it");
  check(oldUp.length > 500 && norm(newUp.split("\n").filter((l) => !/saved/.test(l)).join("\n")) === norm(oldUp.split("\n").filter((l) => !/if found then return p_data; end if;/.test(l)).join("\n")), "…otherwise word for word saas.sql's upsert_trip");
  check(/security invoker/.test(newUp) && /grant execute on function public\.upsert_trip\(text, jsonb\) to authenticated;/.test(sql), "…still security invoker (RLS applies), same grant");
  check(/stamp := greatest\(/.test(guard) && /\) \+ 1;/.test(guard) && /nfa := jsonb_set\(nfa, array\[k\], to_jsonb\(stamp\), true\);/.test(guard) && !/clock_timestamp|now\(\)/.test(guard), "a refused change is put back with a date just after the one sent (never the server's clock)");
  check(/case when k = 'deleted' then 'false'::jsonb else 'null'::jsonb end/.test(guard), "…a field the row never had is put back as false / null (kept, so the device's newer value cannot win)");
  // the device that sent a refused delete takes the row's value from the answer and stops sending it
  {
    const M = await import("../src/lib/model.ts").catch(() => null);
    if (!M?.mergePlaceState) check(false, "src/lib/model.ts mergePlaceState importable");
    else {
      const sent = { title: "Rome", deleted: true, deletedAt: NOW, fieldsAt: { title: NOW - 5000, deleted: NOW, deletedAt: NOW }, updatedAt: NOW };
      const saved = { title: "Rome", deleted: false, deletedAt: null, fieldsAt: { title: NOW - 5000, deleted: NOW + 1, deletedAt: NOW + 1 }, updatedAt: NOW };
      const r = M.mergePlaceState(sent, saved);
      check(r.merged.deleted === false && r.merged.deletedAt === null && r.localNewer === false, "…merged on that device: the row's value wins, nothing left to send again");
    }
  }
  const link = sql.slice(sql.indexOf("create or replace function public.trips_close_link_deleted()"), sql.indexOf("create or replace function public.public_trip"));
  check(/coalesce\(new\.data ->> 'deleted', 'false'\) = 'true' and coalesce\(old\.data ->> 'deleted', 'false'\) <> 'true'/.test(link) && /update public\.trip_links set active = false where trip_id = new\.id/.test(link) && /create trigger trips_close_link_deleted after update on public\.trips/.test(link) && /drop trigger if exists trips_close_link_deleted on public\.trips;/.test(link), "a trip that becomes deleted has its public link closed on the server (offline deletions too); a restore never reopens it");
  check(!/active = true/.test(link), "…nothing reopens a link");
  const ov = sql.slice(sql.indexOf("create or replace function public.admin_overview()"), sql.indexOf("create or replace function public.admin_user("));
  check(/'trips', \(select count\(\*\) from public\.trips where coalesce\(data ->> 'deleted', 'false'\) <> 'true'\)/.test(ov) && /'trips7', \(select count\(\*\) from public\.trips where created_at > now\(\) - interval '7 days' and coalesce\(data ->> 'deleted', 'false'\) <> 'true'\)/.test(ov), "admin_overview: deleted trips not counted");
  const us = sql.slice(sql.indexOf("create or replace function public.admin_user("), sql.indexOf("create or replace function public.admin_people("));
  check(/'deleted', coalesce\(t\.data ->> 'deleted', 'false'\) = 'true'\)/.test(us) && /tr\.deleted \? ` · \$\{t\("supprimé"\)\}` : ""/.test(read("src/components/v3/AdminScreen.tsx")), "admin_user: a deleted trip is marked « supprimé » on the account's sheet");
  const pe = sql.slice(sql.indexOf("create or replace function public.admin_people("));
  check(/where \(p_user is null or m\.user_id = p_user\)\s+and coalesce\(t\.data ->> 'deleted', 'false'\) <> 'true'/.test(pe), "admin_people: deleted trips left out of a person's travels (« Grand voyageur », countries)");
  const old9 = code(read("supabase/saas-9.sql"));
  const fn9 = (src, start) => {
    const i = src.indexOf(start);
    return i < 0 ? "" : src.slice(i, src.indexOf("\n$$;", i));
  };
  check(norm(fn9(sql, "create or replace function public.admin_people(").replace("\n      and coalesce(t.data ->> 'deleted', 'false') <> 'true'", "")) === norm(fn9(old9, "create or replace function public.admin_people(")), "…otherwise word for word saas-9.sql's admin_people");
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
  // Escape, run for real: the two onKey handlers of TripManage.tsx with a fake key event (the portal stops the event,
  // so ui.tsx's window listener never sees it: each handler must close on Escape itself)
  const handler = (i, params) => {
    if (i < 0) return () => () => undefined;
    let depth = 0;
    let j = ui.indexOf("{", i);
    for (let k = j; k < ui.length; k++) {
      if (ui[k] === "{") depth++;
      else if (ui[k] === "}" && --depth === 0) {
        j = k;
        break;
      }
    }
    const src = ui.slice(i, j + 1).replace(/^const onKey = \(e: ReactKeyboardEvent<HTMLDivElement>\) => /, "").replace(/<HTMLElement>/g, "").replace(/ as HTMLElement/g, "").replace(/\((\w+): number\)/g, "($1)");
    return new Function(...params, `return (e) => ${src}`);
  };
  const ev = (key, extra = {}) => {
    const e = { key, shiftKey: false, stopped: false, prevented: false, stopPropagation() { this.stopped = true; }, preventDefault() { this.prevented = true; }, ...extra };
    return e;
  };
  const menuSrc = ui.slice(ui.indexOf("function TripMenu("), ui.indexOf("// ---------- dialogs ----------"));
  const dlgSrc = ui.slice(ui.indexOf("function TmDialog("), ui.indexOf("/** One dialog for one trip"));
  {
    const at = ui.indexOf("const onKey", ui.indexOf("function TripMenu("));
    const mk = handler(at, ["ref", "onClose", "document"]);
    const focused = [];
    const items = [0, 1].map((n) => ({ n, focus: () => focused.push(n) }));
    const doc = { activeElement: items[0] };
    let closed = null;
    const on = mk({ current: { querySelectorAll: () => items } }, (r) => (closed = r), doc);
    const esc = ev("Escape");
    on(esc);
    check(menuSrc.includes("const onKey") && closed === true && esc.prevented, "Escape closes the « … » menu (focus back on « … »), run with a key event");
    closed = null;
    const down = ev("ArrowDown");
    on(down);
    check(closed === null && focused.join() === "1" && down.stopped, "…the arrows still move in the menu, and its keys never reach the screen behind");
  }
  {
    const at = ui.indexOf("const onKey", ui.indexOf("function TmDialog("));
    const mk = handler(at, ["box", "onClose", "document", "FOCUSABLE"]);
    let closed = 0;
    const els = [{ focus() {} }, { focus() {} }];
    const on = mk({ current: { querySelectorAll: () => els } }, () => closed++, { activeElement: els[1] }, "button");
    const esc = ev("Escape");
    on(esc);
    check(dlgSrc.includes("const onKey") && closed === 1 && esc.prevented && esc.stopped, "Escape closes every dialog (rename, delete, leave, hide, « Voyages supprimés »), run with a key event");
    const tab = ev("Tab");
    on(tab);
    check(closed === 1 && tab.prevented, "…Tab still keeps the focus inside");
  }
  // « Partager » on a code trip (the owner's father is an editor there): « Retirer de ma liste », never a dead « Quitter »
  {
    const lb = body(ui, "export function TripLeaveButton(");
    check(/acts\.end === "leave" \|\| acts\.end === "hide"/.test(lb) && /kind === "hide" \? t\("Retirer de ma liste"\) : t\("Quitter ce voyage"\)/.test(lb) && /<TripDialog kind=\{open\}/.test(lb), "« Partager »: the way out follows the menu (« Retirer de ma liste » on a code trip)");
    const a = L.tripActions({ id: "sha-2026", role: "editor", member: false, canEdit: true });
    check(a.end === "hide", "…an editor of sha-2026 gets « Retirer de ma liste », whose dialog stays open (TripDialog allows it)");
  }
  // one rule for « Renommer » on screen and in the action
  {
    const acts = read("src/lib/tripActions.ts");
    const store = read("src/lib/store.ts");
    check(/const canEdit = canEditTrip\(id\);/.test(body(acts, "export function renameTrip(")) && /return canEditWith\(id, role, member\);/.test(store) && /export const canEditTrip = \(id: string\) => canEditWith\(id, state\.roles\[id\], state\.member\);/.test(store), "renaming: the menu (useCanEdit) and renameTrip use one rule (an editor of a code trip outside the shared space can rename it)");
  }
  // the « … » of a grid card with a photo never covers its tag
  check(/\.tm-card \.v3-trip-over > \.v3-tags \{[^}]*padding-right: 36px;[^}]*flex-wrap: wrap;/.test(css) && /\.tm-card \.v3-trip-over > \.v3-tags > \.v3-tag \{[^}]*height: auto;/.test(css), "a grid card with a photo: its tag keeps clear of the « … » (a long tag wraps)");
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
