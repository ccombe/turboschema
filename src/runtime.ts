/**
 * Minimal zero-dependency runtime imported by zod-opt compiled modules in production.
 * Every export is tree-shakeable: bundles only include helpers actually used by compiled schemas.
 */

export type ParseOk<T> = { readonly ok: true; readonly value: T };

export type ParseErr = {
  readonly ok: false;
  readonly path: string;
  readonly message: string;
  /** Present in dev/test mode when backed by runtime Zod v4. */
  readonly zodError?: unknown;
};

export type ParseResult<T> = ParseOk<T> | ParseErr;

export interface CompiledParser<T> {
  /** Parse and validate input; throws ZodOptError on failure (or ZodError in dev mode). */
  parse(input: unknown): T;
  /** Parse and validate input without throwing. */
  safeParse(input: unknown): ParseResult<T>;
  /** Type guard returning true iff input satisfies the schema. */
  is(input: unknown): input is T;
}

export interface CompiledJsonParser<T> {
  /** JSON.parse + compiled validation. Throws on invalid JSON or schema mismatch. */
  parse(json: string): T;
  /** JSON.parse + compiled validation without throwing. */
  safeParse(json: string): ParseResult<T>;
}

export class ZodOptError extends Error {
  readonly path: string;
  readonly reason: string;

  constructor(path: string, reason: string, options?: ErrorOptions) {
    super(`${path}: ${reason}`, options);
    this.name = "ZodOptError";
    this.path = path;
    this.reason = reason;
  }
}

/**
 * Shared failure sentinel and last-error slot for synchronous compiled parsers.
 * Happy paths allocate zero wrapper objects and zero path strings; the failure
 * path is assembled lazily while unwinding the call stack on error.
 */
export const _ERR: unique symbol = Symbol("zod-opt.err");
export let _errPath = "";
export let _errMsg = "";

export function _fail(message: string): typeof _ERR {
  _errPath = "";
  _errMsg = message;
  return _ERR;
}

export function _prop(segment: string): typeof _ERR {
  _errPath = segment + _errPath;
  return _ERR;
}

/**
 * Matches Zod v4's floatSafeRemainder (4x scaled Number.EPSILON tolerance).
 */
export function _floatSafeRemainder(val: number, step: number): number {
  const ratio = val / step;
  const roundedRatio = Math.round(ratio);
  const tolerance = 4 * Number.EPSILON * Math.max(Math.abs(ratio), 1);
  if (Math.abs(ratio - roundedRatio) < tolerance) return 0;
  return ratio - roundedRatio;
}

/**
 * Validates a URL string matching Zod v4's z.url() semantics.
 * Returns the (trimmed / optionally normalized) string on success, or null on failure.
 */
export function _checkUrl(
  raw: string,
  protocol?: RegExp,
  hostname?: RegExp,
  normalize?: boolean,
): string | null {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (hostname) {
    const h = url.hostname;
    if (!hostname.test(h)) return null;
  }
  if (protocol) {
    const p = url.protocol.endsWith(":") ? url.protocol.slice(0, -1) : url.protocol;
    if (!protocol.test(p)) return null;
  }
  if (normalize) return url.href;
  return trimmed.replace(/[\t\n\r]/g, "");
}

const B64URL_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Validates a JWT string (3 base64url segments with JSON object header).
 */
export function _checkJwt(raw: string, alg?: string): boolean {
  const parts = raw.split(".");
  if (parts.length !== 3) return false;
  const [header, payload, sig] = parts;
  if (!header || !payload || !sig) return false;
  if (!B64URL_RE.test(header) || !B64URL_RE.test(payload) || !B64URL_RE.test(sig)) {
    return false;
  }
  try {
    const b64 = header.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const decoded = atob(b64 + pad);
    const parsed = JSON.parse(decoded);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    if (alg !== undefined && parsed.alg !== alg) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Fast JSON string serializer for compiled stringifiers.
 * Avoids JS->C++ JSON.stringify overhead on clean ASCII strings (the 99% case for
 * IDs, keys, and short labels) while falling back to native JSON.stringify whenever
 * escaping or surrogate handling is needed.
 */
export function _str(value: string): string {
  const len = value.length;
  if (len > 48) return JSON.stringify(value);
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x22 || c === 0x5c || (c >= 0xd800 && c <= 0xdfff)) {
      return JSON.stringify(value);
    }
  }
  return '"' + value + '"';
}

/**
 * Merges two parsed values for z.intersection(), matching Zod v4's mergeValues().
 * Returns _ERR on incompatible merge.
 */
export function _mergeValues(a: unknown, b: unknown): unknown {
  if (a === b) return a;
  if (
    typeof a === "object" &&
    a !== null &&
    typeof b === "object" &&
    b !== null
  ) {
    if (a instanceof Date && b instanceof Date) {
      return a.getTime() === b.getTime() ? a : _ERR;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return _ERR;
      const out = new Array(a.length);
      for (let i = 0; i < a.length; i++) {
        const m = _mergeValues(a[i], b[i]);
        if (m === _ERR) return _ERR;
        out[i] = m;
      }
      return out;
    }
    if (!Array.isArray(a) && !Array.isArray(b)) {
      const out: Record<string, unknown> = {};
      for (const [key, av] of Object.entries(a)) {
        if (key === "__proto__") {
          Object.defineProperty(out, key, { value: av, enumerable: true, configurable: true, writable: true });
        } else {
          out[key] = av;
        }
      }
      for (const [key, bv] of Object.entries(b)) {
        if (Object.hasOwn(out, key)) {
          const m = _mergeValues(out[key], bv);
          if (m === _ERR) return _ERR;
          if (key === "__proto__") {
            Object.defineProperty(out, key, { value: m, enumerable: true, configurable: true, writable: true });
          } else {
            out[key] = m;
          }
        } else if (key === "__proto__") {
          Object.defineProperty(out, key, { value: bv, enumerable: true, configurable: true, writable: true });
        } else {
          out[key] = bv;
        }
      }
      return out;
    }
  }
  return _ERR;
}
