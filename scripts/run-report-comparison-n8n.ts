import assert from "node:assert/strict";
import {image} from "./lib/report-comparison-workflow.js";
import {driver, version, withWorkflow, workflowHash} from "./lib/report-comparison-n8n.js";
import {comparisonCases, protocol, requestFor, sha} from "./lib/report-comparison-cases.js";
import {exactAnswer} from "./lib/report-comparison-answer.js";

async function checkInstallation() {
  // Disjoint from all scored cases. Check negative subtraction and a
  // missing period with source cells in reverse physical order.
  const csv = "Отдел,Месяц,Заявки\nСклад,Январь,70\nСбыт,Февраль,40\nСбыт,Январь,30\n";
  await withWorkflow(csv, async (_setup, execute) => {
    for (const group of ["Сбыт", "Склад", "Сервис"]) {
      const query = requestFor({question:"Сколько заявок?", instruction:"Вычти февраль из января.",
        table:{sheet:"CSV", groupColumn:"Отдел", group, periodColumn:"Месяц", firstPeriod:"Январь", secondPeriod:"Февраль",
          valueColumn:"Заявки", operation:"difference"}});
      const result = await execute(query);
      assert.equal(result.status, "success");
      assert.deepEqual(result.answer, group === "Сбыт"
        ? {status:"ready", operation:"difference", operands:[30,40], cells:["C4","C3"], result:-10}
        : {status:"insufficient"});
    }
  });
  console.log("Checked n8n import, arithmetic and two refusals.");
}

async function measure() {
  const {csv, tasks, sourceSha256, casesSha256, planSha256} = comparisonCases();
  let failures = 0;
  await withWorkflow(csv, async (setupMs, execute) => {
    console.log(JSON.stringify({suite:"comparison-n8n", planSha256, casesSha256, sourceSha256,
      version, image, profile:workflowHash, driver:sha(driver), setupMs, humanReview:false, attemptsPerCase:protocol.repetitions}));
    for (let trial = 1; trial <= protocol.repetitions; trial++) {
      for (const task of tasks) {
        const {requestId, inputSha256, runId, status, elapsedMs, answer} = await execute(requestFor(task));
        const passed = status === "success" && exactAnswer(task, answer);
        console.log(JSON.stringify({id:task.id, trial, requestId, inputSha256, profile:workflowHash, runId, status, elapsedMs, answer, passed}));
        if (!passed) failures++;
      }
    }
  });
  console.log(JSON.stringify({completedSeries:planSha256, profiles:[workflowHash], failures}));
  if (failures) process.exitCode = 2;
}

const [mode, ...extra] = process.argv.slice(2);
if (extra.length || !["--check", "--measure"].includes(mode ?? "")) {
  throw new Error("Use --check or --measure");
}
if (mode === "--check") await checkInstallation();
else await measure();
