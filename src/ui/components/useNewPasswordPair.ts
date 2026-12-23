import { useState } from 'preact/hooks';
import { passwordLength, passwordShortfall, validateNewPassword } from '../../domain/password';

/**
 * Estado comum de "senha nova + repita" (Trocar minha senha e Tirar acesso de administrador): tamanho, mínimo por papel, "não conferem"
 * (só depois de sair do campo ou de igualar o tamanho) e a regra de senha (`validateNewPassword`).
 */
export function useNewPasswordPair(admin: boolean, username?: string) {
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [repeatTouched, setRepeatTouched] = useState(false);
  const length = passwordLength(pw);
  const shortfall = passwordShortfall(pw, admin);
  const mismatch = !!pw2 && (repeatTouched || pw2.length >= pw.length) && pw !== pw2;
  const problem = pw ? validateNewPassword(pw, { admin, username }) : null;
  return { pw, setPw, pw2, setPw2, setRepeatTouched, length, shortfall, mismatch, problem };
}
