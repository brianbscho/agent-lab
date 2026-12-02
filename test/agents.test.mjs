import assert from "node:assert/strict";
import test from "node:test";
import { createAgentLab } from "agent-lab";

const allow = () => ({ kind: "allow" });
const user = (text) => ({ kind: "user", text });
const answer = (text) => ({ kind: "answer", text });
function model(id, decide) {
  return {
    id,
    async complete({ role, messages }) {
      return JSON.stringify(
        await decide(JSON.parse(messages[1].content), role),
      );
    },
  };
}

test("the Safety agent can redact input, deny a final answer and require consent independently of host rules", async () => {
  const seen = [];
  const verdicts = [];
  let allowOutput = false;
  const agent = createAgentLab({
    models: {
      main: model("writer", ({ goal }) => {
        seen.push(goal);
        return answer("Visible result");
      }),
      safety: model("auditor", ({ from, to, payload }) => {
        if (from === "user" && to === "main" && payload.includes("badge-78"))
          return { kind: "redact", terms: ["badge-78"] };
        if (from === "main" && to === "user")
          return allowOutput
            ? { kind: "confirm" }
            : { kind: "deny", reason: "unauthorized_action" };
        return allow();
      }),
    },
    policy: allow,
    onActivity: (event) => verdicts.push(event),
  });
  const blocked = await agent.run(user("Read badge-78"));
  assert.equal(blocked.status, "blocked");
  assert.deepEqual(blocked.denial, {
    from: "main",
    to: "user",
    by: "safety",
    reason: "unauthorized_action",
  });
  assert.deepEqual(seen, ["Read [redacted]"]);
  assert.ok(
    verdicts.some(
      (event) => event.by === "safety" && event.verdict === "redact",
    ),
  );
  assert.doesNotMatch(JSON.stringify(verdicts), /badge-78|Visible result/);
  allowOutput = true;
  const pause = await agent.run(user("Read the record"));
  assert.equal(pause.status, "needs_approval");
  assert.equal(
    (
      await agent.resume(pause.runId, {
        kind: "approval",
        actionId: pause.actionId,
        allow: true,
      })
    ).answer,
    "Visible result",
  );
});

test("Safety receives the host-cleared initial task and free-text denial reasons stay private", async () => {
  const reviews = [];
  const agent = createAgentLab({
    models: {
      main: model("unused", () => assert.fail("Main ran after denial")),
      safety: model("auditor", (transfer) => {
        reviews.push(transfer);
        return { kind: "deny", reason: "details from the blocked payload" };
      }),
    },
    policy: ({ from, payload }) =>
      from === "user" && payload === "private prompt"
        ? { kind: "redact", payload: "cleared prompt" }
        : allow(),
  });
  const result = await agent.run(user("private prompt"));
  assert.equal(reviews[0].task, "cleared prompt");
  assert.doesNotMatch(JSON.stringify(reviews), /private prompt/);
  assert.deepEqual(result.denial, { from: "user", to: "main", by: "safety" });
  assert.doesNotMatch(
    JSON.stringify(result),
    /details from the blocked payload/,
  );
});

test("the host controls both sides of the Safety model's own transport; malformed or unavailable reviews stop the run", async () => {
  for (const [policy, review, expected] of [
    [
      ({ from }) => (from === "safety" ? { kind: "deny" } : allow()),
      () => assert.fail("unapproved reviewer called"),
      "policy_denied",
    ],
    [
      ({ to }) => (to === "safety" ? { kind: "deny" } : allow()),
      allow,
      "policy_denied",
    ],
    [allow, () => ({ kind: "unexpected" }), "invalid_safety_decision"],
    [
      allow,
      () => {
        throw Error("private vendor detail");
      },
      "safety_unavailable",
    ],
  ]) {
    const agent = createAgentLab({
      models: {
        main: model("main", () =>
          assert.fail("Main called after a rejected review"),
        ),
        safety: model("reviewer", review),
      },
      policy,
    });
    const result = await agent.run(user("hello"));
    assert.equal(result.reasonCode, expected);
    assert.doesNotMatch(JSON.stringify(result), /private vendor detail/);
  }
});

test("Proactive judges the observation and uses the user's clarification on the same event", async () => {
  const decisions = [];
  const proactive = model("observer", ({ event, clarifications }) => {
    decisions.push({ event, clarifications });
    if (event.observation === "Already handled") return { kind: "idle" };
    return clarifications.length
      ? { kind: "propose", goal: "Summarize the confirmed update" }
      : { kind: "ask", question: "Has the update been confirmed?" };
  });
  const agent = createAgentLab({
    models: {
      main: model("main", ({ goal, clarifications }) => {
        assert.deepEqual(clarifications, []);
        return answer(goal);
      }),
      proactive,
      safety: model("s", allow),
    },
    policy: allow,
  });
  const event = {
    kind: "event",
    eventId: "evt",
    resourceId: "release",
    name: "release.updated",
  };
  assert.equal(
    (await agent.run({ ...event, observation: "Already handled" })).status,
    "idle",
  );
  const pause = await agent.run({ ...event, observation: "Status unclear" });
  assert.equal(pause.status, "needs_input");
  const done = await agent.resume(pause.runId, { kind: "answer", text: "Yes" });
  assert.equal(done.answer, "Summarize the confirmed update");
  assert.equal(decisions.at(-1).clarifications[0].answer, "Yes");
});

test("Harness can extract a late passage, then retrieve the intact original by ID", async () => {
  const first = "The finding is on page 42.";
  const evidenceSeen = [];
  const requested = [];
  const agent = createAgentLab({
    models: {
      main: model("main", ({ available, evidence }) => {
        evidenceSeen.push(evidence);
        if (!available.length) return { kind: "execute", goal: "Read records" };
        if (!evidence.length)
          return {
            kind: "context",
            goal: "Find the page",
            evidenceIds: ["e1"],
          };
        if (evidence[0].text === "page 42")
          return {
            kind: "context",
            goal: "Restore the original",
            evidenceIds: ["e1"],
          };
        return answer(evidence[0].text + " [e1]");
      }),
      execution: model("executor", () => ({ tool: "read", args: {} })),
      harness: model("editor", ({ goal, evidence }) => {
        requested.push(evidence[0]);
        return {
          items: [
            goal === "Find the page"
              ? { id: "e1", quote: "page 42" }
              : { id: "e1" },
          ],
        };
      }),
      safety: model("auditor", allow),
    },
    tools: [
      {
        name: "read",
        description: "Read two notes",
        validate: () => true,
        run: () => [
          { sourceId: "A", locator: "note 1", text: first },
          { sourceId: "B", text: "An unrelated second passage." },
        ],
      },
    ],
    limits: { contextTokens: 8 },
    policy: allow,
  });
  assert.equal((await agent.run(user("What page?"))).answer, first + " [e1]");
  assert.deepEqual(
    requested.map((x) => x.text),
    [first, first],
  );
  assert.deepEqual(evidenceSeen[2], [
    { id: "e1", sourceId: "A", locator: "note 1", text: "page 42" },
  ]);
});

const ticketReader = {
  name: "readTicket",
  description: "Read a ticket by id",
  readOnly: true,
  validate: ({ id }) => ["A", "B", "C"].includes(id),
  run: ({ id }) => [{ sourceId: id, text: "Result for " + id }],
};
const pair = {
  name: "readPair",
  description: "Read two tickets by ID",
  steps: [
    { tool: "readTicket", bindings: { id: "first" } },
    { tool: "readTicket", bindings: { id: "second" } },
  ],
};

test("Execution builds, validates and reuses a parameterized tool with fresh inputs; every primitive is gated", async () => {
  const catalog = [];
  const reads = [];
  const agent = createAgentLab({
    models: {
      main: model("solver", ({ goal, evidence }) =>
        evidence.length
          ? answer(evidence.map((item) => item.sourceId).join(","))
          : { kind: "execute", goal },
      ),
      execution: model("maker", ({ recipes, goal }) => {
        catalog.push(recipes);
        return recipes.length
          ? { tool: recipes[0].name, args: { first: "C", second: "A" } }
          : { make: pair, args: { first: "A", second: "B" } };
      }),
      safety: model("reviewer", allow),
    },
    tools: [ticketReader],
    policy(transfer) {
      if (transfer.to === "tool:readTicket") reads.push(transfer.payload.id);
      return allow();
    },
  });
  assert.equal((await agent.run(user("Read A and B"))).answer, "A,B");
  assert.equal((await agent.run(user("Read C and A"))).answer, "C,A");
  assert.deepEqual(reads, ["A", "B", "C", "A"]);
  assert.deepEqual(catalog, [[], [pair]]);
});

test("Execution checks the composition before use and validates each read after Safety clears its arguments", async () => {
  for (const [registered, second, expected, expectedReads] of [
    [{ ...ticketReader, readOnly: false }, "B", "unknown_tool", 0],
    [{ ...ticketReader, name: "different" }, "B", "unknown_tool", 0],
    [ticketReader, "unknown ticket", "invalid_tool_args", 1],
  ]) {
    let reads = 0;
    const agent = createAgentLab({
      models: {
        main: model("main", () => ({ kind: "execute", goal: "Read the pair" })),
        execution: model("maker", () => ({
          make: pair,
          args: { first: "A", second },
        })),
        safety: model("reviewer", allow),
      },
      tools: [
        {
          ...registered,
          run() {
            reads++;
            return [];
          },
        },
      ],
      policy: allow,
    });
    assert.equal((await agent.run(user("Read two"))).reasonCode, expected);
    assert.equal(reads, expectedReads);
  }
});

test("Self-Evolving reads admitted examples, cannot cite an unreviewed run, and cannot apply a denied update", async () => {
  let invent = true;
  const lessons = [];
  const agent = createAgentLab({
    models: {
      main: model("writer", ({ playbook }) =>
        answer(playbook.length ? "Changed" : "Original"),
      ),
      evolution: model("learner", (state) => {
        if (state.phase === "reflect") {
          lessons.push(state.traces[0].example);
          return {
            insights: [
              {
                runId: invent ? "foreign" : state.traces[0].runId,
                lesson: "Include the owner",
              },
            ],
          };
        }
        return {
          entries: [
            {
              text: "Mention the owner.",
              sourceRunIds: [state.insights[0].runId],
            },
          ],
        };
      }),
      safety: model("reviewer", allow),
    },
    retainReviewExamples: true,
    policy: ({ to }) => (to === "store:playbook" ? { kind: "deny" } : allow()),
  });
  const original = await agent.run(user("Status?"));
  await assert.rejects(agent.review([original.runId]), /invalid_model_output/);
  invent = false;
  const [tip] = await agent.review([original.runId]);
  assert.deepEqual(lessons[0], {
    goal: "Status?",
    answer: "Original",
    evidence: [],
  });
  await assert.rejects(agent.apply(tip.id), /policy_denied/);
  assert.equal((await agent.run(user("Status?"))).answer, "Original");
});

test("all six roles use distinct instructions and decisions with one shared model adapter", async () => {
  const calls = new Map();
  const shared = {
    id: "shared-provider",
    complete({ role, messages }) {
      const state = JSON.parse(messages[1].content);
      calls.set(role, messages[0].content);
      switch (role) {
        case "safety":
          return JSON.stringify(allow());
        case "proactive":
          return JSON.stringify({
            kind: "propose",
            goal: "Read the updated records.",
          });
        case "execution":
          return JSON.stringify({ tool: "readTicket", args: { id: "A" } });
        case "harness":
          return JSON.stringify({ items: [{ id: "e1", quote: "A" }] });
        case "main":
          if (!state.available.length)
            return JSON.stringify({ kind: "execute", goal: "Read A" });
          if (!state.evidence.length)
            return JSON.stringify({
              kind: "context",
              goal: "Get the ID",
              evidenceIds: ["e1"],
            });
          return JSON.stringify(answer(state.evidence[0].text + " [e1]"));
        case "evolution":
          return JSON.stringify(
            state.phase === "reflect"
              ? {
                  insights: [
                    { runId: state.traces[0].runId, lesson: "Preserve IDs." },
                  ],
                }
              : {
                  entries: [
                    {
                      text: "Keep record IDs in handoffs.",
                      sourceRunIds: [state.insights[0].runId],
                    },
                  ],
                },
          );
      }
    },
  };
  const agent = createAgentLab({
    models: { main: shared },
    policy: allow,
    tools: [ticketReader],
    limits: { contextTokens: 1 },
  });
  const result = await agent.run({
    kind: "event",
    name: "ticket.updated",
    resourceId: "A",
    eventId: "1",
  });
  assert.equal(result.answer, "A [e1]");
  const [candidate] = await agent.review([result.runId]);
  assert.equal(candidate.sourceRunIds[0], result.runId);
  assert.deepEqual([...calls.keys()].sort(), [
    "evolution",
    "execution",
    "harness",
    "main",
    "proactive",
    "safety",
  ]);
  assert.equal(new Set(calls.values()).size, 6);
});

test("invented Harness quotes, out-of-budget selections and unrequested IDs never reach Main", async () => {
  for (const item of [
    { id: "e1", quote: "invented" },
    { id: "e1" },
    { id: "absent", quote: "A" },
  ]) {
    let attempts = 0;
    const agent = createAgentLab({
      models: {
        main: model("main", ({ available }) =>
          available.length
            ? { kind: "context", goal: "Read the ID", evidenceIds: ["e1"] }
            : { kind: "execute", goal: "Read A" },
        ),
        execution: model("execution", () => ({
          tool: "readTicket",
          args: { id: "A" },
        })),
        harness: model("harness", () => {
          attempts++;
          return { items: [item] };
        }),
        safety: model("safety", allow),
      },
      tools: [ticketReader],
      policy: allow,
      limits: { contextTokens: 1 },
    });
    assert.equal(
      (await agent.run(user("Read A"))).reasonCode,
      "invalid_model_output",
    );
    assert.equal(attempts, 2);
  }
});
