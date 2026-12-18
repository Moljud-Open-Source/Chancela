import type { Database, Databases, SqlParam } from "../deps/databases.ts";

/** One statement of a `db.batch`: the SQL and its parameters. */
export type Statement = [sql: string, ...params: SqlParam[]];

// The schema history. To change the schema, append a statement: never edit or
// remove one that already ran.
const MIGRATIONS = [
  `CREATE TABLE users (
    email TEXT PRIMARY KEY,
    is_admin INTEGER NOT NULL DEFAULT 0,
    authorized_by_environment INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    google_sub TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // One row per key, so two apps writing different keys never overwrite each other.
  // (Replaced further down by `app_user_props`, one table per the same idea, with the app.)
  `CREATE TABLE user_props (
    email TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (email, key)
  )`,
  "CREATE INDEX user_props_by_key ON user_props (key)",
  `CREATE TABLE schema_keys (
    key TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    required INTEGER NOT NULL DEFAULT 0,
    default_value TEXT,
    description TEXT NOT NULL DEFAULT '',
    self_visible INTEGER NOT NULL DEFAULT 0,
    allowed TEXT,
    max_length INTEGER,
    position INTEGER NOT NULL
  )`,
  `CREATE TABLE apps (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    key_hash TEXT UNIQUE,
    key_prefix TEXT,
    can_list INTEGER NOT NULL DEFAULT 0,
    can_create INTEGER NOT NULL DEFAULT 0,
    can_deactivate INTEGER NOT NULL DEFAULT 0,
    can_delete INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    rotated_at INTEGER
  )`,
  `CREATE TABLE app_permissions (
    app_id TEXT NOT NULL,
    key TEXT NOT NULL,
    can_read INTEGER NOT NULL DEFAULT 0,
    can_write INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (app_id, key)
  )`,
  `CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  "CREATE INDEX sessions_by_email ON sessions (email)",
  `CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    actor_type TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '{}',
    ip TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE TABLE throttle (
    bucket TEXT NOT NULL,
    window INTEGER NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (bucket, window)
  )`,
  // The profile photo: the picture apart, so reading a user never carries it.
  "ALTER TABLE users ADD COLUMN photo_at INTEGER",
  `CREATE TABLE user_photos (
    email TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    data BLOB NOT NULL
  )`,
  // Sign-in for the other apps. Each app lists the sites (origins) it runs on.
  `CREATE TABLE app_origins (
    app_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    PRIMARY KEY (app_id, origin)
  )`,
  // Tokens the apps check, each hanging from a session (`session_hash` is
  // `sessions.token_hash`) and valid only while that session exists, and only
  // for the app in `app_id`.
  `CREATE TABLE session_tokens (
    token_hash TEXT PRIMARY KEY,
    session_hash TEXT NOT NULL,
    app_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  "CREATE INDEX session_tokens_by_session ON session_tokens (session_hash)",
  // One-time codes that carry a sign-in to an app on another domain.
  `CREATE TABLE login_codes (
    code_hash TEXT PRIMARY KEY,
    session_hash TEXT NOT NULL,
    app_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  // The shared cookie for the apps under the same parent domain was removed:
  // its tokens were the rows without an app. Nothing accepts them any more.
  "DELETE FROM session_tokens WHERE app_id IS NULL",
  // Personal API tokens: a person creates one for one app, to use that app
  // without a browser. Off for every app until an administrator allows it.
  "ALTER TABLE apps ADD COLUMN allow_tokens INTEGER NOT NULL DEFAULT 0",
  `CREATE TABLE api_tokens (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    email TEXT NOT NULL,
    app_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_used_at INTEGER
  )`,
  "CREATE INDEX api_tokens_by_email ON api_tokens (email)",
  // The schema became each app's own: an app defines the props it keeps about
  // people (through the API, with its credential) and only it sees them. The
  // one shared schema and the permissions per key are gone. What an app could
  // already read or write is carried into its own schema, so nothing it saw
  // disappears on the update; the rest of the old props is erased with the old
  // tables. An app that could write some key keeps the power to write its props.
  `CREATE TABLE app_schema_keys (
    app_id TEXT NOT NULL,
    key TEXT NOT NULL,
    type TEXT NOT NULL,
    required INTEGER NOT NULL DEFAULT 0,
    default_value TEXT,
    description TEXT NOT NULL DEFAULT '',
    self_visible INTEGER NOT NULL DEFAULT 0,
    allowed TEXT,
    max_length INTEGER,
    position INTEGER NOT NULL,
    PRIMARY KEY (app_id, key)
  )`,
  `CREATE TABLE app_user_props (
    app_id TEXT NOT NULL,
    email TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (app_id, email, key)
  )`,
  "CREATE INDEX app_user_props_by_email ON app_user_props (email)",
  "ALTER TABLE apps ADD COLUMN can_write INTEGER NOT NULL DEFAULT 0",
  `INSERT INTO app_schema_keys (app_id, key, type, required, default_value, description, self_visible, allowed, max_length, position)
    SELECT p.app_id, k.key, k.type, k.required, k.default_value, k.description, k.self_visible, k.allowed, k.max_length, k.position
    FROM app_permissions p JOIN schema_keys k ON k.key = p.key WHERE p.can_read = 1 OR p.can_write = 1`,
  `INSERT OR IGNORE INTO app_user_props (app_id, email, key, value)
    SELECT p.app_id, v.email, v.key, v.value
    FROM app_permissions p JOIN user_props v ON v.key = p.key WHERE p.can_read = 1 OR p.can_write = 1`,
  "UPDATE apps SET can_write = 1 WHERE id IN (SELECT app_id FROM app_permissions WHERE can_write = 1)",
  "DROP TABLE app_permissions",
  "DROP TABLE user_props",
  "DROP TABLE schema_keys",
];

/** The one database of Chancela. */
export function openDb(databases: Databases): Database {
  return databases.open("chancela", MIGRATIONS);
}

/** Escapes `%`, `_` and `\` so user text can be used inside a LIKE pattern (with ESCAPE '\'). */
export function likeText(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}
