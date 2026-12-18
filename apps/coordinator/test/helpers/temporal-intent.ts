import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import type {WorkflowHandle} from "@temporalio/client";
import type {AgatStore} from "../../src/database.js";
import type {ProcessRuntime} from "../../src/process-runtime.js";
import {eventually, within} from "./temporal.js";

const goal = "use the approved annual register";
const withdrawn = "which obsolete section?";
const lateAnswer = "invalid old section";
const question = "which fiscal period?";
const answer = "the previous full year";
const reason = "the period is absent from the register";
export const guidance = {goal, clarifications: [{question, answer}]};

export function allowOriginalWrite(store: AgatStore) {
  const serverId = String(store.listMcpServers()[0]!.id);
  store.setMcpToolPolicy(serverId, "send", "allow");
  const policy = {
    ...store.getMcpPolicySnapshot("default").document, name: "original-allow",
    rules: [{id: "allow_send", description: "fixture",
      match: {serverNamespaces: ["audit"], toolPatterns: ["send"], risks: ["unknown", "write"]},
      decision: {tier: "elevated", effect: "allow", approvals: 0}}],
  };
  const preview = store.previewMcpPolicy(policy, "default");
  store.activateMcpPolicy(policy, preview.baseSha256, "default", {subject: "designer", display: "Designer"});
}

export function checkGuidedPrompt(messages: Array<{role: string; content: unknown}>) {
  const guided = messages.filter(message => JSON.stringify(message.content)?.includes(goal));
  assert.equal(guided.length, 1);
  assert.equal(guided[0]!.role, "user");
  const text = guided[0]!.content;
  assert.equal(typeof text, "string");
  assert.deepEqual(JSON.parse(String(text).split("\n").at(-1)!), guidance);
  const lastTool = messages.map(message => message.role).lastIndexOf("tool");
  assert.ok(lastTool >= 0 && messages.indexOf(guided[0]!) > lastTool);
  for (const old of [withdrawn, lateAnswer]) assert.ok(!JSON.stringify(messages).includes(old));
}

export function intervention(instanceId: string, stageId: string, handle: WorkflowHandle, runtime: ProcessRuntime,
  post: (route: string, payload: object, expected: number) => Promise<unknown>) {
  const path = "process-instances/" + instanceId + "/intent/commands";
  const ids: string[] = [];
  const expectedWakes: string[] = [];
  const wakes: Array<{owner: string; id: string | undefined; done: Promise<void>}> = [];
  function observe(client: ProcessRuntime) {
    const notify = client.notifyProcess.bind(client);
    client.notifyProcess = (owner, reason, id) => {
      const done = notify(owner, reason, id);
      if (reason === "process.intent.changed") wakes.push({owner, id, done});
      return done;
    };
  }
  observe(runtime);
  const command = (expectedRevision: number, kind: string, extra = {}) =>
    ({stageId, version: 1, commandId: randomUUID(), expectedRevision, kind, ...extra});
  const first = command(0, "ask", {question: withdrawn, reason, ttlSeconds: 3600});
  const second = command(3, "ask", {question, reason, ttlSeconds: 3600});
  const resume = command(5, "resume");
  const submit = async (input: ReturnType<typeof command>, expected: number, status: string, duplicate = false) => {
    const response = await post(path, input, expected) as {
      receipt: {status: string; reason: string | null; commandId: string; revision: number | null};
      duplicate: boolean;
    };
    assert.equal(response.duplicate, duplicate);
    const {receipt} = response;
    assert.equal(receipt.commandId, input.commandId);
    assert.equal(receipt.status, status);
    if (expected !== 409) {
      assert.equal(receipt.revision, input.expectedRevision + 1);
      const id = "intent-v1-" + createHash("sha256")
        .update(JSON.stringify(["default", instanceId, input.commandId])).digest("hex");
      if (!duplicate) ids.push(id);
      expectedWakes.push(id);
    }
    return receipt;
  };
  // The coordinator returns after commit. Wait for actual Temporal events, not the HTTP reply.
  async function delivered() {
    assert.deepEqual(wakes.map(({owner, id}) => [owner, id]), expectedWakes.map(id => [instanceId, id]));
    const deadline = Date.now() + 12_000;
    await within(Promise.all(wakes.map(wake => wake.done)), "Temporal notification was not acknowledged", 10_000);
    await eventually(async () => {
      const events = (await handle.client.withDeadline(deadline, () => handle.fetchHistory())).events ?? [];
      return ids.every(id => events.some(event => event.workflowExecutionUpdateCompletedEventAttributes?.meta?.updateId === id));
    }, "accepted intent did not reach the workflow", Math.max(1, deadline - Date.now()));
  }
  return {
    async pauseAndAsk() {
      await submit(first, 200, "applied");
      await submit(command(1, "pause"), 200, "applied");
      await submit(command(2, "steer", {goal}), 200, "applied");
      await submit(second, 200, "applied");
      await delivered();
    },
    async afterRestart(store: AgatStore, client: ProcessRuntime) {
      assert.notEqual(client, runtime);
      observe(client);
      const view = () => store.getProcessIntent(instanceId)!;
      assert.equal(view().mode, "waiting");
      assert.equal(view().question?.id, second.commandId);
      assert.equal(view().checkpointRevision, 1);
      await submit(second, 200, "applied", true);
      const late = await submit(command(4, "answer", {questionId: first.commandId, answer: lateAnswer}), 409, "stale");
      assert.equal(late.reason, "question_changed");
      assert.equal(view().revision, 4);
      await submit(command(4, "answer", {questionId: second.commandId, answer}), 200, "applied");
      assert.equal(view().mode, "paused");
      await submit(resume, 202, "accepted");
      await delivered();
      await submit(resume, 202, "accepted", true);
      await delivered();
      assert.equal(view().resuming, true);
      assert.equal(view().appliedRevision, 5);
    },
    async whileApproving(store: AgatStore) {
      assert.equal(store.getProcessIntent(instanceId)?.appliedRevision, 6);
      await submit(resume, 200, "applied", true);
      const blocked = await submit(command(6, "steer", {goal: "another goal"}), 409, "rejected");
      assert.equal(blocked.reason, "effect_pending");
      await delivered();
    },
    verify(history: Awaited<ReturnType<WorkflowHandle["fetchHistory"]>>) {
      const accepted: string[] = [];
      const completed: string[] = [];
      for (const event of history.events ?? []) {
        const request = event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest;
        const id = request?.meta?.updateId;
        const args = (request?.input?.args?.payloads ?? []).map(arg => Buffer.from(arg.data!).toString("utf8"));
        if (id?.startsWith("intent-v1-") || args.some(arg => arg.includes("process.intent.changed"))) {
          assert.ok(id);
          accepted.push(id);
          assert.equal(request?.input?.name, "processChangedV1");
          assert.deepEqual(args, [JSON.stringify("process.intent.changed")]);
        }
        const completion = event.workflowExecutionUpdateCompletedEventAttributes;
        const done = completion?.meta?.updateId;
        if (done?.startsWith("intent-v1-")) {
          completed.push(done);
          assert.ok(!completion?.outcome?.failure);
          const values = completion?.outcome?.success?.payloads ?? [];
          assert.equal(values.length, 1);
          const response = JSON.parse(Buffer.from(values[0]!.data!).toString("utf8"));
          assert.equal(response.reason, "process.intent.changed");
          assert.ok(Number.isInteger(response.acceptedRevision) && response.acceptedRevision > 0);
        }
        const signal = event.workflowExecutionSignaledEventAttributes?.input?.payloads ?? [];
        assert.ok(signal.every(arg => !Buffer.from(arg.data!).toString().includes("process.intent.changed")));
      }
      assert.equal(wakes.length, 9);
      assert.equal(new Set(ids).size, 6);
      assert.deepEqual(accepted.sort(), [...ids].sort());
      assert.deepEqual(completed.sort(), [...ids].sort());
    },
  };
}
