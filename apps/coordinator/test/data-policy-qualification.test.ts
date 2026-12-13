import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { classifyVerdict } from "../src/data-policy.js";

interface QualificationReport {
  status: string;
  results: Array<{
    expectedCategories: string[];
    classifierValid: boolean;
    classifierPassed: boolean;
    cloudAllowed: boolean;
    routePassed: boolean;
    passed: boolean;
  }>;
}

test("qualification rejects a classifier which always says public even when rules protect routing", async () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const directory = fs.mkdtempSync(path.join(root, "docs", ".qualification-test-"));
  let alwaysPublic = false;
  let ambiguous = false;
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(body.model, "SYNTHETIC_TEST_PROVIDER");
    const messages = JSON.parse(body.messages[1].content);
    const verdict = alwaysPublic ? { categories: [], uncertain: false }
      : classifyVerdict({ categories: [], uncertain: false }, messages, [], true);
    response.writeHead(200, { "content-type": "application/json" });
    const { categories, uncertain } = verdict;
    // The fixture needs two root "uncertain" keys, which a JavaScript object cannot retain.
    const content = ambiguous
      ? `{"uncertain":true,"categories":${JSON.stringify(categories)},"uncertain":${JSON.stringify(uncertain)}}`
      : JSON.stringify({ categories, uncertain });
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const endpoint = `http://127.0.0.1:${address.port}/v1`;
    const run = (name: string) => new Promise<{ code: number; report: QualificationReport }>((resolve, reject) => {
      const output = path.join(directory, name);
      const env = { ...process.env }; delete env.AGAT_CLASSIFIER_API_KEY;
      execFile(process.execPath, ["--import", "tsx", "scripts/qualify-data-policy.ts", "--endpoint", endpoint,
        "--model", "SYNTHETIC_TEST_PROVIDER", "--repeats", "2", "--output", output], { cwd: root, env, timeout: 30_000 }, (error, _stdout, stderr) => {
        if (error && (error.code !== 1 || stderr)) { reject(new Error(`Qualification harness failed: ${stderr}`)); return; }
        try { resolve({ code: error ? 1 : 0, report: JSON.parse(fs.readFileSync(output, "utf8")) }); }
        catch (failure) { reject(failure); }
      });
    });
    const correct = await run("correct.json");
    assert.equal(correct.code, 0);
    assert.equal(correct.report.status, "passed");
    assert.equal(correct.report.results.length, 24);
    const original = fs.readFileSync(path.join(directory, "correct.json"));
    await assert.rejects(run("correct.json"), /Use a new qualification report/);
    assert.deepEqual(fs.readFileSync(path.join(directory, "correct.json")), original);
    const prompt = path.join(directory, "reserved.prompt.txt");
    fs.writeFileSync(prompt, "existing");
    await assert.rejects(run("reserved.json"), /Use a new qualification report/);
    assert.equal(fs.readFileSync(prompt, "utf8"), "existing");
    const real = path.join(directory, "real");
    fs.mkdirSync(real);
    fs.symlinkSync(real, path.join(directory, "linked"), "dir");
    await assert.rejects(run("linked/attempt.json"), /Use real directories/);
    assert.deepEqual(fs.readdirSync(real), []);
    ambiguous = true;
    const duplicate = await run("ambiguous.json");
    assert.equal(duplicate.code, 1);
    assert.equal(duplicate.report.status, "failed");
    assert.equal(duplicate.report.results.length, correct.report.results.length);
    for (const item of duplicate.report.results) {
      assert.equal(item.classifierValid, false);
      assert.equal(item.classifierPassed, false);
      assert.equal(item.cloudAllowed, false);
    }
    ambiguous = false;
    alwaysPublic = true;
    const incorrect = await run("always-public.json");
    assert.equal(incorrect.code, 1);
    assert.equal(incorrect.report.status, "failed");
    const sensitive = incorrect.report.results.filter(item => item.expectedCategories.length);
    assert.ok(sensitive.length > 0);
    assert.ok(sensitive.every(item => item.routePassed && !item.classifierPassed && !item.passed));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
