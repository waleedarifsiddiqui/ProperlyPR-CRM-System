"use client";

import { startTransition, useId, useState } from "react";
import { rescheduleTaskAction } from "@/app/actions/tasks";
import type { LeadZone } from "@/lib/lead-zone";
import { parseRescheduleInput, rescheduleStartValues, type RescheduleField, type RescheduleInput } from "@/lib/reschedule";
import { easternDate, formatEasternMoment } from "@/lib/time";
import { AgreedPreview } from "@/components/time/agreed-preview";
import { useToast } from "@/components/workspace/toasts";

/**
 * Reschedule on an open task or follow-up step (unit 3.21; done rule
 * `docs/done/reschedule-step.md` 1): on the record's and slide-over's Tasks
 * and Follow-up panels, Today's task rows and the bell's rows. "Reschedule"
 * opens a day and a time, both US Eastern whatever the device's zone (done
 * rule eastern-times.md 2; the boxes say ET), with what that is for the lead
 * and for the viewer under them; one tap on "Save new time" moves it
 * (`rescheduleTaskAction`, which checks everything again). A follow-up step's
 * later steps follow it (rule 2); the toast says so.
 *
 * Only the due time can change here (rule 3): nothing deletes, skips or
 * reorders steps. Shown only to people who may change the task (its owner or
 * an admin, on a lead they can see); the server refuses anyone else.
 */

/** The outlined button of unit 2.13 (the same classes as lead-tasks.tsx's `TASK_SECONDARY_BUTTON`). */
const SECONDARY_BUTTON =
  "inline-flex min-h-10 items-center justify-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy disabled:opacity-50";
const PRIMARY_BUTTON = "min-h-11 rounded-chip bg-carbon px-4 text-sm font-semibold text-sheet disabled:opacity-60";
const CANCEL_BUTTON =
  "min-h-11 rounded-chip border border-ruling bg-sheet px-4 text-sm font-semibold hover:border-copy disabled:opacity-60";

export function RescheduleTask({
  task,
  zone = null,
  disabled = false,
  onChanged,
  buttonClassName = "",
}: {
  task: { id: string; title: string; dueAt: string };
  /** The lead's own zone, for "Lead's time" under the boxes (null when unknown, as on the bell). */
  zone?: LeadZone | null;
  /** Until the page has hydrated (Today), like the row's other controls. */
  disabled?: boolean;
  onChanged?: () => void;
  /** Extra classes for the closed "Reschedule" button (a margin to line up with the row's other buttons). */
  buttonClassName?: string;
}) {
  const id = useId();
  const toast = useToast();
  const [values, setValues] = useState<RescheduleInput | null>(null);
  const [error, setError] = useState<{ field: RescheduleField | null; message: string } | null>(null);
  const [busy, setBusy] = useState(false);

  if (!values) {
    return (
      <button
        type="button"
        disabled={disabled}
        data-reschedule={task.id}
        aria-label={`Reschedule ${task.title}`}
        // Opened by a tap, so reading the clock for the starting values is safe here.
        onClick={() => {
          setError(null);
          setValues(rescheduleStartValues(task.dueAt, new Date()));
        }}
        className={`${SECONDARY_BUTTON} ${buttonClassName}`}
      >
        Reschedule
      </button>
    );
  }

  const control = (field: RescheduleField) =>
    `mt-1 block w-full min-w-0 rounded-chip border bg-sheet px-3 text-base min-h-11 ${error?.field === field ? "border-stop" : "border-ruling"}`;
  const close = () => {
    setValues(null);
    setError(null);
  };

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!values) return;
    const checked = parseRescheduleInput(values, new Date());
    if (!checked.ok) {
      setError({ field: checked.field, message: checked.error });
      return;
    }
    setError(null);
    setBusy(true);
    startTransition(async () => {
      const result = await rescheduleTaskAction(task.id, values);
      setBusy(false);
      if (!result.ok) {
        setError({ field: null, message: result.error });
        return;
      }
      const { task: saved, changed, followUpLine } = result.data;
      toast({
        message: changed
          ? `Moved ${saved.title} to ${formatEasternMoment(saved.dueAt)}.${followUpLine ? ` ${followUpLine}` : ""}`
          : `${saved.title} is already due then; nothing changed.`,
      });
      close();
      if (changed) onChanged?.();
    });
  }

  return (
    <form
      onSubmit={submit}
      noValidate
      aria-label={`Reschedule ${task.title}`}
      data-reschedule-form={task.id}
      className="mt-2 w-full basis-full space-y-3 rounded-panel bg-pad p-3"
    >
      {error ? (
        <p role="alert" className="rounded-chip border border-stop bg-sheet px-3 py-2 text-[0.9375rem] font-semibold text-stop">
          {error.message}
        </p>
      ) : null}
      <fieldset className="min-w-0">
        <legend className="text-sm font-semibold">New due time (Eastern, ET)</legend>
        <div className="mt-1 grid grid-cols-1 gap-3 min-[22rem]:grid-cols-2">
          <div className="min-w-0">
            <label htmlFor={`${id}-date`} className="text-sm">
              Day (ET)
            </label>
            <input
              id={`${id}-date`}
              type="date"
              required
              min={easternDate(new Date())}
              value={values.date}
              aria-invalid={error?.field === "date" ? true : undefined}
              aria-describedby={`${id}-hint ${id}-preview`}
              onChange={(e) => setValues({ ...values, date: e.target.value })}
              className={control("date")}
              data-reschedule-date
            />
          </div>
          <div className="min-w-0">
            <label htmlFor={`${id}-time`} className="text-sm">
              Time (ET)
            </label>
            <input
              id={`${id}-time`}
              type="time"
              required
              step={60}
              value={values.time}
              aria-invalid={error?.field === "time" ? true : undefined}
              aria-describedby={`${id}-hint ${id}-preview`}
              onChange={(e) => setValues({ ...values, time: e.target.value })}
              className={control("time")}
              data-reschedule-time
            />
          </div>
        </div>
        <p id={`${id}-hint`} className="mt-1 text-xs text-copy">
          Enter it in US Eastern time (ET), wherever you are. Now due {formatEasternMoment(task.dueAt)}.
        </p>
        <AgreedPreview id={`${id}-preview`} value={`${values.date}T${values.time.slice(0, 5)}`} zone={zone} />
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className={PRIMARY_BUTTON} data-reschedule-save>
          {busy ? "Saving" : "Save new time"}
        </button>
        <button type="button" disabled={busy} onClick={close} className={CANCEL_BUTTON}>
          Cancel
        </button>
      </div>
    </form>
  );
}
