// Small helpers shared by every module: response headers, the check that a
// change really comes from our own pages, hashing, random tokens and cookies.

const HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; " +
    "form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Strict-Transport-Security": "max-age=31536000",
};

/** The same response with the security headers every route sends. */
export function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(HEADERS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, headers });
}

export function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

/** The header our own pages add to every call that changes data. */
export const REQUEST_HEADER = "X-Chancela-Request";

/**
 * True when a data-changing call comes from Chancela's own pages: it carries
 * our header (which a foreign site cannot add without the browser asking
 * first), and the browser's own report of where it comes from, when present,
 * is this same site. `publicOrigin` is the address people open Chancela at,
 * when the installation sets one: the browser reports that address, while the
 * request arrives at another.
 */
export function isOwnRequest(request: Request, publicOrigin: string | null = null): boolean {
  if (request.headers.get(REQUEST_HEADER) !== "1") return false;
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== new URL(request.url).origin && origin !== publicOrigin) return false;
  const site = request.headers.get("Sec-Fetch-Site");
  return site === null || site === "same-origin" || site === "none";
}

export function clientAddress(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "unknown";
}

export function base64Url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A random, unguessable token: 32 bytes as URL-safe text. */
export function randomToken(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

export async function sha256Hex(text: string): Promise<string> {
  return Array.from(await sha256(text), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

/**
 * A `Set-Cookie` value. `maxAge` 0 removes the cookie. With `domain`, the
 * cookie also reaches the other sites under that domain (never possible for a
 * `__Host-` cookie).
 */
export function cookie(name: string, value: string, maxAge: number, httpOnly = true, domain?: string): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; SameSite=Lax${httpOnly ? "; HttpOnly" : ""}${domain ? `; Domain=${domain}` : ""}`;
}

/** The e-mail in the one form Chancela stores (trimmed, lowercase), or null if it is not an e-mail. */
export function normalizeEmail(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const email = text.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@,;<>()"\\]+@[^\s@,;<>()"\\]+\.[^\s@,;<>()"\\.]+$/.test(email) ? email : null;
}

/** The JSON body as an object, or null when it is missing, malformed or not an object. */
export async function readObject(request: Request): Promise<Record<string, unknown> | null> {
  const body = await request.json().catch(() => null);
  return isObject(body) ? body : null;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
