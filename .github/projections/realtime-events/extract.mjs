// Revv's realtime contract: every envelope on the one SSE stream
// (packages/shared/src/events.ts), the server modules that send it, and the
// web stores its dispatch hands it to (apps/web/src/lib/stores/events.svelte.ts).
// The durable and live walkthrough events ride inside walkthrough:event and
// walkthrough:live.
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

const EVENTS = "packages/shared/src/events.ts";
const WALKTHROUGH = "packages/shared/src/walkthrough.ts";
const DISPATCH = "apps/web/src/lib/stores/events.svelte.ts";

const entities = new Map();
const relationships = new Map();
const entity = (e) => entities.set(e.id, e);
const relate = (kind, from, to, data) => {
  const id = `${kind}:${from}->${to}`;
  const prior = relationships.get(id);
  if (prior && data?.handlers) {
    prior.data.handlers = [...new Set([...prior.data.handlers, ...data.handlers])].sort();
    return;
  }
  relationships.set(id, { id, kind, from, to, ...(data ? { data } : {}) });
};

if (!files.includes(EVENTS)) {
  process.stdout.write(
    JSON.stringify({
      protocolVersion: 0,
      schema: "graph/v0",
      presence: "absent",
      missingInputs: [EVENTS],
      entities: [],
      relationships: [],
    }),
  );
  process.exit(0);
}

const contractOf = (doc) => {
  const text = (doc ?? "").trim().toLowerCase();
  if (text.startsWith("delta")) return text.includes("live-only") ? "delta, live-only" : "delta";
  if (text.startsWith("full state") || text.startsWith("full-state")) return "full-state";
  if (text.startsWith("signal")) return "signal";
  return "undocumented";
};

const docOf = (node) => {
  const docs = node.jsDoc ?? [];
  const last = docs[docs.length - 1];
  if (!last) return null;
  return typeof last.comment === "string"
    ? last.comment
    : (last.comment ?? []).map((c) => c.text).join("");
};

const literalType = (member) =>
  member.type && ts.isLiteralTypeNode(member.type) && ts.isStringLiteral(member.type.literal)
    ? member.type.literal.text
    : null;

// Envelopes: every interface in events.ts with a literal `type`.
const envelopes = new Set();
const shared = parse(EVENTS);
for (const statement of shared.statements) {
  if (!ts.isInterfaceDeclaration(statement)) continue;
  const typeMember = statement.members.find((m) => propName(m) === "type");
  const type = typeMember && literalType(typeMember);
  if (!type) continue;
  const dataMember = statement.members.find((m) => propName(m) === "data");
  const payload =
    dataMember?.type && ts.isTypeLiteralNode(dataMember.type)
      ? dataMember.type.members.map(propName).filter(Boolean)
      : [];
  envelopes.add(type);
  entity({
    id: `event:${type}`,
    kind: "envelope",
    label: type,
    data: {
      namespace: type.split(":")[0],
      contract: contractOf(docOf(statement)),
      interface: statement.name.text,
      payload,
    },
    evidence: [{ kind: "file", source: EVENTS }],
  });
}

// Walkthrough events, carried inside walkthrough:event (durable, seq'd) and
// walkthrough:live (never replayed).
if (files.includes(WALKTHROUGH)) {
  const source = parse(WALKTHROUGH);
  const carriers = {
    WalkthroughDurableEvent: "walkthrough:event",
    WalkthroughLiveEvent: "walkthrough:live",
  };
  for (const statement of source.statements) {
    if (!ts.isTypeAliasDeclaration(statement)) continue;
    const carrier = carriers[statement.name.text];
    if (!carrier || !envelopes.has(carrier) || !ts.isUnionTypeNode(statement.type)) continue;
    for (const member of statement.type.types) {
      if (!ts.isTypeLiteralNode(member)) continue;
      const typeMember = member.members.find((m) => propName(m) === "type");
      const type = typeMember && literalType(typeMember);
      if (!type) continue;
      const id = `walkthrough-event:${type}`;
      entity({
        id,
        kind:
          carrier === "walkthrough:event" ? "durable-walkthrough-event" : "live-walkthrough-event",
        label: type,
        data: { carriedBy: carrier },
        evidence: [{ kind: "file", source: WALKTHROUGH }],
      });
      relate("carries", `event:${carrier}`, id);
    }
  }
}

// Senders: a server module that builds an object literal whose `type` names
// an envelope (or a namespaced walkthrough event).
const sendable = new Map();
for (const type of envelopes) sendable.set(type, `event:${type}`);
for (const e of entities.values()) {
  if (e.kind.endsWith("walkthrough-event") && e.label.includes(":")) sendable.set(e.label, e.id);
}
const serverFiles = files
  .filter(
    (f) =>
      f.startsWith("apps/server/src/") &&
      /\.ts$/.test(f) &&
      !/\.(test|property\.test)\.ts$/.test(f) &&
      !f.endsWith(".tear.ts"),
  )
  .sort();
for (const path of serverFiles) {
  const text = readFileSync(join(root, path), "utf8");
  if (!text.includes("type:")) continue;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const sent = new Set();
  walk(source, (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      propName(node) === "type" &&
      ts.isStringLiteral(node.initializer) &&
      sendable.has(node.initializer.text)
    ) {
      sent.add(sendable.get(node.initializer.text));
    }
  });
  if (sent.size === 0) continue;
  const label = path.slice("apps/server/src/".length).replace(/\.ts$/, "");
  const id = `server:${label}`;
  entity({
    id,
    kind: "server-module",
    label,
    data: { area: label.split("/").slice(0, -1).join("/") || "." },
    evidence: [{ kind: "file", source: path }],
  });
  for (const target of sent) relate("sends", id, target);
}

// Receivers: the dispatch switch in the web's event store, and each type's
// catch-up after a reconnect (CATCH_UP).
if (files.includes(DISPATCH)) {
  const source = parse(DISPATCH);
  const moduleOf = new Map();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith(".") && !specifier.startsWith("$lib/")) continue;
    const label = specifier.startsWith("$lib/")
      ? specifier.slice(5)
      : `stores/${specifier.replace(/^\.\//, "")}`;
    const bindings = statement.importClause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings))
      moduleOf.set(bindings.name.text, label.replace(/\.svelte$/, ""));
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements)
        moduleOf.set(element.name.text, label.replace(/\.svelte$/, ""));
    }
  }
  const target = (expression) => {
    if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) {
      const module = moduleOf.get(expression.expression.text);
      return module ? { module, handler: expression.name.text } : null;
    }
    if (ts.isIdentifier(expression)) {
      const module = moduleOf.get(expression.text);
      return module ? { module, handler: expression.text } : null;
    }
    return null;
  };
  const store = (module) => {
    const id = `web:${module}`;
    entity({
      id,
      kind: "web-store",
      label: module,
      data: {},
      evidence: [{ kind: "file", source: DISPATCH }],
    });
    return id;
  };
  walk(source, (node) => {
    if (
      ts.isCaseClause(node) &&
      ts.isStringLiteral(node.expression) &&
      envelopes.has(node.expression.text)
    ) {
      const event = `event:${node.expression.text}`;
      for (const statement of node.statements) {
        walk(statement, (inner) => {
          if (!ts.isCallExpression(inner)) return;
          const hit = target(inner.expression);
          if (hit) relate("handled-by", event, store(hit.module), { handlers: [hit.handler] });
        });
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "CATCH_UP" &&
      node.initializer &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const property of node.initializer.properties) {
        const type = propName(property);
        const event = entities.get(`event:${type}`);
        if (!event || !ts.isPropertyAssignment(property)) continue;
        const value = property.initializer;
        if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
          event.data.afterReconnect = value.text;
        } else if (ts.isArrayLiteralExpression(value)) {
          event.data.afterReconnect = value.elements
            .map(target)
            .filter(Boolean)
            .map((t) => `${t.module}.${t.handler}`)
            .sort();
        }
      }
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
