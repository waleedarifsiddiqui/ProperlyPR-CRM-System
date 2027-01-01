import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { eq, inArray, sql } from "drizzle-orm";
import { parseOrganizationsCsv } from "../lib/org-import";
import type { LeadStatus } from "../lib/status-values";
import { addDays, easternDate, easternInstant } from "../lib/time";
import type { Database } from "./client";
import { insertLeads, leadSourceColumns, type LeadSourceColumns } from "./lead-insert";
import {
  importBatches,
  leadStatusHistory,
  organizations,
  reviewItems,
  userEmails,
  users,
  type NewLead,
  type NewOrganization,
} from "./schema";

/**
 * Mock data for development and the end-to-end tests: the team, 60
 * organizations with one lead each spread over every status, work tab and
 * rep, due dates and agreed times around today in US Eastern, and a status
 * history for each lead.
 *
 * - The first six organizations are the rows of docs/samples/organizations.csv.
 * - Every do-not-call lead has the timeline entry that marked it
 *   (`marksDoNotCall`), with who marked it and why, so /do-not-call shows them.
 * - Two more organizations are in Trash (unit 1.7): one a rep moved there
 *   herself (she can restore it), one an admin moved (only admins can). They
 *   are on /trash and nowhere else, so every list still holds the 60 above.
 * - Idempotent: every row has a fixed id derived from its name, and inserts
 *   skip rows that already exist, so running it again adds nothing and never
 *   overwrites changes made since.
 * - Dates are relative to the day it first runs; to move them to a new day,
 *   delete the database (`.data/dev/`) and seed again.
 * - Refuses to run with NODE_ENV=production.
 */

export interface SeedOptions {
  now?: Date;
  env?: Partial<Record<string, string | undefined>>;
  /** Defaults to docs/samples/organizations.csv. */
  sampleCsvPath?: string;
}

export interface SeedSummary {
  users: number;
  /** Every organization, including the ones in Trash. */
  organizations: number;
  leads: number;
  history: number;
  /** Organizations in Trash. */
  inTrash: number;
}

/** A stable uuid for a seed record, so reruns find the same row. */
export function seedId(key: string): string {
  const hex = createHash("sha1").update(`properlypr-seed:${key}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Small deterministic random numbers, so the mock data is the same every run. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const SEED_TEAM = [
  { email: "waleed@properlypr.com", name: "Waleed", role: "admin", status: "approved" },
  { email: "hunza@properlypr.com", name: "Hunza", role: "admin", status: "approved" },
  { email: "social@properlypr.com", name: "Social", role: "admin", status: "approved" },
  { email: "sehar@properlypr.com", name: "Sehar", role: "rep", status: "approved" },
  // Approved: leads go only to approved people (see assignRep in src/server/leads.ts).
  { email: "eman@properlypr.com", name: "Eman", role: "rep", status: "approved" },
] as const;

/**
 * Unit 3.31: extra sign-in emails in the mock data (one person, two Google
 * accounts), so the Team page shows one. Mock addresses only.
 */
export const SEED_EXTRA_EMAILS = [{ owner: "hunza@properlypr.com", email: "hunza.khan@properlypr.com" }] as const;

export const WORK_TABS = ["Available", "Cold Call Sequence", "Review", "Follow-up", "Warm leads"] as const;

const TOWNS = [
  ["Newark", "07102"],
  ["Jersey City", "07302"],
  ["Paterson", "07505"],
  ["Trenton", "08608"],
  ["Camden", "08102"],
  ["Princeton", "08540"],
  ["Montclair", "07042"],
  ["Hoboken", "07030"],
  ["Morristown", "07960"],
  ["Red Bank", "07701"],
  ["Asbury Park", "07712"],
  ["New Brunswick", "08901"],
  ["Edison", "08817"],
  ["Toms River", "08753"],
  ["Cherry Hill", "08002"],
  ["Hackensack", "07601"],
  ["Elizabeth", "07201"],
  ["Plainfield", "07060"],
] as const;

const NONPROFIT_KINDS = [
  ["Community Food Pantry", "K31", "Collects and distributes groceries to families in need."],
  ["Youth Soccer League", "N64", "Runs recreational soccer for children aged 5 to 16."],
  ["Arts Council", "A26", "Funds local artists and runs a public gallery."],
  ["Literacy Project", "B92", "Tutors adults learning to read and write English."],
  ["Animal Rescue", "D20", "Rescues, fosters and rehomes cats and dogs."],
  ["Senior Services", "P81", "Delivers meals and rides to older residents."],
  ["Historical Society", "A80", "Keeps the town archive and runs walking tours."],
  ["Community Theater", "A65", "Stages four productions a year with local volunteers."],
  ["Family Shelter", "L41", "Provides emergency housing for families."],
  ["Free Clinic", "E32", "Offers free primary care to uninsured adults."],
  ["Music Foundation", "A68", "Gives music lessons and instruments to students."],
  ["Watershed Association", "C32", "Protects local streams and runs cleanup days."],
] as const;

const BUSINESSES = [
  ["Garden State Plumbing & Heating", "Plumbing"],
  ["Shore Point HVAC", "Heating and cooling"],
  ["Ironbound Bakery", "Bakery"],
  ["Pine Barrens Landscaping", "Landscaping"],
  ["Raritan Valley Roofing", "Roofing"],
  ["Palisades Family Dentistry", "Dental practice"],
] as const;

const FIRST_NAMES = [
  "Maria", "James", "Aisha", "Robert", "Linda", "Carlos", "Patricia", "David", "Grace", "Michael",
  "Fatima", "Thomas", "Denise", "Kevin", "Angela", "Joseph", "Priya", "Daniel", "Sharon", "Luis",
];
const LAST_NAMES = [
  "Alvarez", "Thompson", "Okafor", "Russo", "Patel", "Nguyen", "O'Brien", "Kowalski", "Washington",
  "Rivera", "Goldberg", "Chen", "DeLuca", "Haddad", "Murphy", "Santos", "Kim", "Brennan",
];
const ROLES = ["Executive Director", "President", "Board Chair", "Development Director", "Owner", "Office Manager"];

const NEXT_STEPS: Record<LeadStatus, string[]> = {
  new: ["First call", "Verify contact before calling"],
  no_answer: ["Cold call 2", "Try again after lunch"],
  not_connected: ["Find a working number", "Check the website for a new number"],
  voicemail: ["Call back after voicemail", "Cold call 3"],
  interested: ["Send intro deck and call back", "Book a discovery meeting"],
  requested_more_info: ["Send case studies", "Answer questions about pricing"],
  email_requested: ["Email the overview", "Email the proposal"],
  meeting_booked: ["Discovery meeting", "Prepare meeting notes"],
  not_interested: ["Nurture in 90 days"],
  do_not_call: ["None: do not contact"],
  callback_requested: ["Call back at the agreed time"],
  missed_meeting: ["Call to rebook the meeting"],
  nurture: ["Check in next month"],
  closed_for_now: ["None for now"],
  won: ["None: the deal is won"],
};

/**
 * Unit 3.7a-1's statuses, each given to two leads that drew an early status
 * (No answer, Voicemail, Not connected) after the first round, so every status
 * appears at least twice. Swapping only those keeps the random draws, the
 * agreed-time slots and so every other seeded lead exactly as before (none of
 * the swapped-in statuses changes what the loop draws next).
 */
const LATER_STATUSES: readonly LeadStatus[] = [
  "callback_requested",
  "callback_requested",
  "missed_meeting",
  "missed_meeting",
  "nurture",
  "nurture",
  "closed_for_now",
  "closed_for_now",
];
const SWAPPABLE: ReadonlySet<LeadStatus> = new Set(["no_answer", "voicemail", "not_connected"]);
/** The statuses of the first round (unit 1.8's ten, in their old pipeline order). */
const FIRST_ROUND: readonly LeadStatus[] = [
  "new",
  "no_answer",
  "voicemail",
  "not_connected",
  "interested",
  // Unit 3.18: Requested more info is retired; its slot seeds Email requested.
  "email_requested",
  "email_requested",
  "meeting_booked",
  "not_interested",
  "do_not_call",
];

/** Why a lead was marked do not call (the note on the entry that marked it). */
const DO_NOT_CALL_REASONS = [
  "Asked not to be called again.",
  "Said they are on the national do-not-call list; take them off ours.",
  "Director asked us to remove the number from our list.",
  "Asked to be contacted by mail only, never by phone.",
];

/**
 * Organizations in Trash. Not in the lists, so they don't change any count
 * the screens and tests rely on; never do not call, so downloads don't either.
 */
const TRASHED = [
  {
    name: "Bayonne Chess Club",
    industry: "Nonprofit",
    town: "BAYONNE, NJ 07002",
    phone: "2015550177",
    status: "no_answer" as LeadStatus,
    path: ["new"] as LeadStatus[],
    /** A rep moved her own organization there: she can restore it. */
    rep: "sehar@properlypr.com",
    by: "sehar@properlypr.com",
  },
  {
    name: "Union City Auto Detailing",
    industry: "Auto detailing",
    town: "UNION CITY, NJ 07087",
    phone: "9085550163",
    status: "new" as LeadStatus,
    path: [] as LeadStatus[],
    /** Unassigned, moved there by an admin: reps see it but only admins restore it. */
    rep: null,
    by: "waleed@properlypr.com",
  },
] as const;

/**
 * Unit 4.1b: one Won lead with a deal value, so the board's Won column and the
 * Deal block ("Won · $12,500") can be seen. Added after everything else and
 * without the random generator, so every other seeded lead stays as it was.
 */
const WON = {
  name: "Hoboken Youth Orchestra",
  industry: "Nonprofit",
  town: "HOBOKEN, NJ 07030",
  phone: "2015550188",
  path: ["new", "no_answer", "interested", "meeting_booked"] as LeadStatus[],
  rep: "sehar@properlypr.com",
  dealValueCents: 1_250_000,
} as const;

const SAMPLE_CSV = path.join(/*turbopackIgnore: true*/ process.cwd(), "docs", "samples", "organizations.csv");

/** Unit 4.3b: who referred the seeded referrals ("Referral: …" on the lead). */
const SEED_REFERRERS = [
  "Maria Lopez (Trenton Rotary Club)",
  "Pastor James Reed",
  "Angela Brooks, a current client",
  "Newark Nonprofit Alliance",
];

interface PlannedLead {
  org: NewOrganization & { id: string };
  /** Unit 4.3b: with its source, as every new lead has (src/db/lead-insert.ts). */
  lead: NewLead & LeadSourceColumns & { id: string; status: LeadStatus };
  /** Statuses the lead went through before its current one, oldest first. */
  path: LeadStatus[];
  /** How many days ago the lead was imported. */
  importedDaysAgo: number;
  /** Whether its latest change happened earlier today. */
  changedToday: boolean;
  /** In Trash: who moved it there, and when (the same instant on the organization and the lead). */
  trashed?: { byId: string; at: Date };
}

export async function seedDatabase(db: Database, options: SeedOptions = {}): Promise<SeedSummary> {
  const env = options.env ?? process.env;
  if (env.NODE_ENV === "production") {
    throw new Error("Refusing to seed mock data with NODE_ENV=production.");
  }
  const now = options.now ?? new Date();
  const today = easternDate(now);
  const random = prng(20261219);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];

  // --- Team -------------------------------------------------------------------
  await db
    .insert(users)
    .values(
      SEED_TEAM.map((u) => ({
        email: u.email,
        name: u.name,
        role: u.role,
        status: u.status,
        approvedAt: u.status === "approved" ? now : null,
      })),
    )
    .onConflictDoNothing({ target: users.email });
  const team = await db
    .select({ id: users.id, email: users.email, name: users.name })
    .from(users)
    .where(inArray(users.email, SEED_TEAM.map((u) => u.email)));
  // Skipped when the address already signs in as someone (a unique email or a user's primary one).
  for (const extra of SEED_EXTRA_EMAILS) {
    const owner = team.find((t) => t.email === extra.owner);
    const taken = await db.execute(
      sql`select 1 from ${users} where ${users.email} = ${extra.email} union all select 1 from ${userEmails} where ${userEmails.email} = ${extra.email}`,
    );
    if (owner && taken.rows.length === 0) await db.insert(userEmails).values({ userId: owner.id, email: extra.email });
  }
  const byFirstName = new Map(team.map((u) => [(u.name ?? u.email).split(/\s+/)[0].toLowerCase(), u.id]));
  const repIds = SEED_TEAM.map((u) => team.find((t) => t.email === u.email)!.id);
  const actorFor = (repId: string | null) => repId ?? repIds[0];

  // --- Import batch for the sample rows ----------------------------------------
  const batchId = seedId("batch:organizations.csv");
  await db
    .insert(importBatches)
    .values({ id: batchId, fileName: "organizations.csv", uploadedById: repIds[0], rowCount: 6, importedCount: 6, reviewCount: 2 })
    .onConflictDoNothing();

  const planned: PlannedLead[] = [];

  // --- The six sample rows -------------------------------------------------------
  // Read with the CSV import's own parser (src/lib/org-import.ts), so the seed
  // stores them exactly as an import would: status New, the file's Status kept
  // as importedStatus, phones normalised, reps matched by first name.
  const csvPath = options.sampleCsvPath ?? SAMPLE_CSV;
  // A data file read at run time, not source: keep it out of output file tracing.
  const sample = parseOrganizationsCsv(readFileSync(/*turbopackIgnore: true*/ csvPath, "utf8"));
  for (const row of sample.rows) {
    const name = row.organization.name;
    const orgId = seedId(`org:${name}`);
    const repId = byFirstName.get(row.repName.toLowerCase()) ?? null;
    planned.push({
      org: { id: orgId, ...row.organization, industry: "Nonprofit", assignedRepId: repId, importBatchId: batchId },
      lead: {
        id: seedId(`lead:${name}`),
        organizationId: orgId,
        ...row.lead,
        status: "new",
        assignedRepId: repId,
        // Unit 4.3b: imported from the sample file, as the CSV import records it.
        ...leadSourceColumns("csv", "organizations.csv", repIds[0]),
      },
      path: [],
      importedDaysAgo: 19,
      changedToday: false,
    });
  }

  // --- Generated organizations ---------------------------------------------------
  const names: { name: string; industry: string; focus: string | null; mission: string | null; town: (typeof TOWNS)[number] }[] = [];
  for (let i = 0; names.length < 48; i++) {
    const town = TOWNS[i % TOWNS.length];
    const kind = NONPROFIT_KINDS[(i * 5 + Math.floor(i / TOWNS.length)) % NONPROFIT_KINDS.length];
    const name = `${town[0]} ${kind[0]}`;
    if (!names.some((n) => n.name === name)) {
      names.push({ name, industry: "Nonprofit", focus: kind[1], mission: kind[2], town });
    }
  }
  BUSINESSES.forEach(([name, industry], i) => {
    names.push({ name, industry, focus: null, mission: null, town: TOWNS[(i * 7) % TOWNS.length] });
  });

  // Every status appears at least twice; the rest lean towards early statuses.
  const weighted: LeadStatus[] = [
    "new", "new", "new", "no_answer", "no_answer", "voicemail", "voicemail", "not_connected",
    "interested", "interested", "email_requested", "email_requested", "meeting_booked",
    "not_interested", "do_not_call",
  ];
  const agreedSlots = [
    [9, 30], [10, 15], [11, 0], [12, 30], [13, 45], [14, 30], [15, 15], [16, 0], [16, 45], [17, 30],
  ] as const;
  let slot = 0;
  const sharedPhone = "9735550142";

  const later = [...LATER_STATUSES];
  names.forEach((n, i) => {
    const drawn: LeadStatus = i < FIRST_ROUND.length * 2 ? FIRST_ROUND[i % FIRST_ROUND.length] : pick(weighted);
    const status: LeadStatus = i >= FIRST_ROUND.length * 2 && SWAPPABLE.has(drawn) && later.length ? later.shift()! : drawn;
    // Waleed, Hunza, Social, Sehar, Eman in turn, with every sixth unassigned.
    const repId = i % 6 === 5 ? null : repIds[i % repIds.length];
    const first = pick(FIRST_NAMES);
    const last = pick(LAST_NAMES);
    const hasPerson = random() > 0.2;
    const domain = n.name.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "") + ".org";
    const closed = status === "not_interested" || status === "do_not_call";
    const dueOffset = closed ? null : [-6, -3, -2, -1, 0, 0, 0, 0, 1, 1, 2, 3, 5, 7][Math.floor(random() * 14)];
    let agreedTime: Date | null = null;
    if ((status === "meeting_booked" || status === "interested" || i % 7 === 0) && !closed) {
      if (slot < agreedSlots.length) {
        const [h, m] = agreedSlots[slot++];
        agreedTime = easternInstant(today, h, m);
      } else {
        agreedTime = easternInstant(addDays(today, 1 + (i % 3)), 10 + (i % 6), (i % 2) * 30);
      }
    }
    const emailAllowed = status === "email_requested" ? "yes" : random() > 0.7 ? "no" : "unknown";
    const attempts: LeadStatus[] = status === "new" ? [] : ["new", ...(random() > 0.5 ? (["no_answer"] as LeadStatus[]) : []), ...(random() > 0.6 ? (["voicemail"] as LeadStatus[]) : [])];
    planned.push({
      org: {
        id: seedId(`org:${n.name}`),
        name: n.name,
        industry: n.industry,
        ein: n.industry === "Nonprofit" ? String(220000000 + Math.floor(random() * 79999999)) : null,
        website: `https://www.${domain}/`,
        domain,
        mailingAddress: `${10 + Math.floor(random() * 890)} ${pick(["MAIN ST", "BROAD ST", "PARK AVE", "CHURCH ST", "WASHINGTON ST", "RIVER RD"])}, ${n.town[0].toUpperCase()}, NJ ${n.town[1]}`,
        focusArea: n.focus,
        mission: n.mission,
        reportedRevenueUsd: n.industry === "Nonprofit" ? Math.floor(random() * 2_500_000) : null,
        taxPeriod: n.industry === "Nonprofit" ? pick(["2025-06", "2025-12", "2024-12"]) : null,
        researchNotes: pick([
          "Phone verified as connected (high confidence). Leadership listed on the latest filing.",
          "Website lists a general office line; ask for the director.",
          "Filing phone shared with a church office; confirm before calling.",
          "Found through the county nonprofit directory.",
        ]),
        researchSource: n.industry === "Nonprofit" ? "https://projects.propublica.org/nonprofits/" : "Google Maps listing",
        assignedRepId: repId,
      },
      lead: {
        id: seedId(`lead:${n.name}`),
        organizationId: seedId(`org:${n.name}`),
        personName: hasPerson ? `${first} ${last}` : null,
        contactRole: hasPerson ? (n.industry === "Nonprofit" ? pick(ROLES.slice(0, 4)) : pick(ROLES.slice(4))) : null,
        // Two organizations share one number, as the real data does.
        phone: i === 9 || i === 31 ? sharedPhone : `${pick(["201", "609", "732", "856", "908", "973"])}555${String(1000 + Math.floor(random() * 8999)).slice(0, 4)}`,
        workingEmail: emailAllowed === "yes" || random() > 0.6 ? `${hasPerson ? first.toLowerCase() : "info"}@${domain}` : null,
        publishedEmailCandidate: random() > 0.5 ? `info@${domain}` : null,
        emailAllowed,
        permissionEvidence: emailAllowed === "yes" ? "Asked for information by email on the call." : null,
        workTab: status === "interested" || status === "meeting_booked" ? "Warm leads" : WORK_TABS[i % WORK_TABS.length],
        status,
        nextStep: pick(NEXT_STEPS[status]),
        dueDate: dueOffset === null ? null : addDays(today, dueOffset),
        agreedTime,
        doNotCall: status === "do_not_call",
        assignedRepId: repId,
        // Unit 4.3b: a few referrals and hand-added leads; the rest came before sources were recorded (Unknown),
        // as the backfill leaves leads with no import batch. By position, so the random draws above don't move.
        ...(i % 8 === 2
          ? leadSourceColumns("referral", SEED_REFERRERS[(i >> 3) % SEED_REFERRERS.length], repId ?? repIds[0])
          : i % 8 === 6
            ? leadSourceColumns("hand_add", null, repId ?? repIds[0])
            : leadSourceColumns("unknown", null, null)),
      },
      path: attempts,
      importedDaysAgo: 4 + Math.floor(random() * 20),
      changedToday: status !== "new" && i % 4 === 1,
    });
  });

  // One lead that was do-not-call and later moved on: the flag stays set.
  const sticky = planned.find((p) => p.lead.status === "not_interested" && p.org.name.startsWith("Paterson"))
    ?? planned.find((p) => p.lead.status === "not_interested")!;
  sticky.path = ["new", "do_not_call"];
  sticky.lead.doNotCall = true;

  // --- Organizations in Trash (unit 1.7) -----------------------------------------------
  // Added after everything else and without the random generator, so the 60
  // organizations above stay exactly as they were.
  const todayStart = easternInstant(today);
  TRASHED.forEach((t, i) => {
    const orgId = seedId(`org:${t.name}`);
    const repId = t.rep ? team.find((u) => u.email === t.rep)!.id : null;
    const byId = team.find((u) => u.email === t.by)!.id;
    // Last night, after every seeded status change (those end by 8 PM ET).
    const at = new Date(todayStart.getTime() - (3 - i) * 3_600_000);
    planned.push({
      org: {
        id: orgId,
        name: t.name,
        industry: t.industry,
        mailingAddress: `${120 + i * 37} AVENUE C, ${t.town}`,
        researchNotes: "Added by mistake: a duplicate of a record kept elsewhere.",
        assignedRepId: repId,
        deletedAt: at,
        deletedById: byId,
      },
      lead: {
        id: seedId(`lead:${t.name}`),
        organizationId: orgId,
        phone: t.phone,
        emailAllowed: "unknown",
        workTab: "Available",
        status: t.status,
        nextStep: NEXT_STEPS[t.status][0],
        assignedRepId: repId,
        deletedAt: at,
        deletedById: byId,
        ...leadSourceColumns("unknown", null, null),
      },
      path: [...t.path],
      importedDaysAgo: 9 + i * 3,
      changedToday: false,
      trashed: { byId, at },
    });
  });

  // --- A won deal (unit 4.1b) ----------------------------------------------------------
  {
    const orgId = seedId(`org:${WON.name}`);
    const repId = team.find((u) => u.email === WON.rep)!.id;
    planned.push({
      org: {
        id: orgId,
        name: WON.name,
        industry: WON.industry,
        mailingAddress: `415 WASHINGTON ST, ${WON.town}`,
        focusArea: "Music education",
        researchNotes: "Signed after the discovery meeting.",
        assignedRepId: repId,
      },
      lead: {
        id: seedId(`lead:${WON.name}`),
        organizationId: orgId,
        personName: "Priya Okafor",
        contactRole: "Executive Director",
        phone: WON.phone,
        workingEmail: "priya@hobokenyouthorchestra.org",
        emailAllowed: "yes",
        permissionEvidence: "Asked for the proposal by email after the meeting.",
        workTab: "Warm leads",
        status: "won",
        nextStep: NEXT_STEPS.won[0],
        assignedRepId: repId,
        dealValueCents: WON.dealValueCents,
        expectedCloseDate: today,
        // Unit 4.3b: the won deal came through a referral.
        ...leadSourceColumns("referral", "Dana Whitfield (board member)", repId),
      },
      path: [...WON.path],
      importedDaysAgo: 21,
      changedToday: false,
    });
  }

  // --- Insert ------------------------------------------------------------------------
  await db.insert(organizations).values(planned.map((p) => p.org)).onConflictDoNothing();
  await insertLeads(db, planned.map((p) => p.lead)).onConflictDoNothing();
  // Unit 3.10: each seeded lead's person becomes its one contact, the primary, by migration 0066's rule
  // (the app does the same through src/server/contact-store.ts). Leads that already have one are left alone.
  await db.execute(sql`
    insert into lead_contacts (lead_id, name, role, phone, email, notes, is_primary)
    select l.id,
      case when btrim(coalesce(l.person_name, '')) = '' then null else l.person_name end,
      case
        when lower(coalesce(l.contact_role, '')) ~ 'decision[[:space:]-]*maker' then 'decision_maker'
        when lower(coalesce(l.contact_role, '')) ~ 'office[[:space:]-]*manager' then 'office_manager'
        when lower(coalesce(l.contact_role, '')) ~ '(^|[^a-z])owner([^a-z]|$)' then 'owner'
        else 'other'
      end,
      l.phone,
      case when btrim(coalesce(l.working_email, '')) = '' then null else l.working_email end,
      case
        when btrim(coalesce(l.contact_role, '')) = '' then null
        when lower(btrim(l.contact_role)) in ('owner', 'office manager', 'decision maker') then null
        else 'Role: ' || btrim(l.contact_role)
      end,
      true
    from leads l
    where not exists (select 1 from lead_contacts c where c.lead_id = l.id)
      and (btrim(coalesce(l.person_name, '')) <> '' or l.phone is not null or btrim(coalesce(l.working_email, '')) <> '')
  `);

  const history: (typeof leadStatusHistory.$inferInsert)[] = [];
  planned.forEach((p, index) => {
    const steps: LeadStatus[] = [...(p.path.length ? p.path : ["new" as LeadStatus]), p.lead.status];
    // De-duplicate a "new" → "new" path for leads that never moved.
    const statuses = steps.filter((s, i) => i === 0 || s !== steps[i - 1]);
    const imported = new Date(todayStart.getTime() - p.importedDaysAgo * 86_400_000 + 14 * 3_600_000);
    // Earlier changes are spread between the import and yesterday evening.
    const lastEvening = todayStart.getTime() - 4 * 3_600_000 - (index % 5) * 600_000;
    const span = Math.max(0, lastEvening - imported.getTime());
    statuses.forEach((status, step) => {
      let at: Date;
      if (step === statuses.length - 1 && step > 0 && p.changedToday) {
        // Earlier today, before "now".
        at = new Date(Math.max(todayStart.getTime() + 60_000, now.getTime() - (index % 9 + 1) * 23 * 60_000));
      } else {
        at = new Date(imported.getTime() + (span * step) / Math.max(1, statuses.length - 1));
      }
      history.push({
        id: seedId(`history:${p.org.name}:${step}`),
        leadId: p.lead.id,
        kind: "status_change",
        fromStatus: step === 0 ? null : statuses[step - 1],
        toStatus: status,
        changedById: step === 0 ? actorFor(null) : actorFor(p.lead.assignedRepId ?? null),
        source: step === 0 ? "import" : "manual",
        note:
          status === "do_not_call"
            ? DO_NOT_CALL_REASONS[index % DO_NOT_CALL_REASONS.length]
            : status === "meeting_booked"
              ? "Agreed to a 30-minute discovery meeting."
              : null,
        // The entry that turned the flag on: the Do Not Call section shows its
        // time, its author (who marked it) and its note (why).
        marksDoNotCall: status === "do_not_call" && statuses.indexOf("do_not_call") === step,
        createdAt: at,
        updatedAt: at,
      });
    });
    if (p.trashed) {
      // As "Move to Trash" writes it (src/server/trash.ts): status unchanged.
      history.push({
        id: seedId(`history:${p.org.name}:trashed`),
        leadId: p.lead.id,
        kind: "trashed",
        fromStatus: p.lead.status,
        toStatus: p.lead.status,
        changedById: p.trashed.byId,
        source: "manual",
        note: null,
        createdAt: p.trashed.at,
        updatedAt: p.trashed.at,
      });
    }
  });
  await db.insert(leadStatusHistory).values(history).onConflictDoNothing();

  // --- Review items for the sample import ----------------------------------------------
  const missingPhone = planned.find((p) => p.org.importBatchId && !p.lead.phone);
  const reviewRows: (typeof reviewItems.$inferInsert)[] = [];
  if (missingPhone) {
    reviewRows.push({
      id: seedId(`review:missing_phone:${missingPhone.org.name}`),
      organizationId: missingPhone.org.id,
      leadId: missingPhone.lead.id,
      reason: "missing_phone",
      details: { row: 3, note: "Filing phone is shared across organizations; not imported." },
    });
  }
  const shared = planned.filter((p) => p.lead.phone === sharedPhone);
  // Unit 2.3c: when one of them is do not call, the other is on Review as
  // `dnc_phone` (outreach to it is paused until someone resolves it), as the
  // import and Add organization record it; otherwise a plain shared phone.
  const dncSharer = shared.find((s) => s.lead.doNotCall);
  const paused = dncSharer ? shared.find((s) => !s.lead.doNotCall) : undefined;
  if (dncSharer && paused) {
    const others = shared.filter((s) => s !== paused);
    reviewRows.push({
      id: seedId("review:dnc_phone:shared"),
      leadId: paused.lead.id,
      organizationId: paused.org.id,
      reason: "dnc_phone",
      details: {
        phone: sharedPhone,
        organizations: others.map((s) => s.org.name),
        otherCount: others.length,
        doNotCallCount: others.filter((s) => s.lead.doNotCall).length,
      },
    });
  } else if (shared.length > 1) {
    reviewRows.push({
      id: seedId("review:duplicate_phone:shared"),
      leadId: shared[0].lead.id,
      organizationId: shared[0].org.id,
      reason: "duplicate_phone",
      details: { phone: sharedPhone, organizations: shared.map((s) => s.org.name) },
    });
  }
  if (reviewRows.length) await db.insert(reviewItems).values(reviewRows).onConflictDoNothing();

  const [{ n: orgCount }] = (await db.execute<{ n: number }>(sql`select count(*)::int as n from organizations`)).rows;
  const [{ n: leadCount }] = (await db.execute<{ n: number }>(sql`select count(*)::int as n from leads`)).rows;
  const [{ n: historyCount }] = (
    await db.execute<{ n: number }>(sql`select count(*)::int as n from lead_status_history`)
  ).rows;
  const [{ n: inTrash }] = (
    await db.execute<{ n: number }>(sql`select count(*)::int as n from organizations where deleted_at is not null`)
  ).rows;
  const userCount = (await db.select({ id: users.id }).from(users).where(eq(users.status, "approved"))).length;
  return { users: userCount, organizations: orgCount, leads: leadCount, history: historyCount, inTrash };
}
