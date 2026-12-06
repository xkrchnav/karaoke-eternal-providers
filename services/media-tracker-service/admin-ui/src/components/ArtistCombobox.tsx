import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';

import { normalizeArtistKey } from '../lib/artistKey';
import type { ArtistSuggestion } from '../types';

export interface ArtistComboboxProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  suggestions: readonly ArtistSuggestion[];
  disabled?: boolean;
  placeholder?: string;
}

/**
 * Accessible artist autocomplete for the approval card.
 *
 * The input stays a normal text field (manual entry is always allowed); focusing
 * it opens an alphabetical list of artists already known to the tracker, and
 * typing filters that list (prefix matches first). Keyboard and touch both work:
 * arrows move, Enter selects, Escape closes, and tapping an option fills the
 * canonical spelling.
 */
export function ArtistCombobox({
  id,
  value,
  onChange,
  suggestions,
  disabled = false,
  placeholder,
}: ArtistComboboxProps) {
  const listboxId = `${id}-listbox`;
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  // On focus show the whole alphabetical list (mobile users pick from it); only
  // filter once the admin actually types. The card is pre-filled with the parsed
  // artist, and filtering immediately would hide every other suggestion.
  const [filterByValue, setFilterByValue] = useState(false);

  const filtered = useMemo(() => {
    const query = filterByValue ? normalizeArtistKey(value.trim()) : '';
    if (query === '') return [...suggestions];

    const starts: ArtistSuggestion[] = [];
    const contains: ArtistSuggestion[] = [];
    for (const suggestion of suggestions) {
      if (suggestion.key.startsWith(query)) starts.push(suggestion);
      else if (suggestion.key.includes(query)) contains.push(suggestion);
    }
    return [...starts, ...contains];
  }, [filterByValue, suggestions, value]);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: PointerEvent): void => {
      if (containerRef.current !== null && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  useEffect(() => {
    if (!open) setActiveIndex(-1);
  }, [open]);

  // A new typed value invalidates the highlighted option.
  useEffect(() => {
    setActiveIndex(-1);
  }, [value]);

  const select = (suggestion: ArtistSuggestion): void => {
    onChange(suggestion.name);
    setOpen(false);
    setActiveIndex(-1);
    setFilterByValue(false);
    inputRef.current?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) {
        setFilterByValue(false);
        setOpen(true);
        return;
      }
      if (filtered.length === 0) return;
      setActiveIndex((current) => (current + 1) % filtered.length);
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        setFilterByValue(false);
        setOpen(true);
        return;
      }
      if (filtered.length === 0) return;
      setActiveIndex((current) => (current <= 0 ? filtered.length - 1 : current - 1));
      return;
    }

    if (event.key === 'Enter') {
      if (!open) return;
      const selected = filtered[activeIndex];
      if (selected !== undefined) {
        event.preventDefault();
        select(selected);
      }
      return;
    }

    if (event.key === 'Escape') {
      setOpen(false);
      return;
    }

    if (event.key === 'Tab') setOpen(false);
  };

  const activeOption = open && activeIndex >= 0 ? filtered[activeIndex] : undefined;

  return (
    <div ref={containerRef} className="relative">
      <input
        ref={inputRef}
        id={id}
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-activedescendant={
          activeOption === undefined ? undefined : `${id}-option-${activeIndex}`
        }
        className="text-input"
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          setFilterByValue(true);
          setOpen(true);
        }}
        onFocus={() => {
          setFilterByValue(false);
          setOpen(true);
        }}
        onKeyDown={handleKeyDown}
        disabled={disabled}
        placeholder={placeholder ?? 'Type or pick an existing artist'}
        autoComplete="off"
        spellCheck={false}
        maxLength={200}
      />

      {open && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label="Artist suggestions"
          className="absolute z-50 mt-1 max-h-64 w-full overflow-y-auto rounded-lg border border-slate-200 bg-white py-1 shadow-lg dark:border-slate-700 dark:bg-slate-900"
        >
          {filtered.length === 0 ? (
            <li className="px-3 py-2 text-sm text-slate-500 dark:text-slate-400" role="presentation">
              No matching artist — this will be a new one.
            </li>
          ) : (
            filtered.map((suggestion, index) => (
              <li
                key={suggestion.key}
                id={`${id}-option-${index}`}
                role="option"
                aria-label={suggestion.name}
                aria-selected={index === activeIndex}
                className={`flex min-h-11 cursor-pointer items-center justify-between gap-2 px-3 py-2 text-sm ${
                  index === activeIndex
                    ? 'bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-100'
                    : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800'
                }`}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => select(suggestion)}
              >
                <span className="min-w-0 truncate">{suggestion.name}</span>
                {suggestion.known && (
                  <span className="shrink-0 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
                    known
                  </span>
                )}
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}
