// ORBES Trips Pro (supabase/saas-4.sql): codes, waiting list, the admin's screens, an account's data (export, deletion).
// Online only: these are read from and written to the server.
import { supabase } from "./supabase";
import { track } from "./track";
import { baseTrip, discardPending, getState, listTrips, pullPlan, signOut } from "./store";
import { hiddenOf, isCodeTrip } from "./tripLife";
import { locale, t } from "./i18n";

const sb = () => {
  if (!supabase) throw new Error(t("Indisponible hors connexion."));
  return supabase;
};
const missing = (e: { code?: string } | null) => !!e && ["PGRST202", "PGRST205", "42883", "42P01"].includes(e.code || "");
const fail = (e: { code?: string; message?: string } | null, what: string): void => {
  if (!e) return;
  if (missing(e)) throw new Error(t("Pro n'est pas encore activé sur le serveur."));
  if (e.code === "42501") throw new Error(t("Réservé à l'administrateur."));
  throw new Error(t("{what} n'a pas pu se faire. Vérifiez le réseau et réessayez.", { what: t(what) }));
};

const CODE_ERRORS: Record<string, string> = {
  invalid: "Ce code n'existe pas ou n'est plus actif.",
  used_up: "Ce code a déjà été utilisé autant de fois que prévu.",
  already: "Ce code est déjà activé sur votre compte.",
  too_many: "Trop d'essais : réessayez dans une heure.",
  auth: "Connectez-vous pour activer un code.",
};
/** Activates a Pro code on this account; returns the end date (null = for life) */
export async function redeemCode(code: string): Promise<string | null> {
  const { data, error } = await sb().rpc("redeem_code", { p_code: code });
  fail(error, "L'activation");
  const r = (data || {}) as { ok?: boolean; error?: string; until?: string | null };
  if (!r.ok) throw new Error(CODE_ERRORS[r.error || ""] ? t(CODE_ERRORS[r.error || ""]) : t("Ce code n'a pas pu être activé."));
  track("code_redeemed");
  await pullPlan();
  return r.until ?? null;
}

/** The plans on sale soon (the Pro screen); the one chosen is recorded as purchase intent */
export type SalePlan = "pass" | "annual" | "business";

/** "Prévenez-moi": this account is told when Pro goes on sale; `plan`: the plan it chose (recorded with the step) */
export async function joinWaitlist(plan?: SalePlan) {
  const s = getState().session;
  if (!s?.user.email) throw new Error(t("Connectez-vous d'abord."));
  const { error } = await sb().from("waitlist").upsert({ user_id: s.user.id, email: s.user.email.toLowerCase(), lang: (getState().profile.lang as string) || "fr" }, { onConflict: "user_id", ignoreDuplicates: true });
  fail(error, "L'inscription");
  track("waitlist_join", plan ?? null);
  await pullPlan();
}

export const proDate = (until: string | null) =>
  until ? new Date(until).toLocaleDateString(locale(), { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Paris" }) : "";

// ---------- admin ----------
export type Overview = {
  accounts: number; accounts7: number; trips: number; trips7: number; prepared30: number; pro: number; waitlist: number;
  aiToday: number; usdToday: number; usd30: number; days: { day: string; calls: number; usd: number }[];
};
export type AccountRow = {
  user_id: string; email: string; name: string; created_at: string; last_seen: string | null;
  pro: boolean; until: string | null; granted: boolean; admin: boolean; trips: number; ai30: number; waitlisted: boolean;
  last_active?: string | null; steps30?: number;
};
export type UserSheet = {
  email: string; created_at: string; last_seen: string | null; confirmed: boolean; profile: Record<string, unknown>;
  pro: boolean; grant: { until: string | null; source: string | null } | null; admin: boolean; waitlisted: boolean;
  trips: { id: string; title: string | null; dates: string | null; role: string; status: string; created_at: string; places: number; deleted?: boolean }[];
  ai: { calls30: number; usd30: number; calls: number; usd: number; tasks: Record<string, number> };
  firstSeen: string | null; firstRef: string | null; visitsBefore: number; counts: Record<string, number>;
  events: { at: string; name: string; detail: string | null; device: string | null; trip: string | null; ref: string | null }[];
};
/** One account's sheet (supabase/saas-5.sql) */
export async function adminUser(userId: string): Promise<UserSheet> {
  const { data, error } = await sb().rpc("admin_user", { p_user: userId });
  fail(error, "La lecture du compte");
  return data as UserSheet;
}
export type CodeRow = { code: string; days: number | null; max_uses: number; uses: number; active: boolean; note: string | null; created_at: string };
export type WaitRow = { email: string; lang: string | null; created_at: string };

export async function adminOverview(): Promise<Overview> {
  const { data, error } = await sb().rpc("admin_overview");
  fail(error, "La lecture");
  return data as Overview;
}
export type Funnel = {
  steps: Record<string, { now: number; before: number; people: number }>; active: number; active7: number; phones: number; computers: number;
  refs: { ref: string; n: number }[]; pro: Record<string, number>;
};
/** The anonymous path figures (supabase/saas-5.sql); null while that file has not run */
export async function adminFunnel(): Promise<Funnel | null> {
  const { data, error } = await sb().rpc("admin_funnel");
  if (missing(error)) return null;
  fail(error, "La lecture");
  return data as Funnel;
}
export async function adminAccounts(search = ""): Promise<AccountRow[]> {
  const { data, error } = await sb().rpc("admin_accounts", { p_search: search || null });
  fail(error, "La lecture des comptes");
  return (data || []) as AccountRow[];
}
/** days: number of days from now, null = for life, 0 = Pro removed */
export async function adminSetPro(userId: string, days: number | null) {
  const { error } = await sb().rpc("admin_set_pro", { p_user: userId, p_days: days });
  fail(error, "Le changement");
}
export async function adminCodes(): Promise<CodeRow[]> {
  const { data, error } = await sb().from("pro_codes").select("code,days,max_uses,uses,active,note,created_at").order("created_at", { ascending: false });
  fail(error, "La lecture des codes");
  return (data || []) as CodeRow[];
}
export async function adminCreateCode(days: number | null, maxUses: number, note: string): Promise<string> {
  const { data, error } = await sb().rpc("admin_create_code", { p_days: days, p_max_uses: maxUses, p_note: note });
  fail(error, "La création du code");
  return String(data);
}
export async function adminSetCodeActive(code: string, active: boolean) {
  const { error } = await sb().from("pro_codes").update({ active }).eq("code", code);
  fail(error, "Le changement");
}
export async function adminWaitlist(): Promise<WaitRow[]> {
  const { data, error } = await sb().from("waitlist").select("email,lang,created_at").order("created_at");
  fail(error, "La lecture de la liste");
  return (data || []) as WaitRow[];
}

// ---------- the account's data ----------
/** Everything this account holds on this phone (profile, trips, places, notes, contacts, pins), as a JSON file */
export function exportMyData() {
  const st = getState();
  track("export", "data");
  // the trips of the list, and also the deleted trips (their record says so) and the trips removed from the list
  const ids = new Set([...listTrips().map((t) => t.id), ...Object.keys(st.trips)]);
  if (st.member === true) for (const id of Object.keys(hiddenOf(st.profile))) if (isCodeTrip(id)) ids.add(id);
  const trips = [...ids].map((id) => {
    const t = baseTrip(id);
    let data: unknown = null;
    try {
      data = JSON.parse(localStorage.getItem(`orbes.v2.${id}`) || "null");
    } catch {
      /* ignore */
    }
    return { id, title: t.title, dates: t.dateLabel, record: st.trips[id] || null, data };
  });
  const file = { exportedAt: new Date().toISOString(), account: st.session?.user.email || null, profile: st.profile, trips };
  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `orbes-trips-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** Deletes the account: the photo files of the trips it created, then the trips and the account (server), then this phone's copy */
export async function deleteMyAccount() {
  const s = sb();
  const files = await s.rpc("my_account_files");
  fail(files.error, "La suppression");
  const paths = ((files.data || []) as string[]).filter(Boolean);
  for (let i = 0; i < paths.length; i += 100) {
    const { error } = await s.storage.from("photos").remove(paths.slice(i, i + 100));
    if (error) throw new Error(t("Les photos n'ont pas pu être supprimées. Réessayez."));
  }
  // the profile photo is public by its URL: emptied first (best effort; before supabase/saas-17.sql there is no bucket)
  const uid = getState().session?.user.id;
  if (uid) {
    try {
      const { data } = await s.storage.from("avatars").list(uid, { limit: 100 });
      const names = (data || []).map((f) => f.name).filter(Boolean);
      if (names.length) await s.storage.from("avatars").remove(names.map((n) => uid + "/" + n));
    } catch {
      /* ignored */
    }
  }
  const { error } = await s.rpc("delete_my_account");
  if (error) {
    if (missing(error)) throw new Error(t("La suppression n'est pas encore activée sur le serveur."));
    throw new Error(t("Le compte n'a pas pu être supprimé. Réessayez, ou écrivez-nous."));
  }
  discardPending();
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith("orbes.")) localStorage.removeItem(k);
  } catch {
    /* ignore */
  }
  await signOut(true).catch(() => undefined);
  location.replace(location.pathname);
}

export type AiRow = {
  at: string; email: string; task: string; trip: string | null; ok: boolean; error: string | null; tokens_cached: number | null; tokens_in: number | null;
  tokens_out: number | null; searches: number | null; fetches: number | null; ms: number | null; usd: number; model: string;
};
/** Every AI request with its detail (supabase/saas-11.sql); one account with userId */
export async function adminAi(userId?: string, hours = 720): Promise<AiRow[]> {
  const { data, error } = await sb().rpc("admin_ai", { p_user: userId ?? null, p_hours: hours });
  if (missing(error)) throw new Error(t("Lancez supabase/saas-11.sql pour voir le détail de l'IA."));
  fail(error, "La lecture");
  return (data || []) as AiRow[];
}

// ---------- Pro per trip and the AI budget (supabase/saas-13.sql) ----------
export { rememberOffer, pendingOffer, clearOffer } from "./store";

/** The free account's AI limit last told by the server (the Pro screen shows the numbers) */
export type CapInfo = { limit: number; pro: number; slowed: boolean };
let capInfo: CapInfo | null = null;
export const setCapInfo = (c: CapInfo | null) => {
  capInfo = c;
};
export const getCapInfo = () => capInfo;

export type TripPassRow = { trip_id: string; trip_end: string | null; until: string | null; payer_email: string | null; source: string | null };
/** The Passes of these trips (each existing trip once, with its end date); null while saas-13.sql has not run */
export async function adminTripPasses(ids: string[]): Promise<TripPassRow[] | null> {
  const { data, error } = await sb().rpc("admin_trip_passes", { p_trips: ids });
  if (missing(error)) return null;
  fail(error, "La lecture");
  return (data || []) as TripPassRow[];
}
const PASS_ERRORS: Record<string, string> = {
  trip: "Ce voyage n'existe plus sur le serveur.",
  payer: "Ce compte ne fait pas partie de ce voyage.",
  days: "Durée impossible.",
};
/** Gives a Pass on a trip (days: null = the Pass rule, 0 = removed); returns its end, null = removed; throws when
 *  saas-13.sql has not run ("missing") or the server refuses */
export async function adminGrantTripPass(tripId: string, payer: string | null, days: number | null): Promise<string | null> {
  const { data, error } = await sb().rpc("admin_grant_trip_pass", { p_trip: tripId, p_payer: payer, p_days: days });
  if (missing(error)) throw new Error(t("Lancez supabase/saas-13.sql"));
  fail(error, "Le changement");
  const r = (data || {}) as { until?: string | null; error?: string };
  if (r.error) throw new Error(t(PASS_ERRORS[r.error] || "Le changement n'a pas pu se faire. Vérifiez le réseau et réessayez."));
  return r.until ?? null;
}
export type AiBudgetRow = { email: string; usd: number; requests: number; last: string | null };
export type AiBudget = {
  budget: number; proAlertAt: number;
  plans: { plan: "free" | "pro" | "team" | "shared"; accounts: number; requests: number; usd: number }[];
  over: AiBudgetRow[]; proAlert: AiBudgetRow[];
};
/** 30 % of Pro annuel's monthly price (39 € / 12), in dollars: a Pro account above it this month is shown (alert only) */
export const PRO_ALERT_USD = 1.05;
/** The free monthly AI budget the relay uses by default (api/ai.ts AI_FREE_MONTHLY_USD) */
export const FREE_BUDGET_USD = 1;
/** The AI cost by plan, who is above the free budget, the Pro accounts above the alert; null while saas-13.sql has not run */
export async function adminAiBudget(): Promise<AiBudget | null> {
  const { data, error } = await sb().rpc("admin_ai_budget", { p_budget: FREE_BUDGET_USD, p_pro_alert: PRO_ALERT_USD });
  if (missing(error)) return null;
  fail(error, "La lecture");
  return data as AiBudget;
}
