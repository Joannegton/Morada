import { useEffect, useRef, useState } from 'preact/hooks';

type Ref = { current: HTMLInputElement | null };

/** Dica logo abaixo da senha: um celular compartilhado não deve guardar a senha. O `autocomplete="off"` é só um pedido (o navegador pode ignorar); a dica é a defesa de fato. */
export const SAVE_PASSWORD_HINT = 'Se o celular oferecer salvar a senha, toque em Nunca.';

/**
 * Campo de usuário da entrada. Sem `name`/`id` de login padrão e com `autocomplete="off"`: pede-se ao navegador que não ofereça
 * nem guarde o usuário (pedido, não garantia: a dica "toque em Nunca" cobre o resto) (ele é dado da equipe). Nunca pré-preenchido com o último usuário.
 */
export function UsernameField(props: {
  value: string;
  onInput: (v: string) => void;
  label: string;
  placeholder?: string;
  inputRef?: Ref;
  invalid?: boolean;
  describedBy?: string;
  onEnter?: () => void;
  onBlur?: () => void;
  disabled?: boolean;
}) {
  return (
    <label class="field">
      {props.label}
      <input
        ref={props.inputRef}
        type="text"
        disabled={props.disabled}
        inputMode="text"
        enterKeyHint="next"
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellcheck={false}
        maxLength={64}
        placeholder={props.placeholder ?? props.label}
        aria-invalid={props.invalid ? true : undefined}
        aria-describedby={props.describedBy}
        value={props.value}
        onInput={(e) => props.onInput(e.currentTarget.value)}
        onBlur={props.onBlur}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && props.onEnter) {
            e.preventDefault();
            props.onEnter();
          }
        }}
      />
    </label>
  );
}

/**
 * Senha da entrada: texto livre (não assume dígitos), com "Mostrar". Sem `current-password` (a senha da portaria não deve
 * ser guardada pelo navegador de um celular compartilhado). Volta a ficar oculta quando o campo esvazia (depois de erro ou
 * bloqueio). O rótulo visível é um texto ao lado do campo (o botão não pode ficar dentro de um `label`).
 */
export function PasswordField(props: {
  value: string;
  onInput: (v: string) => void;
  label: string;
  placeholder?: string;
  inputRef?: Ref;
  invalid?: boolean;
  describedBy?: string;
  enterKeyHint?: 'next' | 'go' | 'done';
  autoFocus?: boolean;
  /** Criação de senha: `new-password` (o navegador pode sugerir uma). Fora disso, `off`. */
  isNew?: boolean;
  /** Enter no campo: avança (o `enterKeyHint="next"` sozinho não faz nada). */
  onEnter?: () => void;
  onBlur?: () => void;
  disabled?: boolean;
}) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (props.value === '') setShown(false);
  }, [props.value]);
  const own = useRef<HTMLInputElement | null>(null);
  // Um único <input>, sempre o mesmo elemento (sem remontar, o foco fica): o tipo muda direto no DOM, sem cast no JSX.
  useEffect(() => {
    const type: 'text' | 'password' = shown ? 'text' : 'password';
    if (own.current) own.current.type = type;
  }, [shown]);
  return (
    <div class="field">
      <span>{props.label}</span>
      <div class="row">
        <input
          type="password"
          class="field--grow"
          disabled={props.disabled}
          inputMode="text"
          autoFocus={props.autoFocus}
          enterKeyHint={props.enterKeyHint ?? 'go'}
          autoComplete={props.isNew ? 'new-password' : 'off'}
          autoCapitalize="none"
          autoCorrect="off"
          spellcheck={false}
          maxLength={128}
          placeholder={props.placeholder ?? props.label}
          aria-label={props.label}
          aria-invalid={props.invalid ? true : undefined}
          aria-describedby={props.describedBy}
          value={props.value}
          onInput={(e) => props.onInput(e.currentTarget.value)}
          onBlur={props.onBlur}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && props.onEnter) {
              e.preventDefault();
              props.onEnter();
            }
          }}
          ref={(el: HTMLInputElement | null) => {
            own.current = el;
            if (props.inputRef) props.inputRef.current = el;
          }}
        />
        <button type="button" class="btn btn--ghost btn--toggle" aria-label="Mostrar senha" aria-pressed={shown} onClick={() => {
            setShown(!shown);
            own.current?.focus(); // o campo continua o mesmo (sem remontar) e mantém o foco
          }}>
          {shown ? 'Ocultar' : 'Mostrar'}
        </button>
      </div>
    </div>
  );
}
