// Renaming, deleting, leaving and hiding a trip, on screen (lot trips, Dec 2026): the « … » menu of each card in
// « Mes voyages », the two rows of « Ce voyage » inside a trip, the in-app confirmations, « Voyages supprimés ».
// Same on a phone and a computer; keyboard first (arrows in the menu, Escape closes, focus kept on a control).
import "../../styles/trips.css";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import type { Trip } from "../../data/types";
import { useTrips } from "../../lib/store";
import { locale, t } from "../../lib/i18n";
import { deleteTrip, hideTrip, leaveTrip, onNotice, renameTrip, restoreTrip, titleError, unhideTrip, useRemovedTrips, useTripActions, type RemovedTrips, type Where } from "../../lib/tripActions";
import { cleanTitle, TITLE_MAX } from "../../lib/tripLife";
import { Portal, useEscape } from "../ui";
import { IEdit, IExit, ITrash } from "../Icons";
import { Row } from "./AccountScreen";

type Kind = "rename" | "delete" | "leave" | "hide";
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

const svg = { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;
const IChev = () => <svg {...svg} className="ac-chev"><path d="m9 6 6 6-6 6" /></svg>;
const IHide = () => <svg {...svg}><path d="M3 3l18 18" /><path d="M10.6 5.1A9.8 9.8 0 0 1 12 5c5 0 8.5 4.5 9.5 7a12 12 0 0 1-2.6 3.7M6.6 6.6A12.4 12.4 0 0 0 2.5 12c1 2.5 4.5 7 9.5 7 1.7 0 3.2-.5 4.5-1.2" /><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" /></svg>;

// ---------- the « … » menu of a card ----------
/** The « … » button of a trip's card and its menu: Renommer, then Supprimer / Quitter ce voyage / Retirer de ma liste */
export function TripMore({ trip, where = "card" }: { trip: Trip; where?: Where }) {
  const acts = useTripActions(trip.id);
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<Kind | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  if (!acts.rename && !acts.end && !dialog) return null;
  return (
    <>
      {(acts.rename || acts.end) && (
        <button
          ref={btn}
          type="button"
          className="tm-more"
          aria-label={t("Options du voyage {title}", { title: trip.title })}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="tm-dots" aria-hidden="true"><i /><i /><i /></span>
        </button>
      )}
      {open && (
        <TripMenu
          anchor={btn}
          tripId={trip.id}
          title={trip.title}
          acts={acts}
          onPick={(k) => {
            setOpen(false);
            setDialog(k);
          }}
          onClose={(refocus) => {
            setOpen(false);
            if (refocus) btn.current?.focus({ preventScroll: true });
          }}
        />
      )}
      {dialog && <TripDialog kind={dialog} trip={trip} where={where} returnTo={btn} onClose={() => setDialog(null)} />}
    </>
  );
}

function TripMenu({ anchor, tripId, title, acts, onPick, onClose }: {
  anchor: RefObject<HTMLButtonElement | null>; tripId: string; title: string; acts: { rename: boolean; end: string | null };
  onPick: (k: Kind) => void; onClose: (refocus: boolean) => void;
}) {
  useEscape(() => onClose(true));
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const listed = useTrips().some((x) => x.id === tripId);
  const key = `${acts.rename}|${acts.end}`;
  const firstKey = useRef(key);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // under the button, kept inside the window (above it when there is no room below)
  useLayoutEffect(() => {
    const b = anchor.current?.getBoundingClientRect();
    const m = ref.current;
    if (!b || !m) return;
    const pad = 8;
    const w = m.offsetWidth;
    const h = m.offsetHeight;
    let top = b.bottom + 4;
    if (top + h > window.innerHeight - pad && b.top - 4 - h >= pad) top = b.top - 4 - h;
    top = Math.max(pad, Math.min(top, window.innerHeight - h - pad));
    const left = Math.max(pad, Math.min(b.right - w, window.innerWidth - w - pad));
    setPos({ top, left });
    m.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // a tap or click elsewhere, a scroll, a new window size: closed
  useEffect(() => {
    const down = (e: Event) => {
      const tg = e.target as Node;
      if (ref.current?.contains(tg) || anchor.current?.contains(tg)) return;
      closeRef.current(false);
    };
    const away = () => closeRef.current(false);
    document.addEventListener("mousedown", down, true);
    document.addEventListener("touchstart", down, true);
    window.addEventListener("resize", away);
    window.addEventListener("scroll", away, true);
    return () => {
      document.removeEventListener("mousedown", down, true);
      document.removeEventListener("touchstart", down, true);
      window.removeEventListener("resize", away);
      window.removeEventListener("scroll", away, true);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // the trip gone (deleted elsewhere, left) or its rights changed: the menu goes
  useEffect(() => {
    if (!listed || key !== firstKey.current) closeRef.current(false);
  }, [listed, key]);
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    // the portal's events stop here: Escape is handled here too (ui.tsx's window listener never sees a stopped event)
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      onClose(true);
      return;
    }
    const items = [...(ref.current?.querySelectorAll<HTMLElement>("[role=menuitem]") || [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => {
      e.preventDefault();
      items[(n + items.length) % items.length]?.focus({ preventScroll: true });
    };
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i < 0 ? items.length - 1 : i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(items.length - 1);
    else if (e.key === "Tab") {
      e.preventDefault();
      onClose(true);
    }
  };
  return (
    <Portal>
      <div
        ref={ref}
        className="tm-menu"
        role="menu"
        aria-label={t("Options du voyage {title}", { title })}
        style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: "hidden" }}
        onKeyDown={onKey}
        onClick={(e) => e.stopPropagation()}
      >
        {acts.rename && <button type="button" role="menuitem" className="tm-item" onClick={() => onPick("rename")}>{t("Renommer")}</button>}
        {acts.end === "delete" && <button type="button" role="menuitem" className="tm-item is-danger" onClick={() => onPick("delete")}>{t("Supprimer")}</button>}
        {acts.end === "leave" && <button type="button" role="menuitem" className="tm-item" onClick={() => onPick("leave")}>{t("Quitter ce voyage")}</button>}
        {acts.end === "hide" && <button type="button" role="menuitem" className="tm-item" onClick={() => onPick("hide")}>{t("Retirer de ma liste")}</button>}
      </div>
    </Portal>
  );
}

// ---------- dialogs ----------
/** An in-app dialog (the look of ui.tsx's Modal: a sheet on a phone, a card on a computer), focus kept inside */
function TmDialog({ title, onClose, returnTo, initial, className, children }: {
  title: string; onClose: () => void; returnTo?: RefObject<HTMLElement | null>; initial?: RefObject<HTMLElement | null>; className?: string; children: ReactNode;
}) {
  useEscape(onClose);
  const box = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const opener = returnTo?.current || (document.activeElement as HTMLElement | null);
    const first = initial?.current || box.current?.querySelector<HTMLElement>(FOCUSABLE);
    first?.focus({ preventScroll: true });
    return () => {
      if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    // never reaches a screen behind (React carries events up through the portal); Escape is handled here for the same
    // reason (a stopped event never reaches ui.tsx's window listener)
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key !== "Tab") return;
    const els = [...(box.current?.querySelectorAll<HTMLElement>(FOCUSABLE) || [])];
    if (!els.length) return;
    const i = els.indexOf(document.activeElement as HTMLElement);
    if (e.shiftKey && i <= 0) {
      e.preventDefault();
      els[els.length - 1].focus();
    } else if (!e.shiftKey && (i < 0 || i === els.length - 1)) {
      e.preventDefault();
      els[0].focus();
    }
  };
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  return (
    <Portal>
      <div className="modal-bg tm-veil" onMouseDown={(e) => e.target === e.currentTarget && onClose()} onClick={stop} onPointerDown={stop} onTouchStart={stop}>
        <div ref={box} className={"modal tm-dialog" + (className ? " " + className : "")} role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={onKey}>
          <h3 id={titleId}>{title}</h3>
          {children}
        </div>
      </div>
    </Portal>
  );
}

/** One dialog for one trip; closes itself when the trip leaves the list or the action is no longer this account's */
function TripDialog({ kind, trip, where, returnTo, onClose }: { kind: Kind; trip: Trip; where: Where; returnTo?: RefObject<HTMLElement | null>; onClose: () => void }) {
  const listed = useTrips().some((x) => x.id === trip.id);
  const acts = useTripActions(trip.id);
  const allowed = kind === "rename" ? acts.rename : acts.end === kind;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!listed || !allowed) closeRef.current();
  }, [listed, allowed]);
  if (kind === "rename") return <RenameDialog trip={trip} where={where} returnTo={returnTo} onClose={onClose} />;
  return <ConfirmDialog kind={kind} trip={trip} where={where} returnTo={returnTo} onClose={onClose} />;
}

function RenameDialog({ trip, where, returnTo, onClose }: { trip: Trip; where: Where; returnTo?: RefObject<HTMLElement | null>; onClose: () => void }) {
  const [value, setValue] = useState(trip.title);
  const [err, setErr] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const fieldId = useId();
  const msgId = useId();
  const problem = titleError(value);
  const length = [...cleanTitle(value)].length;
  const same = cleanTitle(value) === trip.title;
  useLayoutEffect(() => {
    input.current?.select();
  }, []);
  const save = () => {
    if (problem || same) return;
    try {
      renameTrip(trip.id, value, where);
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <TmDialog title={t("Renommer le voyage")} onClose={onClose} returnTo={returnTo} initial={input}>
      <form
        className="tm-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label className="tm-lbl" htmlFor={fieldId}>{t("Nom du voyage")}</label>
        <span className="v3-field tm-field">
          <input
            ref={input}
            id={fieldId}
            value={value}
            maxLength={160}
            autoComplete="off"
            autoCapitalize="sentences"
            enterKeyHint="done"
            aria-invalid={!!problem}
            aria-describedby={msgId}
            onChange={(e) => {
              setValue(e.target.value);
              setErr(null);
            }}
          />
        </span>
        <p className="tm-meta" id={msgId}>
          {problem ? <span className="tm-err" role="alert">{problem}</span> : <span>{t("Le nouveau nom apparaît aussi chez les autres voyageurs.")}</span>}
          {length >= TITLE_MAX - 10 && <span className={"tm-count" + (length > TITLE_MAX ? " is-over" : "")}>{length}/{TITLE_MAX}</span>}
        </p>
        {err && <p className="v3-err" role="alert">{err}</p>}
        <div className="tm-acts">
          <button type="button" className="v3-btn ghost" onClick={onClose}>{t("Annuler")}</button>
          <button type="submit" className="v3-btn" disabled={!!problem || same}>{t("Enregistrer")}</button>
        </div>
      </form>
    </TmDialog>
  );
}

function ConfirmDialog({ kind, trip, where, returnTo, onClose }: { kind: Exclude<Kind, "rename">; trip: Trip; where: Where; returnTo?: RefObject<HTMLElement | null>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const title = trip.title;
  const copy =
    kind === "delete"
      ? { h: t("Supprimer « {title} » ?", { title }), p: t("Le voyage disparaît de vos voyages et de ceux des personnes invitées. Vous pouvez le restaurer pendant 30 jours depuis « Voyages supprimés »."), ok: t("Supprimer le voyage"), wait: t("Suppression…") }
      : kind === "leave"
        ? { h: t("Quitter « {title} » ?", { title }), p: t("Le voyage disparaît de vos voyages. Les autres voyageurs le gardent. Pour y revenir, il faudra une nouvelle invitation."), ok: t("Quitter"), wait: t("Un instant…") }
        : { h: t("Retirer « {title} » de votre liste ?", { title }), p: t("Le voyage reste intact pour les autres voyageurs. Vous pouvez le remettre depuis « Voyages supprimés »."), ok: t("Retirer"), wait: t("Un instant…") };
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      if (kind === "delete") await deleteTrip(trip.id, where);
      else if (kind === "leave") await leaveTrip(trip.id, where);
      else hideTrip(trip.id, where);
      onClose();
    } catch (e) {
      setErr((e as Error).message || t("Pas de connexion au serveur. Réessayez une fois en ligne."));
      setBusy(false);
    }
  };
  return (
    <TmDialog title={copy.h} onClose={onClose} returnTo={returnTo} initial={cancel}>
      <p className="tm-body">{copy.p}</p>
      {err && <p className="v3-err" role="alert">{err}</p>}
      <div className="tm-acts">
        <button ref={cancel} type="button" className="v3-btn ghost" onClick={onClose}>{t("Annuler")}</button>
        {/* busy: aria-disabled (a disabled button would drop the focus out of the dialog) */}
        <button type="button" className={kind === "hide" ? "v3-btn" : "v3-btn ghost tm-bad"} aria-disabled={busy} aria-busy={busy} onClick={() => void run()}>
          {busy ? copy.wait : copy.ok}
        </button>
      </div>
    </TmDialog>
  );
}

// ---------- « Voyages supprimés » ----------
/** A quiet link under the trips (and in the empty state): the deleted trips to restore and the trips removed from the
 *  list; nothing when there are none */
export function RemovedTripsLink() {
  const list = useRemovedTrips();
  const n = list.deleted.length + list.hidden.length;
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!n) setOpen(false);
  }, [n]);
  if (!n) return null;
  return (
    <>
      <button ref={btn} type="button" className="v3-link tm-removed-link" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {t("Voyages supprimés ({n})", { n })}
      </button>
      {open && <RemovedTripsSheet list={list} returnTo={btn} onClose={() => setOpen(false)} />}
    </>
  );
}

function RemovedTripsSheet({ list, returnTo, onClose }: { list: RemovedTrips; returnTo: RefObject<HTMLElement | null>; onClose: () => void }) {
  const [err, setErr] = useState<string | null>(null);
  const day = (ms: number) => new Date(ms).toLocaleDateString(locale(), { day: "numeric", month: "long" });
  const act = (f: () => void) => {
    setErr(null);
    try {
      f();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <TmDialog title={t("Voyages supprimés")} onClose={onClose} returnTo={returnTo} className="tm-removed">
      {list.deleted.length > 0 && (
        <section className="tm-group">
          <h4 className="tm-group-h">{t("Supprimés · restaurables 30 jours")}</h4>
          <ul className="tm-list">
            {list.deleted.map((x) => (
              <li key={x.id} className="tm-li">
                <span className="tm-li-txt">
                  <b>{x.title}</b>
                  <small>{x.left > 1 ? t("Supprimé le {date} · encore {n} jours", { date: day(x.deletedAt), n: x.left }) : t("Supprimé le {date} · encore 1 jour", { date: day(x.deletedAt) })}</small>
                </span>
                <button type="button" className="tm-chip" onClick={() => act(() => restoreTrip(x.id))}>{t("Restaurer")}</button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {list.hidden.length > 0 && (
        <section className="tm-group">
          <h4 className="tm-group-h">{t("Retirés de votre liste")}</h4>
          <ul className="tm-list">
            {list.hidden.map((x) => (
              <li key={x.id} className="tm-li">
                <span className="tm-li-txt">
                  <b>{x.title}</b>
                </span>
                <button type="button" className="tm-chip" onClick={() => act(() => unhideTrip(x.id))}>{t("Remettre dans ma liste")}</button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {err && <p className="v3-err" role="alert">{err}</p>}
      <div className="tm-acts one">
        <button type="button" className="v3-btn ghost" onClick={onClose}>{t("Fermer")}</button>
      </div>
    </TmDialog>
  );
}

// ---------- « Ce voyage » (inside a trip) ----------
/** First row of « Ce voyage »: the trip's name, « Renommer » */
export function TripNameRow({ trip }: { trip: Trip }) {
  const acts = useTripActions(trip.id);
  const [open, setOpen] = useState(false);
  if (!acts.rename && !open) return null;
  return (
    <>
      <Row onClick={() => setOpen(true)} icon={<IEdit width={18} height={18} />} title={t("Nom du voyage")} sub={trip.title} end={<span className="ac-end-k">{t("Renommer")}<IChev /></span>} />
      {open && <TripDialog kind="rename" trip={trip} where="settings" onClose={() => setOpen(false)} />}
    </>
  );
}

/** Last row of « Ce voyage »: « Supprimer ce voyage » (its owner), « Quitter ce voyage » (a traveller) or « Retirer de
 *  ma liste » (the code trips) */
export function TripEndRow({ trip }: { trip: Trip }) {
  const acts = useTripActions(trip.id);
  const [open, setOpen] = useState<Exclude<Kind, "rename"> | null>(null);
  const end = acts.end;
  if (!end && !open) return null;
  return (
    <>
      {end === "delete" && <Row onClick={() => setOpen("delete")} danger icon={<ITrash width={18} height={18} />} title={t("Supprimer ce voyage")} sub={t("Pour vous et les voyageurs invités. Restaurable 30 jours.")} end={<IChev />} />}
      {end === "leave" && <Row onClick={() => setOpen("leave")} icon={<IExit width={18} height={18} />} title={t("Quitter ce voyage")} sub={t("Les autres voyageurs le gardent.")} end={<IChev />} />}
      {end === "hide" && <Row onClick={() => setOpen("hide")} icon={<IHide />} title={t("Retirer de ma liste")} sub={t("Le voyage reste intact pour les autres.")} end={<IChev />} />}
      {open && <TripDialog kind={open} trip={trip} where="settings" onClose={() => setOpen(null)} />}
    </>
  );
}

/** « Quitter ce voyage » of « Partager » (same place, same label as before; the same in-app confirmation) */
export function TripLeaveButton({ trip }: { trip: Trip }) {
  const acts = useTripActions(trip.id);
  const [open, setOpen] = useState<"leave" | "hide" | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  // a code trip is never left: « Retirer de ma liste » instead (the dialog of the « … » menu)
  const kind = acts.end === "leave" || acts.end === "hide" ? acts.end : null;
  if (!kind && !open) return null;
  return (
    <>
      {kind && (
        <button ref={btn} type="button" className="v3-link" style={{ marginTop: 26 }} aria-haspopup="dialog" onClick={() => setOpen(kind)}>
          {kind === "hide" ? t("Retirer de ma liste") : t("Quitter ce voyage")}
        </button>
      )}
      {open && <TripDialog kind={open} trip={trip} where="share" returnTo={btn} onClose={() => setOpen(null)} />}
    </>
  );
}

// ---------- the messages of « Mes voyages » (the app's toaster lives in the trip screen) ----------
export function TmNotice() {
  const [msg, setMsg] = useState<{ text: string; n: number; out: boolean } | null>(null);
  const tm = useRef<number | undefined>(undefined);
  useEffect(
    () =>
      onNotice((m) => {
        setMsg((cur) => ({ text: m, n: (cur?.n || 0) + 1, out: false }));
        window.clearTimeout(tm.current);
        tm.current = window.setTimeout(() => {
          setMsg((cur) => (cur ? { ...cur, out: true } : cur));
          tm.current = window.setTimeout(() => setMsg(null), 220);
        }, 2600);
      }),
    [],
  );
  useEffect(() => () => window.clearTimeout(tm.current), []);
  return msg ? (
    <Portal>
      <div className={"toast tm-toast" + (msg.out ? " out" : "")} role="status">
        <span key={msg.n} className="toast-msg">{msg.text}</span>
      </div>
    </Portal>
  ) : null;
}
