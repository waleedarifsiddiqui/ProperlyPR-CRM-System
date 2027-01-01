import type { TourCatalog } from "@/lib/tours";
import { help } from "./help";
import { calls, leaderboard, meetings, nurture, salesAnalytics, salesDialer, salesInbox } from "./outreach";
import { dialerDock, emailComposer, emailsDue, mergeDuplicates } from "./overlays";
import { audit, forecast, settings } from "./planning";
import { doNotCall, review, trash } from "./records";
import { apiKeys, callsAndEmails, instantly, justcall, n8n, outreachRemovals, users, webhooks } from "./settings-pages";
import { addOrganization, importOrganizations } from "./sub-screens";
import { interested, leadPanel, leadRecord, organizations, overview, today } from "./work";

/**
 * Every screen's first-run tour (unit 3.35, first-run-tours.md rule 8). The
 * text lives in this folder, one object per screen, in the files by sidebar
 * group. `TourCatalog` is keyed by every screen, so leaving one out is a
 * type error; `checkTourCatalog` (src/lib/tours.ts) checks the rest at build.
 */
export const TOURS: TourCatalog = {
  today,
  overview,
  organizations,
  interested,
  calls,
  "sales-analytics": salesAnalytics,
  leaderboard,
  "sales-dialer": salesDialer,
  "sales-inbox": salesInbox,
  meetings,
  nurture,
  review,
  "do-not-call": doNotCall,
  trash,
  forecast,
  settings,
  audit,
  help,
  "settings/api-keys": apiKeys,
  "settings/calls-and-emails": callsAndEmails,
  "settings/instantly": instantly,
  "settings/justcall": justcall,
  "settings/n8n": n8n,
  "settings/outreach-removals": outreachRemovals,
  "settings/users": users,
  "settings/webhooks": webhooks,
  "lead-record": leadRecord,
  // Unit 3.35d (rule 12): Import and Add organization.
  "organizations/import": importOrganizations,
  "organizations/new": addOrganization,
  // Unit 3.35c (rule 11): the lead panel.
  "lead-panel": leadPanel,
  // Unit 3.35e (rule 12): the overlays and the Sales inbox's Emails due tab.
  "email-composer": emailComposer,
  "dialer-dock": dialerDock,
  "merge-duplicates": mergeDuplicates,
  "emails-due": emailsDue,
};
