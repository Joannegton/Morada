export function PinField(props: {
  value: string;
  onInput: (v: string) => void;
  placeholder: string;
  isNew?: boolean;
  autoFocus?: boolean;
  ariaLabel?: string;
  /** Sobrescreve o autocomplete (ex.: 'off' para PIN que não deve ser sugerido nem salvo). */
  autoComplete?: string;
}) {
  return (
    <input
      class="pin"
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
