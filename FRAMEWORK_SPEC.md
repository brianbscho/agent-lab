# Agent Lab SDK specification

Version **0.0.1** exposes `createAgentLab`, `openAIModel`, and the SDK types through `agent-lab`. An instance represents one application and one caller permission scope. The host owns its model adapters, tools, permissions and lifetime.

## From the papers to the implementation

The page numbers below refer to the PDFs in the repository’s [paper collection](papers/README.md). Each row identifies the mechanism implemented in this SDK and the particular simplifications it makes.

| Agent | Research mechanism | Implementation and scope |
|---|---|---|
| Main | Interleave a decision, an action and an observation. [ReAct, §2, p. 3](https://arxiv.org/abs/2210.03629) | Each LLM turn chooses `answer`, `ask`, `execute`, or `context`. Cleared observations or user clarifications become inputs to the next turn. The public trace records actions. [Decision loop](src/runtime.ts) |
| Proactive | Choose silence, clarification or intervention under uncertainty, taking interruption cost and authorization into account. [Proactive Service Agents, pp. 1–4](https://arxiv.org/abs/2609.03727) | The LLM judges one event, its optional observation, the tool catalog, and answers to its clarification questions. It can stay idle, ask and reassess, or propose a goal to Main. The host supplies signals and controls permissions. This is an inference-time decision with no learned reward model. [Proactive agent](src/proactive.ts) |
| Harness | Let the model choose what to compact and retain originals for retrieval by tag. [Letting Models Manage Their Own Context, §2, pp. 2–3](https://arxiv.org/abs/2611.34147) | Main requests evidence by ID. The Harness LLM chooses originals or verbatim passages for its working set. The runtime checks every passage against its archived original, restores source metadata, and enforces a character budget. A later request can reopen the original. This adaptation uses extractive compaction over tool evidence. [Harness agent](src/harness.ts) |
| Specialized Execution | Construct a reusable tool, verify it, then reuse it for fresh task instances. [Large Language Models as Tool Makers, §§3–4, pp. 4–5](https://arxiv.org/abs/2305.17126) | The LLM can call a primitive, invoke an existing recipe, or construct a parameterized composition. The runtime validates its bindings, executes the first instance and admits a successful recipe to the instance’s catalog. Recipes consist of two to four explicitly read-only host calls. The first successful invocation is a smoke test. [Tool construction and execution](src/execution.ts) |
| Self-Evolving | Separate generation, reflection and curation. Merge small playbook deltas. [Agentic Context Engineering, §§3–3.2, pp. 4–5](https://arxiv.org/abs/2510.04618) | Main generates the original outcome. On explicit review, the Self-Evolving LLM first reflects on observed runs and feedback, then makes a second call to curate new tactics against the accepted playbook. Candidates cite reviewed runs. Approval merges an individual entry and subsequent Main turns receive it. The scope is additive text updates with exact-text deduplication. [Playbook](src/evolution.ts) |
| Safety | Track data provenance and enforce permitted information flows at their destinations. [CaMeL, §§5.1–5.2, pp. 7–8](https://arxiv.org/abs/2503.18813) | A host policy checks the labeled transfer before a separate, tool-free Safety LLM sees its permitted contents. The model judges the transfer and the gate enforces the decision. Labels accumulate conservatively across the run. This adapts provenance and enforcement from CaMeL and adds a semantic reviewer. CaMeL’s privileged interpreter and its security guarantees are outside this implementation. [Safety gate](src/safety.ts) |

## Model contracts

A `Model` supplies an `id` and `complete({ role, messages })` returning JSON text. Distinct model calls implement distinct roles, even when they use the same provider and model ID. Configure separate adapters using the role names `main`, `proactive`, `harness`, `execution`, `evolution`, and `safety`. Each role defaults to the Main adapter and receives its own system instructions. Add host instructions through `instructions[role]`. [Role prompts](src/model.ts)

| Role | Representative decision |
|---|---|
| Main | `{"kind":"execute","goal":"Read both tickets"}` |
| Proactive | `{"kind":"ask","question":"Has QA confirmed readiness?"}` |
| Harness | `{"items":[{"id":"e1","quote":"The exact passage."},{"id":"e2"}]}` |
| Execution | `{"tool":"readTicket","args":{"ticket":"T-1042"}}` |
| Self-Evolving, reflection | `{"insights":[{"runId":"…","lesson":"Record which team owns the next step."}]}` |
| Self-Evolving, curation | `{"entries":[{"text":"Identify the next owner in handoffs.","sourceRunIds":["…"]}]}` |
| Safety | `{"kind":"allow"}`, `{"kind":"deny","reason":"restricted_data"}`, `{"kind":"confirm"}`, or `{"kind":"redact","terms":["literal text"]}` |

Execution can also return a tool definition and its first arguments. In the example below, `first` and `second` are recipe parameters. The SDK substitutes fresh values on every invocation, validates each primitive’s arguments, and sends every call and result through Safety. The cached definition contains bindings only. Each member must refer to a registered tool declared `readOnly: true`.

```json
{
  "make": {
    "name": "readPair",
    "description": "Read two tickets by ID",
    "steps": [
      {"tool":"readTicket","bindings":{"ticket":"first"}},
      {"tool":"readTicket","bindings":{"ticket":"second"}}
    ]
  },
  "args": {"first":"T-1042","second":"T-2089"}
}
```

The next Execution call sees this recipe in its catalog and can return `{"tool":"readPair","args":{"first":"T-2089","second":"T-1042"}}`. Only host functions execute. Source labels from admitted recipes and accepted playbook entries accompany their later use.

## Safety and delivery

Each logical transfer carries `{runId, from, to, sourceIds, payload}`. This covers incoming requests, model requests and responses, function calls, returned evidence, user replies, the final answer, and reads and writes of traces, recipes and playbook entries.

1. The host policy evaluates a copy of the transfer. A denial stops it immediately. A redacted replacement must preserve shape and pass another check. A confirmation requirement stays attached to the transfer.
2. Safety receives the cleared payload, route, source labels and task. Its own model transport is checked by the host on both ingress and egress. This is where recursive model review terminates. To use a remote Safety model, the host must permit the reviewer’s own transport without an interactive approval.
3. The LLM can allow, deny, require confirmation, or identify literal text to mask. The runtime masks matched text and rechecks the replacement. Host requirements still apply. A failed reviewer call or malformed verdict stops delivery.
4. An interactive confirmation yields a run ID and action ID. On approval the runtime rechecks the same destination and payload. A declined, revoked or changed action stops. Review and storage transfers use noninteractive delivery. An unavailable or denied trace write skips that record.

A direct answer normally takes one Main call and five Safety calls, including the optional terminal trace check. Delegation adds calls at the corresponding boundaries. By default an operation permits 96 total model calls, including Safety, up to 12 primitive tool calls and 8 Main steps. Each user clarification continues the same bounded workflow. A role gets one correction for an invalid structured decision. Invalid Safety decisions fail closed. The evidence budget defaults to 2,048 estimated tokens at four UTF-16 code units each.

Main's last permitted turn is reserved for answering from the evidence gathered so far. The runtime accepts only an answer on that turn. Main should identify any missing information or unfinished action in its response.

## Public lifecycle

| Method | Result |
|---|---|
| `run({kind:"user",text,sources?})` | Attach known sources as `{sourceId, locator?, text}` records for a grounded first answer. Their labels enter the policy check before either model sees the text. Cleared records receive evidence IDs and share the normal evidence budget. |
| `run({kind:"event",eventId,name,resourceId,observation?})` | Proactive decides whether to start work. The runtime coalesces concurrent and successfully handled events by name, resource, and observation. An idle or failed attempt allows later reconsideration. |
| `resume(runId, reply)` | Continue a clarification with `{kind:"answer",text}` or a confirmation with `{kind:"approval",actionId,allow}`. A matching reply consumes the suspension once. |
| `review(runIds, feedback?)` | Reflect on permitted completed traces for this variant and curate proposed playbook entries. An empty list means no new entry. |
| `apply(candidateId)` | Adopt a candidate issued by this instance, subject to Safety. It can influence future Main decisions. It cannot change host permissions or register tools. |

The default trace contains role actions, source IDs, terminal status, call counts and context/citation signals. The model-call count is captured before checking the write of the trace itself. Set `retainReviewExamples: true` to include the cleared task, final working evidence and delivered answer. The playground enables this so review can learn from what the agent actually answered. A custom `TraceStore` can persist these records. Pending runs, generated recipes, candidates and accepted playbook entries live in the current instance.

`onActivity` is a trusted host callback for observing routing metadata, decisions and verdicts. The playground streams those public events and the caller’s cleared result. Private deliberation and raw provider messages stay out of the inspector.

A run blocked with `policy_denied` returns the transfer that stopped execution in `result.denial`. It identifies the sender, destination and reviewer. A reviewer can attach one of three reason codes, `restricted_data`, `unauthorized_action`, or `untrusted_instruction`. The inspector displays that category when supplied.

## Testing a research change

Choose a scenario and a concrete behavior to compare. For example, ask the research reader to find a fact at the end of a long note. Change just `instructions.harness` or `models.harness`, give the experiment a distinct `variant`, and compare the retrieved passages and citations. A new decision format also requires a corresponding validator and runtime operation. The [agent tests](test/agents.test.mjs) exercise recovery of archived evidence, actual recipe reuse with fresh inputs, and the difference between suggesting and accepting a playbook entry. The tests use controlled responses to check the contracts. Model quality and paper benchmark performance require separate evaluation.
