'use client';

import React, { useEffect, useId, useRef, useState } from 'react';

type Props = {
  id?: string;
  options: readonly string[];
  value: string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
};

/**
 * A dropdown that lets the user tick any number of options. The button shows
 * what is selected; the list closes on Escape or a click outside.
 */
export function MultiSelect({ id, options, value, onChange, placeholder = 'Select…' }: Props) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        rootRef.current?.querySelector('button')?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const toggle = (option: string) =>
    onChange(value.includes(option) ? value.filter((v) => v !== option) : [...value, option]);

  // Keep the stored order the same as the option list.
  const selected = options.filter((o) => value.includes(o));

  return (
    <div ref={rootRef} className="relative">
      <button
        id={id}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-9 w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-sm"
        style={{ background: 'var(--glass-bg)', borderColor: 'var(--glass-border)', color: 'var(--ink)' }}
      >
        <span className="truncate" style={selected.length ? undefined : { color: 'var(--ink-muted)' }}>
          {selected.length ? selected.join(', ') : placeholder}
        </span>
        <svg
          aria-hidden
          width="12"
          height="12"
          viewBox="0 0 12 12"
          className="shrink-0 transition-transform"
          style={{ transform: open ? 'rotate(180deg)' : undefined }}
        >
          <path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>

      {open && (
        <ul
          id={listId}
          role="listbox"
          aria-multiselectable="true"
          className="absolute z-20 mt-1 max-h-64 w-full overflow-y-auto rounded-xl border p-1 shadow-lg bg-white dark:bg-[#16221e]"
          style={{ borderColor: 'var(--glass-border)' }}
        >
          {options.map((option) => {
            const checked = value.includes(option);
            return (
              <li key={option} role="option" aria-selected={checked}>
                <label
                  className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-sm hover:bg-black/5 dark:hover:bg-white/5"
                  style={{ color: 'var(--ink)' }}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggle(option)}
                    className="h-4 w-4 shrink-0"
                    style={{ accentColor: 'var(--sage)' }}
                  />
                  {option}
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
