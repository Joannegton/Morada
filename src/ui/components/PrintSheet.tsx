import { useEffect } from 'preact/hooks';
import { recoveryPrintSheet } from '../../domain/recovery-code';

/**
 * Página de impressão do código de recuperação: só o código e as instruções. Sem script inline e sem janela nova:
 * a folha ocupa a tela, o CSS de impressão esconde o resto e o próprio app chama `window.print()` (a CSP é `script-src 'self'`).
 */
export function PrintSheet({ code, onClose }: { code: string; onClose: () => void }) {
  const sheet = recoveryPrintSheet(code);
  useEffect(() => {
    // Depois de pintar a folha; em navegador sem impressão, o botão Imprimir continua ali.
    const t = setTimeout(() => window.print?.(), 100);
    return () => clearTimeout(t);
  }, []);
  return (
    <section class="print-sheet" data-testid="print-sheet">
      <h1>{sheet.title}</h1>
      <p class="recovery-code" data-testid="print-code">
        {sheet.code}
      </p>
      {sheet.lines.map((l) => (
        <p key={l}>{l}</p>
      ))}
      <div class="stack no-print">
        <button type="button" class="btn btn--primary" onClick={() => window.print?.()}>
          Imprimir de novo
        </button>
        <button type="button" class="btn" onClick={onClose}>
          Fechar
        </button>
      </div>
    </section>
  );
}
