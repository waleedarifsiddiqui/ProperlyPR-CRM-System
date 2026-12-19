import { EMPTY_QUERY } from "@/lib/lead-query";
import type { LeadSummary, TeamMember } from "@/lib/lead-types";
import { requireUser } from "@/server/auth";
import { listLeads } from "./leads";
import { listTeam } from "./team";

export interface SearchResults {
  leads: LeadSummary[];
  people: TeamMember[];
}

/**
 * The command palette's search: organizations and leads (by organization,
 * person, email, work tab or phone digits) the user can see, and teammates
 * by name or email. Sections are matched in the browser.
 */
export async function searchWorkspace(q: string): Promise<SearchResults> {
  await requireUser();
  const term = q.trim().slice(0, 100);
  if (term.length < 2) return { leads: [], people: [] };
  const [page, people] = await Promise.all([
    listLeads({ ...EMPTY_QUERY, q: term, sort: "organization" }),
    listTeam(term),
  ]);
  return { leads: page.rows.slice(0, 8), people: people.slice(0, 5) };
}
