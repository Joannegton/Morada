import { useEffect, useRef } from 'preact/hooks';

export interface SignaturePadApi {
  clear(): void;
  toPng(): Promise<Uint8Array<ArrayBuffer>>;
}

interface Props {
  apiRef: { current: SignaturePadApi | null };
  onInkChange: (hasEnoughInk: boolean) => void;
  /** Qualquer mudança no desenho (fim de traço ou limpar): quem guarda o PNG de um envio precisa saber. */
  onChange?: () => void;
}

const WIDTH = 600;
const HEIGHT = 220;
/** Comprimento mínimo do traço (em px do canvas): abaixo disso é toque acidental, não assinatura. */
const MIN_INK_LENGTH = 150;

export function SignaturePad({ apiRef, onInkChange, onChange }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const onInkRef = useRef(onInkChange);
  onInkRef.current = onInkChange;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    let ink = 0;
    let last = { x: 0, y: 0 };
    let drawing = false;

    const reset = () => {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, WIDTH, HEIGHT);
      ctx.strokeStyle = '#c9d1d9';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(30, HEIGHT - 45);
      ctx.lineTo(WIDTH - 30, HEIGHT - 45);
      ctx.stroke();
      ctx.strokeStyle = '#0b1f33';
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ink = 0;
      onInkRef.current(false);
      onChangeRef.current?.();
    };

    const pos = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      return {
        x: ((e.clientX - rect.left) / rect.width) * WIDTH,
        y: ((e.clientY - rect.top) / rect.height) * HEIGHT,
      };
    };

    const down = (e: PointerEvent) => {
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      drawing = true;
      last = pos(e);
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
    };
    const move = (e: PointerEvent) => {
      if (!drawing) return;
      e.preventDefault();
      const p = pos(e);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      const before = ink;
      ink += Math.hypot(p.x - last.x, p.y - last.y);
      last = p;
      if (before < MIN_INK_LENGTH && ink >= MIN_INK_LENGTH) onInkRef.current(true);
    };
    const up = () => {
      if (drawing) onChangeRef.current?.();
      drawing = false;
    };

    reset();
    canvas.addEventListener('pointerdown', down);
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);

    apiRef.current = {
      clear: reset,
      toPng: () =>
        new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
          canvas.toBlob((blob) => {
            if (!blob) return reject(new Error('Falha ao gerar a imagem da assinatura.'));
            blob.arrayBuffer().then((buf) => resolve(new Uint8Array(buf)), reject);
          }, 'image/png');
        }),
    };

    return () => {
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', up);
      canvas.removeEventListener('pointercancel', up);
      apiRef.current = null;
    };
  }, [apiRef]);

  return (
    <div class="signature">
      <canvas ref={canvasRef} class="signature__canvas" aria-label="Área de assinatura" />
      <button type="button" class="btn btn--ghost btn--small" onClick={() => apiRef.current?.clear()}>
        Limpar assinatura
      </button>
    </div>
  );
}
