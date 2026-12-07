import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';

import { matchArtistSuggestions } from '../lib/artistMatch';
import type { ArtistSuggestion } from '../types';
import { InputClearButton } from './InputClearButton';

export interface ArtistComboboxProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  suggestions: readonly ArtistSuggestion[];
  /** `ARTIST_SUGGEST_MIN_CHARS`: shortest shared substring that suggests a name. */
  minChars?: number;
  disabled?: boolean;
  placeholder?: string;
}

/**
 * Accessible artist autocomplete for the approval card.
 *
 * The input stays a normal text field (manual entry is always allowed); focusing
 * it opens the list of artists the tracker already knows. An empty field lists
 * every artist alphabetically; a pre-filled or typed value ranks the matching
 * artists, putting a name that appears in the value in full first and then the
 * longest shared substring, so both "Nohavica karaoke" and a parsed artist that
 * still carries the title ("Jaroslav Nosek-Světové Vánoce") put the canonical
 * spelling first. Matching is case- and culture-insensitive, and queries shorter
 * than `minChars` only match names starting with them. Clearing the field brings
 * the full list back.
 *
 * Keyboard and touch both work: arrows move, Enter selects, Escape closes, and
 * tapping an option fills the canonical spelling. A small "×" button clears the
 * field without deleting the card's other value.
 */
export function ArtistCombobox({
  id,
  value,
  onChange,
  suggestions,
  minChars = 3,
  disabled = false,
  placeholder,
}: ArtistComboboxProps) {
  const listboxId = `${id}-listbox`;
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  // The field is ranked by whatever it holds, typed or pre-filled by the card.
  // An empty value returns the whole alphabetical list, so browsing still works
  // after the admin clears it.
  const filtered = useMemo(
    () => matchArtistSuggestions(suggestions, value, minChars),
    [minChars, suggestions, value],
  );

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
    inputRef.current?.focus();
  };

  const clear = (): void => {
    onChange('');
    // Clearing is the "clean input" state: the empty value lists every artist.
    setActiveIndex(-1);
    setOpen(true);
    inputRef.current?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) {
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
      <div className="relative">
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
          className="text-input pr-10"
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={handleKeyDown}
          disabled={disabled}
          placeholder={placeholder ?? 'Type or pick a known artist'}
          autoComplete="off"
          spellCheck={false}
          maxLength={200}
        />
        {value !== '' && (
          <InputClearButton label="Clear artist" onClear={clear} disabled={disabled} />
        )}
      </div>

      {open && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label="Known artist suggestions"
          className="absolute z-50 mt-1 max-h-64 w-full overflow-y-auto rounded-lg border border-slate-200 bg-white py-1 shadow-lg dark:border-slate-700 dark:bg-slate-900"
        >
          {filtered.length === 0 ? (
            <li className="px-3 py-2 text-sm text-slate-500 dark:text-slate-400" role="presentation">
              No known artist matches — this will be a new one.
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
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}
