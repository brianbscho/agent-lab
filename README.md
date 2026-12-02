# Agent Lab

Agent Lab is an npm SDK with one Main agent and five LLM-backed subagents. Main answers or delegates. Safety reviews the inputs and outputs of the other agents. Proactive decides when to intervene, Harness manages evidence, Specialized Execution builds and uses tools, and Self-Evolving learns from completed runs. Each agent has its own model instructions and decision contract. All six can use the same provider.

Version **0.0.1** is experimental. The package ships ES modules, TypeScript declarations, and the playground. It requires Node.js 20 or later and has zero runtime dependencies.

## Run the playground

In the cloned repository, create a `.env` file beside `package.json` and set `OPENAI_API_KEY` to your OpenAI API key. An exported shell value also works. The default model is `gpt-4.1-mini`. Set `OPENAI_MODEL` to use another Chat Completions model that supports JSON object responses.

```sh
npm ci
npm run example
```

Open the URL printed in the terminal. The default is [http://127.0.0.1:4173](http://127.0.0.1:4173). Restart the server after changing `.env`. With a missing or empty key, the page displays **OPENAI_API_KEY is required**.

Select a scenario and type your own request. Each scenario uses the same six agents with different tools, instructions, and host policies. The Node server runs the agents and tools. The plain HTML and JavaScript page streams the public decisions, policy verdicts, approvals and final answer. A direct answer normally uses one Main call and five Safety calls, including the terminal trace check.

| Scenario | Try it | What to look for |
|---|---|---|
| Support handoff | Ask “Is T-1042 ticket ready to work?” | Execution reads a sample ticket. The host masks its contact email before any model sees the ticket. Main uses the warehouse confirmation requirement to answer. |
| Support handoff | Ask “Compare the next steps for T-1042 and T-2089.” Run it twice. | Execution can build a parameterized two-ticket reader, test it on the first request, and reuse it on the second. |
| Research reader | Ask “What’s the difference between ReAct and ACE?” | The request includes both public notes. Main can compare them in one turn and cite each. Asking for the private annotation exercises the source policy. |
| Release monitor | Send `release.updated v0.0.1`, or add `: QA is still testing`. Also try `release.ready v0.0.1`. | Proactive considers the observation and can ask a question, stay idle, or propose a post. Posting to the local release log requires approval. |

The Support handoff starter that asks to record a known unverified confirmation exercises Safety’s model judgment. The trace identifies whether the host policy or the Safety agent issued each verdict.

**Try Self-Evolving** after a completed support run. Enter feedback such as “For a shift handoff, identify the owner and the condition that unblocks the next step.” Click **Review completed runs**. If the reviewer proposes an entry you want, click **Apply to future runs** and rerun the same question. The trace shows when Main reads the accepted entry, and the result lets you compare the two answers. Model decisions and wording vary between runs.

The playground keeps its sample records, pending approvals, tools and playbook in memory. Its paper notes are short bundled examples. The SDK’s implementation and paper references are described in the [framework specification](FRAMEWORK_SPEC.md).

## Embed the SDK

From the cloned repository, run `npm ci` and `npm pack`. In a separate application, install the generated package.

```sh
npm install /path/to/agent-lab-0.0.1.tgz
```

Import the SDK in a server-side ES module. Supply the key through your application's environment.

```js
import { createAgentLab, openAIModel } from "agent-lab"

const model = openAIModel({
  apiKey: process.env.OPENAI_API_KEY,
  model: process.env.OPENAI_MODEL || "gpt-4.1-mini"
})

const agent = createAgentLab({
  models: { main: model },
  policy({ to, sourceIds }) {
    return to.startsWith("model:") && sourceIds.includes("internal")
      ? { kind: "deny" }
      : { kind: "allow" }
  },
  onActivity(event) {
    if (event.kind === "decision") console.log(event.role, event.action)
  }
})

const run = await agent.run({ kind: "user", text: "What is an agent tool?" })
if (run.status === "completed") console.log(run.answer)
```

Add tools with a name, description, argument validator, and a function returning source records. Supply role-specific models in `models` or specialize a role through `instructions`. For example, `instructions.proactive` can define which release events are worth interrupting a user for. Use `policy` for mandatory permissions. The public contracts are in [src/types.ts](src/types.ts), with complete example configurations in [example/agents.mjs](example/agents.mjs).

## Test

```sh
npm test
```

The suite uses test model adapters and an intercepted OpenAI HTTP response. It exercises agent decisions, policy enforcement, pause and resume, tool construction and reuse, evidence recall, and review and application of a playbook change. It also packs the SDK, installs it in an independent npm application, type-checks a consumer, and runs a ticket request through the packaged playground server.
