import { useEffect, useRef, type ReactNode } from "react";

/**
 * Controlled wrappers for Polaris web-component fields.
 *
 * React 18 doesn't route a custom element's native `input`/`change` events to
 * `onChange`, and it writes props as string attributes (so `checked={false}`
 * becomes the truthy `checked="false"`). These wrappers listen natively and
 * push values in as DOM properties instead.
 */
function useField(value: unknown, prop: "value" | "checked", read: (el: Record<string, unknown>) => void) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ref = useRef<any>(null);
  const latest = useRef(read);
  useEffect(() => {
    latest.current = read;
  });

  useEffect(() => {
    const el = ref.current as Record<string, unknown> | null;
    if (el && el[prop] !== value) el[prop] = value;
  }, [value, prop]);

  useEffect(() => {
    const el = ref.current as HTMLElement | null;
    if (!el) return;
    const listener = () => latest.current(el as unknown as Record<string, unknown>);
    el.addEventListener("input", listener);
    el.addEventListener("change", listener);
    return () => {
      el.removeEventListener("input", listener);
      el.removeEventListener("change", listener);
    };
  }, []);

  return ref;
}

interface Base {
  label: string;
  details?: string;
  error?: string;
  disabled?: boolean;
}

export function TextField(props: Base & { value: string; onChange: (v: string) => void; placeholder?: string; type?: "password" }) {
  const ref = useField(props.value, "value", (el) => props.onChange(String(el.value ?? "")));
  const common = {
    ref,
    label: props.label,
    details: props.details,
    error: props.error,
    placeholder: props.placeholder,
    disabled: props.disabled || undefined,
  };
  return props.type === "password" ? <s-password-field {...common} /> : <s-text-field {...common} />;
}

export function TextArea(props: Base & { value: string; onChange: (v: string) => void; rows?: number }) {
  const ref = useField(props.value, "value", (el) => props.onChange(String(el.value ?? "")));
  return <s-text-area ref={ref} label={props.label} details={props.details} rows={props.rows ?? 4} />;
}

export function Select(
  props: Base & { value: string; onChange: (v: string) => void; options: { value: string; label: string }[] },
) {
  const ref = useField(props.value, "value", (el) => props.onChange(String(el.value)));
  return (
    <s-select ref={ref} label={props.label} details={props.details}>
      {props.options.map((o) => (
        <s-option key={o.value} value={o.value}>
          {o.label}
        </s-option>
      ))}
    </s-select>
  );
}

export function Checkbox(props: Base & { checked: boolean; onChange: (v: boolean) => void }) {
  const ref = useField(props.checked, "checked", (el) => props.onChange(Boolean(el.checked)));
  return <s-checkbox ref={ref} label={props.label} details={props.details} disabled={props.disabled || undefined} />;
}

export function Grid({ children, min = 220 }: { children: ReactNode; min?: number }) {
  return <div style={{ display: "grid", gap: 12, gridTemplateColumns: `repeat(auto-fit, minmax(${min}px, 1fr))` }}>{children}</div>;
}
