import type { Database } from "../deps/databases.ts";
import type { Statement } from "./db.ts";
import { isObject } from "./security.ts";

// The schema of an app's props: which keys the app keeps about each person,
// their type and their rules. Each app has its own, which it defines itself
// through the API (or an administrator loads for it in the panel), and its
// props concern that app alone. It lives in the `app_schema_keys` table; the
// values, in `app_user_props`.

export const PROP_TYPES = ["string", "integer", "number", "boolean", "string[]"] as const;
export type PropType = (typeof PROP_TYPES)[number];

export type KeyDef = {
  key: string;
  type: PropType;
  /** A required key always has a value: its default, until something else is written. It cannot be removed from a user. */
  required: boolean;
  /** `null` means "no default". The value a person has while nothing was written for them. */
  default: unknown;
  description: string;
  /** Whether the person sees this prop on their own profile page. */
  selfVisible: boolean;
  /** For `string` and `string[]`: the only values accepted. `null` means any. */
  allowed: string[] | null;
  /** For `string` and `string[]`: the longest text accepted. `null` means the general limit. */
  maxLength: number | null;
};

export type Schema = Map<string, KeyDef>;

/** A dot is only part of the name (a convention to group related props): it nests nothing. */
const KEY_NAME = /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*$/;
export const MAX_TEXT = 4000;
export const MAX_ITEMS = 200;
/** All the props one app keeps about one user, as JSON, must fit in this many characters. */
export const MAX_PROPS_SIZE = 64_000;
/** The most keys one app's schema may have. */
export const MAX_KEYS = 500;

type Row = {
  key: string; type: string; required: number; default_value: string | null; description: string;
  self_visible: number; allowed: string | null; max_length: number | null;
};

const COLUMNS = "key, type, required, default_value, description, self_visible, allowed, max_length";

function fromRow(row: Row): KeyDef {
  return {
    key: row.key, type: row.type as PropType, required: row.required === 1,
    default: row.default_value === null ? null : JSON.parse(row.default_value),
    description: row.description, selfVisible: row.self_visible === 1,
    allowed: row.allowed === null ? null : (JSON.parse(row.allowed) as string[]), maxLength: row.max_length,
  };
}

/** The schema of one app, in the order the app gave its keys. */
export const schemaStatement = (appId: string): Statement =>
  [`SELECT ${COLUMNS} FROM app_schema_keys WHERE app_id = ? ORDER BY position, key`, appId];

/** The schemas of every app at once; the rows carry `app_id`. */
export const allSchemasStatement: Statement = [`SELECT app_id, ${COLUMNS} FROM app_schema_keys ORDER BY app_id, position, key`];

export function schemaFromRows(rows: unknown[]): Schema {
  return new Map((rows as Row[]).map((row) => [row.key, fromRow(row)]));
}

/** The rows of `allSchemasStatement`, split by app. */
export function schemasByApp(rows: unknown[]): Map<string, Schema> {
  const schemas = new Map<string, Schema>();
  for (const row of rows as (Row & { app_id: string })[]) {
    const schema = schemas.get(row.app_id) ?? new Map<string, KeyDef>();
    schema.set(row.key, fromRow(row));
    schemas.set(row.app_id, schema);
  }
  return schemas;
}

export async function loadSchema(db: Database, appId: string): Promise<Schema> {
  return schemaFromRows(await db.query(...schemaStatement(appId)));
}

export type ValueProblem = "wrong_type" | "not_allowed" | "too_long";

/** Why `value` cannot be stored under this key, or null if it can. */
export function checkValue(def: KeyDef, value: unknown): ValueProblem | null {
  const text = (item: unknown): ValueProblem | null => {
    if (typeof item !== "string") return "wrong_type";
    if (item.length > (def.maxLength ?? MAX_TEXT)) return "too_long";
    return def.allowed !== null && !def.allowed.includes(item) ? "not_allowed" : null;
  };
  switch (def.type) {
    case "string": return text(value);
    case "integer": return Number.isSafeInteger(value) ? null : "wrong_type";
    case "number": return typeof value === "number" && Number.isFinite(value) ? null : "wrong_type";
    case "boolean": return typeof value === "boolean" ? null : "wrong_type";
    case "string[]": {
      if (!Array.isArray(value)) return "wrong_type";
      if (value.length > MAX_ITEMS) return "too_long";
      for (const item of value) {
        const problem = text(item);
        if (problem) return problem;
      }
      return null;
    }
  }
}

export type DefinitionError =
  | "invalid_key_name" | "invalid_type" | "invalid_allowed" | "invalid_max_length"
  | "invalid_default" | "invalid_description" | "required_needs_default";

/** Reads a key definition. A string result is the code of what is wrong with it. */
export function parseDefinition(key: unknown, input: Record<string, unknown>): KeyDef | DefinitionError {
  if (typeof key !== "string" || key.length > 64 || !KEY_NAME.test(key)) return "invalid_key_name";
  const type = input.type as PropType;
  if (!PROP_TYPES.includes(type)) return "invalid_type";
  const textual = type === "string" || type === "string[]";

  let allowed: string[] | null = null;
  if (input.allowed !== undefined && input.allowed !== null) {
    const list = input.allowed;
    if (!textual || !Array.isArray(list) || list.length > MAX_ITEMS) return "invalid_allowed";
    if (!list.every((item) => typeof item === "string" && item !== "" && item.length <= MAX_TEXT)) return "invalid_allowed";
    allowed = [...new Set(list as string[])];
    if (allowed.length === 0) allowed = null;
  }

  let maxLength: number | null = null;
  if (input.maxLength !== undefined && input.maxLength !== null) {
    const length = input.maxLength;
    if (!textual || !Number.isSafeInteger(length) || (length as number) < 1 || (length as number) > MAX_TEXT) return "invalid_max_length";
    maxLength = length as number;
  }

  const description = input.description ?? "";
  if (typeof description !== "string" || description.length > 500) return "invalid_description";

  const def: KeyDef = {
    key, type, required: input.required === true, default: input.default ?? null,
    description, selfVisible: input.selfVisible === true, allowed, maxLength,
  };
  if (def.default !== null && checkValue(def, def.default) !== null) return "invalid_default";
  // A required key is one that always has a value, so it needs one to start with.
  if (def.required && def.default === null) return "required_needs_default";
  return def;
}

/** Whether two definitions say exactly the same thing. */
export const sameDefinition = (a: KeyDef, b: KeyDef) =>
  a.type === b.type && a.required === b.required && JSON.stringify(a.default) === JSON.stringify(b.default) &&
  a.description === b.description && a.selfVisible === b.selfVisible &&
  JSON.stringify(a.allowed) === JSON.stringify(b.allowed) && a.maxLength === b.maxLength;

const writeParams = (def: KeyDef) => [
  def.type, def.required, def.default === null ? null : JSON.stringify(def.default), def.description,
  def.selfVisible, def.allowed === null ? null : JSON.stringify(def.allowed), def.maxLength,
] as const;

const upsertStatement = (appId: string, def: KeyDef, position: number): Statement =>
  [`INSERT INTO app_schema_keys (app_id, key, type, required, default_value, description, self_visible, allowed, max_length, position)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (app_id, key) DO UPDATE SET type = excluded.type, required = excluded.required, default_value = excluded.default_value,
    description = excluded.description, self_visible = excluded.self_visible, allowed = excluded.allowed, max_length = excluded.max_length, position = excluded.position`,
  appId, def.key, ...writeParams(def), position];

export type ReplaceResult = {
  created: string[]; updated: string[]; unchanged: string[];
  /** Keys that were in the schema and not in the new one: gone, with every value stored under them. */
  removed: string[];
  /** Stored values that no longer fit their key and were erased: the person is back to the default. */
  dropped: number;
};

/**
 * Makes `defs` the whole schema of the app, in that order. Keys that are not
 * in `defs` are removed, with their values; a stored value that no longer
 * fits its key is erased, so the person falls back to the key's default (or
 * to nothing). Nothing is ever refused for the sake of a stored value: the
 * app owns these props and decides their rules. All in one transaction.
 */
export async function replaceSchema(db: Database, appId: string, defs: KeyDef[], audit: (result: ReplaceResult) => Statement): Promise<ReplaceResult> {
  const [rows, ...values] = await db.batch([
    schemaStatement(appId),
    ...defs.map((def): Statement => ["SELECT email, value FROM app_user_props WHERE app_id = ? AND key = ?", appId, def.key]),
  ]);
  const current = schemaFromRows(rows);
  const result: ReplaceResult = { created: [], updated: [], unchanged: [], removed: [], dropped: 0 };
  const statements: Statement[] = [];

  for (const [index, def] of defs.entries()) {
    const existing = current.get(def.key);
    if (existing && sameDefinition(existing, def)) {
      // The place in the order may still have changed.
      statements.push(["UPDATE app_schema_keys SET position = ? WHERE app_id = ? AND key = ?", index + 1, appId, def.key]);
      result.unchanged.push(def.key);
      continue;
    }
    statements.push(upsertStatement(appId, def, index + 1));
    (existing ? result.updated : result.created).push(def.key);
    for (const row of values[index] as { email: string; value: string }[]) {
      if (checkValue(def, JSON.parse(row.value)) === null) continue;
      statements.push(["DELETE FROM app_user_props WHERE app_id = ? AND email = ? AND key = ?", appId, row.email, def.key]);
      result.dropped++;
    }
  }
  const given = new Set(defs.map((def) => def.key));
  for (const key of current.keys()) {
    if (given.has(key)) continue;
    result.removed.push(key);
    statements.push(
      ["DELETE FROM app_user_props WHERE app_id = ? AND key = ?", appId, key],
      ["DELETE FROM app_schema_keys WHERE app_id = ? AND key = ?", appId, key],
    );
  }
  await db.batch([...statements, audit(result)]);
  return result;
}

export type PropsError = { ok: false; code: "unknown_prop" | "invalid_value" | "required_prop" | "props_too_large"; key?: string; problem?: ValueProblem };
export type PropsPlan = { ok: true; next: Record<string, unknown>; changes: Record<string, { from: unknown; to: unknown }> };

/**
 * Applies `changes` (key → new value, `null` removes the key) to `current`,
 * the props as `propsOf` gives them, and checks the result against the
 * schema. Nothing is written here. Removing a required key is refused:
 * setting it back to its default is a change like any other.
 */
export function planProps(schema: Schema, current: Record<string, unknown>, changes: unknown): PropsPlan | PropsError {
  if (!isObject(changes)) return { ok: false, code: "invalid_value" };
  const next = { ...current };
  const changed: PropsPlan["changes"] = {};
  for (const [key, value] of Object.entries(changes)) {
    const def = schema.get(key);
    if (!def) return { ok: false, code: "unknown_prop", key };
    if (value === null) {
      if (def.required) return { ok: false, code: "required_prop", key };
      if (key in next) changed[key] = { from: next[key], to: null };
      delete next[key];
      continue;
    }
    const problem = checkValue(def, value);
    if (problem) return { ok: false, code: "invalid_value", key, problem };
    if (JSON.stringify(next[key]) !== JSON.stringify(value)) changed[key] = { from: next[key] ?? null, to: value };
    next[key] = value;
  }
  if (JSON.stringify(next).length > MAX_PROPS_SIZE) return { ok: false, code: "props_too_large" };
  return { ok: true, next, changes: changed };
}

/** The props a person has while nothing was written for them: the default of every key that has one. */
export function defaultProps(schema: Schema): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const def of schema.values()) if (def.default !== null) props[def.key] = def.default;
  return props;
}

/**
 * The props of one person under one schema, as the app sees them: the
 * defaults, with the stored values that fit their key written over them. A
 * value under a key the schema no longer has, or that no longer fits it, does
 * not exist: "permission 0" wherever nothing valid was written.
 */
export function propsOf(schema: Schema, stored: Record<string, unknown>): Record<string, unknown> {
  const props = defaultProps(schema);
  for (const [key, value] of Object.entries(stored)) {
    const def = schema.get(key);
    if (def && checkValue(def, value) === null) props[key] = value;
  }
  return props;
}

/**
 * The statements that store a plan made by `planProps` for one app: one row
 * per key that changed. A key set to its default is still stored as written,
 * so it keeps that value if the default changes later.
 */
export function propsStatements(appId: string, email: string, plan: PropsPlan): Statement[] {
  return Object.entries(plan.changes).map(([key, { to }]): Statement =>
    to === null
      ? ["DELETE FROM app_user_props WHERE app_id = ? AND email = ? AND key = ?", appId, email, key]
      : [`INSERT INTO app_user_props (app_id, email, key, value) VALUES (?, ?, ?, ?)
          ON CONFLICT (app_id, email, key) DO UPDATE SET value = excluded.value`, appId, email, key, JSON.stringify(to)],
  );
}
