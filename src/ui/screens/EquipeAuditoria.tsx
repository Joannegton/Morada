import { useEffect, useState } from 'preact/hooks';
import { errorText } from '../../api/client';
import { auditPage, type AuditItem, type AuditPage } from '../../api/team';
import { auditSentence } from '../../domain/audit-label';

const when = (iso: string): string => new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

/** Auditoria do condomínio (síndico e subsíndico): mais nova primeiro, com a cabeça da cadeia para conferir depois. */
export function EquipeAuditoria() {
  const [items, setItems] = useState<AuditItem[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [chain, setChain] = useState<AuditPage['chain']>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = async (before: number | null) => {
    if (busy) return;
    setBusy(true);
    try {
      const p = await auditPage(before);
      setItems((cur) => (before === null ? p.items : [...(cur ?? []), ...p.items]));
      setNext(p.nextBefore);
      if (p.chain) setChain(p.chain);
      setError('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void load(null);
  }, []);

  return (
    <section class="screen" aria-labelledby="auditoria-titulo">
      <h2 id="auditoria-titulo">Auditoria</h2>
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      {chain && (
        <div class={`card ${chain.badSeq !== null ? 'card--danger' : ''}`} role="status" data-testid="cadeia">
          {chain.badSeq !== null ? <strong>Registro alterado a partir da linha {chain.badSeq}. Avise o suporte.</strong> : <span>Registro íntegro.</span>}
          {chain.head && (
            <p class="muted">
              Última linha: {chain.head.seq} · código {chain.head.head}. Anote para conferir depois.
            </p>
          )}
        </div>
      )}
      {items === null && !error && <p class="muted center">Carregando…</p>}
      <ul class="list">
        {(items ?? []).map((i) => (
          <li key={i.seq} class="card" data-testid="auditoria-linha">
            <span>{auditSentence(i)}</span>
            <br />
            <small class="muted">{when(i.at)}</small>
          </li>
        ))}
      </ul>
      {items !== null && items.length === 0 && <p class="muted center">Nada registrado ainda.</p>}
      {next !== null && (
        <button type="button" class="btn" disabled={busy} aria-busy={busy} onClick={() => void load(next)}>
          {busy ? 'Carregando…' : 'Mostrar mais'}
        </button>
      )}
    </section>
  );
}
