"use client";

import { useEffect, useId, useState } from "react";
import { DOCK_SEARCH_DEBOUNCE_MS, DOCK_SEARCH_MIN, suggestionDetail, type DockChannel, type DockSuggestion } from "@/lib/dock";

/**
 * The dock's number and To fields (unit 2.14; docs/done/dock.md rule 2): a
 * text field with suggestions from the CRM's organizations, leads and
 * contacts as the person types (GET /api/dock/search, which only returns
 * leads they may see), debounced, at most eight. Arrow keys move through the
 * suggestions, Enter picks one, Escape closes the list; a click or tap picks
 * too. A lead that may not be called (or emailed) is listed with the reason
 * and can't be picked. Picking fills the number or address and ties it to
 * the lead (`onPick`); typing again unties it (the parent decides).
 *
 * An ARIA 1.2 combobox: the field keeps the focus, the list is
 * `aria-activedescendant`'s.
 */

interface Results {
  q: string;
  suggestions: DockSuggestion[];
}

export function DockSearchField({
  channel,
  value,
  onChange,
  onPick,
  picked,
  label,
  placeholder,
  inputRef,
  disabled = false,
  readOnly = false,
  name,
}: {
  channel: DockChannel;
  value: string;
  onChange: (value: string) => void;
  onPick: (suggestion: DockSuggestion) => void;
  /** The lead the field is tied to, if any: no suggestions while the value is the one it filled. */
  picked: boolean;
  label: string;
  placeholder: string;
  inputRef?: React.Ref<HTMLInputElement>;
  disabled?: boolean;
  readOnly?: boolean;
  name: string;
}) {
  const listId = useId();
  const [results, setResults] = useState<Results | null>(null);
  const [focused, setFocused] = useState(false);
  const [active, setActive] = useState(-1);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const term = value.trim();
  const wanted = !picked && term.length >= DOCK_SEARCH_MIN;

  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/dock/search?channel=${channel}&q=${encodeURIComponent(term)}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!response.ok) return;
        const body = (await response.json()) as { suggestions: DockSuggestion[] };
        setResults({ q: term, suggestions: body.suggestions });
        setActive(-1);
      } catch {
        // Aborted by the next keystroke, or offline: keep the last suggestions.
      }
    }, DOCK_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [wanted, term, channel]);

  // Only the answer for what is in the field now (an older one would offer leads that no longer match).
  const current = wanted && results && results.q === term ? results : null;
  const suggestions = current?.suggestions ?? [];
  const open = focused && !disabled && !readOnly && current !== null && dismissed !== term;
  const activeId = open && active >= 0 && active < suggestions.length ? `${listId}-${active}` : undefined;

  const choose = (s: DockSuggestion | undefined) => {
    if (!s || s.blocked) return false;
    onPick(s);
    setActive(-1);
    return true;
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && (active < 0 || !open)) {
      // The form submits (Call or Send): the list closes so it doesn't sit over the answer.
      setDismissed(term);
      return;
    }
    if (!open || !suggestions.length) {
      if (event.key === "Escape" && open) {
        event.preventDefault();
        event.stopPropagation();
        setDismissed(term);
      }
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((i) => (i + 1) % suggestions.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((i) => (i <= 0 ? suggestions.length - 1 : i - 1));
    } else if (event.key === "Enter" && active >= 0) {
      // Enter on a suggestion picks it (a blocked one does nothing); with none highlighted, the form submits.
      event.preventDefault();
      choose(suggestions[active]);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setDismissed(term);
      setActive(-1);
    }
  };

  return (
    <div className="relative min-w-0 flex-1">
      <input
        ref={inputRef}
        name={name}
        value={value}
        onChange={(event) => {
          setDismissed(null);
          onChange(event.target.value);
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={onKeyDown}
        role="combobox"
        aria-label={label}
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={activeId}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        readOnly={readOnly}
        // Not type="email": the browser's own check would stop the form before the dock can say what's wrong.
        type={channel === "call" ? "tel" : "text"}
        inputMode={channel === "call" ? "tel" : "email"}
        placeholder={placeholder}
        data-dock-field={channel}
        className="min-h-11 w-full min-w-0 bg-transparent py-2 text-base outline-none placeholder:text-copy disabled:opacity-60"
      />
      {open ? (
        <div className="absolute inset-x-0 top-full z-10 mt-1 overflow-hidden rounded-panel border border-ruling bg-sheet shadow-[0_12px_32px_rgb(18_21_49/0.22)]">
          {suggestions.length ? (
            <ul id={listId} role="listbox" aria-label={`Leads matching ${term}`} className="max-h-[min(22rem,45dvh)] overflow-y-auto py-1">
              {suggestions.map((s, i) => (
                <li
                  key={`${s.leadId}:${s.contactId ?? ""}`}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  aria-disabled={s.blocked ? true : undefined}
                  data-dock-suggestion={s.leadId}
                  data-dock-blocked={s.blocked ?? undefined}
                  // Keeps the focus in the field, so the list doesn't close before the click lands.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(s)}
                  onMouseEnter={() => setActive(i)}
                  className={`flex min-w-0 items-start gap-2 px-3 py-2 text-sm ${
                    s.blocked ? "cursor-not-allowed opacity-70" : "cursor-pointer"
                  } ${i === active ? "bg-wash" : ""}`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-semibold text-carbon">{s.organizationName}</span>
                    <span className="block truncate text-copy">{suggestionDetail(s, channel) || "\u00a0"}</span>
                  </span>
                  {s.blocked ? (
                    <span className="shrink-0 rounded-chip bg-stop-wash px-2 py-0.5 text-xs font-semibold text-stop">{s.blocked}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p id={listId} role="status" className="px-3 py-2 text-sm text-copy">
              No lead you can see matches “{term}”.
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}
