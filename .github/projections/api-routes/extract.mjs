// Revv's HTTP API as the Elysia routers declare it: every route, the router
// that serves it, the auth plugin it sits behind (withAuth, withAccount) and
// whether the `ownedBy` guard (routes/ownership.ts, the only ownership check)
// runs before it. In Elysia a plugin or hook covers the routes declared after
// it in the chain, so each route takes what precedes it.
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

const parse = (path) =>
  ts.createSourceFile(path, readFileSync(join(root, path), "utf8"), ts.ScriptTarget.Latest, true);

const walk = (node, visit) => {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
};

const propName = (p) =>
  p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null;

const ROUTES = "apps/server/src/routes/";
const METHODS = new Set(["get", "post", "put", "patch", "delete"]);
const AUTH = new Set(["withAuth", "withAccount"]);

const sources = files
  .filter((f) => f.startsWith(ROUTES) && f.endsWith(".ts") && !/\.test\.ts$/.test(f))
  .sort();
if (sources.length === 0) {
  process.stdout.write(
    JSON.stringify({
      protocolVersion: 0,
      schema: "graph/v0",
      presence: "absent",
      missingInputs: [ROUTES],
      entities: [],
      relationships: [],
    }),
  );
  process.exit(0);
}

const entities = new Map();
const relationships = new Map();
const relate = (kind, from, to) => {
  const id = `${kind}:${from}->${to}`;
  relationships.set(id, { id, kind, from, to });
};
const text = (node) =>
  node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;

// Unwind `new Elysia({...}).use(a).get("/x", h)...` into its calls, in source order.
const chainOf = (expression) => {
  const calls = [];
  let node = expression;
  while (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    calls.unshift({ name: node.expression.name.text, args: node.arguments });
    node = node.expression.expression;
  }
  if (
    !ts.isNewExpression(node) ||
    !ts.isIdentifier(node.expression) ||
    node.expression.text !== "Elysia"
  )
    return null;
  const options = node.arguments?.[0];
  let prefix = "";
  if (options && ts.isObjectLiteralExpression(options)) {
    const p = options.properties.find((q) => propName(q) === "prefix");
    prefix = (p && ts.isPropertyAssignment(p) && text(p.initializer)) || "";
  }
  return { prefix, calls };
};

const routers = new Map(); // variable name -> router id
const pending = [];
for (const path of sources) {
  walk(parse(path), (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return;
    const chain = chainOf(node.initializer);
    if (!chain) return;
    const file = path.slice(ROUTES.length).replace(/\.ts$/, "");
    const id = `router:${file}#${node.name.text}`;
    routers.set(node.name.text, id);
    pending.push({ id, path, file, name: node.name.text, ...chain });
  });
}

// A router's routes also take the prefix of the router that mounts it
// (`new Elysia({ prefix: "/api/settings/cache" }).use(signingTestRoute)`).
const parentOf = new Map();
for (const router of pending) {
  for (const call of router.calls) {
    const used =
      call.name === "use" && call.args[0] && ts.isIdentifier(call.args[0])
        ? call.args[0].text
        : null;
    if (used && routers.has(used) && !parentOf.has(routers.get(used)))
      parentOf.set(routers.get(used), router);
  }
}
const prefixOf = (router, seen = new Set()) => {
  if (seen.has(router.id)) return router.prefix;
  seen.add(router.id);
  const parent = parentOf.get(router.id);
  return (parent ? prefixOf(parent, seen) : "") + router.prefix;
};

for (const router of pending) {
  const prefix = prefixOf(router);
  let auth = "none";
  let guard = null;
  let routes = 0;
  for (const call of router.calls) {
    if (call.name === "use" && call.args[0] && ts.isIdentifier(call.args[0])) {
      const used = call.args[0].text;
      if (AUTH.has(used)) auth = used;
      else if (routers.has(used)) relate("mounts", router.id, routers.get(used));
    }
    if (call.name === "onBeforeHandle" && call.args[0] && ts.isCallExpression(call.args[0])) {
      const callee = call.args[0].expression;
      if (ts.isIdentifier(callee) && callee.text === "ownedBy") {
        const fields = call.args[0].arguments[0];
        guard =
          fields && ts.isObjectLiteralExpression(fields)
            ? fields.properties
                .map((q) => `:${propName(q)} → ${text(q.initializer) ?? "?"}`)
                .sort()
                .join(", ")
            : "ownedBy";
      }
    }
    if (METHODS.has(call.name) && text(call.args[0]) !== null) {
      const method = call.name.toUpperCase();
      const full = (prefix + text(call.args[0])).replace(/\/+$/, "") || "/";
      const id = `route:${method} ${full}`;
      entities.set(id, {
        id,
        kind:
          auth === "none" ? "public-route" : guard ? "owner-guarded-route" : "authenticated-route",
        label: `${method} ${full}`,
        data: { method, path: full, auth, ownershipGuard: guard },
        evidence: [{ kind: "file", source: router.path }],
      });
      relate("serves", router.id, id);
      routes++;
    }
  }
  if (routes > 0 || [...relationships.values()].some((r) => r.from === router.id)) {
    entities.set(router.id, {
      id: router.id,
      kind: "router",
      label: `${router.file} · ${router.name}`,
      data: { prefix: prefix || "/" },
      evidence: [{ kind: "file", source: router.path }],
    });
  }
}
for (const [id, r] of relationships)
  if (!entities.has(r.from) || !entities.has(r.to)) relationships.delete(id);

const sorted = (map) => [...map.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
process.stdout.write(
  JSON.stringify({
    protocolVersion: 0,
    schema: "graph/v0",
    entities: sorted(entities),
    relationships: sorted(relationships),
  }),
);
