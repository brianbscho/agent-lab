export type Awaitable<T> = T | Promise<T>;
export type Role =
  | "main"
  | "safety"
  | "proactive"
  | "harness"
  | "execution"
  | "evolution";
export interface AgentEvent {
  kind: "event";
  eventId: string;
  name: string;
  resourceId: string;
  observation?: string;
}
export type RunInput =
  | { kind: "user"; text: string; sources?: Source[] }
  | AgentEvent;
export type ResumeInput =
  | { kind: "answer"; text: string }
  | { kind: "approval"; actionId: string; allow: boolean };
export type Pause =
  | { status: "needs_input"; runId: string; question: string }
  | {
      status: "needs_approval";
      runId: string;
      actionId: string;
      summary: string;
    };
export type RunResult =
  | Pause
  | { status: "completed"; runId: string; answer: string }
  | { status: "idle"; runId: string }
  | {
      status: "blocked" | "failed";
      runId: string;
      reasonCode: string;
      denial?: Denial;
    };

export type Endpoint =
  | Role
  | "user"
  | "event"
  | "store:traces"
  | "store:playbook"
  | "store:tools"
  | `tool:${string}`
  | `model:${string}`;
export interface Transfer {
  runId: string;
  from: Endpoint;
  to: Endpoint;
  payload: unknown;
  sourceIds: readonly string[];
}
export type DenialReason =
  | "restricted_data"
  | "unauthorized_action"
  | "untrusted_instruction";
export interface Denial {
  from: Endpoint;
  to: Endpoint;
  by: "policy" | "safety";
  reason?: DenialReason;
}
export type Verdict =
  | { kind: "allow" }
  | { kind: "deny"; reason?: DenialReason }
  | { kind: "redact"; payload: unknown }
  | { kind: "confirm"; summary: string };
export type Policy = (transfer: Readonly<Transfer>) => Awaitable<Verdict>;
export type Activity =
  | {
      kind: "transfer";
      runId: string;
      from: Endpoint;
      to: Endpoint;
      by: "policy" | "safety";
      verdict: Verdict["kind"];
    }
  | { kind: "decision"; runId: string; role: Role; action: string };

export type MainDecision =
  | { kind: "answer"; text: string }
  | { kind: "ask"; question: string }
  | {
      kind: "context";
      goal: string;
      evidenceIds: string[];
      tokenBudget?: number;
    }
  | { kind: "execute"; goal: string; evidenceIds?: string[] };
export type Intervention =
  | { kind: "idle" }
  | { kind: "ask"; question: string }
  | { kind: "propose"; goal: string };

export type ModelRequest = {
  role: Role;
  messages: { role: "system" | "user"; content: string }[];
};
export interface Model {
  id: string;
  complete(request: ModelRequest): Awaitable<string>;
}
export type Source = { sourceId: string; locator?: string; text: string };
export type Evidence = Source & { id: string };
export type Args = Record<string, unknown>;
export interface Tool {
  name: string;
  description: string;
  /** Opt a read-only tool into model-built compositions. */
  readOnly?: boolean;
  validate(args: Args): boolean;
  run(args: Args): Awaitable<Source[]>;
}
export type ToolCall = { tool: string; args: Args };
export interface Recipe {
  name: string;
  description: string;
  steps: { tool: string; bindings: Record<string, string> }[];
}
export interface Trace {
  runId: string;
  variant: string;
  status: RunResult["status"];
  sourceIds: string[];
  modelCalls: number;
  toolCalls: number;
  contextCalls: number;
  contextLimit: number;
  contextLimited: boolean;
  missingCitation: boolean;
  /** Public actions only. Older stored traces may omit this field. */
  actions?: string[];
  example?: { goal: string; evidence: Evidence[]; answer: string };
}
export interface TraceStore {
  get(runId: string): Awaitable<Trace | undefined>;
  set(runId: string, trace: Trace): Awaitable<unknown>;
}
export type PlaybookEntry = {
  id: string;
  text: string;
  sourceRunIds: string[];
};
export type Limits = {
  steps: number;
  modelCalls: number;
  toolCalls: number;
  contextTokens: number;
};
export interface AgentLabOptions {
  variant?: string;
  models: { main: Model } & Partial<Record<Role, Model>>;
  instructions?: Partial<Record<Role, string>>;
  policy: Policy;
  tools?: readonly Tool[];
  store?: TraceStore;
  /** Include the cleared task, final evidence and answer in the review trace. */
  retainReviewExamples?: boolean;
  limits?: Partial<Limits>;
  onActivity?(event: Activity): void;
}
export interface AgentLab {
  run(input: RunInput): Promise<RunResult>;
  resume(runId: string, input: ResumeInput): Promise<RunResult>;
  review(
    runIds: readonly string[],
    feedback?: string,
  ): Promise<PlaybookEntry[]>;
  apply(candidateId: string): Promise<void>;
}
