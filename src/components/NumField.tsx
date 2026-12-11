// NumField — controlled number input that allows the user to clear the field
// while focused, and restores the fallback default on blur.
//
// The bug this fixes: the old pattern
//   <input value={n || ''} onChange={(e) => set(clampNum(e.target.value, fallback, min, max))} />
//   meant every keystroke went through clampNum, which maps '' → fallback.
//   So the moment the user deleted the last digit, the fallback snapped back
//   in and the field could never be cleared.
//
// NumField keeps a raw string while the field is focused (so the user can
// type/delete freely), clamps the parsed value to [min, max] on blur, and
// falls back to `fallback` only when the field is empty/invalid AND the user
// has finished editing (blur). The parent state is a number; NumField shows
// '' when the number is 0 (falsy) and the user isn't mid-edit.

import { useEffect, useRef, useState } from 'react';

interface NumFieldProps {
  /** The numeric value from the parent (0 means "show empty"). */
  value: number;
  /** Called with the clamped number when the user commits (blur) or types a valid number. */
  onCommit: (n: number) => void;
  /** Default shown/restored when the field is cleared. */
  fallback: number;
  min: number;
  max?: number;
  placeholder?: string;
  label: string;
  step?: number;
  className?: string;
  /** inputMode hint for mobile keyboards. */
  inputMode?: 'numeric' | 'decimal';
}

export function NumField({
  value,
  onCommit,
  fallback,
  min,
  max,
  placeholder,
  label,
  step,
  className,
  inputMode = 'decimal',
}: NumFieldProps) {
  const [raw, setRaw] = useState<string>(value === 0 ? '' : String(value));
  const focused = useRef(false);

  // Sync raw from value when NOT focused (external state changes).
  useEffect(() => {
    if (!focused.current) {
      setRaw(value === 0 ? '' : String(value));
    }
  }, [value]);

  const commit = (s: string) => {
    const t = s.trim();
    if (t === '') {
      onCommit(fallback);
      setRaw(''); // keep it visually empty; parent gets the fallback
      return;
    }
    const v = Number(t);
    if (!Number.isFinite(v)) {
      onCommit(fallback);
      setRaw(String(fallback));
      return;
    }
    const clamped = Math.min(max ?? Infinity, Math.max(min, v));
    onCommit(clamped);
    setRaw(String(clamped));
  };

  return (
    <input
      type="number"
      inputMode={inputMode}
      min={min}
      max={max}
      step={step}
      placeholder={placeholder}
      value={raw}
      aria-label={label}
      className={className}
      onFocus={() => {
        focused.current = true;
      }}
      onChange={(e) => {
        setRaw(e.target.value);
        const t = e.target.value.trim();
        if (t === '') return;
        const v = Number(t);
        if (Number.isFinite(v)) {
          onCommit(Math.min(max ?? Infinity, Math.max(min, v)));
        }
      }}
      onBlur={() => {
        focused.current = false;
        commit(raw);
      }}
      max={max}
    />
  );
}
