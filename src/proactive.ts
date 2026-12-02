import { nonempty } from "./decisions.js";
import { record, Stop, type Flow } from "./safety.js";
import type { Turn } from "./turn.js";
import type { AgentEvent, Intervention, Tool } from "./types.js";

function intervention(value: unknown): Intervention | undefined {
  if (!record(value)) return;
  if (value.kind === "idle") return { kind: "idle" };
  if (value.kind === "ask" && nonempty(value.question))
    return { kind: "ask", question: value.question };
  if (value.kind === "propose" && nonempty(value.goal))
    return { kind: "propose", goal: value.goal };
}

export async function* proposeGoal(
  turn: Turn,
  event: AgentEvent,
  tools: Pick<Tool, "name" | "description">[],
  stepLimit: number,
): Flow<string | null> {
  const clarifications: { question: string; answer: string }[] = [];
  for (let step = 0; step < stepLimit; step++) {
    const choice = yield* turn.decide(
      "proactive",
      { event, clarifications, tools },
      intervention,
    );
    turn.note("proactive", choice.kind);
    if (choice.kind === "ask") {
      clarifications.push(yield* turn.clarify("proactive", choice.question));
      continue;
    }
    return yield* turn.gate.send(
      "proactive",
      "main",
      choice.kind === "idle" ? null : choice.goal,
    );
  }
  throw new Stop("failed", "step_limit");
}
