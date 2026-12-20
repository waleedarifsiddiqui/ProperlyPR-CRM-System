/** What Settings → N8N shows (unit 2.5; src/server/n8n-keys.ts). */

export interface N8nKeyView {
  id: string;
  workflowName: string;
  /** The key's first characters ("n8n_AbCdEfGh"), to tell keys apart. The key itself is never shown again. */
  keyPrefix: string;
  createdAt: string;
  createdByName: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedByName: string | null;
}

export interface N8nPushView {
  id: string;
  workflowName: string | null;
  kind: string | null;
  outcome: "processed" | "refused" | "error";
  httpStatus: number;
  detail: string | null;
  at: string;
}

export interface N8nOverview {
  keys: N8nKeyView[];
  /** The latest requests to the endpoint, refused ones included. */
  pushes: N8nPushView[];
}
