import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { openAIModel } from "agent-lab";
import {
  buildExample,
  describeExample,
  exampleInput,
  examples,
} from "./agents.mjs";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "4173" },
  },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw Error("Choose a port between 0 and 65535.");
// These two settings are single-line values. Exported settings take precedence.
const envFile = await readFile(".env", "utf8").catch(() => "");
function setting(name) {
  if (process.env[name] !== undefined) return process.env[name].trim();
  const assignment = new RegExp(
    `^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[ \\t]*(.*)$`,
    "m",
  );
  const line = envFile.match(assignment)?.[1];
  const value = line?.match(/^(?:"([^"]*)"|'([^']*)'|([^#'"]*))\s*(?:#.*)?$/);
  return (value?.[1] ?? value?.[2] ?? value?.[3] ?? "").trim();
}
const apiKey = setting("OPENAI_API_KEY");
const model = apiKey
  ? openAIModel({ apiKey, model: setting("OPENAI_MODEL") || "gpt-4.1-mini" })
  : null;
const assets = {
  "/": "index.html",
  "/app.mjs": "app.mjs",
  "/style.css": "style.css",
};

const sessions = new Map();
const catalog = examples.map(describeExample);

async function operate(agent, example, input) {
  switch (input.op) {
    case "run":
      if (typeof input.text === "string" && input.text.trim())
        return agent.run(exampleInput(example, input.text));
      break;
    case "resume":
      if (typeof input.runId === "string" && input.reply)
        return agent.resume(input.runId, input.reply);
      break;
    case "review":
      if (
        Array.isArray(input.runIds) &&
        input.runIds.every((id) => typeof id === "string") &&
        typeof input.feedback === "string"
      )
        return agent.review(input.runIds, input.feedback);
      break;
    case "apply":
      if (typeof input.candidateId === "string") {
        await agent.apply(input.candidateId);
        return true;
      }
  }
  throw Error("Invalid request");
}

const server = createServer(async (req, res) => {
  const send = (status, type, body) => {
    res.writeHead(status, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(body);
  };
  const host = req.headers.host;
  const bound = server.address().port;
  if (![`127.0.0.1:${bound}`, `localhost:${bound}`].includes(host))
    return send(403, "text/plain", "Invalid host");
  const path = req.url.split("?")[0];
  try {
    if (req.method === "GET" && path === "/config") {
      return send(
        200,
        "application/json",
        JSON.stringify({
          model: model?.id ?? null,
          examples: model ? catalog : [],
        }),
      );
    }
    if (req.method === "POST" && path === "/agent") {
      if (!model) return send(503, "text/plain", "OPENAI_API_KEY is required");
      if (
        req.headers.origin !== `http://${host}` ||
        req.headers["content-type"] !== "application/json"
      )
        return send(403, "text/plain", "Invalid request");
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65536) return send(413, "text/plain", "Request too large");
        chunks.push(chunk);
      }
      let input;
      try {
        input = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        return send(400, "text/plain", "Invalid JSON");
      }
      const example = examples.find((item) => item.id === input?.example);
      if (
        !example ||
        typeof input.session !== "string" ||
        !/^[0-9a-f-]{36}$/.test(input.session)
      )
        return send(400, "text/plain", "Invalid session");
      let session = sessions.get(input.session);
      if (!session) {
        if (input.op !== "run")
          return send(404, "text/plain", "Session expired");
        session = { example, stream: null };
        session.agent = buildExample(example, model, (event) => {
          session.stream?.write(JSON.stringify({ event }) + "\n");
        });
        sessions.set(input.session, session);
      }
      if (session.example !== example || session.stream)
        return send(409, "text/plain", "Session unavailable");
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-store",
      });
      session.stream = res;
      try {
        const result = await operate(session.agent, example, input);
        res.end(JSON.stringify({ result }) + "\n");
      } catch {
        res.end(
          JSON.stringify({
            error: "The playground could not complete the request.",
          }) + "\n",
        );
      } finally {
        session.stream = null;
      }
      return;
    }
    if (req.method !== "GET")
      return send(405, "text/plain", "Method unavailable");
    const file = Object.hasOwn(assets, path) && assets[path];
    if (!file) return send(404, "text/plain", "Page unavailable");
    const type = file.endsWith(".html")
      ? "text/html"
      : file.endsWith(".css")
        ? "text/css"
        : "text/javascript";
    return send(
      200,
      type + "; charset=utf-8",
      await readFile(new URL(file, import.meta.url)),
    );
  } catch (err) {
    return send(
      err?.code === "ENOENT" ? 404 : 502,
      "text/plain",
      "Resource unavailable",
    );
  }
});
server.on("error", (err) => {
  console.error(
    err.code === "EADDRINUSE"
      ? "Port in use. Choose another with --port 4174."
      : err.message,
  );
  process.exitCode = 1;
});
server.listen(port, "127.0.0.1", () =>
  console.log(
    `Agent Lab playground  http://127.0.0.1:${server.address().port}/`,
  ),
);
