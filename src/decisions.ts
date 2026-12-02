import { record } from "./safety.js";
import type { MainDecision, Source } from "./types.js";

export const positive = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) > 0;
export const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
export const stringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(nonempty);

export function mainDecision(
  value: unknown,
  answerOnly = false,
): MainDecision | undefined {
  if (!record(value)) return;
  if (value.kind === "answer" && nonempty(value.text))
    return { kind: "answer", text: value.text };
  if (answerOnly) return;
  if (value.kind === "ask" && nonempty(value.question))
    return { kind: "ask", question: value.question };
  if (!nonempty(value.goal)) return;
  const ids = value.evidenceIds;
  if (value.kind === "execute" && (ids === undefined || stringList(ids)))
    return { kind: "execute", goal: value.goal, evidenceIds: ids };
  if (
    value.kind === "context" &&
    stringList(ids) &&
    (value.tokenBudget === undefined || positive(value.tokenBudget))
  )
    return {
      kind: "context",
      goal: value.goal,
      evidenceIds: ids,
      tokenBudget: value.tokenBudget,
    };
}

export function source(value: unknown): value is Source {
  return (
    record(value) &&
    nonempty(value.sourceId) &&
    typeof value.text === "string" &&
    (value.locator === undefined || typeof value.locator === "string")
  );
}
