/**
 * Campo de senha genérico (texto livre, oculto). O nome é do tempo do PIN numérico. `maxLength` 128 é em unidades UTF-16 e
 * cobre os 64 code points da regra (`domain/password.ts`); o limite de verdade é conferido na validação.
 */
export function PinField(props: {
  value: string;
  onInput: (v: string) => void;
  placeholder: string;
  isNew?: boolean;
  autoFocus?: boolean;
  ariaLabel?: string;
  /** Sobrescreve o autocomplete (ex.: 'off' para PIN que não deve ser sugerido nem salvo). */
  autoComplete?: string;
  enterKeyHint?: 'next' | 'go' | 'done';
  invalid?: boolean;
  describedBy?: string;
  inputRef?: { current: HTMLInputElement | null };
  readOnly?: boolean;
}) {
  return (
    <input
      class="pin"
      ref={props.inputRef}
      enterKeyHint={props.enterKeyHint}
      aria-invalid={props.invalid ? true : undefined}
      aria-describedby={props.describedBy}
      autoFocus={props.autoFocus}
      readOnly={props.readOnly}
      type="password"
      inputMode="text"
      maxLength={128}
      autoCapitalize="none"
      autoCorrect="off"
      spellcheck={false}
      autoComplete={props.autoComplete ?? (props.isNew ? 'new-password' : 'current-password')}
      placeholder={props.placeholder}
      aria-label={props.ariaLabel}
      value={props.value}
      onInput={(e) => props.onInput(e.currentTarget.value)}
    />
  );
}
