import { Playbook } from "./evolution.js";
import { Execution } from "./execution.js";
import { record, Stop, type Flow } from "./safety.js";
import { mainDecision, positive, source } from "./decisions.js";
import { selectContext } from "./harness.js";
import { proposeGoal } from "./proactive.js";
import { Turn } from "./turn.js";
import type {
  AgentEvent,
  AgentLab,
  AgentLabOptions,
  Evidence,
  Pause,
  ResumeInput,
  RunInput,
  RunResult,
  Source,
  Trace,
} from "./types.js";

function matches(pause: Pause, reply: ResumeInput) {
  if (!record(reply)) return false;
  if (pause.status === "needs_input")
    return reply.kind === "answer" && typeof reply.text === "string";
  return (
    reply.kind === "approval" &&
    reply.actionId === pause.actionId &&
    typeof reply.allow === "boolean"
  );
}

export function createAgentLab(options: AgentLabOptions): AgentLab {
  const { policy, variant = "baseline" } = options;
  if (
    typeof policy !== "function" ||
    !options.models?.main?.id ||
    typeof options.models.main.complete !== "function"
  )
    throw new TypeError("Supply a Main model and a Safety policy");
  const settings = {
    ...options,
    models: { ...options.models },
    instructions: { ...options.instructions },
  };
  const limits = {
    steps: 8,
    modelCalls: 96,
    toolCalls: 12,
    contextTokens: 2048,
    ...options.limits,
  };
  if (!Object.values(limits).every(positive))
    throw new TypeError("Limits must be positive integers");
  const execution = new Execution(options.tools ?? []);
  const playbook = new Playbook();
  const store = options.store ?? new Map<string, Trace>();
  const events = new Set<string>();
  const pending = new Map<string, { flow: Flow<RunResult>; pause: Pause }>();
  const newTurn = () =>
    new Turn(crypto.randomUUID(), settings, limits.modelCalls);

  async function* workflow(turn: Turn, input: RunInput): Flow<RunResult> {
    const { id: runId, gate } = turn;
    const archive = new Map<string, Evidence>();
    let context: Evidence[] = [];
    const trace: Trace = {
      runId,
      variant,
      status: "failed",
      sourceIds: [],
      actions: turn.actions,
      modelCalls: 0,
      toolCalls: 0,
      contextCalls: 0,
      contextLimit: limits.contextTokens,
      contextLimited: false,
      missingCitation: false,
    };
    function lookup(ids: string[]) {
      return ids.map((id) => {
        const item = archive.get(id);
        if (!item) throw new Stop("failed", "unknown_evidence");
        return item;
      });
    }
    function loadEvidence(sources: Source[]) {
      context = sources.map((item) => {
        const entry = { ...item, id: `e${archive.size + 1}` };
        archive.set(entry.id, entry);
        return entry;
      });
      const chars = context.reduce((sum, item) => sum + item.text.length, 0);
      if (chars > limits.contextTokens * 4) {
        context = [];
        trace.contextLimited = true;
      }
    }
    async function* answer(goal: string): Flow<RunResult> {
      gate.goal = goal;
      const clarifications: { question: string; answer: string }[] = [];
      const entries = yield* playbook.read(turn, "main");
      for (let step = 0; step < limits.steps; step++) {
        const finalTurn = step === limits.steps - 1;
        const available = Array.from(
          archive.values(),
          ({ id, sourceId, locator }) => ({
            id,
            sourceId,
            locator,
          }),
        );
        const action = yield* turn.decide(
          "main",
          {
            goal,
            clarifications,
            available,
            evidence: context,
            tools: finalTurn ? [] : execution.catalog,
            playbook: entries,
            finalTurn,
          },
          (value) => mainDecision(value, finalTurn),
        );
        turn.note("main", action.kind);
        switch (action.kind) {
          case "answer": {
            const text = yield* gate.send("main", "user", action.text);
            trace.missingCitation =
              available.length > 0 &&
              !available.some(({ id }) => text.includes(`[${id}]`));
            return { runId, status: "completed", answer: text };
          }
          case "ask":
            clarifications.push(yield* turn.clarify("main", action.question));
            break;
          case "execute": {
            const found = yield* execution.run(
              turn,
              action.goal,
              lookup(action.evidenceIds ?? []),
              trace,
              limits.toolCalls,
            );
            loadEvidence(found);
            break;
          }
          case "context": {
            trace.contextCalls++;
            context = yield* selectContext(
              turn,
              action.goal,
              lookup(action.evidenceIds),
              Math.min(
                action.tokenBudget ?? limits.contextTokens,
                limits.contextTokens,
              ) * 4,
            );
            break;
          }
        }
      }
      throw new Stop("failed", "step_limit");
    }

    let claimed: string | undefined;
    async function* onEvent(input: AgentEvent): Flow<RunResult> {
      gate.goal = "Assess the observed event and decide whether to offer help.";
      gate.sources.add(input.resourceId);
      const event = yield* gate.send("event", "proactive", input);
      const key = JSON.stringify([
        event.name,
        event.resourceId,
        event.observation ?? "",
      ]);
      if (events.has(key)) return { runId, status: "idle" };
      events.add(key);
      claimed = key;
      const goal = yield* proposeGoal(
        turn,
        event,
        execution.catalog,
        limits.steps,
      );
      return goal === null ? { runId, status: "idle" } : yield* answer(goal);
    }

    let result: RunResult;
    try {
      if (input?.kind === "user" && typeof input.text === "string") {
        gate.sources.add("user");
        if (input.sources !== undefined) {
          if (!Array.isArray(input.sources) || !input.sources.every(source))
            throw new Stop("failed", "invalid_input");
          for (const item of input.sources) gate.sources.add(item.sourceId);
          const cleared = yield* gate.send("user", "main", {
            text: input.text,
            sources: input.sources,
          });
          loadEvidence(cleared.sources);
          result = yield* answer(cleared.text);
        } else {
          result = yield* answer(yield* gate.send("user", "main", input.text));
        }
      } else if (
        input?.kind === "event" &&
        [input.name, input.resourceId, input.eventId].every(
          (v) => typeof v === "string",
        ) &&
        (input.observation === undefined ||
          typeof input.observation === "string")
      ) {
        result = yield* onEvent(input);
      } else throw new Stop("failed", "invalid_input");
    } catch (err) {
      result =
        err instanceof Stop
          ? {
              runId,
              status: err.status,
              reasonCode: err.code,
              ...(err.denial && { denial: err.denial }),
            }
          : { runId, status: "failed", reasonCode: "adapter_error" };
    }
    if (claimed && result.status !== "completed") events.delete(claimed);
    trace.status = result.status;
    if (
      settings.retainReviewExamples &&
      result.status === "completed" &&
      gate.goal !== undefined
    )
      trace.example = {
        goal: gate.goal,
        evidence: context,
        answer: result.answer,
      };
    trace.sourceIds = [...gate.sources];
    trace.modelCalls = turn.calls;
    if (
      result.status === "failed" &&
      result.reasonCode === "safety_unavailable"
    )
      return result;
    try {
      await store.set(runId, await gate.deliver("main", "store:traces", trace));
    } catch {
      /* An unavailable or denied trace sink cannot publish a record. */
    }
    return result;
  }
  async function advance(
    id: string,
    flow: Flow<RunResult>,
    reply?: ResumeInput,
  ) {
    const step = reply ? await flow.next(reply) : await flow.next();
    if (!step.done)
      pending.set(id, { flow, pause: structuredClone(step.value) });
    return step.value;
  }
  return {
    run(input) {
      const turn = newTurn();
      return advance(turn.id, workflow(turn, structuredClone(input)));
    },
    async resume(runId, reply) {
      const state = pending.get(runId);
      if (!state || !matches(state.pause, reply))
        return { runId, status: "failed", reasonCode: "invalid_resume" };
      pending.delete(runId);
      return advance(runId, state.flow, structuredClone(reply));
    },
    async review(ids, feedback = "") {
      try {
        return await playbook.review(newTurn(), store, variant, ids, feedback);
      } catch (err) {
        throw new Error(err instanceof Stop ? err.code : "review_failed");
      }
    },
    async apply(id) {
      try {
        await playbook.apply(newTurn(), id);
      } catch (err) {
        throw new Error(err instanceof Stop ? err.code : "apply_failed");
      }
    },
  };
}
