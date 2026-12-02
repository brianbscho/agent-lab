import { record, type Flow } from "./safety.js";
import type { Turn } from "./turn.js";
import type { Evidence } from "./types.js";

// Resolve model-chosen excerpts against the archive. Only the runtime assigns provenance.
function excerpts(
  value: unknown,
  archive: Evidence[],
  maxChars: number,
): Evidence[] | undefined {
  if (!record(value) || !Array.isArray(value.items)) return;
  const result: Evidence[] = [];
  for (const item of value.items) {
    if (!record(item) || result.some((entry) => entry.id === item.id)) return;
    const original = archive.find((entry) => entry.id === item.id);
    if (!original) return;
    const text = item.quote === undefined ? original.text : item.quote;
    if (
      typeof text !== "string" ||
      !original.text.includes(text) ||
      text.length > maxChars
    )
      return;
    maxChars -= text.length;
    result.push({ ...original, text });
  }
  return result;
}

export async function* selectContext(
  turn: Turn,
  goal: string,
  evidence: Evidence[],
  maxChars: number,
): Flow<Evidence[]> {
  const task = yield* turn.gate.send("main", "harness", {
    goal,
    evidence,
    maxChars,
  });
  const selected = yield* turn.decide("harness", task, (value) =>
    excerpts(value, task.evidence, task.maxChars),
  );
  const originals = selected.filter((item) =>
    task.evidence.some((e) => e.id === item.id && e.text === item.text),
  ).length;
  const ids = selected.map((item) => item.id).join(", ");
  turn.note(
    "harness",
    ids
      ? `Selected ${ids} (${originals} full, ${selected.length - originals} shortened)`
      : "Selected no excerpts",
  );
  return yield* turn.gate.send("harness", "main", selected);
}
