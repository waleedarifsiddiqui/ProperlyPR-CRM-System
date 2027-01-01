import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import { Suspense } from "react";
import { BoardPinsProvider, ColumnsMenu } from "@/components/leads/board-pins";
import { BoardFilterBar } from "@/components/leads/filter-bar";
import { PipelineBoard } from "@/components/leads/pipeline-board";
import { SmartTable } from "@/components/leads/smart-table";
import { ViewSwitch } from "@/components/leads/view-switch";
import { AssignUnassignedButton } from "@/components/organizations/assign-unassigned";
import { DecisionGroups } from "@/components/decisions/decision-groups";
import { ListSkeleton, PageBody, PageHeader } from "@/components/shell/page";
import { getSection } from "@/components/shell/sections";
import { BOARD_WIDTH_COOKIE, parseBoardWidth } from "@/lib/board-layout";
import { parseLeadQuery } from "@/lib/lead-query";
import { PIPELINE_ORDER } from "@/lib/statuses";
import { easternDate } from "@/lib/time";
import { requireUser } from "@/server/auth";
import { getMyBoardPins } from "@/server/board-pins";
import { listImportBatches } from "@/server/imports";
import { canAssignReps } from "@/server/lead-access";
import { listBoardLeads, listLeads } from "@/server/leads";
import { listTeam } from "@/server/team";
import { listTags } from "@/server/tags";

const section = getSection("organizations");

export const metadata: Metadata = {
  title: section.label,
  description: section.description,
};

const DESCRIPTION =
  "Every organization and its lead. Search, filter by state, rep and due time, switch to the board to move leads between statuses, and download what you see as a CSV.";

export default function OrganizationsPage({ searchParams }: PageProps<"/organizations">) {
  return (
    <Suspense
      fallback={
        <PageBody wide>
          <OrganizationsSkeleton />
        </PageBody>
      }
    >
      <OrganizationsContent searchParams={searchParams} />
    </Suspense>
  );
}

/** The URL's list parameters (not the slide-over's ?lead=). */
function listParams(params: Record<string, string | string[] | undefined>): URLSearchParams {
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (key === "lead" || value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) out.append(key, v);
  }
  return out;
}

async function OrganizationsContent({ searchParams }: Pick<PageProps<"/organizations">, "searchParams">) {
  const params = await searchParams;
  const user = await requireUser();
  const query = parseLeadQuery(params);
  const view = params.view === "board" ? "board" : "table";
  const today = easternDate();
  const [team, batches, tags] = await Promise.all([
    listTeam(),
    // The import filter: every import for admins, a rep's own imports for a rep.
    listImportBatches(query.batch),
    // Unit 3.4b: the Tag filter.
    listTags(),
  ]);
  const header = (
    <PageHeader
      title={section.label}
      description={DESCRIPTION}
      actions={
        <>
          {/* Every approved user may add one by hand (unit 1.7) and import (user decision 2026-12-19). */}
          <Link
            href="/organizations/new"
            className="inline-flex min-h-10 items-center rounded-chip bg-carbon px-3 text-sm font-semibold text-sheet"
          >
            Add organization
          </Link>
          <Link
            href="/organizations/import"
            data-tour="org-import"
            className="inline-flex min-h-10 items-center rounded-chip border border-ruling bg-sheet px-3 text-sm font-semibold hover:border-copy"
          >
            Import CSV
          </Link>
          {/* Unit 3.3 (done rule lead-assignment.md 1): the assignment rules over every unassigned lead (admins). */}
          {user.role === "admin" ? <AssignUnassignedButton /> : null}
          <ViewSwitch view={view} params={listParams(params)} />
        </>
      }
    />
  );

  if (view === "board") {
    // Unit 1.2c: the person's own pins, read here so the first HTML already has their columns. Unit 1.2d: the board's
    // width on this browser's last load, so the first HTML folds the same pins the measured board will.
    const [board, pins, cookieStore] = await Promise.all([listBoardLeads(query), getMyBoardPins(), cookies()]);
    const boardWidth = parseBoardWidth(cookieStore.get(BOARD_WIDTH_COOKIE)?.value);
    return (
      // The whole width: the board's columns share whatever room there is (docs/done/board-layout.md rule 1).
      <PageBody wide="full">
        {header}
        <BoardPinsProvider initialPins={pins}>
          <BoardFilterBar query={query} team={team} batches={batches} tags={tags} trailing={<ColumnsMenu />} />
          <PipelineBoard
            leads={board.rows}
            query={query}
            today={today}
            truncated={board.truncated}
            initialWidth={boardWidth}
          />
        </BoardPinsProvider>
      </PageBody>
    );
  }

  const page = await listLeads(query);
  return (
    <PageBody wide>
      {header}
      {/* Unit 8.2 (rep-workflow-fixes.md section 2): why the leads without a next step need a decision, counted. */}
      {query.noNextStep || query.reason ? <DecisionGroups query={query} /> : null}
      <SmartTable
        page={page}
        query={query}
        today={today}
        basePath="/organizations"
        team={team}
        canAssign={canAssignReps(user)}
        userId={user.id}
        statusOptions={PIPELINE_ORDER}
        batches={batches}
        canBulkTrash={user.role === "admin"}
        tags={tags}
      />
    </PageBody>
  );
}

function OrganizationsSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title={section.label} description={DESCRIPTION} />
      <div className="mt-5 flex flex-wrap gap-2">
        {[18, 6, 7, 5, 5].map((w, i) => (
          <span key={i} className="block h-10 rounded-chip bg-wash" style={{ width: `${w}rem` }} />
        ))}
      </div>
      <ListSkeleton rows={10} />
      <p className="sr-only">Loading organizations</p>
    </div>
  );
}
