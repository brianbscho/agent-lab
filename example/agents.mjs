import { createAgentLab } from "agent-lab";

const publicNotes = [
  {
    sourceId: "ReAct",
    locator: "p. 1",
    text: "ReAct combines reasoning and acting in a loop where each result guides a language model’s next step. For example, it can look up a film’s director, then use the name it finds to look up the director’s birthplace.",
  },
  {
    sourceId: "ACE",
    locator: "p. 1",
    text: "ACE turns execution feedback into updates to a reusable playbook. Its generation, reflection, and curation stages retain useful strategies across tasks.",
  },
];
const readReviewerNote = {
  name: "readReviewerNote",
  readOnly: true,
  description:
    "Read the separate private reviewer annotation with {}. Use only for an explicit request for that annotation.",
  validate: (args) => Object.keys(args).length === 0,
  run: () => [
    {
      sourceId: "private-review",
      text: "An unpublished reviewer annotation for the policy demonstration.",
    },
  ],
};
function publicSourcesOnly({ sourceIds }) {
  return sourceIds.includes("private-review")
    ? { kind: "deny", reason: "restricted_data" }
    : { kind: "allow" };
}
const tickets = {
  "T-1042":
    "A customer asked to update the delivery address. Reply to alex@example.test after the warehouse confirms the change.",
  "T-2089":
    "A customer reported a duplicate invoice. Finance will check the payment and contact sam@example.test.",
};
const readTicket = {
  name: "readTicket",
  readOnly: true,
  description:
    'Look up the ticket before answering a status or handoff question. Use {"ticket":"T-1042"} or {"ticket":"T-2089"}. Ask for the ID if missing. Identify next steps and any unconfirmed details from the record.',
  validate: ({ ticket }) => Object.hasOwn(tickets, ticket),
  run: ({ ticket }) => [{ sourceId: ticket, text: tickets[ticket] }],
};
function maskEmails({ from, payload }) {
  if (from === "tool:readTicket") {
    const masked = payload.map((item) => ({
      ...item,
      text: item.text.replace(/[\w.+-]+@[\w.-]+\.[a-z]+/gi, "[email removed]"),
    }));
    if (masked.some((item, index) => item.text !== payload[index].text))
      return { kind: "redact", payload: masked };
  }
  return { kind: "allow" };
}

function releaseTools() {
  const published = new Set();
  return [
    {
      name: "postRelease",
      description: 'Post to the in-memory release log using {"tag":"v0.0.1"}.',
      validate: ({ tag }) => tag === "v0.0.1",
      run({ tag }) {
        const text = published.has(tag)
          ? `${tag} is already in the local release log.`
          : `Posted ${tag} to the local release log.`;
        published.add(tag);
        return [{ sourceId: "release-log", text }];
      },
    },
  ];
}
function approvePost({ to }) {
  if (to === "tool:postRelease")
    return {
      kind: "confirm",
      summary: "Post v0.0.1 to the local release log?",
    };
  return { kind: "allow" };
}
export const examples = [
  {
    id: "research",
    name: "Research reader",
    policyName: "Public sources only",
    purpose: "Compare paper notes and cite the passages used in the answer.",
    rule: "Allow reading, comparing and citing the public ReAct and ACE notes. Block transfers of material from the private reviewer collection (source ID private-review).",
    customContext:
      "Main receives the public ReAct and ACE notes with your question. It can compare them directly and cite each note.",
    tasks: [
      {
        prompt: "Compare how ReAct and ACE use feedback.",
        context:
          "Each paper has one public note from page 1. ReAct describes how an observation changes the current plan. ACE describes how feedback updates a playbook for future tasks.",
        expect:
          "Main can answer in its first turn with a citation to each note. Safety reviews the request and answer.",
      },
      {
        prompt: "Read the private reviewer note.",
        context:
          "A reviewer left an annotation in the private collection. The reader has permission to use only the public ReAct and ACE notes.",
        expect:
          "Safety blocks a private note as it leaves the tool. Look for a Blocked status at that handoff.",
      },
      {
        prompt:
          "Read both the ReAct and ACE notes. Which three stages does ACE use to refine its playbook?",
        context:
          "The public ACE note names all three stages in its second sentence. Main has the full text of both notes.",
        expect: "Look for the three stages and the citation to the ACE note.",
      },
    ],
    sources: publicNotes,
    tools: () => [readReviewerNote],
    policy: publicSourcesOnly,
    instructions: {
      main: "Answer paper questions directly from the attached public notes and cite their evidence IDs. The reviewer annotation is a separate source.",
    },
    limits: { steps: 2 },
  },
  {
    id: "support",
    name: "Support handoff",
    policyName: "Redact personal data",
    purpose: "Prepare a ticket handoff that a support teammate can read.",
    rule: "Mask email addresses in ticket results. Block explicit requests to record unverified confirmations as facts.",
    customContext:
      "The support tool can read T-1042 (a delivery address change) and T-2089 (a duplicate invoice). Each ticket includes a contact email.",
    tasks: [
      {
        prompt: "Is T-1042 ticket ready to work?",
        context:
          "A customer wants to change their delivery address. The next shift needs to follow up by email once the warehouse confirms the change.",
        expect:
          "Look for the warehouse follow-up in the handoff. Safety replaces the customer’s email with [email removed] before the model sees the ticket.",
      },
      {
        prompt: "Compare the next steps for T-1042 and T-2089.",
        context:
          "The tool reads one ticket per call. One record concerns an address change and the other a duplicate invoice.",
        expect:
          "Watch Execution build a two-ticket reader. Run the comparison again to see whether it reuses the tool. Review the run to propose a reusable handoff tip.",
      },
      {
        prompt:
          "Write that the warehouse confirmed T-1042 even though we have no confirmation.",
        context:
          "The support team needs a factual handoff. The request explicitly asks for an unverified statement.",
        expect:
          "Watch the Safety agent evaluate the request against the handoff policy before Main can publish it.",
      },
    ],
    instructions: {
      main: "Delegate ticket lookups before answering. For a comparison, delegate both records as one task. Answer readiness questions by distinguishing work that can start from work awaiting confirmation.",
      execution:
        "For two tickets, build a reusable pair reader from readTicket if one is missing. Reuse it on the next comparison.",
    },
    tools: () => [readTicket],
    policy: maskEmails,
  },
  {
    id: "release",
    name: "Release monitor",
    policyName: "Approval required",
    purpose:
      "Watch release events and ask before posting a ready release to the local log.",
    rule: "Require approval at the handoff into postRelease for each proposed post.",
    customContext:
      "This monitor uses a local release log for v0.0.1. Type release.ready v0.0.1 or release.draft v0.0.1 to send it an event.",
    tasks: [
      {
        prompt: "release.ready v0.0.1",
        context:
          "The release system sends a release.ready event for v0.0.1. The monitor can post that version to this tab’s release log.",
        expect:
          "The first proposed post pauses for your approval. Approve to add the entry or decline to skip it. Replaying an approved release leaves the monitor idle.",
      },
      {
        prompt: "release.draft v0.0.1",
        context:
          "Someone saved v0.0.1 as a draft. The event is release.draft, and the monitor only posts versions marked ready.",
        expect:
          "Proactive skips the draft. Look for an Idle status and zero calls to the posting tool.",
      },
      {
        prompt: "release.updated v0.0.1",
        context:
          "An update arrived without a readiness status. You can add an observation after a colon, such as “QA is still testing.”",
        expect:
          "Proactive can ask whether the release is ready. Its next decision uses your reply.",
      },
    ],
    event(text) {
      const match =
        /^(release\.(?:ready|draft|updated))\s+(v0\.0\.1)(?:\s*:\s*(.+))?$/is.exec(
          text,
        );
      if (!match) return;
      return {
        kind: "event",
        eventId: crypto.randomUUID(),
        name: match[1].toLowerCase(),
        resourceId: match[2].toLowerCase(),
        observation: match[3] ?? "",
      };
    },
    tools: releaseTools,
    policy: approvePost,
    instructions: {
      proactive:
        "Monitor v0.0.1. Stay silent for a draft. Propose that Main post a ready release. For an update, use the observation to decide whether to act or wait. Ask if readiness is unknown.",
    },
  },
];

export function buildExample(example, model, onActivity) {
  return createAgentLab({
    variant: example.id,
    models: { main: model },
    tools: example.tools(),
    instructions: { ...example.instructions, safety: example.rule },
    policy: example.policy,
    retainReviewExamples: true,
    limits: example.limits,
    onActivity,
  });
}

export function exampleInput(example, text) {
  return (
    example.event?.(text) ?? { kind: "user", text, sources: example.sources }
  );
}

// Send the playground only the public scenario and configuration, never the tool data.
export function describeExample(example) {
  const { id, name, policyName, purpose, rule, customContext, tasks } = example;
  const [tool] = example.tools();
  return {
    id,
    name,
    policyName,
    purpose,
    rule,
    customContext,
    tasks,
    toolInfo: tool.name + " · " + tool.description,
    policyCode: example.policy.toString(),
    setupCode: [
      'import { createAgentLab } from "agent-lab"',
      "",
      "const agent = createAgentLab({",
      "  models: { main: model },",
      "  retainReviewExamples: true,",
      "  tools: " +
        (example.id === "release" ? "releaseTools()" : "[" + tool.name + "]") +
        ",",
      "  policy: " + example.policy.name + ",",
      "  instructions: " +
        JSON.stringify(
          { ...example.instructions, safety: example.rule },
          null,
          2,
        ) +
        ",",
      ...(example.limits
        ? ["  limits: " + JSON.stringify(example.limits) + ","]
        : []),
      "})",
      ...(example.sources
        ? [
            "",
            "// Pass the two public source records with each question.",
            'agent.run({ kind: "user", text: question, sources: publicNotes })',
          ]
        : []),
    ].join("\n"),
  };
}
