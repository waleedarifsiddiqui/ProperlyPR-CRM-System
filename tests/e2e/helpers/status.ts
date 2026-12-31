import { expect, type Locator, type Page } from "@playwright/test";

/** A lead's Status select (exact: the box's own select is named "New status"). */
export function statusSelect(scope: Page | Locator): Locator {
  return scope.getByRole("combobox", { name: "Status", exact: true });
}

/**
 * Unit 3.7e (done rule docs/done/follow-up.md 1b): picking a status in a
 * lead's Status select (the slide-over or the record) changes nothing by
 * itself; it opens "Change status with a note" with that status chosen.
 * Picks `status` (again until the box is there: a select changed before the
 * controls hydrate is lost) and returns the box.
 */
export async function pickStatus(scope: Page | Locator, status: string): Promise<Locator> {
  const select = statusSelect(scope);
  const form = scope.getByRole("form", { name: "Change status with a note" });
  await expect(async () => {
    if (!(await form.isVisible())) await select.selectOption(status, { timeout: 2_000 });
    await expect(form).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await expect(form.getByLabel("New status")).toHaveValue(status);
  return form;
}

/**
 * Picks `status` in the Status select and saves it from the box it opens,
 * with the note and the agreed (or meeting) time when given: the way a rep
 * changes a lead's status since unit 3.7e.
 */
export async function chooseStatus(
  scope: Page | Locator,
  status: string,
  { note, agreedTime }: { note?: string; agreedTime?: string } = {},
): Promise<void> {
  const form = await pickStatus(scope, status);
  if (agreedTime) await form.getByLabel(status === "meeting_booked" ? "Meeting time (ET)" : "Agreed time (ET)").fill(agreedTime);
  if (note) await form.getByLabel("Note with the change").fill(note);
  await form.getByRole("button", { name: /^Save status/ }).click();
  await expect(form).toHaveCount(0);
}
