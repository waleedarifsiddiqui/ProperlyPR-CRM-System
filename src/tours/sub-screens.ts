import type { Tour } from "@/lib/tours";

/**
 * Unit 3.35d (first-run-tours.md rule 12): tours for the screens below
 * Organizations that have one of their own, Import (`/organizations/import`)
 * and Add organization (`/organizations/new`). See src/tours/work.ts for how
 * a step is written. Steps whose part only shows later (Import's preview and
 * result) show without a ring until it is there, as on every tour; so does
 * "Who gets the leads" for admins, since its part is the note only reps see.
 */

export const importOrganizations: Tour = {
  help: "/help/reps/import-csv",
  steps: [
    {
      anchor: "page-header",
      title: "Bring in many organizations at once",
      body: "Add organizations from a CSV or a Google Sheet with the columns of the organizations sheet. Every imported lead starts as New, and importing never calls, texts or emails anyone.",
    },
    {
      anchor: "import-steps",
      title: "Three steps, nothing saved until Import",
      body: "Choose a file or Sheet, check the preview, then press Import. You see exactly what the file will do before anything is saved.",
    },
    {
      anchor: "import-file",
      title: "Choose a CSV file",
      body: "Pick the file here. Only the Organization column is required, up to 10 MB. A file from Download CSV works too.",
    },
    {
      anchor: "import-sheet",
      title: "Or paste a Google Sheet link",
      body: "Paste the Sheet's link and press Preview the Sheet. Connect Google Sheets on Settings first. The CRM never changes your Sheet.",
    },
    {
      anchor: "import-columns",
      title: "How the columns are matched",
      body: "Columns are matched by their names, as in the organizations sheet, so there is nothing to map. The preview lists the columns it found, any required one that is missing, and the ones it ignores.",
    },
    {
      anchor: "import-who-gets",
      title: "Who gets the leads",
      body: "The Assigned rep column gives each lead to that rep. Left empty, the lead goes to the next rep in the rotation; a name the CRM can't match leaves it unassigned, with a Review item. Another rep's organizations are left as they are.",
    },
    {
      anchor: "import-result",
      title: "The result, and what to fix",
      body: "After Import it says what was added, what was already in the CRM, the rows skipped and why, and the items for Review. View imported opens the new leads. Fix skipped rows in the file and import it again.",
    },
  ],
};

export const addOrganization: Tour = {
  help: "/help/reps/add-organization",
  steps: [
    {
      anchor: "page-header",
      title: "Add one organization by hand",
      body: "For a new prospect you met or were told about. Only the name is required. The lead starts as New, and adding it never calls, texts or emails anyone.",
    },
    {
      anchor: "add-org-fields",
      title: "The organization and its contact",
      body: "Fill in the Organization name, and the contact's Phone and Working email if you have them, so you can call and email. Leave Nonprofit details empty for any organization that isn't a nonprofit.",
    },
    {
      anchor: "add-org-source",
      title: "How did this lead come to us?",
      body: "Leave Added by hand, or pick Referral and say who referred them. It becomes the lead's source, and only an admin can change it later.",
    },
    {
      anchor: "add-org-rep",
      title: "Who gets it",
      body: "Pick yourself to keep the lead, or leave Next rep in the rotation to let the CRM give it to the next rep in turn.",
      adminBody: "Pick a rep, or leave Next rep in the rotation to let the CRM give it to the next rep in turn. It stays unassigned if nobody is in the rotation.",
    },
    {
      anchor: "add-org-save",
      title: "What Add organization does",
      body: "The CRM checks first: if it may already be in the CRM it shows the match, and Add anyway saves it. Then the new lead opens, unless it went to another rep. No phone, a shared phone or a possible duplicate also puts it on Review.",
    },
  ],
};
