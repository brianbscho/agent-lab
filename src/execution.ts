import { record, Stop, type Flow } from "./safety.js";
import { nonempty, source } from "./decisions.js";
import type { Turn } from "./turn.js";
import type {
  Args,
  Evidence,
  Recipe,
  Source,
  Tool,
  ToolCall,
  Trace,
} from "./types.js";

type Proposal = ToolCall | { make: Recipe; args: Args };
const identifier = (key: unknown): key is string =>
  typeof key === "string" &&
  /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(key) &&
  key !== "constructor" &&
  key !== "prototype";

function proposal(value: unknown): Proposal | undefined {
  if (!record(value) || !record(value.args)) return;
  if (nonempty(value.tool)) return { tool: value.tool, args: value.args };
  const spec = value.make;
  if (
    !record(spec) ||
    !identifier(spec.name) ||
    !nonempty(spec.description) ||
    !Array.isArray(spec.steps) ||
    spec.steps.length < 2 ||
    spec.steps.length > 4
  )
    return;
  const steps: Recipe["steps"] = [];
  for (const step of spec.steps) {
    if (!record(step) || !nonempty(step.tool) || !record(step.bindings)) return;
    const bindings: Record<string, string> = {};
    for (const [arg, param] of Object.entries(step.bindings)) {
      if (
        !identifier(arg) ||
        !identifier(param) ||
        !Object.hasOwn(value.args, param)
      )
        return;
      bindings[arg] = param;
    }
    steps.push({ tool: step.tool, bindings });
  }
  return {
    make: { name: spec.name, description: spec.description, steps },
    args: value.args,
  };
}

export class Execution {
  private readonly tools: Map<string, Tool>;
  private readonly recipes = new Map<
    string,
    { spec: Recipe; sources: string[] }
  >();
  readonly catalog: Pick<Tool, "name" | "description" | "readOnly">[];
  constructor(tools: readonly Tool[]) {
    this.tools = new Map(tools.map((tool) => [tool.name, tool]));
    if (this.tools.size !== tools.length)
      throw new TypeError("Duplicate tool name");
    this.catalog = tools.map(({ name, description, readOnly }) => ({
      name,
      description,
      readOnly: readOnly === true,
    }));
  }

  async *run(
    turn: Turn,
    goal: string,
    evidence: Evidence[],
    trace: Trace,
    limit: number,
  ): Flow<Source[]> {
    const gate = turn.gate;
    const task = yield* gate.send("main", "execution", {
      goal,
      evidence,
      tools: this.catalog,
    });
    const allowed = new Set(task.tools.map((tool) => tool.name));
    const composable = new Set(
      task.tools
        .filter((tool) => tool.readOnly && this.tools.get(tool.name)?.readOnly)
        .map((tool) => tool.name),
    );
    let recipes: Recipe[] = [];
    for (const { spec, sources } of this.recipes.values()) {
      if (!spec.steps.every((step) => composable.has(step.tool))) continue;
      for (const id of sources) gate.sources.add(id);
      recipes.push(spec);
    }
    if (recipes.length)
      recipes = yield* gate.send("store:tools", "execution", recipes);
    const selected = yield* turn.decide(
      "execution",
      { ...task, recipes },
      proposal,
    );
    const isNew = "make" in selected;
    const name = isNew ? selected.make.name : selected.tool;
    const recipe = isNew
      ? selected.make
      : recipes.find((spec) => spec.name === name);
    if (isNew && (this.tools.has(name) || this.recipes.has(name)))
      throw new Stop("failed", "duplicate_tool");
    if (
      recipe &&
      !isNew &&
      JSON.stringify(recipe) !== JSON.stringify(this.recipes.get(name)?.spec)
    )
      throw new Stop("blocked", "unknown_tool");
    if (
      (!recipe && !allowed.has(name)) ||
      (recipe && !recipe.steps.every((step) => composable.has(step.tool)))
    )
      throw new Stop("blocked", "unknown_tool");
    if (trace.toolCalls + (recipe?.steps.length ?? 1) > limit)
      throw new Stop("failed", "tool_limit");

    let calls: ToolCall[] = [{ tool: name, args: selected.args }];
    if (recipe) {
      const params = yield* gate.send(
        "execution",
        `tool:${name}`,
        selected.args,
      );
      calls = recipe.steps.map((step) => {
        const args: Args = {};
        for (const [arg, param] of Object.entries(step.bindings)) {
          if (!Object.hasOwn(params, param))
            throw new Stop("failed", "invalid_tool_args");
          args[arg] = params[param];
        }
        return { tool: step.tool, args };
      });
    }
    turn.note(
      "execution",
      isNew
        ? `Try new tool ${name}`
        : recipe
          ? `Reuse tool ${name}`
          : `Call ${name}`,
    );
    let result: Source[] = [];
    for (const call of calls) {
      const tool = this.tools.get(call.tool);
      if (!tool) throw new Stop("blocked", "unknown_tool");
      const endpoint = `tool:${tool.name}` as const;
      const args = yield* gate.send("execution", endpoint, call.args);
      if (!tool.validate(args)) throw new Stop("failed", "invalid_tool_args");
      trace.toolCalls++;
      const found = await tool.run(args);
      if (!Array.isArray(found) || !found.every(source))
        throw new Stop("failed", "invalid_tool_result");
      for (const item of found) gate.sources.add(item.sourceId);
      result.push(...(yield* gate.send(endpoint, "execution", found)));
    }
    if (recipe) result = yield* gate.send(`tool:${name}`, "execution", result);
    if (isNew) {
      const checked = yield* gate.send(
        "execution",
        "store:tools",
        selected.make,
      );
      if (JSON.stringify(checked) !== JSON.stringify(selected.make))
        throw new Stop("blocked", "tool_changed");
      const previous = this.recipes.get(name);
      if (previous && JSON.stringify(previous.spec) !== JSON.stringify(checked))
        throw new Stop("failed", "duplicate_tool");
      if (!previous)
        this.recipes.set(name, { spec: checked, sources: [...gate.sources] });
      turn.note("execution", `Saved tested tool ${name}`);
    }
    return yield* gate.send("execution", "main", result);
  }
}
