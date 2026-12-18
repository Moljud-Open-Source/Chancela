import type { Database } from "../deps/databases.ts";
import type { Statement } from "./db.ts";
import { schemaFromRows, type Schema } from "./schema.ts";
import { clientAddress, randomToken, sha256Hex } from "./security.ts";
import { hit, KEY_LIMIT, KEY_WINDOW, peekStatement } from "./throttle.ts";

// The other systems of the organization. Each has one credential and its own
// schema: the props it keeps about people, which it defines itself and which
// only it (and the administrators) see. Beyond its own props, every app is
// told whether a person is the root or an administrator of Chancela. Anything
// more (listing, creating, deactivating or removing users, writing its props)
// is a power an administrator grants; nothing is granted by default.

export type AppRow = {
  id: string; name: string; key_hash: string | null; key_prefix: string | null;
  can_list: number; can_create: number; can_deactivate: number; can_delete: number; can_write: number; allow_tokens: number;
  created_at: number; rotated_at: number | null;
};

export const APP_COLUMNS = "id, name, key_hash, key_prefix, can_list, can_create, can_deactivate, can_delete, can_write, allow_tokens, created_at, rotated_at";

/** The powers an administrator can grant an app, and the column of each. */
export const POWERS = { list: "can_list", create: "can_create", deactivate: "can_deactivate", delete: "can_delete", write: "can_write" } as const;
export type Power = keyof typeof POWERS;

export function powersOf(app: AppRow): Record<Power, boolean> {
  return { list: app.can_list === 1, create: app.can_create === 1, deactivate: app.can_deactivate === 1, delete: app.can_delete === 1, write: app.can_write === 1 };
}

/**
 * A new credential. `plain` is shown to the administrator once and never
 * stored: the database keeps its hash, and a prefix to recognise it on screen.
 */
export async function newCredential(): Promise<{ plain: string; hash: string; prefix: string }> {
  const plain = `chk_${randomToken()}`;
  return { plain, hash: await sha256Hex(plain), prefix: plain.slice(0, 10) };
}

export const newAppId = () => `app_${randomToken().slice(0, 16)}`;

export function apiError(status: number, code: string, message: string, extra: Record<string, unknown> = {}): Response {
  return Response.json({ error: { code, message, ...extra } }, { status });
}

/**
 * The app that owns the credential in `Authorization: Bearer …`, with its
 * schema; or the response that refuses the request. Wrong credentials are
 * counted per client address: past the limit, that address is refused for the
 * rest of the window, whatever it sends.
 */
export async function authenticate(db: Database, request: Request): Promise<{ app: AppRow; schema: Schema } | Response> {
  const bucket = `key:${clientAddress(request)}`;
  const header = request.headers.get("Authorization") ?? "";
  const credential = /^Bearer chk_[A-Za-z0-9_-]{20,100}$/.test(header) ? header.slice(7) : null;
  const hash = credential ? await sha256Hex(credential) : "";

  const lookups: Statement[] = [peekStatement(bucket, KEY_WINDOW)];
  if (credential) {
    lookups.push(
      [`SELECT ${APP_COLUMNS} FROM apps WHERE key_hash = ?`, hash],
      [`SELECT k.key, k.type, k.required, k.default_value, k.description, k.self_visible, k.allowed, k.max_length
        FROM app_schema_keys k JOIN apps a ON a.id = k.app_id WHERE a.key_hash = ? ORDER BY k.position, k.key`, hash],
    );
  }
  const [counted, apps = [], keys = []] = await db.batch(lookups);
  if (((counted[0]?.count as number | undefined) ?? 0) >= KEY_LIMIT) {
    return apiError(429, "too_many_attempts", "Too many wrong credentials from this address. Try again in a few minutes.");
  }
  const app = apps[0] as AppRow | undefined;
  if (!app) {
    await hit(db, bucket, KEY_WINDOW);
    return apiError(401, "unauthorized", "Send a valid credential as 'Authorization: Bearer chk_…'.");
  }
  return { app, schema: schemaFromRows(keys) };
}
