// Node's default exit status can be zero when every test was skipped.
export default async function* requireTestResults(events) {
  const minimumPassed = Number(process.env.AGAT_CI_MIN_PASSED_TESTS);
  let summary;
  for await (const event of events) {
    if (event.type === "test:summary" && event.data.file === undefined) {
      summary = event.data;
    }
  }

  if (!Number.isSafeInteger(minimumPassed) || minimumPassed < 1) {
    process.exitCode = 1;
    yield "AGAT_CI_MIN_PASSED_TESTS must be a positive integer\n";
    return;
  }

  const counts = summary?.counts;
  if (!summary?.success || !counts || counts.passed < minimumPassed ||
      counts.failed !== 0 || counts.skipped !== 0 || counts.cancelled !== 0 || counts.todo !== 0) {
    process.exitCode = 1;
    yield `Expected at least ${minimumPassed} passing tests with no failures, skips, cancellations or todos. ` +
      `Actual counts: ${JSON.stringify(counts ?? null)}\n`;
    return;
  }

  yield `Verified ${counts.passed} passing tests and no skips\n`;
}
