import { request } from "./model.js";
import { Gate, Stop, type Flow } from "./safety.js";
import type { AgentLabOptions, Role } from "./types.js";

/** One budget and one Safety gate for a run, review, or playbook update. */
export class Turn {
  readonly gate: Gate;
  calls = 0;
  readonly actions: string[] = [];
  constructor(
    readonly id: string,
    private readonly options: AgentLabOptions,
    private readonly maxCalls: number,
  ) {
    this.gate = new Gate(
      id,
      options.policy,
      options.models.safety ?? options.models.main,
      options.instructions?.safety,
      () => this.countCall(),
      options.onActivity,
    );
  }
  private countCall() {
    if (this.calls >= this.maxCalls) throw new Stop("failed", "model_limit");
    this.calls++;
  }
  note(role: Role, action: string) {
    this.actions.push(`${role}: ${action}`);
    this.options.onActivity?.({
      kind: "decision",
      runId: this.id,
      role,
      action,
    });
  }
  async *clarify(
    role: "main" | "proactive",
    text: string,
  ): Flow<{ question: string; answer: string }> {
    const question = yield* this.gate.send(role, "user", text);
    const reply = yield { runId: this.id, status: "needs_input", question };
    if (reply.kind !== "answer") throw new Stop("failed", "invalid_resume");
    this.gate.sources.add("user");
    const answer = yield* this.gate.send("user", role, reply.text);
    return { question, answer };
  }

  async *decide<T>(
    role: Exclude<Role, "safety">,
    input: unknown,
    decode: (value: unknown) => T | undefined,
  ): Flow<T> {
    const model = this.options.models[role] ?? this.options.models.main;
    const endpoint = `model:${model.id}` as const;
    const prompt = request(role, input, this.options.instructions?.[role]);
    for (let attempt = 0; attempt < 2; attempt++) {
      const outbound = yield* this.gate.send(role, endpoint, prompt);
      this.countCall();
      const raw = yield* this.gate.send(
        endpoint,
        role,
        await model.complete(outbound),
      );
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        /* Retry one malformed decision. */
      }
      const decision = decode(parsed);
      if (decision !== undefined) return decision;
      prompt.messages.push({
        role: "user",
        content:
          "Return one JSON decision matching the contract. Check names, evidence IDs, exact quotes and size limits against the supplied input.",
      });
    }
    throw new Stop("failed", "invalid_model_output");
  }
}

export async function noninteractive<T>(flow: Flow<T>): Promise<T> {
  const step = await flow.next();
  if (!step.done) {
    await flow.return(undefined as T);
    throw new Stop("blocked", "approval_required");
  }
  return step.value;
}
