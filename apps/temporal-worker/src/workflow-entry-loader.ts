import { dirname, join } from "node:path";

// Temporal generates a sibling entry with an absolute require. Make that one import
// relative before Webpack computes source-map columns, without rewriting workflow code.
export default function workflowEntryLoader(this: { resourcePath: string }, source: string): string {
  const request = JSON.stringify(join(dirname(this.resourcePath), "workflows.ts"));
  const parts = source.split(request);
  if (parts.length !== 2) throw new Error("Unexpected Temporal workflow entry");
  return parts.join('"./workflows.ts"');
}
