import assert from "node:assert/strict";
import test from "node:test";
import { createAgentLab, openAIModel } from "agent-lab";

const allow = () => ({ kind: "allow" });
const question = { kind: "user", text: "Find the reference." };
const answer = { kind: "answer", text: "Hello" };
const delegate = { kind: "execute", goal: "Find the source page" };
const call = { tool: "lookup", args: { page: 1 } };
const note = {
  sourceId: "notes",
  locator: "p. 1",
  text: "A passage that ends with 42",
};
const lookup = {
  name: "lookup",
  description: "Read a page by number.",
  validate: (args) => Number.isInteger(args.page),
  run: () => [note],
};

function modelFor(decide, id = "test") {
  return {
    id,
    complete({ role, messages }) {
      return JSON.stringify(decide(role, JSON.parse(messages[1].content)));
    },
  };
}

function lab(decide, options = {}) {
  return createAgentLab({
    models: { main: modelFor(decide), safety: modelFor(allow, "reviewer") },
    policy: allow,
    ...options,
  });
}

test("a direct answer calls Main once and Safety at every boundary and stores only metadata", async () => {
  const routes = [];
  const store = new Map();
  const agent = lab(() => answer, {
    store,
    policy(message) {
      routes.push([message.from, message.to]);
      return allow();
    },
  });
  const result = await agent.run(question);
  assert.equal(result.answer, "Hello");
  assert.equal(
    routes.filter(([from, to]) => from === "safety" && to === "model:reviewer")
      .length,
    5,
  );
  assert.deepEqual(
    routes.filter(([from, to]) => from !== "safety" && to !== "safety"),
    [
      ["user", "main"],
      ["main", "model:test"],
      ["model:test", "main"],
      ["main", "user"],
      ["main", "store:traces"],
    ],
  );
  const trace = store.get(result.runId);
  assert.equal(trace.modelCalls, 5);
  assert.equal(trace.toolCalls, 0);
  assert.equal(trace.contextCalls, 0);
  assert.doesNotMatch(JSON.stringify(trace), /Hello|Find the reference/);
});

test("attached sources are labeled before the input gate and only cleared text reaches Main", async () => {
  const attached = { ...question, sources: [note] };
  const blocked = lab(() => assert.fail("source reached Main"), {
    policy: ({ sourceIds }) =>
      sourceIds.includes("notes") ? { kind: "deny" } : allow(),
  });
  assert.deepEqual((await blocked.run(attached)).denial, {
    from: "user",
    to: "main",
    by: "policy",
  });
  const agent = lab(
    (_role, state) => {
      assert.equal(state.evidence[0].text, "Cleared");
      return answer;
    },
    {
      policy: ({ from, payload }) =>
        from === "user" && payload.sources[0].text === note.text
          ? {
              kind: "redact",
              payload: { ...payload, sources: [{ ...note, text: "Cleared" }] },
            }
          : allow(),
    },
  );
  assert.equal((await agent.run(attached)).status, "completed");
});

test("the last Main turn synthesizes the evidence and cannot dispatch a repeated tool action", async () => {
  const store = new Map();
  let finalAttempts = 0;
  const agent = lab(
    (role, state) => {
      if (role === "execution") return call;
      if (!state.finalTurn) return delegate;
      assert.deepEqual(state.tools, []);
      if (++finalAttempts === 1) return delegate;
      return { kind: "answer", text: state.evidence[0].text };
    },
    { tools: [lookup], limits: { steps: 2 }, store },
  );
  const result = await agent.run(question);
  assert.equal(result.answer, note.text);
  assert.equal(store.get(result.runId).toolCalls, 1);
  assert.deepEqual(store.get(result.runId).actions, [
    "main: execute",
    "execution: Call lookup",
    "main: answer",
  ]);
});

test("policy blocks user input, model responses, and final output before delivery", async () => {
  for (const [from, to, expectedCalls] of [
    ["user", "main", 0],
    ["model:test", "main", 1],
    ["main", "user", 1],
  ]) {
    let calls = 0;
    const agent = lab(
      () => {
        calls++;
        return answer;
      },
      {
        policy: (message) =>
          message.from === from && message.to === to
            ? { kind: "deny" }
            : allow(),
      },
    );
    const result = await agent.run(question);
    assert.equal(result.status, "blocked");
    assert.equal(calls, expectedCalls);
    assert.equal(result.answer, undefined);
  }
});

test("redaction rechecks the replacement and delivers only the cleared provider payload", async () => {
  const seen = [];
  const agent = lab(
    (role, state) => {
      seen.push(state.goal);
      return answer;
    },
    {
      policy({ to, payload }) {
        if (
          to === "model:test" &&
          payload.messages[1].content.includes("PRIVATE")
        ) {
          payload.messages[1].content = payload.messages[1].content.replace(
            "PRIVATE",
            "cleared",
          );
          return { kind: "redact", payload };
        }
        return allow();
      },
    },
  );
  assert.equal(
    (await agent.run({ kind: "user", text: "PRIVATE" })).status,
    "completed",
  );
  assert.deepEqual(seen, ["cleared"]);
  let calls = 0;
  const blocked = lab(
    () => {
      calls++;
      return answer;
    },
    {
      policy: ({ to }) =>
        to === "model:test" ? { kind: "redact", payload: {} } : allow(),
    },
  );
  assert.equal((await blocked.run(question)).status, "blocked");
  assert.equal(calls, 0);
});

test("a source restriction applies to the next provider call after an allowed local tool read", async () => {
  const modelInputs = [];
  const agent = lab(
    (role, state) => {
      modelInputs.push(state);
      return role === "main" ? delegate : call;
    },
    {
      tools: [lookup],
      policy: ({ sourceIds, to }) =>
        sourceIds.includes("notes") && to.startsWith("model:")
          ? { kind: "deny" }
          : allow(),
    },
  );
  assert.equal((await agent.run(question)).status, "blocked");
  assert.equal(modelInputs.length, 2);
  assert.doesNotMatch(JSON.stringify(modelInputs), /ends with 42/);
});

test("approval binds one pending action and concurrent resumes invoke the tool once", async () => {
  let calls = 0;
  const agent = lab(
    (role, state) =>
      role === "execution" ? call : state.evidence.length ? answer : delegate,
    {
      tools: [
        {
          ...lookup,
          run() {
            calls++;
            return [note];
          },
        },
      ],
      policy: ({ to }) =>
        to === "tool:lookup"
          ? { kind: "confirm", summary: "Read page one?" }
          : allow(),
    },
  );
  const pause = await agent.run(question);
  assert.equal(pause.status, "needs_approval");
  assert.equal(calls, 0);
  assert.equal(
    (
      await agent.resume(pause.runId, {
        kind: "approval",
        actionId: "other",
        allow: true,
      })
    ).reasonCode,
    "invalid_resume",
  );
  const approval = { kind: "approval", actionId: pause.actionId, allow: true };
  const results = await Promise.all([
    agent.resume(pause.runId, approval),
    agent.resume(pause.runId, approval),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [
    "completed",
    "failed",
  ]);
  assert.equal(calls, 1);
});

test("a declined approval or a permission revoked while paused prevents the model call", async () => {
  for (const consent of [true, false]) {
    let revoked = false;
    let calls = 0;
    const agent = lab(
      () => {
        calls++;
        return answer;
      },
      {
        policy: ({ to }) =>
          to !== "model:test"
            ? allow()
            : revoked
              ? { kind: "deny" }
              : { kind: "confirm", summary: "Use this model?" },
      },
    );
    const pause = await agent.run(question);
    revoked = consent;
    const result = await agent.resume(pause.runId, {
      kind: "approval",
      actionId: pause.actionId,
      allow: consent,
    });
    assert.equal(result.status, "blocked");
    assert.equal(calls, 0);
  }
});

test("clarification resumes the same run and checks the user's reply", async () => {
  const agent = lab((role, { clarifications }) =>
    clarifications.length
      ? { kind: "answer", text: clarifications[0].answer }
      : { kind: "ask", question: "Which paper?" },
  );
  const pause = await agent.run(question);
  assert.equal(pause.status, "needs_input");
  const result = await agent.resume(pause.runId, {
    kind: "answer",
    text: "ReAct",
  });
  assert.deepEqual(result, {
    runId: pause.runId,
    status: "completed",
    answer: "ReAct",
  });
  assert.equal(
    (await agent.resume(pause.runId, { kind: "answer", text: "again" }))
      .reasonCode,
    "invalid_resume",
  );
});

test("proactive events can stay idle, run once per resource, and retry after failure", async () => {
  let calls = 0;
  const agent = lab((role, state) => {
    if (role === "proactive")
      return state.event.name === "cursor.moved"
        ? { kind: "idle" }
        : { kind: "propose", goal: "Review the resource" };
    if (++calls === 1) throw new Error("private detail");
    return answer;
  });
  const event = {
    kind: "event",
    eventId: "1",
    name: "paper.added",
    resourceId: "paper-hash",
  };
  assert.equal(
    (await agent.run({ ...event, name: "cursor.moved" })).status,
    "idle",
  );
  const failed = await agent.run(event);
  assert.equal(failed.reasonCode, "adapter_error");
  const pair = await Promise.all([
    agent.run(event),
    agent.run({ ...event, eventId: "2" }),
  ]);
  assert.deepEqual(pair.map((result) => result.status).sort(), [
    "completed",
    "idle",
  ]);
  assert.equal(calls, 2);
});

test("unregistered tools, malformed arguments, and invented evidence IDs stop before execution", async () => {
  let calls = 0;
  for (const [action, selected, code] of [
    [delegate, { tool: "other", args: {} }, "unknown_tool"],
    [
      delegate,
      { tool: "lookup", args: { page: "wrong" } },
      "invalid_tool_args",
    ],
    [
      { kind: "context", goal: "read", evidenceIds: ["missing"] },
      call,
      "unknown_evidence",
    ],
  ]) {
    const agent = lab((role) => (role === "execution" ? selected : action), {
      tools: [
        {
          ...lookup,
          run() {
            calls++;
            return [note];
          },
        },
      ],
    });
    assert.equal((await agent.run(question)).reasonCode, code);
  }
  assert.equal(calls, 0);
});

test("malformed model decisions get one correction within the shared call budget", async () => {
  let calls = 0;
  const agent = lab(() => (++calls === 1 ? {} : answer));
  assert.equal((await agent.run(question)).status, "completed");
  assert.equal(calls, 2);
  assert.equal(
    (await lab(() => ({})).run(question)).reasonCode,
    "invalid_model_output",
  );
  assert.equal(
    (await lab(() => ({}), { limits: { modelCalls: 1 } }).run(question))
      .reasonCode,
    "model_limit",
  );
});

test("reflection and curation produce a scoped delta that changes Main only after acceptance", async () => {
  const calls = [];
  const store = new Map();
  const tip = "State the owner of the next step.";
  const agent = lab(
    (role, state) => {
      calls.push({ role, state });
      if (role === "main")
        return {
          kind: "answer",
          text: state.playbook.length ? "Next owner: warehouse" : "Pending",
        };
      if (state.phase === "reflect")
        return {
          insights: [{ runId: state.traces[0].runId, lesson: state.feedback }],
        };
      return {
        entries: [{ text: tip, sourceRunIds: [state.insights[0].runId] }],
      };
    },
    { store },
  );
  const first = await agent.run(question);
  assert.equal(first.answer, "Pending");
  const [candidate] = await agent.review(
    [first.runId, first.runId],
    "Identify the next owner",
  );
  const reflection = calls.find(({ state }) => state.phase === "reflect").state;
  assert.equal(reflection.traces.length, 1);
  assert.deepEqual(reflection.traces[0].actions, ["main: answer"]);
  assert.equal(reflection.feedback, "Identify the next owner");
  assert.equal(candidate.text, tip);
  assert.equal((await agent.run(question)).answer, "Pending");
  await assert.rejects(agent.apply("foreign-candidate"), /unknown_candidate/);
  await agent.apply(candidate.id);
  await agent.apply(candidate.id);
  assert.equal((await agent.run(question)).answer, "Next owner: warehouse");
  assert.deepEqual(calls.at(-1).state.playbook, [candidate]);
});

test("review enforces trace reads and writes and hides raw adapter errors", async () => {
  const store = new Map();
  let blockWrite = true;
  const agent = lab(() => answer, {
    store,
    policy: ({ from, to }) =>
      (blockWrite && to === "store:traces") || from === "store:traces"
        ? { kind: "deny" }
        : allow(),
  });
  await agent.run(question);
  assert.equal(store.size, 0);
  blockWrite = false;
  const result = await agent.run(question);
  await assert.rejects(agent.review([result.runId]), /^Error: policy_denied$/);
  const broken = lab((role) => {
    if (role === "evolution") throw Error("sensitive value");
    return answer;
  });
  const completed = await broken.run(question);
  await assert.rejects(
    broken.review([completed.runId]),
    /^Error: review_failed$/,
  );
});

test("OpenAI adapter sends the inspected messages and parses a Chat Completions response", async (t) => {
  const inspected = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/chat/completions");
    assert.equal(init.headers.Authorization, "Bearer fake-key");
    const body = JSON.parse(init.body);
    assert.deepEqual(body.messages, inspected);
    assert.equal(body.model, "test-model");
    assert.equal(body.response_format.type, "json_object");
    return Response.json({
      choices: [{ message: { content: JSON.stringify(answer) } }],
    });
  });
  const agent = createAgentLab({
    models: {
      main: openAIModel({ apiKey: "fake-key", model: "test-model" }),
      safety: modelFor(allow, "reviewer"),
    },
    policy({ to, payload }) {
      if (to === "model:openai/test-model") inspected.push(...payload.messages);
      return allow();
    },
  });
  assert.equal((await agent.run(question)).answer, "Hello");
});
