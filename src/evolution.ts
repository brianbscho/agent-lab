import { record, Stop, type Flow } from "./safety.js";
import { nonempty, stringList } from "./decisions.js";
import { noninteractive, type Turn } from "./turn.js";
import type { PlaybookEntry, Trace, TraceStore } from "./types.js";

type Lesson = { runId: string; lesson: string };
type Delta = Omit<PlaybookEntry, "id">;
type SourcedEntry = { entry: PlaybookEntry; sources: string[] };

function insights(value: unknown, reviewed: Set<string>): Lesson[] | undefined {
  if (!record(value) || !Array.isArray(value.insights)) return;
  const result: Lesson[] = [];
  for (const insight of value.insights) {
    if (
      !record(insight) ||
      !nonempty(insight.runId) ||
      !reviewed.has(insight.runId) ||
      !nonempty(insight.lesson)
    )
      return;
    result.push({ runId: insight.runId, lesson: insight.lesson });
  }
  return result;
}
function deltas(value: unknown, lessons: Lesson[]): Delta[] | undefined {
  if (!record(value) || !Array.isArray(value.entries)) return;
  const result: Delta[] = [];
  for (const item of value.entries) {
    if (
      !record(item) ||
      !nonempty(item.text) ||
      !stringList(item.sourceRunIds) ||
      !item.sourceRunIds.length ||
      !item.sourceRunIds.every((id) =>
        lessons.some((lesson) => lesson.runId === id),
      )
    )
      return;
    result.push({
      text: item.text.trim(),
      sourceRunIds: [...new Set(item.sourceRunIds)],
    });
  }
  return result;
}

export class Playbook {
  private readonly proposals = new Map<string, SourcedEntry>();
  private readonly accepted = new Map<string, SourcedEntry>();

  async *read(turn: Turn, to: "main" | "evolution"): Flow<PlaybookEntry[]> {
    if (!this.accepted.size) return [];
    const items = [...this.accepted.values()];
    for (const item of items)
      for (const source of item.sources) turn.gate.sources.add(source);
    const entries = yield* turn.gate.send(
      "store:playbook",
      to,
      items.map((item) => item.entry),
    );
    turn.note(to, `Read accepted playbook entries (${entries.length})`);
    return entries;
  }

  async review(
    turn: Turn,
    store: TraceStore,
    variant: string,
    runIds: readonly string[],
    feedback: string,
  ) {
    const gate = turn.gate;
    gate.goal =
      "Review the selected completed runs and propose reusable playbook advice.";
    gate.sources.add("user");
    const input = await gate.deliver("user", "evolution", {
      runIds: [...new Set(runIds)],
      feedback,
    });
    const traces: Trace[] = [];
    for (const id of new Set(input.runIds)) {
      const key = await gate.deliver("evolution", "store:traces", id);
      const trace = await store.get(key);
      if (!trace || trace.variant !== variant || trace.status !== "completed")
        continue;
      for (const source of trace.sourceIds) gate.sources.add(source);
      traces.push(await gate.deliver("store:traces", "evolution", trace));
    }
    if (!traces.length)
      return gate.deliver("evolution", "user", [] as PlaybookEntry[]);
    const reviewed = new Set(traces.map((trace) => trace.runId));
    const lessons = await noninteractive(
      turn.decide(
        "evolution",
        {
          phase: "reflect",
          traces,
          feedback: input.feedback,
        },
        (value) => insights(value, reviewed),
      ),
    );
    turn.note("evolution", `Reviewed completed runs (${traces.length})`);
    if (!lessons.length)
      return gate.deliver("evolution", "user", [] as PlaybookEntry[]);
    const playbook = await noninteractive(this.read(turn, "evolution"));
    const changes = await noninteractive(
      turn.decide(
        "evolution",
        {
          phase: "curate",
          insights: lessons,
          playbook,
        },
        (value) => deltas(value, lessons),
      ),
    );
    const known = new Set(playbook.map((item) => item.text));
    const candidates: PlaybookEntry[] = [];
    for (const change of changes) {
      if (known.has(change.text)) continue;
      known.add(change.text);
      candidates.push({ ...change, id: crypto.randomUUID() });
    }
    const visible = await gate.deliver("evolution", "user", candidates);
    for (const entry of visible) {
      if (
        !candidates.some((item) => item.id === entry.id) ||
        !entry.sourceRunIds.every((id) => reviewed.has(id))
      )
        throw new Stop("blocked", "candidate_changed");
    }
    for (const entry of visible)
      this.proposals.set(entry.id, {
        entry: structuredClone(entry),
        sources: [...gate.sources],
      });
    turn.note("evolution", `Proposed playbook entries (${visible.length})`);
    return visible;
  }

  async apply(turn: Turn, candidateId: string) {
    turn.gate.goal =
      "Apply the caller's selected playbook entry for this agent.";
    turn.gate.sources.add("user");
    const id = await turn.gate.deliver("user", "evolution", candidateId);
    if (id !== candidateId) throw new Stop("blocked", "candidate_changed");
    if (this.accepted.has(id)) return;
    const pending = this.proposals.get(id);
    if (!pending) throw new Stop("failed", "unknown_candidate");
    for (const source of pending.sources) turn.gate.sources.add(source);
    const checked = await turn.gate.deliver(
      "evolution",
      "store:playbook",
      pending.entry,
    );
    if (JSON.stringify(checked) !== JSON.stringify(pending.entry))
      throw new Stop("blocked", "candidate_changed");
    if (
      ![...this.accepted.values()].some(
        (item) => item.entry.text === checked.text,
      )
    )
      this.accepted.set(id, pending);
    this.proposals.delete(id);
    turn.note("evolution", "Applied an approved playbook entry");
  }
}
