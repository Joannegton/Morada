import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { IScannerControls } from '@zxing/browser';
import type { DecodeHintType as HintType } from '@zxing/library';

interface Props {
  onScan: (text: string) => void;
  /** Quando true, a câmera continua ligada mas ignora leituras (ex.: formulário aberto). */
  paused?: boolean;
  /** Pisca a borda do quadro (~600 ms) na cor do resultado; `n` novo reinicia a animação. */
  flash?: { kind: 'ok' | 'warn'; n: number } | null;
  /** Faixa sobreposta na parte de baixo da câmera. */
  overlay?: ComponentChildren;
}

/** Ignora a mesma leitura repetida enquanto a etiqueta continua na frente da câmera. */
const SAME_CODE_COOLDOWN_MS = 3000;

function cameraErrorMessage(error: unknown): string {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError') return 'Permissão da câmera negada. Libere a câmera nas configurações do navegador.';
  if (name === 'NotFoundError') return 'Nenhuma câmera encontrada neste aparelho.';
  if (name === 'NotReadableError') return 'A câmera está sendo usada por outro aplicativo.';
  if (!window.isSecureContext) return 'A câmera só funciona com HTTPS.';
  return 'Não foi possível abrir a câmera.';
}

export function Scanner({ onScan, paused = false, flash = null, overlay }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const onScanRef = useRef(onScan);
  const pausedRef = useRef(paused);
  onScanRef.current = onScan;
  pausedRef.current = paused;
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let cancelled = false;
    let controls: IScannerControls | undefined;
    let last = { text: '', at: 0 };

    // A biblioteca de leitura (~400 KB) só é baixada quando a câmera abre.
    Promise.all([import('@zxing/browser'), import('@zxing/library')])
      .then(([{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }]) => {
        const formats = [
          BarcodeFormat.QR_CODE,
          BarcodeFormat.CODE_128,
          BarcodeFormat.CODE_39,
          BarcodeFormat.DATA_MATRIX,
          BarcodeFormat.EAN_13,
          BarcodeFormat.ITF,
        ];
        const hints = new Map<HintType, unknown>([[DecodeHintType.POSSIBLE_FORMATS, formats]]);
        const reader = new BrowserMultiFormatReader(hints, { delayBetweenScanAttempts: 120 });
        return reader.decodeFromConstraints(
          { audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } },
          video,
          (result) => {
            if (!result || pausedRef.current) return;
            const text = result.getText();
            const now = Date.now();
            if (text === last.text && now - last.at < SAME_CODE_COOLDOWN_MS) return;
            last = { text, at: now };
            onScanRef.current(text);
          },
        );
      })
      .then((c) => {
        if (cancelled) c.stop();
        else controls = c;
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(cameraErrorMessage(e));
      });

    return () => {
      cancelled = true;
      controls?.stop();
    };
  }, []);

  return (
    <div class={`scanner ${paused ? 'scanner--paused' : ''}`}>
      {error ? (
        <p class="scanner__error" role="alert">
          {error}
        </p>
      ) : (
        <>
          <video ref={videoRef} class="scanner__video" muted playsInline />
          <div
            key={flash?.n ?? 0}
            class={`scanner__frame${flash ? ` scanner__frame--${flash.kind}` : ''}`}
            aria-hidden="true"
          />
          {overlay}
        </>
      )}
    </div>
  );
}

let audioCtx: AudioContext | undefined;

/** Bipe + vibração para a porteira não precisar olhar a tela a cada leitura. */
export function feedback(kind: 'ok' | 'warn'): void {
  try {
    navigator.vibrate?.(kind === 'ok' ? 60 : [120, 80, 120]);
    audioCtx ??= new AudioContext();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.frequency.value = kind === 'ok' ? 1046 : 330;
    gain.gain.value = 0.08;
    osc.connect(gain).connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + (kind === 'ok' ? 0.09 : 0.3));
  } catch {
    // Sem som/vibração não é motivo para falhar a leitura.
  }
}
