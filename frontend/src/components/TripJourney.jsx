/**
 * Trip journey: PO -> Sales order -> Shipment -> Truck booking -> Load and move -> Deliver -> Invoices ->
 * Post costs -> Close -> Payments.
 *
 * - Every step's state (done / current) is worked out from the real records, nothing extra is stored on the server.
 *   Only the ids of the trip being followed are kept in this browser (setJourney).
 * - The bar shows from the PO: on the New PO page (step 1 is current, the hand points at Create PO), and when an
 *   existing PO is opened while no trip is being followed (that PO becomes the trip).
 * - Opening a sales order while a trip is followed and no sales order is attached yet attaches it to the trip.
 * - When a step is finished, a 4-second banner offers the next page and opens it ("Stay here" cancels).
 *   It waits while a dialog is open.
 * - Back / Continue buttons, clickable finished steps, and swipe left / right on phones (via HandCoach).
 * - A pointing hand shows the next button to press (HandCoach). Tips can be turned off and on.
 *
 * Compact + draggable:
 * - One slim row: grip | trip + step | step dots (current one labelled) | icon buttons. Progress is a 3px line at the bottom.
 * - Drag the grip to float the bar anywhere; double-click the grip (or the pin button, or Escape) docks it back.
 *   Arrow keys on the focused grip nudge it (Shift = bigger steps).
 * - The minimise button folds it to a small pill: trip, "3/9 · Shipment" and Continue.
 * - Position and minimised state are kept in this browser (petroerp.journey.ui) and re-fitted on window resize.
 *
 * Mount once, inside the router, in AppLayout above the page content:   <TripJourney />
 * Start or follow a trip from any page:   setJourney({ po: id })   setJourney({ shipment: id, po, so })
 * Refresh is triggered by window event 'journey:refresh' (api.js fires it after every successful POST/PUT/PATCH/DELETE).
 *
 * ROUTES below: check them against navigation.js (the ones marked ? are guesses).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import api from '../services/api';
import HandCoach, { coachIsOff, setCoachOff } from './HandCoach';

const ROUTES = {
  poNew: '/procurement/purchase-orders/new',
  po: '/procurement/purchase-orders',
  salesOrders: '/sales/orders',                       // ?
  shipments: '/logistics/shipments',
  bookings: '/logistics/bookings',
  salesInvoices: '/sales/invoices',                   // ?
  purchaseInvoices: '/procurement/invoices',          // ?
  transporterInvoices: '/logistics/transporter-invoices', // ?
  expenses: '/finance/expenses',
  payments: '/finance/payments',
  approvals: '/approvals',
};

/* ---------------------------------------------------------------- journey memory (ids only) */
const KEY = 'petroerp.journey';
export const getJourney = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } };
export const setJourney = (patch) => {
  const next = patch === null ? {} : { ...getJourney(), ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* ignore */ }
  window.dispatchEvent(new Event('journey:changed'));
};
/** A brand new trip: forget the previous one. */
export const startJourney = (first) => setJourney({ po: null, so: null, shipment: null, ...first });

/* ---------------------------------------------------------------- bar position / size (this browser only) */
const UI_KEY = 'petroerp.journey.ui';
const readUi = () => {
  try {
    const u = JSON.parse(localStorage.getItem(UI_KEY)) || {};
    return { pos: u.pos && Number.isFinite(u.pos.x) && Number.isFinite(u.pos.y) ? u.pos : null, mini: !!u.mini };
  } catch { return { pos: null, mini: false }; }
};
const saveUi = (u) => { try { localStorage.setItem(UI_KEY, JSON.stringify(u)); } catch { /* ignore */ } };
const EDGE = 6;
const clampPos = (x, y, el) => {
  const w = el?.offsetWidth || 320;
  const h = el?.offsetHeight || 44;
  return {
    x: Math.round(Math.min(Math.max(EDGE, x), Math.max(EDGE, window.innerWidth - w - EDGE))),
    y: Math.round(Math.min(Math.max(EDGE, y), Math.max(EDGE, window.innerHeight - h - EDGE))),
  };
};

/* ---------------------------------------------------------------- step logic */
const ORDER = ['DRAFT', 'AWAITING_APPROVAL', 'APPROVED', 'AWAITING_LOADING', 'LOADING', 'LOADED', 'DISPATCHED', 'IN_TRANSIT',
  'AT_BORDER', 'UNDER_CUSTOMS', 'CLEARED', 'ARRIVED', 'DELIVERED', 'RECONCILIATION_PENDING', 'CLOSED'];
const reached = (st, target) => { const i = ORDER.indexOf(st); return i >= 0 && i >= ORDER.indexOf(target); };
const POSTED = ['POSTED', 'PART_PAID', 'PAID'];
const same = (a, b) => a != null && b != null && String(a) === String(b);
const num = (v) => Number(v || 0);
const pretty = (s) => String(s || '').replace(/_/g, ' ').toLowerCase();

const tab = (t) => ({ t, sel: '.tab' });

function buildSteps(d) {
  const { po, so, shipment: sh, bookings = [], deliveries = [], sInv = [], pInv = [], tInv = [], expenses = [], fin, sheets = [] } = d;
  const hired = sh?.truck_ownership === 'HIRED';
  const shHref = (t) => `${ROUTES.shipments}/${sh.id}${t ? `?tab=${t}` : ''}`;

  /* 1 purchase order */
  const poOk = !!po && ['APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'INVOICED'].includes(po.status);
  const s1 = {
    key: 'po', label: 'Purchase order', done: poOk,
    to: po ? `${ROUTES.po}/${po.id}` : ROUTES.poNew,
    msg: !po ? 'Fill in the order and its additional costs, then press Create PO.'
      : po.status === 'DRAFT' ? 'Press Submit to send the purchase order for approval.'
        : 'Approve the purchase order.',
    hint: !po ? ['Create PO'] : po.status === 'DRAFT' ? ['Submit'] : ['Approve'],
  };

  /* 2 sales order */
  const soOk = !!so && !['DRAFT', 'AWAITING_APPROVAL', 'CANCELLED', 'REJECTED'].includes(so.status);
  const s2 = {
    key: 'so', label: 'Sales order', done: soOk,
    to: so ? `${ROUTES.salesOrders}/${so.id}` : ROUTES.salesOrders,
    msg: !so ? 'Create the sales order for the customer.' : 'Submit and approve the sales order.',
    hint: !so ? ['Create', 'Save', 'New'] : ['Approve', 'Submit'],
  };

  /* 3 shipment */
  const shOk = !!sh && !['DRAFT', 'AWAITING_APPROVAL'].includes(sh.status) && sh.status !== 'CANCELLED';
  const s3 = {
    key: 'shipment', label: 'Shipment', done: shOk,
    to: !sh ? (po ? `${ROUTES.shipments}?new=1&supply=DIRECT&po=${po.id}` : ROUTES.shipments)
      : sh.status === 'AWAITING_APPROVAL' ? ROUTES.approvals : shHref(),
    msg: !sh ? 'Fill in the shipment steps, then press Create shipment.'
      : sh.status === 'DRAFT' ? 'Press Submit to send the shipment for approval.' : 'Approve the shipment.',
    hint: !sh ? ['Create shipment', 'Next', 'New shipment'] : sh.status === 'DRAFT' ? ['Submit'] : ['Approve'],
  };

  /* 4 truck booking (hired trucks only) */
  const myBookings = bookings.filter((b) => sh && same(b.shipment, sh.id) && b.status !== 'CANCELLED');
  const bk = myBookings[0];
  const bkOk = !!bk && !['DRAFT', 'AWAITING_APPROVAL'].includes(bk.status);
  const s4 = {
    key: 'booking', label: 'Truck booking', done: bkOk, skip: !!sh && !hired,
    to: bk && bk.status === 'AWAITING_APPROVAL' ? ROUTES.approvals : ROUTES.bookings,
    msg: !bk ? 'Book the hired truck: transporter, truck, quantity and rate.'
      : bk.status === 'DRAFT' ? 'Press Submit on the booking.' : 'Approve the booking.',
    hint: !bk ? ['Save', 'New booking'] : bk.status === 'DRAFT' ? ['Submit'] : ['Approve'],
  };

  /* 5 load and move to the destination */
  const loadedQty = (sh?.lines || []).reduce((t, l) => t + num(l.loaded_quantity), 0);
  const s5 = {
    key: 'move', label: 'Load and move', done: !!sh && reached(sh.status, 'ARRIVED'),
    to: sh ? shHref(sh.status === 'LOADING' && !loadedQty ? 'loading' : '') : ROUTES.shipments,
    msg: !sh ? '' : sh.status === 'LOADING' && !loadedQty
      ? 'Record the litres loaded: Fill from allocated, then Save loading.'
      : `Status is ${pretty(sh.status)}. Press Update status to move the trip forward until it has arrived.`,
    hint: !sh ? [] : sh.status === 'LOADING' && !loadedQty
      ? ['Save loading', tab('Loading')] : ['Update status'],
  };

  /* 6 delivery */
  const finalIn = deliveries.some((x) => x.is_final && x.status === 'APPROVED');
  const s6 = {
    key: 'deliver', label: 'Deliver', done: !!sh && reached(sh.status, 'DELIVERED'),
    to: sh ? shHref(finalIn ? '' : 'delivery') : ROUTES.shipments,
    msg: finalIn ? 'Delivery recorded. Press Update status and choose Delivered.'
      : 'Record the delivery: quantity, receiver, signed note, and tick final delivery.',
    hint: finalIn ? ['Update status'] : ['Record delivery', tab('Delivery')],
  };

  /* 7 invoices */
  const docs = [
    { name: 'sales invoice', list: sInv.filter((i) => sh && same(i.sales_order, sh.sales_order)), to: ROUTES.salesInvoices },
    { name: 'supplier invoice', list: pInv.filter((i) => sh && same(i.purchase_order, sh.purchase_order)), to: ROUTES.purchaseInvoices },
    ...(hired ? [{
      name: 'haulier invoice', to: ROUTES.transporterInvoices,
      list: tInv.filter((i) => myBookings.some((b) => same(b.id, i.booking))),
    }] : []),
  ];
  const missing = docs.find((x) => !x.list.some((i) => POSTED.includes(i.status)));
  const draft = missing?.list.find((i) => i.status === 'DRAFT');
  const s7 = {
    key: 'invoices', label: 'Invoices', done: !!sh && !missing,
    to: missing ? missing.to : ROUTES.salesInvoices,
    msg: !missing ? '' : draft ? `Post the ${missing.name}. A draft does not count.` : `Create the ${missing.name} and post it.`,
    hint: draft ? ['Post'] : ['Create invoice', 'Save', 'New invoice'],
  };

  /* 8 post the PO costs as expenses */
  const pending = num(fin?.pending_po_costs);
  const unposted = expenses.filter((e) => !e.haulier_booking && !['POSTED', 'PAID', 'REJECTED'].includes(e.status));
  const s8 = {
    key: 'costs', label: 'Post costs', done: !!sh && !!fin && pending === 0 && unposted.length === 0,
    to: pending > 0 || !sh ? (sh ? shHref('financial') : ROUTES.shipments) : `${ROUTES.expenses}?shipment=${sh.id}`,
    msg: pending > 0 ? `Press Post ${pending} PO cost${pending !== 1 ? 's' : ''} as draft expenses.`
      : 'Approve and post the draft expenses so they reach the shipment costing.',
    hint: pending > 0 ? [{ t: 'PO cost', sel: 'button' }, tab('Financial Summary')] : ['Post', 'Approve', 'Submit'],
  };

  /* 9 cost sheet and close */
  const latest = sheets[0];
  const s9 = {
    key: 'close', label: 'Close', done: sh?.status === 'CLOSED',
    to: sh ? shHref(latest?.is_final ? '' : 'financial') : ROUTES.shipments,
    msg: !latest ? 'Compute the cost sheet.' : !latest.is_final ? 'Finalise the cost sheet.'
      : 'Update the status until the shipment is Closed.',
    hint: !latest ? ['Compute first version', tab('Financial Summary')]
      : !latest.is_final ? ['Finalise', tab('Financial Summary')] : ['Update status'],
  };

  /* 10 payments */
  const allPaid = docs.every((x) => x.list.length && x.list.every((i) => i.status === 'PAID' || i.status === 'CANCELLED'));
  const s10 = {
    key: 'pay', label: 'Payments', done: !!sh && allPaid,
    to: ROUTES.payments,
    msg: 'Receive the customer payment, then pay the supplier and the haulier (the haulier is paid the invoice balance after deductions).',
    hint: ['Execute', 'Approve', 'Submit', 'Post', 'Pay purchase invoice', 'New payment'],
  };

  return [s1, s2, s3, s4, s5, s6, s7, s8, s9, s10];
}

/* ---------------------------------------------------------------- data hook */
export function useJourney() {
  const [data, setData] = useState({});
  const [ctx, setCtx] = useState(getJourney);
  const [loading, setLoading] = useState(false);
  const busy = useRef(false);
  const again = useRef(false);   // a refresh was asked for while one was running

  const refresh = useCallback(async () => {
    // Do not drop the request: run once more when the current one ends.
    if (busy.current) { again.current = true; return; }
    busy.current = true; setLoading(true);
    try {
      const j = getJourney();
      setCtx(j);
      const shipment = j.shipment ? await api.shipments.get(j.shipment).catch(() => null) : null;
      const poId = shipment?.purchase_order || j.po;
      const soId = shipment?.sales_order || j.so;
      const [po, so] = await Promise.all([
        poId ? api.purchaseOrders.get(poId).catch(() => null) : null,
        soId ? api.salesOrders.get(soId).catch(() => null) : null,
      ]);
      let extra = {};
      if (shipment) {
        const company = shipment.company;
        const [bookings, deliveries, expenses, fin, sheets, sInv, pInv, tInv] = await Promise.all([
          api.transportBookings.listAll({ shipment: shipment.id }).catch(() => []),
          api.shipmentDeliveries.listAll({ shipment: shipment.id }).catch(() => []),
          api.expenses.listAll({ shipment: shipment.id }).catch(() => []),
          api.shipments.financials(shipment.id).catch(() => null),
          api.shipments.costSheets(shipment.id).catch(() => []),
          api.salesInvoices.listAll({ company }).catch(() => []),
          api.purchaseInvoices.listAll({ company }).catch(() => []),
          api.transporterInvoices.listAll({ company }).catch(() => []),
        ]);
        extra = { bookings, deliveries, expenses, fin, sheets, sInv, pInv, tInv };
      }
      setData({ po, so, shipment, ...extra });
    } finally {
      busy.current = false; setLoading(false);
      if (again.current) {
        again.current = false;
        setTimeout(() => window.dispatchEvent(new Event('journey:changed')), 0);
      }
    }
  }, []);

  useEffect(() => {
    let t;
    const soon = () => { clearTimeout(t); t = setTimeout(refresh, 400); };
    refresh();
    window.addEventListener('journey:refresh', soon);
    window.addEventListener('journey:changed', soon);
    window.addEventListener('focus', soon);
    return () => {
      clearTimeout(t);
      window.removeEventListener('journey:refresh', soon);
      window.removeEventListener('journey:changed', soon);
      window.removeEventListener('focus', soon);
    };
  }, [refresh]);

  const steps = buildSteps(data);
  const currentIndex = steps.findIndex((s) => !s.done && !s.skip);
  return { steps, current: steps[currentIndex] || null, currentIndex, data, ctx, loading, refresh };
}

/* ---------------------------------------------------------------- the bar */
export default function TripJourney() {
  const { steps, current, currentIndex, data, ctx } = useJourney();
  const navigate = useNavigate();
  const location = useLocation();
  const [tips, setTips] = useState(() => !coachIsOff());
  const [auto, setAuto] = useState(null);          // { to, label, secs }
  const [endedAt, setEndedAt] = useState(null);    // page where the user pressed End (do not auto-restart there)
  const seen = useRef(null);                       // key of the step we were on

  /* position + minimised state */
  const [ui, setUi] = useState(readUi);            // { pos: {x,y} | null (docked), mini: bool }
  const cardRef = useRef(null);
  const drag = useRef(null);
  const updateUi = useCallback((patch) => {
    setUi((u) => { const n = { ...u, ...patch }; saveUi(n); return n; });
  }, []);

  const here = `${location.pathname}${location.search}`;
  const go = useCallback((to) => { if (to && to !== here) navigate(to); }, [navigate, here]);

  const onNewPo = location.pathname === ROUTES.poNew;
  const poMatch = location.pathname.match(/^\/procurement\/purchase-orders\/(\d+)\/?$/);
  const soMatch = location.pathname.match(/^\/sales\/orders\/(\d+)\/?$/);   // CHANGED
  const ended = endedAt === location.pathname;

  // opening a PO while no trip is being followed starts following it
  useEffect(() => {
    if (poMatch && !ended && !ctx.po && !ctx.shipment) setJourney({ po: Number(poMatch[1]) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname, ctx.po, ctx.shipment, ended]);

  // CHANGED: opening (or just creating) a sales order while a trip is followed and has no sales order yet
  // attaches that order to the trip. Once a shipment exists, the order comes from the shipment.
  useEffect(() => {
    if (soMatch && !ended && ctx.po && !ctx.so && !ctx.shipment) setJourney({ so: Number(soMatch[1]) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname, ctx.po, ctx.so, ctx.shipment, ended]);

  // a step was finished: offer the next page, open it after 4 seconds
  useEffect(() => {
    const key = current?.key || (steps.length && currentIndex < 0 ? 'finished' : null);
    if (key == null) return;
    const prevIdx = seen.current ? steps.findIndex((s) => s.key === seen.current) : -1;
    const nextIdx = steps.findIndex((s) => s.key === key);
    if (seen.current && seen.current !== key && nextIdx > prevIdx && current) {
      setAuto({ to: current.to, label: current.label, secs: 4 });
    }
    seen.current = key;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.key, currentIndex]);

  useEffect(() => {
    if (!auto) return undefined;
    if (auto.to === here) { setAuto(null); return undefined; }
    const t = setTimeout(() => {
      if (auto.secs <= 0) {
        if (document.querySelector('[role="dialog"], .modal-dialog, .modal__dialog')) setAuto({ ...auto, secs: 2 });   // wait for the dialog
        else { go(auto.to); setAuto(null); }
      } else setAuto({ ...auto, secs: auto.secs - 1 });
    }, 1000);
    return () => clearTimeout(t);
  }, [auto, here, go]);

  // keep the current step visible in the scrolling dot row
  const stepsRef = useRef(null);
  useEffect(() => {
    const box = stepsRef.current;
    const el = box?.querySelector('[data-state="current"]');
    if (!box || !el) return;
    const left = el.getBoundingClientRect().left - box.getBoundingClientRect().left + box.scrollLeft;
    box.scrollTo({ left: Math.max(0, left - box.clientWidth / 2 + el.clientWidth / 2), behavior: 'smooth' });
  }, [current?.key, currentIndex, ctx.po, ctx.shipment, ui.mini]);

  // floating: stay inside the window when it is resized or the bar changes size
  useEffect(() => {
    if (!ui.pos) return undefined;
    const fit = () => {
      const el = cardRef.current;
      if (!el || drag.current) return;
      const p = clampPos(ui.pos.x, ui.pos.y, el);
      if (p.x !== ui.pos.x || p.y !== ui.pos.y) updateUi({ pos: p });
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [ui.pos, ui.mini, auto, currentIndex, updateUi]);

  /* dragging (pointer events: mouse, pen and touch) */
  const onGripDown = (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const el = cardRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    drag.current = { sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top, moved: false };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onGripMove = (e) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;   // a click, not a drag
    d.moved = true;
    setUi((u) => ({ ...u, pos: clampPos(d.ox + dx, d.oy + dy, cardRef.current) }));
  };
  const onGripUp = (e) => {
    const d = drag.current;
    drag.current = null;
    try { e.currentTarget.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
    if (d?.moved) updateUi({ pos: clampPos(d.ox + e.clientX - d.sx, d.oy + e.clientY - d.sy, cardRef.current) });
  };
  const onGripKey = (e) => {
    if (e.key === 'Escape' || e.key === 'Home') {
      if (ui.pos) { e.preventDefault(); updateUi({ pos: null }); }
      return;
    }
    const s = e.shiftKey ? 48 : 16;
    const m = { ArrowLeft: [-s, 0], ArrowRight: [s, 0], ArrowUp: [0, -s], ArrowDown: [0, s] }[e.key];
    if (!m || !cardRef.current) return;
    e.preventDefault();
    const r = cardRef.current.getBoundingClientRect();
    const base = ui.pos || { x: r.left, y: r.top };
    updateUi({ pos: clampPos(base.x + m[0], base.y + m[1], cardRef.current) });
  };
  const dock = () => updateUi({ pos: null });
  const toggleMini = () => updateUi({ mini: !ui.mini });

  // show on the New PO page even before a trip exists; otherwise only while a trip is followed
  const following = !!(ctx.po || ctx.shipment);
  if (ended || (!following && !onNewPo)) return null;

  const prev = currentIndex > 0 ? [...steps.slice(0, currentIndex)].reverse().find((s) => !s.skip) : null;
  const next = current;
  const back = () => prev && go(prev.to);
  const forward = () => next && go(next.to);
  const toggleTips = () => { const on = !tips; setTips(on); setCoachOff(!on); };
  const shown = steps.filter((s) => !s.skip);
  const finished = currentIndex < 0 && !!data.shipment;
  const title = data.shipment ? data.shipment.reference : data.po ? data.po.reference : 'New trip';

  const endTrip = () => {
    if (!window.confirm('Stop following this trip?')) return;
    setEndedAt(location.pathname);
    setAuto(null);
    setJourney(null);
  };

  const total = shown.length;
  const doneCount = shown.filter((s) => s.done).length;
  const stepNo = current ? shown.indexOf(current) + 1 : total;
  const pct = total ? Math.round((doneCount / total) * 100) : 0;
  const floating = !!ui.pos;
  const sub = finished ? 'All steps done' : current ? `${stepNo}/${total} \u00b7 ${current.label}` : '';

  return (
    <>
      <div
        className={`journey${floating ? ' is-floating' : ''}${ui.mini ? ' is-mini' : ''}`}
        style={floating ? { left: ui.pos.x, top: ui.pos.y } : undefined}
      >
        <section className="journey-card" ref={cardRef} aria-label="Trip journey">
          <div className="journey-row">
            <button
              type="button"
              className="journey-grip"
              aria-label="Move the trip bar. Arrow keys move it, Escape docks it."
              title={floating ? 'Drag to move \u00b7 double-click to dock' : 'Drag to move'}
              onPointerDown={onGripDown}
              onPointerMove={onGripMove}
              onPointerUp={onGripUp}
              onPointerCancel={onGripUp}
              onDoubleClick={dock}
              onKeyDown={onGripKey}
            >
              <i className="bi bi-grip-vertical" aria-hidden="true"></i>
            </button>

            <div className="journey-id" title={`${title}${sub ? ` \u2014 ${sub}` : ''}`}>
              <strong className="journey-id__title">{title}</strong>
              <span className="journey-id__sub">{sub}</span>
            </div>

            {!ui.mini && (
              <div className="journey-steps" ref={stepsRef}>
                {shown.map((s, i) => {
                  const state = s.done ? 'done' : s === current ? 'current' : 'todo';
                  return (
                    <button key={s.key} type="button" className="journey-chip" data-state={state}
                            disabled={state === 'todo'} onClick={() => go(s.to)}
                            aria-current={state === 'current' ? 'step' : undefined}
                            aria-label={`Step ${i + 1}: ${s.label}${s.done ? ' (done)' : ''}`}
                            title={`${i + 1}. ${s.label}`}>
                      <span className="journey-chip__num" aria-hidden="true">
                        {s.done ? <i className="bi bi-check-lg"></i> : i + 1}
                      </span>
                      <span className="journey-chip__label">{s.label}</span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="journey-actions">
              {!ui.mini && (
                <button type="button" className="btn btn-sm btn-secondary journey-icon-btn" onClick={back} disabled={!prev}
                        title={prev ? `Back to ${prev.label}` : 'Back'} aria-label="Back">
                  <i className="bi bi-arrow-left"></i>
                </button>
              )}
              <button type="button" className="btn btn-sm btn-primary journey-go" onClick={forward} disabled={!next}
                      title={next ? `Go to ${next.label}` : 'Continue'}>
                <span className="journey-go__label">Continue</span><i className="bi bi-arrow-right"></i>
              </button>
              {!ui.mini && (
                <button type="button" className="btn btn-sm btn-secondary journey-icon-btn" onClick={toggleTips}
                        aria-pressed={tips} title={tips ? 'Tips are on' : 'Tips are off'} aria-label="Tips">
                  <i className={`bi ${tips ? 'bi-lightbulb-fill' : 'bi-lightbulb'}`}></i>
                </button>
              )}
              {floating && (
                <button type="button" className="btn btn-sm btn-secondary journey-icon-btn" onClick={dock}
                        title="Dock under the navbar" aria-label="Dock">
                  <i className="bi bi-pin-angle"></i>
                </button>
              )}
              <button type="button" className="btn btn-sm btn-secondary journey-icon-btn" onClick={toggleMini}
                      aria-expanded={!ui.mini} title={ui.mini ? 'Show steps' : 'Minimise'}
                      aria-label={ui.mini ? 'Show steps' : 'Minimise'}>
                <i className={`bi ${ui.mini ? 'bi-arrows-angle-expand' : 'bi-arrows-angle-contract'}`}></i>
              </button>
              {!ui.mini && (
                <button type="button" className="btn btn-sm btn-outline-danger journey-icon-btn" onClick={endTrip}
                        title="Stop following this trip" aria-label="End trip">
                  <i className="bi bi-x-lg"></i>
                </button>
              )}
            </div>
          </div>

          {auto && (
            <div className="journey-auto" role="status">
              <span className="journey-auto__text">
                <i className="bi bi-check-circle-fill" aria-hidden="true"></i>
                <span>Opening <strong>{auto.label}</strong> in {Math.max(auto.secs, 0)}s</span>
              </span>
              <span className="journey-auto__bar" aria-hidden="true"><span style={{ width: `${(Math.max(auto.secs, 0) / 4) * 100}%` }} /></span>
              <span className="journey-auto__btns">
                <button type="button" className="btn btn-sm btn-primary" onClick={() => { go(auto.to); setAuto(null); }}>Go now</button>
                <button type="button" className="btn btn-sm btn-secondary" onClick={() => setAuto(null)}>Stay</button>
              </span>
            </div>
          )}

          <div className="journey-progress" role="progressbar" aria-label="Trip progress"
               aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
            <span style={{ width: `${pct}%` }} />
          </div>
        </section>
      </div>

      <HandCoach
        enabled={tips && !!current && !auto}
        candidates={current?.hint}
        message={current?.msg}
        onSkip={toggleTips}
        onNext={forward}
        onBack={back}
      />
    </>
  );
}