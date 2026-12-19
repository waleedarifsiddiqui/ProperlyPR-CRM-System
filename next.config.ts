import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The Playwright server (port 3100) builds into .next-e2e so it can run
  // while `npm run dev` holds .next (each `next dev` locks its own directory).
  distDir: process.env.NEXT_DIST_DIR || ".next",
  cacheComponents: true,
  partialPrefetching: true,
  // PGlite ships WebAssembly and reads its data directory from disk, so it
  // must be loaded with Node's own require instead of being bundled. (`pg` is
  // already on Next.js's built-in external list.)
  serverExternalPackages: ["@electric-sql/pglite"],
  // The sidebar (and its Sign out button) is on the left, where the Next.js
  // dev indicator sits by default; keep the indicator out of its way.
  devIndicators: { position: "bottom-right" },
  // The app opens on Today. Temporary (307) so the start page can change.
  async redirects() {
    return [{ source: "/", destination: "/today", permanent: false }];
  },
  // AGENTS.md is maintained by hand for this project and already tells agents
  // to read node_modules/next/dist/docs. Stop `next dev` from rewriting it.
  agentRules: false,
  experimental: {
    // Upgrade reminders stop `next dev` / `next build` mid-run when an agent
    // runs them, which would break `npm run check` unpredictably. Upgrades are
    // done deliberately instead (check `npm audit` / release notes).
    agentUpgrade: false,
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
