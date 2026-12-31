/**
 * Unit 3.7a-2 (done rule follow-up.md 5): the mark on a follow-up step's row
 * (the record's Tasks, Today's "Your tasks", the bell), so a step reads apart
 * from a task someone added. The step's title names the track and the step
 * ("No answer: Day 3 call, new time of day").
 */
export function FollowUpChip() {
  return (
    <span className="rounded-chip border border-ruling bg-sheet px-2 py-0.5 text-xs font-semibold text-copy" data-task-follow-up>
      Follow-up
    </span>
  );
}
