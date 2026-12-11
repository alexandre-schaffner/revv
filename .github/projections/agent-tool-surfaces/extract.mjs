// Revv's agent write gateway: every MCP surface (ToolSpecBundle) an agent
// reaches, the tools each exposes, which declaration each tool comes from (a
// handler shared by two surfaces is one node with two arrows: CLAUDE.md
// invariant 2) and the content pipeline phase each write tool belongs to
// (invariant 4: A -> B -> C -> D for walkthroughs, L -> R for stack briefs).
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

const PROVIDERS = "apps/server/src/ai/providers/";
const PHASES = "apps/server/src/ai/providers/walkthrough-tools/phases.ts";

const sources = files
  .filter(
    (f) =>
      f.startsWith(PROVIDERS) &&
      f.endsWith(".ts") &&
      !/\.test\.ts$/.test(f) &&
      !f.endsWith(".tear.ts"),
  )
  .sort();
if (sources.length === 0) {
  process.stdout.write(
    JSON.stringify({
      protocolVersion: 0,
      schema: "graph/v0",
      presence: "absent",
      missingInputs: [PROVIDERS],
      entities: [],
      relationships: [],
    }),
  );
  process.exit(0);
}

const parsed = sources.map((path) => ({ path, source: parse(path) }));
const declarations = new Map(); // const name -> { path, node }
for (const { path, source } of parsed) {
  walk(source, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      declarations.set(node.name.text, { path, node: node.initializer });
    }
  });
}

const stringProp = (object, name) => {
  const p = object.properties.find((q) => propName(q) === name);
  if (!p || !ts.isPropertyAssignment(p)) return null;
  return ts.isStringLiteral(p.initializer) || ts.isNoSubstitutionTemplateLiteral(p.initializer)
    ? p.initializer.text
    : null;
};
const firstString = (node) => {
  let found = null;
  walk(node, (n) => {
    if (
      !found &&
      (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n))
    )
      found = n.text;
  });
  return found;
};

// A tool is where its declaration lives: the provider folder (or file).
const ownerOf = (path) => {
  const rest = path.slice(PROVIDERS.length);
  return rest.includes("/") ? rest.split("/")[0] : rest.replace(/\.ts$/, "");
};

const tools = new Map();
const toolFrom = (object, path) => {
  const name = stringProp(object, "name");
  const access = stringProp(object, "access");
  if (!name || !access) return null;
  const id = `tool:${ownerOf(path)}/${name}`;
  if (!tools.has(id)) {
    const description = object.properties.find((q) => propName(q) === "description");
    const opening =
      description && ts.isPropertyAssignment(description)
        ? firstString(description.initializer)
        : null;
    tools.set(id, { id, name, access, owner: ownerOf(path), path, opening: opening ?? "" });
  }
  return tools.get(id);
};

// Resolve an expression in a specs list to the tools it names, with the
// scope an external integration must hold for it, if any.
const resolve = (node, path, seen = new Set()) => {
  if (!node) return [];
  if (ts.isArrayLiteralExpression(node))
    return node.elements.flatMap((e) => resolve(e, path, seen));
  if (ts.isSpreadElement(node)) return resolve(node.expression, path, seen);
  if (
    ts.isAsExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isSatisfiesExpression?.(node)
  ) {
    return resolve(node.expression, path, seen);
  }
  if (ts.isIdentifier(node)) {
    const declared = declarations.get(node.text);
    if (!declared || seen.has(node.text)) return [];
    seen.add(node.text);
    return resolve(declared.node, declared.path, seen);
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (ts.isIdentifier(callee) && callee.text === "scoped" && node.arguments.length === 2) {
      const scope = ts.isStringLiteral(node.arguments[1]) ? node.arguments[1].text : null;
      return resolve(node.arguments[0], path, seen).map((t) => ({ ...t, scope }));
    }
    const object = node.arguments.find((a) => ts.isObjectLiteralExpression(a));
    if (object) {
      const tool = toolFrom(object, path);
      if (tool) return [{ tool, scope: null }];
    }
    if (node.arguments.length === 1) return resolve(node.arguments[0], path, seen);
  }
  return [];
};

// Phase windows of the walkthrough write tools (phases.ts), and the phase a
// stack-brief tool's description opens with ("Phase L.").
const walkthroughPhases = new Map();
if (files.includes(PHASES)) {
  walk(parse(PHASES), (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "TOOL_PHASES"
    ) {
      let object = node.initializer;
      while (object && !ts.isObjectLiteralExpression(object)) object = object.expression;
      for (const property of object?.properties ?? []) {
        if (
          !ts.isPropertyAssignment(property) ||
          !ts.isObjectLiteralExpression(property.initializer)
        )
          continue;
        const label = property.initializer.properties.find((q) => propName(q) === "label");
        const value = label && ts.isPropertyAssignment(label) ? label.initializer : null;
        walkthroughPhases.set(
          propName(property),
          value && ts.isStringLiteral(value)
            ? (value.text.match(/Phase ([A-Z])/)?.[1] ?? null)
            : "gate",
        );
      }
    }
  });
}

const entities = new Map();
const relationships = new Map();
const relate = (kind, from, to, data) => {
  const id = `${kind}:${from}->${to}`;
  relationships.set(id, { id, kind, from, to, ...(data ? { data } : {}) });
};

for (const { path, source } of parsed) {
  walk(source, (node) => {
    if (!ts.isObjectLiteralExpression(node)) return;
    const route = stringProp(node, "route");
    const server = stringProp(node, "name");
    const specs = node.properties.find((q) => propName(q) === "specs");
    if (!route || !server || !specs) return;
    const surface = `surface:${route}`;
    entities.set(surface, {
      id: surface,
      kind: "mcp-surface",
      label: `${server}  ${route}`,
      data: { server, route },
      evidence: [{ kind: "file", source: path }],
    });
    const exposed = ts.isPropertyAssignment(specs)
      ? resolve(specs.initializer, path)
      : ts.isShorthandPropertyAssignment(specs)
        ? resolve(specs.name, path)
        : [];
    const phases = [];
    for (const { tool, scope } of exposed) {
      relate("exposes", surface, tool.id, scope ? { scope } : undefined);
      let phase = null;
      if (route === "/mcp/walkthrough" && walkthroughPhases.has(tool.name))
        phase = walkthroughPhases.get(tool.name);
      else if (tool.access === "write")
        phase =
          tool.opening.match(/^Phase ([A-Z])\b/)?.[1] ??
          (/^Validation gate/.test(tool.opening) ? "gate" : null);
      if (phase && phase !== "gate") {
        const phaseId = `phase:${route}/${phase}`;
        if (!phases.includes(phase)) phases.push(phase);
        entities.set(phaseId, {
          id: phaseId,
          kind: "phase",
          label: `${server} · Phase ${phase}`,
          data: { pipeline: server, phase },
        });
        relate("advances", tool.id, phaseId);
      }
      tool.gate ||= phase === "gate";
    }
    phases.sort();
    for (let i = 1; i < phases.length; i++)
      relate("then", `phase:${route}/${phases[i - 1]}`, `phase:${route}/${phases[i]}`);
    const last = phases[phases.length - 1];
    for (const { tool } of exposed)
      if (tool.gate && last) relate("then", `phase:${route}/${last}`, tool.id);
  });
}

for (const tool of tools.values()) {
  if (![...relationships.values()].some((r) => r.to === tool.id)) continue;
  entities.set(tool.id, {
    id: tool.id,
    kind: tool.gate ? "completion-gate" : tool.access === "write" ? "write-tool" : "read-tool",
    label: tool.name,
    data: { access: tool.access, declaredIn: tool.owner },
    evidence: [{ kind: "file", source: tool.path }],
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
