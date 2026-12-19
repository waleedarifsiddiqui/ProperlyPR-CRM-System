"use client";

import { useId, useState, useSyncExternalStore } from "react";
import { applyThemeChoice, readThemeChoice, type ThemeChoice } from "@/components/workspace/theme";

const OPTIONS: { value: ThemeChoice; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

const noop = () => () => {};

/** Light, dark or follow the system. Saved in this browser. */
export function ThemeToggle() {
  const stored = useSyncExternalStore(noop, readThemeChoice, () => "system" as ThemeChoice);
  const [picked, setPicked] = useState<ThemeChoice | null>(null);
  const current = picked ?? stored;
  // The account area renders twice (sidebar and phone drawer): keep the radio groups apart.
  const name = useId();

  return (
    <fieldset className="mt-4">
      <legend className="text-sm text-copy">Appearance</legend>
      <div className="mt-1.5 grid grid-cols-3 gap-1 rounded-chip bg-wash p-1">
        {OPTIONS.map((option) => (
          <label
            key={option.value}
            className="relative flex min-h-10 cursor-pointer items-center justify-center rounded-chip text-sm font-semibold has-checked:bg-sheet has-checked:shadow-[0_1px_2px_rgb(18_21_49/0.15)] has-focus-visible:outline-2 has-focus-visible:outline-focus"
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={current === option.value}
              onChange={() => {
                applyThemeChoice(option.value);
                setPicked(option.value);
              }}
              className="sr-only"
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
