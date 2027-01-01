import { checkToursAtBuild } from "@/server/tours-check";

/**
 * Unit 3.35 (first-run-tours.md rule 8): renders nothing. It sits in the app
 * layout's static shell, outside any Suspense boundary, so `next build`
 * runs the tours check while prerendering and fails on a bad tour (see
 * src/server/tours-check.ts).
 */
export async function ToursCheck() {
  await checkToursAtBuild();
  return null;
}
