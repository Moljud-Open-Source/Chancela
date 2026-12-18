import type { Database } from "../deps/databases.ts";
import type { Statement } from "./db.ts";
import { propsOf, schemasByApp, allSchemasStatement, type KeyDef, type Schema } from "./schema.ts";

// What the panel and the apps' API share about users. The e-mail (lowercase)
// is the id of a user.

export type UserRow = {
  email: string; is_admin: number; authorized_by_environment: number; active: number;
  google_sub: string | null; photo_at: number | null; created_at: number; updated_at: number;
};

export const USER_COLUMNS = "email, is_admin, authorized_by_environment, active, google_sub, photo_at, created_at, updated_at";

/**
 * The root is "authorized by the environment": all its power comes from the
 * CHANCELA_FIRST_ROOT_EMAIL variable naming its e-mail, never from the
 * database. A row that was the root under an older value of the variable is
 * "stale": it administers nothing and cannot sign in, until an administrator
 * deletes it or converts it into a normal user.
 */
export function rootState(user: Pick<UserRow, "email" | "authorized_by_environment">, rootEmail: string | null): "current" | "stale" | null {
  if (rootEmail !== null && user.email === rootEmail) return "current";
  return user.authorized_by_environment === 1 ? "stale" : null;
}

/** Administrators and the root (current or stale) are out of reach of the apps' create, deactivate and delete. */
export function isProtected(user: UserRow, rootEmail: string | null): boolean {
  return user.is_admin === 1 || rootState(user, rootEmail) !== null;
}

/**
 * What every app is told about a person besides its own props: whether they
 * are the root of Chancela, and whether they administer it (the root counts).
 * An app treats an administrator of Chancela as an administrator of its own.
 */
export function standing(user: Pick<UserRow, "email" | "authorized_by_environment" | "is_admin">, rootEmail: string | null): { admin: boolean; root: boolean } {
  const root = rootState(user, rootEmail) === "current";
  return { admin: root || user.is_admin === 1, root };
}

/** The stored values of one app for one person (rows of `app_user_props`), as an object. */
export function propsFromRows(rows: unknown[]): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const row of rows as { key: string; value: string }[]) props[row.key] = JSON.parse(row.value);
  return props;
}

/** One user and, for one app, the values stored for them, in a single round trip. */
export async function loadUser(db: Database, email: string, appId: string): Promise<{ user: UserRow | null; stored: Record<string, unknown> }> {
  const [users, props] = await db.batch([
    [`SELECT ${USER_COLUMNS} FROM users WHERE email = ?`, email],
    ["SELECT key, value FROM app_user_props WHERE app_id = ? AND email = ?", appId, email],
  ]);
  return { user: (users[0] as UserRow | undefined) ?? null, stored: propsFromRows(props) };
}

export async function findUser(db: Database, email: string): Promise<UserRow | null> {
  return (await db.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE email = ?`, email))[0] ?? null;
}

/** One app's props about one person, as the panel shows them: the schema (in order) and the values as the app sees them. */
export type AppProps = { id: string; name: string; keys: KeyDef[]; props: Record<string, unknown>; schema: Schema };

/**
 * Every app that has a schema, with what it sees of this person. The
 * administrators are the only ones who see all the apps' props side by side.
 */
export async function loadAppProps(db: Database, email: string): Promise<AppProps[]> {
  const [apps, keys, values] = await db.batch([
    ["SELECT id, name FROM apps ORDER BY name"],
    allSchemasStatement,
    ["SELECT app_id, key, value FROM app_user_props WHERE email = ?", email],
  ]);
  const schemas = schemasByApp(keys);
  return (apps as { id: string; name: string }[]).flatMap((app) => {
    const schema = schemas.get(app.id);
    if (!schema) return [];
    const stored = propsFromRows(values.filter((row) => row.app_id === app.id));
    return [{ ...app, keys: [...schema.values()], props: propsOf(schema, stored), schema }];
  });
}

/** Creates the user. Fails (nothing written) if the e-mail already exists. The props come apart, from `propsStatements`. */
export function createUserStatements(email: string, isAdmin: boolean): Statement[] {
  const now = Date.now();
  return [["INSERT INTO users (email, is_admin, created_at, updated_at) VALUES (?, ?, ?, ?)", email, isAdmin, now, now]];
}

/** Deactivating is reversible and keeps the props; it also ends the person's sessions and revokes their API tokens. */
export function setActiveStatements(email: string, active: boolean): Statement[] {
  return [
    ["UPDATE users SET active = ?, updated_at = ? WHERE email = ?", active, Date.now(), email],
    ...(active ? [] : [["DELETE FROM sessions WHERE email = ?", email], ["DELETE FROM api_tokens WHERE email = ?", email]] as Statement[]),
  ];
}

/** Deleting is final: the user, every app's props about them, their photo, their sessions and their API tokens. */
export function deleteUserStatements(email: string): Statement[] {
  return [
    ["DELETE FROM app_user_props WHERE email = ?", email],
    ["DELETE FROM user_photos WHERE email = ?", email],
    ["DELETE FROM sessions WHERE email = ?", email],
    ["DELETE FROM api_tokens WHERE email = ?", email],
    ["DELETE FROM users WHERE email = ?", email],
  ];
}

export const touchStatement = (email: string): Statement => ["UPDATE users SET updated_at = ? WHERE email = ?", Date.now(), email];
