import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { MembraneRenderer, type CellTarget, type SceneBounds } from './renderer';

interface Props {
  sceneId: string;
  targets: CellTarget[];
  bounds: SceneBounds;
  label: string;
  onSelect?: (key: string) => void;
  onReady?: (r: MembraneRenderer | null) => void;
  overlay?: ReactNode;
}

/** Canvas host. Scene id changes cross-fade and reset the cells, data changes animate in place. */
export function Stage({ sceneId, targets, bounds, label, onSelect, onReady, overlay }: Props) {
  const stageRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<MembraneRenderer | null>(null);
  const shownScene = useRef<string | null>(null);
  const [fade, setFade] = useState(false);
  const [overlayScene, setOverlayScene] = useState(sceneId);
  const latest = useRef({ targets, bounds });
  latest.current = { targets, bounds };
  const selectRef = useRef(onSelect);
  selectRef.current = onSelect;

  useEffect(() => {
    if (!canvasRef.current || !stageRef.current) return;
    let r: MembraneRenderer;
    try {
      r = new MembraneRenderer(canvasRef.current, stageRef.current);
    } catch {
      return;
    }
    renderer.current = r;
    r.onSelect = (k) => selectRef.current?.(k);
    onReady?.(r);
    return () => {
      onReady?.(null);
      r.destroy();
      renderer.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const r = renderer.current;
    if (!r) return;
    if (shownScene.current === null) {
      shownScene.current = sceneId;
      setOverlayScene(sceneId);
      r.setTargets(targets, bounds, { reset: true });
      return;
    }
    if (shownScene.current !== sceneId) {
      const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
      setFade(true);
      const t = window.setTimeout(
        () => {
          shownScene.current = sceneId;
          setOverlayScene(sceneId);
          r.setTargets(latest.current.targets, latest.current.bounds, { reset: true });
          setFade(false);
        },
        reduce ? 0 : 200,
      );
      return () => window.clearTimeout(t);
    }
    r.setTargets(targets, bounds);
    return undefined;
  }, [sceneId, targets, bounds]);

  return (
    <section className="stage" ref={stageRef}>
      <canvas ref={canvasRef} className={fade ? 'fade' : ''} role="img" aria-label={label} />
      {overlayScene === sceneId && !fade ? overlay : null}
    </section>
  );
}
