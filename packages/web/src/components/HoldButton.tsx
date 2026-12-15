// Press-and-hold pill. One rAF progress value drives the liquid sweep on the
// button and (through onProgress) the seat cell in the membrane, in lockstep.
// Early release drains both with a spring; reaching 100% fires once.

import { useCallback, useEffect, useRef, useState } from 'react';

interface Props {
  label: string;
  busyLabel?: string;
  disabled?: boolean;
  durationMs?: number;
  hint?: string;
  onProgress?: (p: number) => void;
  onComplete: () => Promise<void> | void;
  testId?: string;
}

export function HoldButton({
  label,
  busyLabel = 'Locking',
  disabled = false,
  durationMs = 1050,
  hint = 'Keep holding to lock seat',
  onProgress,
  onComplete,
  testId,
}: Props) {
  const ref = useRef<HTMLButtonElement>(null);
  const p = useRef(0);
  const v = useRef(0);
  const holding = useRef(false);
  const fired = useRef(false);
  const raf = useRef(0);
  const last = useRef(0);
  const [busy, setBusy] = useState(false);
  const [showHint, setShowHint] = useState(false);
  const hintTimer = useRef<number | null>(null);
  const progressCb = useRef(onProgress);
  progressCb.current = onProgress;
  const completeCb = useRef(onComplete);
  completeCb.current = onComplete;

  const paint = useCallback((val: number) => {
    ref.current?.style.setProperty('--p', val.toFixed(4));
    progressCb.current?.(val);
  }, []);

  const loop = useCallback(
    (now: number) => {
      const dt = Math.min(0.05, (now - last.current) / 1000);
      last.current = now;
      if (holding.current) {
        p.current = Math.min(1, p.current + (dt * 1000) / durationMs);
        v.current = 0;
      } else {
        // Spring decay back to empty, no overshoot below zero.
        v.current += (-p.current * 95 - v.current * 17) * dt;
        p.current = Math.max(0, p.current + v.current * dt);
      }
      paint(p.current);
      if (p.current >= 1 && holding.current && !fired.current) {
        fired.current = true;
        holding.current = false;
        ref.current?.classList.remove('snap');
        void ref.current?.offsetWidth;
        ref.current?.classList.add('snap');
        setBusy(true);
        Promise.resolve()
          .then(() => completeCb.current())
          .catch(() => undefined)
          .finally(() => {
            setBusy(false);
            fired.current = false;
            p.current = 0;
            v.current = 0;
            paint(0);
          });
        raf.current = 0;
        return;
      }
      if (holding.current || p.current > 0.0005) {
        raf.current = requestAnimationFrame(loop);
      } else {
        p.current = 0;
        paint(0);
        raf.current = 0;
      }
    },
    [durationMs, paint],
  );

  const kick = useCallback(() => {
    if (!raf.current) {
      last.current = performance.now();
      raf.current = requestAnimationFrame(loop);
    }
  }, [loop]);

  const start = useCallback(() => {
    if (disabled || busy || fired.current) return;
    holding.current = true;
    setShowHint(false);
    kick();
  }, [disabled, busy, kick]);

  const release = useCallback(() => {
    if (!holding.current) return;
    holding.current = false;
    if (p.current > 0.04 && p.current < 1) {
      setShowHint(true);
      if (hintTimer.current) window.clearTimeout(hintTimer.current);
      hintTimer.current = window.setTimeout(() => setShowHint(false), 1800);
    }
    kick();
  }, [kick]);

  useEffect(
    () => () => {
      cancelAnimationFrame(raf.current);
      if (hintTimer.current) window.clearTimeout(hintTimer.current);
      progressCb.current?.(0);
    },
    [],
  );

  useEffect(() => {
    if (disabled) release();
  }, [disabled, release]);

  return (
    <span className="holdwrap">
      <button
        ref={ref}
        type="button"
        className={`hold${busy ? ' busy' : ''}`}
        disabled={disabled}
        data-testid={testId}
        aria-label={`${label}. Press and hold to confirm.`}
        aria-busy={busy}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          // Touch pointers are captured implicitly; release so sliding off the pill lets go.
          if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
          start();
        }}
        onPointerMove={(e) => {
          if (!holding.current) return;
          // Captured touch pointers never fire pointerleave, so check bounds directly.
          const r = e.currentTarget.getBoundingClientRect();
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) release();
        }}
        onPointerUp={release}
        onPointerCancel={release}
        onPointerLeave={release}
        onBlur={release}
        onKeyDown={(e) => {
          if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault();
            if (!e.repeat) start();
          }
        }}
        onKeyUp={(e) => {
          if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault();
            release();
          }
        }}
        onClick={(e) => e.preventDefault()}
        onContextMenu={(e) => e.preventDefault()}
      >
        <span className="hold-label">{busy ? busyLabel : label}</span>
        <span className="hold-fill" aria-hidden="true">
          <span className="hold-label">{busy ? busyLabel : label}</span>
        </span>
        <span className="hold-edge" aria-hidden="true" />
      </button>
      <span className={`hold-hint${showHint ? ' on' : ''}`} role="status" aria-live="polite">
        {showHint ? hint : ''}
      </span>
    </span>
  );
}
