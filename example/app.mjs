const $ = (id) => document.getElementById(id);
function element(tag, text = "", css = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = css;
  return node;
}
const symbols = {
  research: [
    "1111100",
    "1000100",
    "1011100",
    "1000110",
    "1111110",
    "0010010",
    "0011110",
  ],
  support: [
    "0111110",
    "1100011",
    "1000001",
    "1010101",
    "1000001",
    "0111110",
    "0100000",
  ],
  release: [
    "0001000",
    "0011100",
    "0111110",
    "1011101",
    "0011100",
    "0101010",
    "0001000",
  ],
};
function avatar(id) {
  const box = element("span", "", "avatar " + id);
  box.setAttribute("aria-hidden", "true");
  const grid = element("span", "", "pixels");
  for (const bit of symbols[id].join(""))
    grid.append(element("i", "", bit === "1" ? "on" : ""));
  box.append(grid);
  return box;
}

const sessions = new Map();
let examples = [];
let selected;
let busy = false;

function session(example = selected) {
  if (!sessions.has(example.id)) {
    sessions.set(example.id, {
      id: crypto.randomUUID(),
      events: [],
      completed: [],
      candidates: [],
      feedback: "",
      prompt: "",
    });
  }
  return sessions.get(example.id);
}

async function operate(command) {
  const state = session();
  const response = await fetch("/agent", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...command,
      example: selected.id,
      session: state.id,
    }),
  });
  if (!response.ok || !response.body) throw Error("Playground unavailable");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let partial = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (partial + value).split("\n");
      partial = lines.pop();
      for (const line of lines) {
        const message = JSON.parse(line);
        if (message.error) throw Error(message.error);
        if (Object.hasOwn(message, "result")) return message.result;
        state.events.push(message.event);
        paintTrace();
      }
    }
  } finally {
    reader.releaseLock();
  }
  throw Error("The run ended without a result");
}

function catalog() {
  $("catalog").replaceChildren(
    ...examples.map((example) => {
      const button = element("button", "", "agent-card");
      button.setAttribute("aria-pressed", String(example === selected));
      const copy = element("span", "", "card-copy");
      copy.append(
        element("strong", example.name),
        element("small", example.policyName),
      );
      button.append(avatar(example.id), copy, element("span", "›", "chevron"));
      button.disabled = busy;
      button.onclick = () => select(example);
      return button;
    }),
  );
}

function tab(setup) {
  $("setup-tab").setAttribute("aria-pressed", String(setup));
  $("trace-tab").setAttribute("aria-pressed", String(!setup));
  $("setup-view").hidden = !setup;
  $("trace-view").hidden = setup;
}

function showRequestContext() {
  const text = session().prompt.trim();
  const preset = selected.tasks.find((item) => item.prompt === text);
  const context = preset?.context ?? selected.customContext;
  const expectation =
    preset?.expect ??
    "Main may answer directly or look up evidence for your request. Follow its choices in the execution trace.";
  if ($("request-context").textContent !== context)
    $("request-context").textContent = context;
  if ($("request-expectation").textContent !== expectation)
    $("request-expectation").textContent = expectation;
}

function select(example) {
  selected = example;
  const state = session();
  catalog();
  $("avatar").replaceChildren(avatar(example.id));
  $("agent-name").textContent = example.name;
  $("purpose").textContent = example.purpose;
  $("rule").textContent = example.rule;
  $("prompt").value = state.prompt;
  $("prompt").placeholder = example.tasks[0].prompt;
  $("examples").open = false;
  $("suggestions").replaceChildren(
    ...example.tasks.map(({ prompt }) => {
      const button = element("button", prompt, "link-button");
      button.type = "button";
      button.onclick = () => {
        $("prompt").value = prompt;
        updatePrompt();
        $("examples").open = false;
        $("prompt").focus();
      };
      return button;
    }),
  );
  showRequestContext();
  $("tool-info").textContent = example.toolInfo;
  $("setup-code").textContent = example.setupCode;
  $("policy-code").textContent = example.policyCode;
  $("feedback").value = state.feedback;
  paint();
}

function paintTrace() {
  const { events } = session();
  $("empty").hidden = events.length > 0;
  $("trace-body").hidden = !events.length;
  const visible = $("all").checked
    ? events
    : events.filter(
        (item) =>
          item.kind === "decision" ||
          item.verdict !== "allow" ||
          (item.by === "safety" &&
            !item.to.startsWith("model:") &&
            !item.from.startsWith("model:")),
      );
  const decisions = events.filter((event) => event.kind === "decision").length;
  $("count").textContent =
    `${decisions} agent decision${decisions === 1 ? "" : "s"} · ${visible.length} of ${events.length} events`;
  const list = $("timeline");
  const follow = list.scrollHeight - list.clientHeight - list.scrollTop < 12;
  list.replaceChildren(
    ...visible.map((event) => {
      const decision = event.kind === "decision";
      const verdict = decision ? "decision" : event.verdict;
      const row = element("li", "", "event " + verdict);
      const copy = element("div");
      if (decision) {
        const names = {
          main: "Main",
          proactive: "Proactive",
          harness: "Harness",
          execution: "Specialized Execution",
          evolution: "Self-Evolving",
        };
        const actions = {
          execute: "Delegated a tool task",
          context: "Requested evidence from Harness",
          ask: "Asked for clarification",
          answer: "Prepared the answer",
          idle: "Chose to stay silent",
          propose: "Proposed a task for Main",
        };
        copy.append(
          element("strong", names[event.role]),
          element(
            "small",
            actions[event.action] ?? event.action,
            "event-detail",
          ),
        );
      } else {
        copy.append(
          element(
            "strong",
            event.by === "safety"
              ? "Safety reviewed the transfer"
              : "Host policy checked the transfer",
          ),
          element("code", `${event.from} → ${event.to}`),
        );
      }
      row.append(
        element("i", "", "event-dot"),
        copy,
        element("small", verdict, "verdict"),
      );
      return row;
    }),
  );
  if (follow && busy) list.scrollTop = list.scrollHeight;
}

const statusText = {
  completed: "Completed",
  idle: "Idle",
  needs_approval: "Awaiting approval",
  needs_input: "Needs input",
  failed: "Failed",
  blocked: "Blocked",
};
function paint() {
  const state = session();
  const result = state.result;
  const paused =
    result?.status === "needs_approval" || result?.status === "needs_input";
  $("status").textContent = busy
    ? state.reviewing
      ? "Reviewing"
      : "Running"
    : (statusText[result?.status] ?? "Ready");
  $("status").dataset.state = busy ? "running" : (result?.status ?? "ready");
  $("run").disabled = busy || paused || !state.prompt.trim();
  $("prompt").disabled = busy || paused;
  for (const button of $("suggestions").children)
    button.disabled = busy || paused;
  for (const button of $("catalog").children) button.disabled = busy;
  paintTrace();
  const outcome = $("outcome");
  outcome.replaceChildren();
  outcome.hidden = !result && !state.error;
  outcome.dataset.state = result?.status ?? "failed";
  if (result?.status === "completed") {
    outcome.append(element("h3", "Final answer"), element("p", result.answer));
    if (
      state.baseline?.prompt === state.prompt &&
      state.baseline.runId !== result.runId
    ) {
      const previous = element("details");
      previous.append(
        element("summary", "Answer before the playbook change"),
        element("p", state.baseline.answer),
      );
      outcome.append(previous);
    }
  } else if (result?.status === "needs_approval") {
    outcome.append(
      element("h3", "Approval required"),
      element("p", result.summary),
    );
    for (const [label, allow] of [
      ["Approve", true],
      ["Decline", false],
    ]) {
      const button = element(
        "button",
        label,
        allow ? "primary small" : "secondary small",
      );
      button.disabled = busy;
      button.onclick = () =>
        run({ kind: "approval", actionId: result.actionId, allow });
      outcome.append(button);
    }
  } else if (result?.status === "needs_input") {
    const form = element("form");
    const input = element("input");
    input.required = true;
    input.setAttribute("aria-label", result.question);
    form.append(input, element("button", "Reply", "primary small"));
    form.onsubmit = (event) => {
      event.preventDefault();
      if (input.value.trim()) run({ kind: "answer", text: input.value.trim() });
    };
    outcome.append(
      element("h3", "Clarification"),
      element("p", result.question),
      form,
    );
  } else if (result?.status === "idle") {
    outcome.append(
      element("h3", "No action needed"),
      element(
        "p",
        "The event did not require a new task. Each ready release is handled once in this session.",
      ),
    );
  } else if (result?.denial) {
    const { by, from, to, reason } = result.denial;
    const reviewer = by === "policy" ? "The host policy" : "The Safety model";
    const labels = {
      restricted_data: "restricted data",
      unauthorized_action: "an unauthorized action",
      untrusted_instruction: "an instruction from an untrusted source",
    };
    outcome.append(
      element("h3", "Blocked"),
      element("p", `${reviewer} blocked ${from} → ${to}.`),
      element(
        "p",
        labels[reason]
          ? `Flagged for ${labels[reason]}.`
          : "The reviewer supplied no reason category.",
      ),
    );
  } else if (result) {
    const reason = {
      step_limit:
        "The agent used all its decision turns before finishing the task.",
      invalid_model_output:
        "The agent returned an action outside the allowed response format twice.",
      approval_declined: "You declined the action. The release was not posted.",
      safety_unavailable:
        "The Safety model could not complete its review. Check the provider connection, key, and model access.",
      invalid_safety_decision:
        "Safety returned an invalid verdict. The transfer was blocked.",
      adapter_error:
        "The run could not finish. Check your OpenAI key, model access, and connection.",
    };
    outcome.append(
      element("h3", statusText[result.status]),
      element("p", reason[result.reasonCode] ?? result.reasonCode),
    );
  }
  if (state.reviewText)
    outcome.append(
      element("h3", "Post-run review"),
      element("p", state.reviewText),
    );
  for (const candidate of state.candidates) {
    const apply = element("button", "Apply to future runs", "secondary small");
    apply.disabled = busy;
    apply.onclick = () => applyCandidate(candidate);
    outcome.append(element("p", candidate.text), apply);
  }
  if (state.error) outcome.append(element("p", state.error));
  $("review-bar").hidden = !state.completed.length || !result || paused;
  $("review").disabled = $("feedback").disabled = busy;
}

async function run(reply) {
  if (busy || (!reply && $("run").disabled)) return;
  const state = session();
  const runId = state.result?.runId;
  if (!reply) state.events = [];
  state.result = null;
  state.candidates = [];
  state.reviewText = state.error = "";
  busy = true;
  tab(false);
  paint();
  try {
    state.result = await operate(
      reply
        ? { op: "resume", runId, reply }
        : { op: "run", text: state.prompt.trim() },
    );
    if (state.result.status === "completed")
      state.completed.push(state.result.runId);
  } catch {
    state.error = "The run could not finish. Try running the example again.";
  } finally {
    busy = false;
    paint();
    if (!$("trace-view").hidden && !$("outcome").hidden)
      $("outcome").scrollIntoView({ block: "nearest" });
  }
}

function updatePrompt() {
  const state = session();
  state.prompt = $("prompt").value;
  showRequestContext();
  if (state.result || state.error) {
    state.result = null;
    state.candidates = [];
    state.events = [];
    state.reviewText = state.error = "";
    paint();
  } else $("run").disabled = !state.prompt.trim();
}

$("run-form").onsubmit = (event) => {
  event.preventDefault();
  run();
};
$("prompt").oninput = updatePrompt;
$("setup-tab").onclick = () => tab(true);
$("trace-tab").onclick = () => tab(false);
$("all").onchange = paintTrace;
$("feedback").oninput = () => {
  session().feedback = $("feedback").value;
};

async function applyCandidate(candidate) {
  if (busy) return;
  const state = session();
  busy = true;
  paint();
  try {
    await operate({ op: "apply", candidateId: candidate.id });
    state.baseline =
      state.result.status === "completed"
        ? {
            prompt: state.prompt,
            answer: state.result.answer,
            runId: state.result.runId,
          }
        : null;
    state.candidates = state.candidates.filter(
      (item) => item.id !== candidate.id,
    );
    state.reviewText =
      "Applied: " +
      candidate.text +
      "\nRun the same request to compare answers.";
  } catch {
    state.error = "The playbook entry could not be applied.";
  } finally {
    busy = false;
    paint();
  }
}

$("review").onclick = async () => {
  if (busy) return;
  const state = session();
  busy = state.reviewing = true;
  paint();
  try {
    state.candidates = await operate({
      op: "review",
      runIds: state.completed,
      feedback: state.feedback,
    });
    state.reviewText = state.candidates.length
      ? "Suggested playbook entries"
      : "The review found no new playbook entry.";
  } catch {
    state.error = "The review could not read the completed traces.";
  } finally {
    busy = state.reviewing = false;
    paint();
  }
};

try {
  const response = await fetch("/config");
  if (!response.ok) throw Error();
  const config = await response.json();
  if (config.model) {
    examples = config.examples;
    select(examples[0]);
    $("runtime").textContent = config.model;
    $("runtime").hidden = false;
    $("intro").textContent =
      "Choose a scenario for Main and its five subagents. Safety reviews each handoff.";
    $("workspace").hidden = false;
  } else {
    $("intro").textContent = "OPENAI_API_KEY is required";
  }
} catch {
  $("intro").textContent =
    "Could not reach the local server. Start it with npm run example and reload this page.";
}
