export function PinField(props: {
  value: string;
  onInput: (v: string) => void;
  placeholder: string;
  isNew?: boolean;
  autoFocus?: boolean;
  ariaLabel?: string;
}) {
  return (
    <input
      class="pin"
      autoFocus={props.autoFocus}
      type="password"
      inputMode="numeric"
      pattern="[0-9]*"
      maxLength={12}
      autoComplete={props.isNew ? 'new-password' : 'current-password'}
      placeholder={props.placeholder}
      aria-label={props.ariaLabel}
      value={props.value}
      onInput={(e) => props.onInput(e.currentTarget.value.replace(/\D/g, ''))}
    />
  );
}
