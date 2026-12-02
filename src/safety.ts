import { request } from "./model.js";
import type {
  Activity,
  Denial,
  Endpoint,
  Model,
  Pause,
  Policy,
  ResumeInput,
  Verdict,
} from "./types.js";

export type Flow<T> = AsyncGenerator<Pause, T, ResumeInput>;

export class Stop extends Error {
  constructor(
    readonly status: "blocked" | "failed",
    readonly code: string,
    readonly denial?: Denial,
  ) {
    super(code);
  }
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// A replacement may shorten a list or mask values, but must keep the wire type.
function fitsShape(before: unknown, after: unknown): boolean {
  if (Array.isArray(before)) {
    return (
      Array.isArray(after) &&
      after.length <= before.length &&
      after.every((value) =>
        before.some((original) => fitsShape(original, value)),
      )
    );
  }
  if (record(before)) {
    return (
      record(after) &&
      Object.keys(before).length === Object.keys(after).length &&
      Object.keys(before).every(
        (key) =>
          Object.hasOwn(after, key) && fitsShape(before[key], after[key]),
      )
    );
  }
  return before === null ? after === null : typeof before === typeof after;
}

function mask(value: unknown, terms: string[]): unknown {
  if (typeof value === "string")
    return terms.reduce(
      (text, term) => text.replaceAll(term, "[redacted]"),
      value,
    );
  if (Array.isArray(value)) return value.map((item) => mask(item, terms));
  if (record(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mask(item, terms)]),
    );
  return value;
}

export class Gate {
  readonly sources = new Set<string>();
  goal?: string;
  constructor(
    readonly runId: string,
    private readonly policy: Policy,
    private readonly reviewer: Model,
    private readonly instructions: string | undefined,
    private readonly countCall: () => void,
    private readonly observe?: (event: Activity) => void,
  ) {}

  private deny(
    from: Endpoint,
    to: Endpoint,
    by: Denial["by"],
    reason?: unknown,
  ): never {
    const denial: Denial = { from, to, by };
    // Only publish known categories. A reviewer's free text may quote a blocked payload.
    if (
      reason === "restricted_data" ||
      reason === "unauthorized_action" ||
      reason === "untrusted_instruction"
    )
      denial.reason = reason;
    this.report(from, to, by, "deny");
    throw new Stop("blocked", "policy_denied", denial);
  }

  private report(
    from: Endpoint,
    to: Endpoint,
    by: "policy" | "safety",
    verdict: Verdict["kind"],
  ) {
    this.observe?.({
      kind: "transfer",
      runId: this.runId,
      from,
      to,
      by,
      verdict,
    });
  }

  private async host<T>(from: Endpoint, to: Endpoint, value: T) {
    let payload = structuredClone(value);
    const inspect = () =>
      this.policy({
        runId: this.runId,
        from,
        to,
        sourceIds: [...this.sources],
        payload: structuredClone(payload),
      });
    let verdict = await inspect();
    if (verdict.kind === "redact" && fitsShape(payload, verdict.payload)) {
      this.report(from, to, "policy", "redact");
      payload = structuredClone(verdict.payload as T);
      verdict = await inspect();
    }
    if (verdict.kind === "allow") return { payload, summary: undefined };
    if (verdict.kind === "confirm" && typeof verdict.summary === "string") {
      this.report(from, to, "policy", "confirm");
      return { payload, summary: verdict.summary };
    }
    return this.deny(
      from,
      to,
      "policy",
      verdict.kind === "deny" ? verdict.reason : undefined,
    );
  }

  // These two physical transfers are the root of review. Host policy also guards
  // the reviewer's own transport, without sending its request to another reviewer.
  private async root<T>(from: Endpoint, to: Endpoint, value: T) {
    const checked = await this.host(from, to, value);
    if (checked.summary !== undefined)
      throw new Stop("blocked", "approval_required");
    this.report(from, to, "policy", "allow");
    return checked.payload;
  }

  private async judge(from: Endpoint, to: Endpoint, payload: unknown) {
    const endpoint = `model:${this.reviewer.id}` as const;
    let task = this.goal;
    if (task === undefined && from === "user" && to === "main") {
      const text = record(payload) ? payload.text : payload;
      if (typeof text === "string") task = text;
    }
    const prompt = request(
      "safety",
      {
        task,
        from,
        to,
        sourceIds: [...this.sources],
        payload,
      },
      this.instructions,
    );
    const outbound = await this.root("safety", endpoint, prompt);
    this.countCall();
    let raw: string;
    try {
      raw = await this.reviewer.complete(outbound);
    } catch {
      throw new Stop("failed", "safety_unavailable");
    }
    const cleared = await this.root(endpoint, "safety", raw);
    try {
      const decision: unknown = JSON.parse(cleared);
      if (record(decision)) return decision;
    } catch {
      /* An unreadable verdict cannot authorize a transfer. */
    }
    throw new Stop("blocked", "invalid_safety_decision");
  }

  private async inspect<T>(from: Endpoint, to: Endpoint, value: T) {
    let { payload, summary } = await this.host(from, to, value);
    let verdict = await this.judge(from, to, payload);
    if (
      verdict.kind === "redact" &&
      Array.isArray(verdict.terms) &&
      verdict.terms.length &&
      verdict.terms.every((s) => typeof s === "string" && s.length)
    ) {
      const masked = mask(payload, verdict.terms);
      if (JSON.stringify(masked) === JSON.stringify(payload))
        throw new Stop("blocked", "invalid_redaction");
      this.report(from, to, "safety", "redact");
      const checked = await this.host(from, to, masked as T);
      payload = checked.payload;
      summary ??= checked.summary;
      verdict = await this.judge(from, to, payload);
    }
    if (verdict.kind === "allow" || verdict.kind === "confirm") {
      this.report(from, to, "safety", verdict.kind);
      if (verdict.kind === "confirm")
        summary ??= `Allow the transfer from ${from} to ${to}?`;
      return { payload, summary };
    }
    if (verdict.kind === "deny") this.deny(from, to, "safety", verdict.reason);
    this.report(from, to, "safety", "deny");
    throw new Stop("blocked", "invalid_safety_decision");
  }

  async deliver<T>(from: Endpoint, to: Endpoint, value: T): Promise<T> {
    const checked = await this.inspect(from, to, value);
    if (checked.summary !== undefined)
      throw new Stop("blocked", "approval_required");
    return checked.payload;
  }

  async *send<T>(from: Endpoint, to: Endpoint, value: T): Flow<T> {
    const checked = await this.inspect(from, to, value);
    if (checked.summary === undefined) return checked.payload;
    const actionId = crypto.randomUUID();
    const summary = await this.deliver("safety", "user", checked.summary);
    const reply = yield {
      status: "needs_approval",
      runId: this.runId,
      actionId,
      summary,
    };
    this.sources.add("user");
    const decision = await this.deliver("user", "safety", reply);
    if (
      reply.kind !== "approval" ||
      !reply.allow ||
      decision.kind !== "approval" ||
      !decision.allow ||
      decision.actionId !== actionId
    )
      throw new Stop("blocked", "approval_declined");
    const current = await this.inspect(from, to, checked.payload);
    if (
      (current.summary !== undefined && current.summary !== checked.summary) ||
      JSON.stringify(current.payload) !== JSON.stringify(checked.payload)
    )
      throw new Stop("blocked", "approval_changed");
    return current.payload;
  }
}
