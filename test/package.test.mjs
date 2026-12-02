import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

test("the npm tarball type-checks, runs, and serves the playground in an independent application", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "agent-lab-consumer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, "app");
  mkdirSync(app);
  writeFileSync(
    join(app, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  const env = {
    ...process.env,
    NODE_PATH: "",
    npm_config_cache: join(root, "cache"),
  };
  delete env.OPENAI_API_KEY;
  delete env.OPENAI_MODEL;
  const node = (args, cwd) =>
    execFileSync(process.execPath, args, { cwd, env, encoding: "utf8" });
  const npm = process.env.npm_execpath;
  const [archive] = JSON.parse(
    node(
      [npm, "pack", "--json", "--ignore-scripts", "--pack-destination", root],
      process.cwd(),
    ),
  );
  assert.equal(archive.version, "0.0.1");
  assert.ok(
    archive.files.every(
      (file) => !/^(src|papers|node_modules|test)\//.test(file.path),
    ),
  );
  node(
    [
      npm,
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      join(root, archive.filename),
    ],
    app,
  );
  const manifest = JSON.parse(
    readFileSync(join(app, "node_modules/agent-lab/package.json"), "utf8"),
  );
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}), []);
  writeFileSync(
    join(app, "consumer.ts"),
    `
    import { createAgentLab, type Model, type Policy } from "agent-lab"
    const model: Model = { id: "app", complete: ({role}) => JSON.stringify(role === "safety" ? {kind:"allow"} : { kind: "answer", text: "installed" }) }
    const policy: Policy = () => ({ kind: "allow" })
    const agent = createAgentLab({ models: { main: model }, policy })
    const result = await agent.run({ kind: "user", text: "Hello" })
    if (result.status !== "completed" || result.answer !== "installed") throw Error("Unexpected result")
  `,
  );
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  node(
    [
      tsc,
      "--strict",
      "--module",
      "NodeNext",
      "--target",
      "ES2022",
      "--lib",
      "ES2022",
      "consumer.ts",
    ],
    app,
  );
  node(["consumer.js"], app);
  async function startPlayground(settings = {}, nodeArgs = []) {
    const server = spawn(
      process.execPath,
      [...nodeArgs, "node_modules/agent-lab/example/server.mjs", "--port", "0"],
      {
        cwd: app,
        env: { ...env, ...settings },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    t.after(() => server.kill());
    for await (const line of createInterface({ input: server.stdout })) {
      const url = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      assert.ok(url, "the playground prints its local URL");
      return url;
    }
    assert.fail("The packaged playground exited before startup.");
  }

  const url = await startPlayground();
  for (const path of ["/", "/app.mjs", "/style.css"]) {
    const response = await fetch(new URL(path, url));
    assert.equal(response.status, 200, path);
    await response.arrayBuffer();
  }
  const config = async (origin) =>
    (await fetch(new URL("/config", origin))).json();
  assert.deepEqual(await config(url), { model: null, examples: [] });
  const unavailable = await fetch(new URL("/agent", url), {
    method: "POST",
    headers: { Origin: url, "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [] }),
  });
  assert.equal(unavailable.status, 503);
  assert.equal(await unavailable.text(), "OPENAI_API_KEY is required");

  writeFileSync(join(app, ".env"), "OPENAI_API_KEY=   # not set yet\n");
  assert.deepEqual(await config(await startPlayground()), {
    model: null,
    examples: [],
  });
  writeFileSync(
    join(app, ".env"),
    'OPENAI_API_KEY="test-key" # local setting\n',
  );
  // Intercept only the outbound OpenAI HTTP request in this test child.
  const transport = join(root, "transport.mjs");
  writeFileSync(
    transport,
    `
    import assert from "node:assert/strict";
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "https://api.openai.com/v1/chat/completions");
      assert.equal(init.headers.Authorization, "Bearer test-key");
      const { messages } = JSON.parse(init.body);
      const agent = messages[0].content;
      const state = JSON.parse(messages[1].content);
      assert.ok(!JSON.stringify(messages).includes("@example.test"));
      let result;
      if (agent.startsWith("You are Safety")) result = { kind: "allow" };
      else if (agent.startsWith("You are Specialized Execution")) result = {tool:"readTicket",args:{ticket:"T-1042"}};
      else if (state.evidence?.some((e) => e.sourceId === "ACE")) {
        assert.equal(state.goal, "What's difference between react and ace?");
        assert.deepEqual(state.evidence.map((e) => e.sourceId), ["ReAct", "ACE"]);
        result = {kind:"answer",text:state.evidence.map((e) => e.text + " [" + e.id + "]").join(" ")};
      } else if (state.evidence.length) {
        assert.equal(state.goal, "Is T-1042 ready?");
        assert.ok(state.evidence[0].text.includes("[email removed]"));
        result = {kind:"answer",text:"Wait for warehouse confirmation. [e1]"};
      } else result = {kind:"execute",goal:"Read ticket T-1042."};
      return Response.json({choices:[{message:{content:JSON.stringify(result)}}]});
    };
  `,
  );
  const configured = await startPlayground({}, ["--import", transport]);
  const settings = await config(configured);
  assert.equal(settings.model, "openai/gpt-4.1-mini");
  assert.equal(settings.examples.length, 3);
  assert.doesNotMatch(
    JSON.stringify(settings),
    /@example\.test|unpublished reviewer annotation/,
  );
  assert.equal((await fetch(new URL("/agents.mjs", configured))).status, 404);
  assert.equal(
    (await fetch(new URL("/model", configured), { method: "POST" })).status,
    405,
  );
  assert.equal((await fetch(new URL("/.env", configured))).status, 404);

  async function runExample(example, text) {
    const operation = await fetch(new URL("/agent", configured), {
      method: "POST",
      headers: { Origin: configured, "Content-Type": "application/json" },
      body: JSON.stringify({
        session: crypto.randomUUID(),
        example,
        op: "run",
        text,
      }),
    });
    assert.match(operation.headers.get("content-type"), /ndjson/);
    return (await operation.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }
  const records = await runExample("support", "Is T-1042 ready?");
  assert.equal(
    records.at(-1).result.answer,
    "Wait for warehouse confirmation. [e1]",
  );
  assert.ok(records.some(({ event }) => event?.role === "execution"));
  assert.ok(
    records.some(({ event }) => event?.by === "safety" && event.to === "user"),
  );
  assert.ok(
    records.some(
      ({ event }) => event?.by === "policy" && event.verdict === "redact",
    ),
  );
  assert.doesNotMatch(JSON.stringify(records), /@example\.test|test-key/);

  const research = await runExample(
    "research",
    "What's difference between react and ace?",
  );
  assert.match(research.at(-1).result.answer, /\[e1\].*\[e2\]/);
  assert.deepEqual(
    research
      .filter(({ event }) => event?.kind === "decision")
      .map(({ event }) => [event.role, event.action]),
    [["main", "answer"]],
  );

  writeFileSync(join(app, ".env"), "OPENAI_MODEL=file-model\n");
  const shell = await startPlayground({
    OPENAI_API_KEY: "test-key",
    OPENAI_MODEL: "shell-model",
  });
  assert.equal((await config(shell)).model, "openai/shell-model");
});
