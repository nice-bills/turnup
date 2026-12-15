import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { formatCkb, toBigInt } from '../lib/format';

/** Rolling count-up for Shannon amounts. Interpolates in BigInt so the final frame is exact. */
export function CountUp({
  shannons,
  prefix = '',
  animate = true,
  delay = 0,
  duration = 640,
}: {
  shannons: string | bigint;
  prefix?: string;
  animate?: boolean;
  delay?: number;
  duration?: number;
}) {
  const target = toBigInt(shannons);
  const [shown, setShown] = useState<bigint>(animate ? 0n : target);
  const from = useRef<bigint>(animate ? 0n : target);
  const wasAnimate = useRef(animate);
  useEffect(() => {
    // Turning animation on (a settlement just landed) replays from zero.
    if (animate && !wasAnimate.current) from.current = 0n;
    wasAnimate.current = animate;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!animate || reduce) {
      from.current = target;
      setShown(target);
      return;
    }
    const start = from.current;
    let raf = 0;
    const timer = window.setTimeout(() => {
      const t0 = performance.now();
      const tick = (t: number) => {
        const p = Math.min(1, (t - t0) / duration);
        const e = 1 - Math.pow(1 - p, 3);
        const k = BigInt(Math.round(e * 10_000));
        const v = p >= 1 ? target : start + ((target - start) * k) / 10_000n;
        setShown(v);
        if (p < 1) raf = requestAnimationFrame(tick);
        else from.current = target;
      };
      raf = requestAnimationFrame(tick);
    }, delay);
    return () => {
      window.clearTimeout(timer);
      cancelAnimationFrame(raf);
    };
    // target as string so BigInt identity does not retrigger
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.toString(), animate, delay, duration]);
  return (
    <span className="num">
      {prefix}
      {formatCkb(shown)}
    </span>
  );
}

/** Direction 3 stamp: punches in when its key changes after first paint. */
export function Stamp({ text, soft = false, punch }: { text: string; soft?: boolean; punch: boolean }) {
  return <span className={`stamp${soft ? ' soft' : ''}${punch ? ' hit' : ''}`}>{text}</span>;
}

/** Crisp, scannable QR as inline SVG (dark modules on a light celadon plate). */
export function QrSvg({ value, label, className }: { value: string; label: string; className?: string }) {
  const [svg, setSvg] = useState<string>('');
  useEffect(() => {
    let alive = true;
    QRCode.toString(value, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 2,
      color: { dark: '#141A0E', light: '#DCE8CEFF' },
    })
      .then((s) => {
        if (alive) setSvg(s.replace('<svg ', `<svg role="img" aria-label="${label.replace(/"/g, '')}" shape-rendering="crispEdges" `));
      })
      .catch(() => {
        if (alive) setSvg('');
      });
    return () => {
      alive = false;
    };
  }, [value, label]);
  return <span className={`qr ${className ?? ''}`} data-qr={value} dangerouslySetInnerHTML={{ __html: svg }} />;
}

export function CopyText({ value, label = 'Copy', onCopied }: { value: string; label?: string; onCopied?: () => void }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="tlink"
      onClick={() => {
        void navigator.clipboard
          ?.writeText(value)
          .then(() => {
            setDone(true);
            onCopied?.();
            window.setTimeout(() => setDone(false), 1400);
          })
          .catch(() => undefined);
      }}
    >
      {done ? 'Copied' : label}
    </button>
  );
}

/**
 * One-shot punch memory: returns true for ~900ms after an id first appears or
 * changes value, but never for values present in the very first data render.
 */
export function usePunch(ready: boolean): (id: string, value: string) => boolean {
  const seen = useRef(new Map<string, { v: string; at: number }>());
  const armed = useRef(false);
  useEffect(() => {
    if (ready) armed.current = true;
  });
  return (id: string, value: string) => {
    const now = performance.now();
    const s = seen.current.get(id);
    if (!s) {
      seen.current.set(id, { v: value, at: armed.current ? now : -1e9 });
      return armed.current;
    }
    if (s.v !== value) {
      s.v = value;
      s.at = now;
    }
    return now - s.at < 900;
  };
}
