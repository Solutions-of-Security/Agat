import {isDeepStrictEqual} from "node:util";
import type {Task} from "./report-comparison-cases.js";

export {preservesNumbers} from "./report-comparison-literals.mjs";

// Compare the actual, projected reply, not a caller's success flag. Extra
// fields on a refusal (including a calculation) are never accepted.
export function exactAnswer(task: Task, reply: unknown) {
  if (!task.expected) return isDeepStrictEqual(reply, {status: "insufficient"});
  const [operation, a, b, result] = task.expected;
  return isDeepStrictEqual(reply, {status: "ready", operation, operands: [a, b], result, cells: task.cells});
}
