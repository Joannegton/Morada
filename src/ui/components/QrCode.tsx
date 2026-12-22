import { useEffect, useRef, useState } from 'preact/hooks';

const SCALE = 6;
const QUIET = 4;

/**
 * QR desenhado num canvas (nada de innerHTML). O gerador (`domain/qr`) é carregado sob demanda: fica num chunk
 * separado e só é baixado quando um QR aparece na tela.
 */
export function QrCode({ text, label }: { text: string; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    import('../../domain/qr')
      .then(({ encodeQr }) => {
        const canvas = ref.current;
        if (cancelled || !canvas) return;
        const m = encodeQr(text);
        const side = (m.size + QUIET * 2) * SCALE;
        canvas.width = side;
        canvas.height = side;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('sem canvas');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, side, side);
        ctx.fillStyle = '#000';
        for (let y = 0; y < m.size; y++) {
          for (let x = 0; x < m.size; x++) {
            if (m.modules[y]![x]) ctx.fillRect((x + QUIET) * SCALE, (y + QUIET) * SCALE, SCALE, SCALE);
          }
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [text]);

  if (failed) return <p class="error">Não foi possível desenhar o QR. Use o texto abaixo.</p>;
  return <canvas ref={ref} class="qr" role="img" aria-label={label} />;
}
