import { useEffect, useState } from 'preact/hooks';

/** Carrega um módulo sob demanda (chunk à parte). `null` enquanto carrega; falha de rede também deixa `null`. */
export function useLazy<T>(load: () => Promise<T>): T | null {
  const [mod, setMod] = useState<T | null>(null);
  useEffect(() => {
    let alive = true;
    load().then(
      (m) => alive && setMod(m),
      () => {},
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return mod;
}
