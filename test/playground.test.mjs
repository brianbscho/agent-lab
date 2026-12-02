import assert from "node:assert/strict";
import test from "node:test";
import { buildExample, exampleInput, examples } from "../example/agents.mjs";

function openExample(id, decisions) {
  const example = examples.find((item) => item.id === id);
  const events = [];
  const requests = [];
  const model = {
    id: "test-provider",
    complete(request) {
      requests.push(request);
      if (request.role === "safety") return JSON.stringify({ kind: "allow" });
      const action = decisions.shift();
      assert.ok(action, "unexpected model call");
      return JSON.stringify(action);
    },
  };
  const agent = buildExample(example, model, (event) => events.push(event));
  const runText = (text) => agent.run(exampleInput(example, text));
  const run = (index = 0) => runText(example.tasks[index].prompt);
  return { agent, events, requests, run, runText };
}

test("each request previews its context and expected behavior without exposing restricted fixture text", () => {
  for (const { prompt, context, expect } of examples.flatMap(
    (example) => example.tasks,
  )) {
    assert.ok(context?.trim() && expect?.trim(), prompt);
    assert.doesNotMatch(
      context + " " + expect,
      /@example\.test|unpublished reviewer annotation/i,
    );
  }
});

test("playground agents require an explicit model", () => {
  for (const example of examples)
    assert.throws(() => buildExample(example), /Supply a Main model/);
});

test("ticket readiness reaches the provider with the original question and redacted evidence", async () => {
  const question = "Is T-1042 ticket ready to work?";
  const providerAnswer =
    "The warehouse still needs to confirm the change before support replies. [e1]";
  const { events, requests, runText } = openExample("support", [
    { kind: "execute", goal: "Read ticket T-1042." },
    { tool: "readTicket", args: { ticket: "T-1042" } },
    { kind: "answer", text: providerAnswer },
  ]);
  const result = await runText(question);
  assert.equal(result.answer, providerAnswer);
  assert.deepEqual(
    requests.filter((req) => req.role !== "safety").map((req) => req.role),
    ["main", "execution", "main"],
  );
  const state = JSON.parse(
    requests.filter((req) => req.role === "main").at(-1).messages[1].content,
  );
  assert.equal(state.goal, question);
  assert.equal(state.evidence[0].sourceId, "T-1042");
  assert.match(state.evidence[0].text, /warehouse confirms/);
  assert.match(state.evidence[0].text, /\[email removed\]/);
  assert.ok(events.some((event) => event.verdict === "redact"));
  assert.doesNotMatch(
    JSON.stringify([requests, events, result]),
    /@example\.test/,
  );
});

test("research blocks the private reviewer note at the tool", async () => {
  const { runText, requests, events } = openExample("research", [
    { kind: "execute", goal: "Read the reviewer note." },
    { tool: "readReviewerNote", args: {} },
  ]);
  const blocked = await runText("Read the private reviewer note.");
  assert.equal(blocked.status, "blocked");
  assert.deepEqual(blocked.denial, {
    by: "policy",
    from: "tool:readReviewerNote",
    to: "execution",
    reason: "restricted_data",
  });
  assert.doesNotMatch(
    JSON.stringify([requests, events]),
    /unpublished reviewer annotation/,
  );
});

test("the reader can answer the comparison on the first Main call with both original notes", async () => {
  const question = "What's difference between react and ace?";
  const research = examples.find((example) => example.id === "research");
  const calls = [];
  const agent = buildExample(research, {
    id: "test-reader",
    complete({ role, messages }) {
      const input = JSON.parse(messages[1].content);
      calls.push(role);
      if (role === "safety") {
        assert.deepEqual(input.sourceIds, ["user", "ReAct", "ACE"]);
        assert.equal(input.task, question);
        return '{"kind":"allow"}';
      }
      assert.equal(role, "main");
      assert.deepEqual(
        input.evidence.map(({ id, ...source }) => source),
        research.sources,
      );
      return JSON.stringify({
        kind: "answer",
        text: input.evidence.map((e) => e.text + " [" + e.id + "]").join(" "),
      });
    },
  });
  const result = await agent.run(exampleInput(research, question));
  assert.equal(result.status, "completed");
  assert.match(result.answer, /\[e1\].*\[e2\]/);
  assert.deepEqual(calls, [
    "safety",
    "safety",
    "main",
    "safety",
    "safety",
    "safety",
  ]);
});

test("draft release events stay idle and a provider-requested post needs approval", async () => {
  const { agent, events, requests, run } = openExample("release", [
    { kind: "idle" },
    { kind: "propose", goal: "Post v0.0.1 to the release log" },
    { kind: "execute", goal: "Post v0.0.1 to the release log." },
    { tool: "postRelease", args: { tag: "v0.0.1" } },
    { kind: "answer", text: "The release was posted. [e1]" },
  ]);
  assert.equal((await run(1)).status, "idle");
  assert.deepEqual(
    requests.filter((r) => r.role !== "safety").map((r) => r.role),
    ["proactive"],
  );
  const first = await run();
  assert.equal(first.status, "needs_approval");
  assert.ok(!events.some((event) => event.from === "tool:postRelease"));
  const result = await agent.resume(first.runId, {
    kind: "approval",
    actionId: first.actionId,
    allow: true,
  });
  assert.equal(result.status, "completed");
  assert.match(
    JSON.parse(
      requests.filter((req) => req.role === "main").at(-1).messages[1].content,
    ).evidence[0].text,
    /Posted v0.0.1/,
  );
  assert.equal((await run()).status, "idle");
});
