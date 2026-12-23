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
}) {
  return (
    <input
      class="pin"
      ref={props.inputRef}
      enterKeyHint={props.enterKeyHint}
      aria-invalid={props.invalid ? true : undefined}
      aria-describedby={props.describedBy}
      autoFocus={props.autoFocus}
      type="password"
      inputMode="numeric"
      pattern="[0-9]*"
      maxLength={12}
      autoComplete={props.autoComplete ?? (props.isNew ? 'new-password' : 'current-password')}
      placeholder={props.placeholder}
      aria-label={props.ariaLabel}
      value={props.value}
      onInput={(e) => props.onInput(e.currentTarget.value.replace(/\D/g, ''))}
    />
  );
}
