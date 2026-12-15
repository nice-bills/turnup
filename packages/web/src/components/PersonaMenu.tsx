import { useEffect, useRef, useState } from 'react';
import { useTurnup } from '../app/store';
import { isCompressedPubkey, randomCompressedPubkey } from '../lib/format';

/** Active attendee switcher: demo participants plus custom compressed pubkeys. */
export function PersonaMenu() {
  const t = useTurnup();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [pubkey, setPubkey] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!t.persona) return <div className="persona" aria-hidden="true" />;

  const add = () => {
    const n = name.trim();
    const k = pubkey.trim();
    if (!n) return setErr('Add a name.');
    if (!isCompressedPubkey(k)) return setErr('Use a 33-byte compressed key: 0x02 or 0x03 then 64 hex characters.');
    t.addCustomPersona({ id: `key-${k.slice(4, 14).toLowerCase()}`, name: n.slice(0, 60), pubkey: k.toLowerCase() });
    setOpen(false);
    setName('');
    setPubkey('');
    setErr(null);
  };

  return (
    <div className="persona" ref={box}>
      <button
        className="persona-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        data-testid="persona-btn"
      >
        <span className="dot" aria-hidden="true" />
        <span className="persona-name">{t.persona.name}</span>
      </button>
      {open && (
        <div className="menu" role="dialog" aria-label="Choose who you are">
          <div className="menu-h">Viewing as</div>
          {t.personas.map((p) => (
            <button
              key={p.id}
              className={`menu-row${p.id === t.persona?.id ? ' on' : ''}`}
              onClick={() => {
                t.setPersona(p.id);
                setOpen(false);
              }}
              data-persona={p.id}
            >
              <span>{p.name}</span>
              <span className="meta small">{p.custom ? 'Your key' : 'Demo wallet'}</span>
            </button>
          ))}
          <div className="menu-form">
            <div className="menu-h">Use another key</div>
            <input className="field" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
            <div className="field-row">
              <input
                className="field mono"
                placeholder="0x02 or 0x03 compressed pubkey"
                value={pubkey}
                onChange={(e) => setPubkey(e.target.value)}
                spellCheck={false}
              />
              <button className="tlink small" onClick={() => setPubkey(randomCompressedPubkey())}>
                Generate
              </button>
            </div>
            {err && <p className="err">{err}</p>}
            <button className="btn small" onClick={add}>
              Use this key
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
