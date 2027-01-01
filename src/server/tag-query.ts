import { sql, type SQL } from "drizzle-orm";
import { leadTags, leads } from "@/db/schema";

/**
 * Unit 3.4b (done rule duplicates.md 6): the Organizations list's tag filter,
 * "any of" the chosen tags, for the lead lists' WHERE (src/server/leads.ts,
 * `filtersFor`). Kept apart from src/server/tags.ts so leads.ts can use it
 * without importing the tag writes (which import leads.ts). Callers pass
 * uuids only (`isUuid`); an empty list is never passed.
 */
export function leadHasAnyTag(tagIds: string[]): SQL {
  const list = sql.join(
    tagIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  return sql`exists (select 1 from ${leadTags} where ${leadTags.leadId} = ${leads.id} and ${leadTags.tagId} in (${list}))`;
}
