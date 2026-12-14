// Revv's server as Effect wires it: every Context.Service tag, the Layer that
// implements it, and the services that Layer yields (`yield* Db`): the
// dependency graph AppLayer.ts has to satisfy.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

// The request Projections sends on stdin: read the examined revision under
// repository.root, its file list from repository.files.file, and installed
// packages (the TypeScript parser) from repository.checkout.
const request = JSON.parse(readFileSync(0, "utf8"));
const root = request.repository.root;
const checkout = request.repository.checkout ?? root;
const files = JSON.parse(readFileSync(request.repository.files.file, "utf8"));
const ts = createRequire(join(checkout, "package.json"))("typescript");

const walk = (node, visit) => {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
};

const SRC = "apps/server/src/";
const sources = files
  .filter(
    (f) =>
      f.startsWith(SRC) && f.endsWith(".ts") && !/\.test\.ts$/.test(f) && !f.endsWith(".tear.ts"),
  )
  .sort();
if (sources.length === 0) {
  process.stdout.write(
    JSON.stringify({
      protocolVersion: 0,
      schema: "graph/v0",
      presence: "absent",
      missingInputs: [SRC],
      entities: [],
      relationships: [],
    }),
  );
  process.exit(0);
}

const parsed = [];
const tags = new Map(); // class name -> { key, path }
for (const path of sources) {
  const body = readFileSync(join(root, path), "utf8");
  if (!body.includes("Context.Service") && !body.includes("Layer.")) continue;
  const source = ts.createSourceFile(path, body, ts.ScriptTarget.Latest, true);
  parsed.push({ path, source });
  for (const statement of source.statements) {
    if (!ts.isClassDeclaration(statement) || !statement.name) continue;
    const heritage = statement.heritageClauses?.flatMap((h) => h.types) ?? [];
    for (const type of heritage) {
      // class X extends Context.Service<X, {...}>()("Key")
      let call = type.expression;
      if (!ts.isCallExpression(call)) continue;
      const key =
        call.arguments[0] && ts.isStringLiteral(call.arguments[0])
          ? call.arguments[0].text
          : statement.name.text;
      while (ts.isCallExpression(call)) call = call.expression;
      if (
        ts.isPropertyAccessExpression(call) &&
        call.name.text === "Service" &&
        call.expression.getText() === "Context"
      ) {
        tags.set(statement.name.text, { key, path });
      }
    }
  }
}

const entities = new Map();
const relationships = new Map();
const area = (path) => {
  const rest = path.slice(SRC.length).split("/");
  return rest.length > 2 ? rest.slice(0, 2).join("/") : rest[0].replace(/\.ts$/, "");
};
for (const [name, tag] of tags) {
  entities.set(`service:${name}`, {
    id: `service:${name}`,
    kind: "service",
    label: name,
    data: { key: tag.key, area: area(tag.path), layer: null },
    evidence: [{ kind: "file", source: tag.path }],
  });
}

// Layer.effect(Tag, body) / Layer.scoped / Layer.sync: the body's `yield* Other`
// are what building Tag requires.
for (const { source } of parsed) {
  walk(source, (node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    const callee = node.expression;
    if (
      callee.expression.getText() !== "Layer" ||
      !["effect", "scoped", "sync", "succeed"].includes(callee.name.text)
    )
      return;
    const target = node.arguments[0];
    if (!target || !ts.isIdentifier(target) || !tags.has(target.text)) return;
    const service = entities.get(`service:${target.text}`);
    let holder = node.parent;
    while (holder && !ts.isVariableDeclaration(holder)) holder = holder.parent;
    if (holder && ts.isIdentifier(holder.name)) service.data.layer = holder.name.text;
    for (const arg of node.arguments.slice(1)) {
      walk(arg, (inner) => {
        if (!ts.isYieldExpression(inner) || !inner.asteriskToken || !inner.expression) return;
        const yielded = ts.isIdentifier(inner.expression)
          ? inner.expression.text
          : ts.isPropertyAccessExpression(inner.expression) &&
              ts.isIdentifier(inner.expression.expression)
            ? inner.expression.expression.text
            : null;
        if (!yielded || yielded === target.text || !tags.has(yielded)) return;
        const id = `requires:${target.text}->${yielded}`;
        relationships.set(id, {
          id,
          kind: "requires",
          from: `service:${target.text}`,
          to: `service:${yielded}`,
        });
      });
    }
  });
}

const sorted = (map) => [...map.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
process.stdout.write(
  JSON.stringify({
    protocolVersion: 0,
    schema: "graph/v0",
    entities: sorted(entities),
    relationships: sorted(relationships),
  }),
);
