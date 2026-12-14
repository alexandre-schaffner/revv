// Revv's SQLite journal (CLAUDE.md invariant 1: SQLite is authoritative), as
// drizzle-kit itself recorded it: the newest migration snapshot under
// apps/server/src/db/migrations/meta. Tables, columns, keys, indexes and
// foreign keys, with each foreign key's ON DELETE.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const request = JSON.parse(readFileSync(0, "utf8"));
const root = request.repository.root;
const files = JSON.parse(readFileSync(request.repository.files.file, "utf8"));

const META = "apps/server/src/db/migrations/meta/";
const snapshots = files
  .filter((f) => f.startsWith(META) && /^\d+_snapshot\.json$/.test(f.slice(META.length)))
  .sort();
const latest = snapshots[snapshots.length - 1];
if (!latest) {
  process.stdout.write(
    JSON.stringify({
      protocolVersion: 0,
      schema: "database/v0",
      presence: "absent",
      missingInputs: [`${META}*_snapshot.json`],
      entities: [],
      relationships: [],
    }),
  );
  process.exit(0);
}
const snapshot = JSON.parse(readFileSync(join(root, latest), "utf8"));
const evidence = [{ kind: "file", source: latest }];

const entities = [];
const relationships = [];
const tableId = (t) => `table:${t}`;
const columnId = (t, c) => `column:${t}/${c}`;

for (const table of Object.values(snapshot.tables ?? {})) {
  const t = table.name;
  const composite = Object.values(table.compositePrimaryKeys ?? {});
  const compositeColumns = new Set(composite.flatMap((k) => k.columns));
  entities.push({
    id: tableId(t),
    kind: "table",
    label: t,
    data: {},
    confidence: "authoritative",
    evidence,
  });
  for (const column of Object.values(table.columns ?? {})) {
    const id = columnId(t, column.name);
    entities.push({
      id,
      kind: "column",
      label: column.name,
      data: {
        type: column.type,
        databaseType: column.type,
        nullable: !column.notNull,
        primaryKey: Boolean(column.primaryKey) || compositeColumns.has(column.name),
        ...(column.default !== undefined ? { default: String(column.default) } : {}),
        ...(column.autoincrement ? { autoincrement: true } : {}),
        ...(column.generated ? { generated: column.generated } : {}),
      },
      confidence: "authoritative",
      evidence,
    });
    relationships.push({
      id: `contains:${tableId(t)}/${id}`,
      kind: "contains",
      from: tableId(t),
      to: id,
    });
  }
  const constraint = (name, type, columns, extra = {}) => {
    const id = `constraint:${t}/${type}/${name}`;
    entities.push({
      id,
      kind: "constraint",
      label: name,
      data: { type, table: t, columns, ...extra },
      confidence: "authoritative",
      evidence,
    });
    for (const c of columns)
      relationships.push({
        id: `constrains:${id}/${c}`,
        kind: "constrains",
        from: id,
        to: columnId(t, c),
      });
  };
  for (const key of composite) constraint(key.name ?? `${t}_pk`, "primary-key", key.columns);
  for (const index of Object.values(table.indexes ?? {})) {
    constraint(
      index.name,
      index.isUnique ? "unique" : "index",
      index.columns,
      index.where ? { where: index.where } : {},
    );
  }
  for (const unique of Object.values(table.uniqueConstraints ?? {}))
    constraint(unique.name, "unique", unique.columns);
  for (const check of Object.values(table.checkConstraints ?? {})) {
    const id = `constraint:${t}/check/${check.name}`;
    entities.push({
      id,
      kind: "constraint",
      label: check.name,
      data: { type: "check", table: t, value: check.value },
      confidence: "authoritative",
      evidence,
    });
  }
  for (const fk of Object.values(table.foreignKeys ?? {})) {
    relationships.push({
      id: `foreign-key:${fk.name}`,
      kind: "foreign-key",
      from: tableId(fk.tableFrom),
      to: tableId(fk.tableTo),
      data: {
        columns: fk.columnsFrom,
        principalColumns: fk.columnsTo,
        onDelete: fk.onDelete ?? "no action",
        onUpdate: fk.onUpdate ?? "no action",
      },
    });
  }
}

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
process.stdout.write(
  JSON.stringify({
    protocolVersion: 0,
    schema: "database/v0",
    metadata: { authority: "drizzle-kit migration snapshot", dialect: snapshot.dialect },
    entities: entities.sort(byId),
    relationships: relationships.sort(byId),
  }),
);
