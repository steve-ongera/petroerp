/**
 * HandCoach: the "what do I press next" hand, like the tutorial hints in mobile games.
 *
 * - Finds the next control by its visible text (no changes needed on the pages) and points at it with an
 *   animated hand and a soft spotlight ring. The overlay never blocks clicks.
 * - `candidates` is a list in priority order. The first one that is visible on screen is used.
 *       'Update status'                         any button / link / tab containing the text
 *       { t: 'Delivery', sel: '.tab' }          only elements matching the selector
 * - If a dialog is open, only controls inside the dialog are considered (so it never points at the page behind it).
 * - Touch devices: swipe left = onNext, swipe right = onBack (ignored over tables, inputs and dialogs).
 * - Respects prefers-reduced-motion. Mount it once (TripJourney does this).
 */
import { useEffect, useRef, useState } from 'react';

const DEFAULT_SEL = 'button, a, .tab, label.btn';
const DIALOG_SEL = '[role="dialog"], .modal-dialog, .modal__dialog, .modal-box, .modal-panel';
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();

const isVisible = (el) => {
  if (!el || el.disabled) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 4 || r.height < 4) return false;
  const st = window.getComputedStyle(el);
  return st.visibility !== 'hidden' && st.display !== 'none';
};

/** First visible element matching the candidates, or null. */
export function findTarget(candidates) {
  const dialogs = [...document.querySelectorAll(DIALOG_SEL)].filter(isVisible);
  const scope = dialogs.length ? dialogs[dialogs.length - 1] : document;
  for (const c of candidates || []) {
    const spec = typeof c === 'string' ? { t: c } : c;
    const want = norm(spec.t);
    const els = [...scope.querySelectorAll(spec.sel || DEFAULT_SEL)];
    const hit = els.find((el) => !el.closest('.journey-bar, .coach-layer') && isVisible(el) && norm(el.textContent).includes(want));
    if (hit) return hit;
  }
  return null;
}

const OFF_KEY = 'petroerp.coach.off';
export const coachIsOff = () => { try { return localStorage.getItem(OFF_KEY) === '1'; } catch { return false; } };
export const setCoachOff = (off) => { try { localStorage.setItem(OFF_KEY, off ? '1' : '0'); } catch { /* ignore */ } };

export default function HandCoach({ candidates, message, enabled = true, onSkip, onNext, onBack }) {
  const [box, setBox] = useState(null);
  const lastEl = useRef(null);
  const key = JSON.stringify(candidates || []);

  // follow the target: the page changes under us (tabs, dialogs, lists), so re-check a few times a second
  useEffect(() => {
    if (!enabled) { setBox(null); return undefined; }
    const tick = () => {
      const el = findTarget(candidates);
      if (!el) { lastEl.current = null; setBox((b) => (b ? null : b)); return; }
      if (el !== lastEl.current) {
        lastEl.current = el;
        const r0 = el.getBoundingClientRect();
        if (r0.top < 80 || r0.bottom > window.innerHeight - 40) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      const r = el.getBoundingClientRect();
      const next = { left: r.left, top: r.top, width: r.width, height: r.height };
      setBox((b) => (b && Math.abs(b.left - next.left) < 1 && Math.abs(b.top - next.top) < 1
        && b.width === next.width && b.height === next.height ? b : next));
    };
    tick();
    const id = setInterval(tick, 350);
    window.addEventListener('resize', tick);
    return () => { clearInterval(id); window.removeEventListener('resize', tick); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);

  // swipe left / right on touch screens
  useEffect(() => {
    if (!enabled || (!onNext && !onBack)) return undefined;
    let sx = 0; let sy = 0; let ok = false;
    const start = (e) => {
      const t = e.touches[0];
      sx = t.clientX; sy = t.clientY;
      ok = !e.target.closest('.table-responsive, input, textarea, select, .journey-bar, .coach-layer, ' + DIALOG_SEL);
    };
    const end = (e) => {
      if (!ok) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - sx; const dy = t.clientY - sy;
      if (Math.abs(dx) > 80 && Math.abs(dy) < 50) { if (dx < 0) onNext?.(); else onBack?.(); }
    };
    window.addEventListener('touchstart', start, { passive: true });
    window.addEventListener('touchend', end, { passive: true });
    return () => { window.removeEventListener('touchstart', start); window.removeEventListener('touchend', end); };
  }, [enabled, onNext, onBack]);

  if (!enabled || !box) return null;

  const pad = 5;
  const cx = box.left + box.width / 2;
  const below = box.top + box.height + 150 < window.innerHeight;       // room under the target for hand + bubble
  const bubbleLeft = Math.min(Math.max(cx - 150, 8), Math.max(window.innerWidth - 308, 8));

  return (
    <div className="coach-layer" aria-live="polite">
      <style>{`
        .coach-layer { position: fixed; inset: 0; z-index: 2000; pointer-events: none; }
        .coach-ring { position: fixed; border: 3px solid var(--blue-600, #2563eb); border-radius: 10px;
          box-shadow: 0 0 0 9999px rgba(15, 23, 42, .22); animation: coachPulse 1.4s ease-in-out infinite; }
        .coach-hand { position: fixed; font-size: 34px; line-height: 1; transform: translateX(-50%);
          filter: drop-shadow(0 2px 3px rgba(0,0,0,.35)); animation: coachTap 1s ease-in-out infinite; }
        .coach-hand--up { animation-name: coachTapUp; }
        .coach-bubble { position: fixed; width: 300px; max-width: calc(100vw - 16px); padding: .6rem .8rem; pointer-events: auto;
          background: var(--surface, #fff); color: var(--ink-900, #0f172a); border: 1px solid var(--border-color, #e2e8f0);
          border-radius: var(--radius-md, 10px); box-shadow: var(--shadow-md, 0 8px 24px rgba(0,0,0,.18)); font-size: .85rem; }
        .coach-bubble button { border: 0; background: none; color: var(--ink-500, #64748b); font-size: .75rem; padding: 0; cursor: pointer; text-decoration: underline; }
        @keyframes coachPulse { 0%,100% { box-shadow: 0 0 0 9999px rgba(15,23,42,.22), 0 0 0 0 rgba(37,99,235,.55); }
          50% { box-shadow: 0 0 0 9999px rgba(15,23,42,.22), 0 0 0 10px rgba(37,99,235,0); } }
        @keyframes coachTap { 0%,100% { transform: translate(-50%, 0); } 50% { transform: translate(-50%, -10px); } }
        @keyframes coachTapUp { 0%,100% { transform: translate(-50%, 0); } 50% { transform: translate(-50%, 10px); } }
        @media (prefers-reduced-motion: reduce) { .coach-ring, .coach-hand { animation: none; } }
      `}</style>

      <div className="coach-ring" style={{ left: box.left - pad, top: box.top - pad, width: box.width + pad * 2, height: box.height + pad * 2 }} />

      <div className={`coach-hand ${below ? '' : 'coach-hand--up'}`}
           style={{ left: cx, top: below ? box.top + box.height + 2 : box.top - 40 }} aria-hidden="true">
        {below ? '\u{1F446}' : '\u{1F447}'}
      </div>

      <div className="coach-bubble" style={{ left: bubbleLeft, top: below ? box.top + box.height + 44 : Math.max(box.top - 130, 8) }}>
        <div style={{ marginBottom: '.35rem' }}>{message}</div>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '.5rem' }}>
          <span style={{ color: 'var(--ink-500, #64748b)', fontSize: '.72rem' }}>
            {('ontouchstart' in window) ? 'Swipe left: next step. Swipe right: back.' : ''}
          </span>
          {onSkip && <button type="button" onClick={onSkip}>Turn tips off</button>}
        </div>
      </div>
    </div>
  );
}