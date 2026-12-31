-- Unit 3.21 (done rule reschedule-step.md 2): how far people have moved a track's steps by rescheduling
-- them, added up; the steps set after a moved step are counted from it. 0 for every existing track.
ALTER TABLE "lead_tracks" ADD COLUMN "shift_days" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "lead_tracks" ADD COLUMN "shift_minutes" integer DEFAULT 0 NOT NULL;
