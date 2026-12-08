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

export interface TurboSchemaIssue {
  readonly path: string;
  readonly message: string;
}

export class TurboSchemaError extends Error {
  readonly path: string;
  readonly reason: string;
  readonly issues: readonly TurboSchemaIssue[];

  constructor(path: string, reason: string, options?: ErrorOptions) {
    super(`${path}: ${reason}`, options);
    this.name = "TurboSchemaError";
    this.path = path;
    this.reason = reason;
    this.issues = [{ path, message: reason }];
  }
}

/**
 * Lightweight TurboSchemaError constructor for non-throwing safeParse() paths:
 * preserves `instanceof TurboSchemaError` and `instanceof Error` without paying
 * V8's ~2 us stack-trace capture cost on every rejected payload.
 */
export function _safeError(path: string, reason: string): TurboSchemaError {
  return Object.assign(Object.create(TurboSchemaError.prototype), {
    name: "TurboSchemaError",
    message: `${path}: ${reason}`,
    path,
    reason,
    issues: [{ path, message: reason }],
  });
}

/**
 * Wraps any CompiledParser<T> into a CompiledJsonParser<T> (JSON.parse + validate).
 * Shared by dev-mode frontend wrappers (zod, valibot, arktype, etc.).
 */
export function createJsonParser<T>(parser: CompiledParser<T>): CompiledJsonParser<T> {
  return {
    parse(json: string): T {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch (err) {
        throw new TurboSchemaError(
          "$",
          err instanceof Error ? `invalid JSON: ${err.message}` : "invalid JSON",
          { cause: err },
        );
      }
      return parser.parse(parsed);
    },
    safeParse(json: string): ParseResult<T> {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch (err) {
        return {
          ok: false,
          path: "$",
          message: err instanceof Error ? `invalid JSON: ${err.message}` : "invalid JSON",
        };
      }
      return parser.safeParse(parsed);
    },
  };
}

export const ZodOptError = TurboSchemaError;
export const ValibotOptError = TurboSchemaError;
export const ArkTypeOptError = TurboSchemaError;
export const EffectOptError = TurboSchemaError;
export const YupOptError = TurboSchemaError;
export const TypiaOptError = TurboSchemaError;

function parsePathSegments(path: string): Array<string | number> {
  if (path === "$" || path === "") return [];
  const raw = path.startsWith("$") ? path.slice(1) : path;
  const out: Array<string | number> = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === ".") {
      i++;
      let end = i;
      while (end < raw.length && raw[end] !== "." && raw[end] !== "[") end++;
      if (end > i) out.push(raw.slice(i, end));
      i = end;
    } else if (raw[i] === "[") {
      const close = raw.indexOf("]", i + 1);
      if (close === -1) break;
      const seg = raw.slice(i + 1, close);
      const num = Number(seg);
      out.push(Number.isInteger(num) && String(num) === seg ? num : seg);
      i = close + 1;
    } else {
      i++;
    }
  }
  return out;
}

export interface ArkTypeErrorItem {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

/**
 * Lightweight zero-dependency ArkType-compatible error container returned by
 * AOT-compiled `Schema(input)` auto-mode calls.
 */
export class ArkTypeErrors {
  readonly path: string;
  readonly message: string;
  readonly summary: string;
  readonly count: number;
  readonly issues: readonly TurboSchemaIssue[];

  constructor(path: string, message: string) {
    this.path = path;
    this.message = message;
    this.summary = path === "$" ? message : `${path}: ${message}`;
    this.count = 1;
    this.issues = [{ path, message }];
  }

  toString(): string {
    return this.summary;
  }

  toJSON(): readonly TurboSchemaIssue[] {
    return this.issues;
  }

  throw(): never {
    throw new TurboSchemaError(this.path, this.message);
  }

  *[Symbol.iterator](): IterableIterator<ArkTypeErrorItem> {
    yield {
      path: parsePathSegments(this.path),
      message: this.message,
    };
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
 * Single-call leaf failure with property path segment (replaces _fail(m); return _prop(s)).
 */
export function _fp(message: string, segment: string): typeof _ERR {
  _errPath = segment;
  _errMsg = message;
  return _ERR;
}

/** Compact shared string type + length validator (used by optimize: "size"). */
export function _vStr(v: unknown, min = -1, max = -1, utf16 = false): unknown {
  if (typeof v !== "string") return _fail("expected string");
  if (min >= 0) {
    if (utf16 || min <= 1) {
      if (v.length < min) return _fail("string length < " + min);
    } else if (v.length < min || (v.length < min * 2 && _codePointLength(v) < min)) {
      return _fail("string length < " + min);
    }
  }
  if (max >= 0) {
    if (utf16) {
      if (v.length > max) return _fail("string length > " + max);
    } else if (v.length > max && _codePointLength(v) > max) {
      return _fail("string length > " + max);
    }
  }
  return v;
}

/** Compact shared number validator (used by optimize: "size"). Flags: 1=allowInf, 2=int, 4=safeInt, 8=minExcl, 16=maxExcl. */
export function _vNum(
  v: unknown,
  min: number | null = null,
  max: number | null = null,
  flags = 0,
): unknown {
  if (typeof v !== "number" || Number.isNaN(v)) return _fail("expected number");
  if ((flags & 1) === 0 && !Number.isFinite(v)) return _fail("expected finite number");
  if ((flags & 2) !== 0 && !Number.isInteger(v)) return _fail("expected integer");
  if ((flags & 4) !== 0 && !Number.isSafeInteger(v)) return _fail("expected safe integer");
  if (min !== null && ((flags & 8) !== 0 ? v <= min : v < min)) return _fail("number too small");
  if (max !== null && ((flags & 16) !== 0 ? v >= max : v > max)) return _fail("number too large");
  return v;
}

/** Compact shared boolean validator (used by optimize: "size"). */
export function _vBool(v: unknown): unknown {
  return typeof v === "boolean" ? v : _fail("expected boolean");
}

/** Compact shared enum validator (used by optimize: "size"). */
export function _vEnum(v: unknown, vals: ReadonlyArray<unknown>): unknown {
  return vals.includes(v) ? v : _fail("invalid enum value");
}

/** Compact shared zero-copy array validator (used by optimize: "size"). */
export function _vArr(v: unknown, elemFn: (x: unknown) => unknown, min = -1, max = -1): unknown {
  if (!Array.isArray(v)) return _fail("expected array");
  const len = v.length;
  if (min >= 0 && len < min) return _fail("array length < " + min);
  if (max >= 0 && len > max) return _fail("array length > " + max);
  let out: unknown[] | null = null;
  for (let i = 0; i < len; i++) {
    const iv = v[i];
    const r = elemFn(iv);
    if (r === _ERR) return _prop("[" + i + "]");
    if (out !== null) {
      out[i] = r;
    } else if (r !== iv || !(i in v)) {
      out = v.slice(0, i);
      out[i] = r;
    }
  }
  return out ?? v;
}

export type StrictFieldSpec = readonly [key: string, fn: (v: unknown) => unknown, opt?: 0 | 1 | 2 | 3];

/**
 * Compact zero-copy strictObject validator (used by optimize: "size").
 * Preserves exact Spock soundness: rejects extra enumerable keys, clones lazily on
 * child mutation, defaulted missing keys, non-plain prototype, or non-enumerable own keys,
 * and returns v zero-copy on normal unchanged plain objects.
 * Field opt flags: 0/undefined = required (rejects undefined), 1 = optional,
 *                  2 = required (may accept undefined), 3 = defaulted (required out).
 * Object flags: 1 = acceptsArray, 2 = skipProtoOnClone.
 */
export function _strictObj(
  v: unknown,
  fields: ReadonlyArray<StrictFieldSpec>,
  flags = 0,
): unknown {
  if (typeof v !== "object" || v === null || ((flags & 1) === 0 && Array.isArray(v))) {
    return _fail("expected object");
  }
  let kn = 0;
  let vals: Map<string, unknown> | null = null;
  const len = fields.length;
  for (let i = 0; i < len; i++) {
    const f = fields[i];
    if (!f) continue;
    const k = f[0];
    const fn = f[1];
    const opt = f[2];
    if (opt === 1) {
      if (k in v) {
        kn++;
        const iv: unknown = Reflect.get(v, k);
        if (iv !== undefined) {
          const r = fn(iv);
          if (r === _ERR) return _prop("." + k);
          if (r !== iv) {
            if (vals === null) vals = new Map();
            vals.set(k, r);
          }
        }
      }
    } else if (opt === 3) {
      if (k in v) {
        kn++;
        const iv: unknown = Reflect.get(v, k);
        const r = fn(iv);
        if (r === _ERR) return _prop("." + k);
        if (r !== iv) {
          if (vals === null) vals = new Map();
          vals.set(k, r);
        }
      } else {
        const r = fn(undefined);
        if (r === _ERR) return _prop("." + k);
        if (vals === null) vals = new Map();
        vals.set(k, r);
      }
    } else {
      if (opt === 2 && !(k in v)) return _fp("missing required key", "." + k);
      kn++;
      const iv: unknown = Reflect.get(v, k);
      const r = fn(iv);
      if (r === _ERR) return _prop("." + k);
      if (r !== iv) {
        if (vals === null) vals = new Map();
        vals.set(k, r);
      }
    }
  }
  let kc = 0;
  for (const k in v) {
    let found = false;
    for (let i = 0; i < len; i++) {
      const f = fields[i];
      if (f && f[0] === k) {
        found = true;
        break;
      }
    }
    if (!found) return _fail("unrecognized keys");
    kc++;
  }
  const pr: unknown = Object.getPrototypeOf(v);
  if (vals === null && (pr === Object.prototype || pr === null) && kc === kn) return v;
  const out: Record<string, unknown> = {};
  const skipProto = (flags & 2) !== 0;
  for (let i = 0; i < len; i++) {
    const f = fields[i];
    if (!f) continue;
    const k = f[0];
    if (skipProto && k === "__proto__") continue;
    if (vals !== null && vals.has(k)) {
      out[k] = vals.get(k);
    } else if (k in v) {
      out[k] = Reflect.get(v, k);
    }
  }
  return out;
}

/**
 * Cold-path materializer for non-mutating strictObject when input has a non-plain
 * prototype or non-enumerable own properties. Preserves own/inherited presence rules.
 */
export function _cloneOwn(
  v: Record<string, unknown>,
  keys: Iterable<string>,
  ownOnly = false,
  skipProto = false,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (skipProto && k === "__proto__") continue;
    if (ownOnly ? Object.hasOwn(v, k) : k in v) {
      if (k === "__proto__") {
        Object.defineProperty(out, k, {
          value: v[k],
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        out[k] = v[k];
      }
    }
  }
  return out;
}

type RawFn = (v: unknown) => unknown;

/** Shared tree-shakeable parser module wrapper factories (used in balanced/size modes). */
export function _wrapParser(fn: RawFn) {
  return {
    parse(v: unknown) {
      const r = fn(v);
      if (r === _ERR) throw new TurboSchemaError("$" + _errPath, _errMsg);
      return r;
    },
    safeParse(v: unknown) {
      const r = fn(v);
      return r === _ERR
        ? { ok: false as const, path: "$" + _errPath, message: _errMsg }
        : { ok: true as const, value: r };
    },
    is(v: unknown): boolean {
      return fn(v) !== _ERR;
    },
  };
}

export function _wrapZod(fn: RawFn) {
  return {
    parse(v: unknown) {
      const r = fn(v);
      if (r === _ERR) throw new TurboSchemaError("$" + _errPath, _errMsg);
      return r;
    },
    safeParse(v: unknown) {
      const r = fn(v);
      return r === _ERR
        ? { success: false as const, error: _safeError("$" + _errPath, _errMsg) }
        : { success: true as const, data: r };
    },
    is(v: unknown): boolean {
      return fn(v) !== _ERR;
    },
  };
}

export function _wrapValibot(fn: RawFn) {
  return {
    parse(v: unknown) {
      const r = fn(v);
      if (r === _ERR) throw new TurboSchemaError("$" + _errPath, _errMsg);
      return r;
    },
    safeParse(v: unknown) {
      const r = fn(v);
      return r === _ERR
        ? { success: false as const, issues: [{ path: "$" + _errPath, message: _errMsg }] }
        : { success: true as const, output: r };
    },
    is(v: unknown): boolean {
      return fn(v) !== _ERR;
    },
  };
}

export function _wrapArktype(fn: RawFn) {
  return {
    parse(v: unknown) {
      const r = fn(v);
      if (r === _ERR) throw new TurboSchemaError("$" + _errPath, _errMsg);
      return r;
    },
    apply(v: unknown) {
      const r = fn(v);
      return r === _ERR ? new ArkTypeErrors("$" + _errPath, _errMsg) : r;
    },
    safeParse(v: unknown) {
      const r = fn(v);
      return r === _ERR
        ? { ok: false as const, path: "$" + _errPath, message: _errMsg }
        : { ok: true as const, value: r };
    },
    is(v: unknown): boolean {
      return fn(v) !== _ERR;
    },
  };
}

export function _wrapEffect(fn: RawFn) {
  return {
    parse(v: unknown) {
      const r = fn(v);
      if (r === _ERR) throw new TurboSchemaError("$" + _errPath, _errMsg);
      return r;
    },
    safeParse(v: unknown) {
      const r = fn(v);
      return r === _ERR
        ? { ok: false as const, path: "$" + _errPath, message: _errMsg }
        : { ok: true as const, value: r };
    },
    is(v: unknown): boolean {
      return fn(v) !== _ERR;
    },
    asserts(v: unknown): void {
      if (fn(v) === _ERR) throw new TurboSchemaError("$" + _errPath, _errMsg);
    },
  };
}

export function _wrapTypia(fn: RawFn) {
  return {
    parse(v: unknown) {
      const r = fn(v);
      if (r === _ERR) throw new TurboSchemaError("$input" + _errPath, _errMsg);
      return r;
    },
    safeParse(v: unknown) {
      const r = fn(v);
      return r === _ERR
        ? {
            success: false as const,
            data: v,
            errors: [{ path: "$input" + _errPath, expected: _errMsg, value: _valueAt(v, _errPath) }],
          }
        : { success: true as const, data: r };
    },
    is(v: unknown): boolean {
      return fn(v) !== _ERR;
    },
  };
}

export function _wrapJson(fn: RawFn) {
  return {
    parse(json: string) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch (err) {
        throw new TurboSchemaError(
          "$",
          err instanceof Error ? "invalid JSON: " + err.message : "invalid JSON",
          { cause: err },
        );
      }
      const r = fn(parsed);
      if (r === _ERR) throw new TurboSchemaError("$" + _errPath, _errMsg);
      return r;
    },
    safeParse(json: string) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch (err) {
        return {
          ok: false as const,
          path: "$",
          message: err instanceof Error ? "invalid JSON: " + err.message : "invalid JSON",
        };
      }
      const r = fn(parsed);
      return r === _ERR
        ? { ok: false as const, path: "$" + _errPath, message: _errMsg }
        : { ok: true as const, value: r };
    },
  };
}

export function _wrapJsonTypia(fn: RawFn) {
  return {
    parse(json: string) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch (err) {
        throw new TurboSchemaError(
          "$input",
          err instanceof Error ? "invalid JSON: " + err.message : "invalid JSON",
          { cause: err },
        );
      }
      const r = fn(parsed);
      if (r === _ERR) throw new TurboSchemaError("$input" + _errPath, _errMsg);
      return r;
    },
    safeParse(json: string) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch (err) {
        return {
          success: false as const,
          data: json,
          errors: [
            {
              path: "$input",
              expected: err instanceof Error ? "valid JSON: " + err.message : "valid JSON",
              value: json,
            },
          ],
        };
      }
      const r = fn(parsed);
      return r === _ERR
        ? {
            success: false as const,
            data: parsed,
            errors: [{ path: "$input" + _errPath, expected: _errMsg, value: _valueAt(parsed, _errPath) }],
          }
        : { success: true as const, data: r };
    },
    isParse(json: string) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch {
        return null;
      }
      const r = fn(parsed);
      return r === _ERR ? null : r;
    },
  };
}

/**
 * Cold-path helper used by Typia-style validate() to recover the offending value at _errPath.
 * Never called on happy paths.
 */
export function _valueAt(root: unknown, path: string): unknown {
  let cur: unknown = root;
  let i = 0;
  const len = path.length;
  while (i < len) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    const ch = path.charAt(i);
    if (ch === ".") {
      i++;
      let end = i;
      while (end < len && path.charAt(end) !== "." && path.charAt(end) !== "[") end++;
      const key = path.slice(i, end);
      if (key === "<key>") return cur;
      if (end < len && path.charAt(end) === "." && !Object.hasOwn(cur, key)) {
        const rest = path.slice(i);
        if (Object.hasOwn(cur, rest)) return Reflect.get(cur, rest);
      }
      i = end;
      cur = Reflect.get(cur, key);
    } else if (ch === "[") {
      const close = path.indexOf("]", i + 1);
      if (close === -1) return undefined;
      const raw = path.slice(i + 1, close);
      i = close + 1;
      if (cur instanceof Map) {
        if (cur.has(raw)) {
          cur = cur.get(raw);
        } else {
          let found: unknown = undefined;
          for (const [mk, mv] of cur) {
            if (String(mk) === raw) {
              found = mv;
              break;
            }
          }
          cur = found;
        }
      } else if (cur instanceof Set) {
        const targetIdx = Number(raw);
        let idx = 0;
        let found: unknown = undefined;
        for (const item of cur) {
          if (idx === targetIdx) {
            found = item;
            break;
          }
          idx++;
        }
        cur = found;
      } else {
        cur = Reflect.get(cur, raw);
      }
    } else {
      return undefined;
    }
  }
  return cur;
}

const HIGH_SURROGATE_RE = /[\uD800-\uDBFF]/;

/**
 * Counts Unicode code points in a string, matching Zod v4's util.codePointLength().
 * Fast-paths ASCII/BMP strings via a single regex check.
 */
export function _codePointLength(str: string): number {
  const units = str.length;
  if (!HIGH_SURROGATE_RE.test(str)) return units;
  let count = units;
  for (let i = 0; i < units - 1; i++) {
    if ((str.charCodeAt(i) & 0xfc00) === 0xd800 && (str.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      count--;
      i++;
    }
  }
  return count;
}

/**
 * Matches Zod v4's util.isPlainObject().
 */
export function _isPlainObject(o: unknown): boolean {
  if (typeof o !== "object" || o === null || Array.isArray(o)) return false;
  const ctor: unknown = Reflect.get(o, "constructor");
  if (ctor === undefined || typeof ctor !== "function") return true;
  const prot: unknown = Reflect.get(ctor, "prototype");
  if (typeof prot !== "object" || prot === null || Array.isArray(prot)) return false;
  return Object.prototype.hasOwnProperty.call(prot, "isPrototypeOf");
}

/**
 * Freezes a validated value for .readonly() without ever mutating the caller's input.
 */
export function _freeze(input: unknown, value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (Object.isFrozen(value)) return value;
  if (value !== input) return Object.freeze(value);
  if (Array.isArray(value)) return Object.freeze(value.slice());
  if (value instanceof Set) return Object.freeze(new Set(value));
  if (value instanceof Map) return Object.freeze(new Map(value));
  if (value instanceof Date) return Object.freeze(new Date(value.getTime()));
  if (value instanceof RegExp) return Object.freeze(new RegExp(value.source, value.flags));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const propVal: unknown = Reflect.get(value, key);
    if (key === "__proto__") {
      Object.defineProperty(out, key, {
        value: propVal,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else {
      out[key] = propVal;
    }
  }
  return Object.freeze(out);
}

function copyOwnEnumerableKeys(src: object, dst: object, skipArrayIndices = false): void {
  for (const key of Object.keys(src)) {
    if (skipArrayIndices) {
      const idx = Number(key);
      if (Number.isInteger(idx) && idx >= 0 && String(idx) === key) continue;
    }
    const desc = Object.getOwnPropertyDescriptor(src, key);
    if (desc && "value" in desc) {
      if (key === "__proto__") {
        Object.defineProperty(dst, "__proto__", {
          value: desc.value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      } else {
        Object.defineProperty(dst, key, {
          value: desc.value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
  }
}

/**
 * Shallow-clones an object while preserving its runtime kind (Array, Date, Map, Set, RegExp,
 * Function, null-proto, custom prototype) and own enumerable keys (including own `"__proto__"`),
 * matching ArkType's copy-on-write mutation semantics without mutating caller input.
 */
export function _arkClone(v: object): object {
  if (typeof v === "function") {
    const fn = function (this: unknown, ...args: unknown[]): unknown {
      return Reflect.apply(v, this, args);
    };
    copyOwnEnumerableKeys(v, fn);
    return fn;
  }
  if (Array.isArray(v)) {
    const out: unknown[] = v.slice();
    copyOwnEnumerableKeys(v, out, true);
    return out;
  }
  if (v instanceof Date) {
    const out = new Date(v.getTime());
    copyOwnEnumerableKeys(v, out);
    return out;
  }
  if (v instanceof Map) {
    const out = new Map<unknown, unknown>(v);
    copyOwnEnumerableKeys(v, out);
    return out;
  }
  if (v instanceof Set) {
    const out = new Set<unknown>(v);
    copyOwnEnumerableKeys(v, out);
    return out;
  }
  if (v instanceof RegExp) {
    const out = new RegExp(v.source, v.flags);
    copyOwnEnumerableKeys(v, out);
    return out;
  }
  const proto: unknown = Object.getPrototypeOf(v);
  const out: Record<PropertyKey, unknown> =
    proto === Object.prototype
      ? {}
      : Object.create(typeof proto === "object" ? proto : null);
  copyOwnEnumerableKeys(v, out);
  return out;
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
 * Decimal-fixed remainder matching Effect v3's `Number.remainder(dividend, divisor)`
 * used by `Schema.multipleOf`.
 */
export function _effectRemainder(dividend: number, divisor: number): number {
  const selfDecCount = (dividend.toString().split(".")[1] || "").length;
  const divisorDecCount = (divisor.toString().split(".")[1] || "").length;
  const decCount = selfDecCount > divisorDecCount ? selfDecCount : divisorDecCount;
  if (decCount > 100) return dividend % divisor;
  const selfInt = parseInt(dividend.toFixed(decCount).replace(".", ""), 10);
  const divisorInt = parseInt(divisor.toFixed(decCount).replace(".", ""), 10);
  return (selfInt % divisorInt) / Math.pow(10, decCount);
}

/**
 * Validates a URL string without trimming or mutating it (Valibot v.url() semantics).
 */
export function _checkUrlRaw(raw: string): boolean {
  try {
    if (typeof URL.canParse === "function") return URL.canParse(raw);
    new URL(raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates a URL string matching Zod v4's z.url() / z.httpUrl() semantics.
 * Returns the (trimmed / optionally normalized) string on success, or null on failure.
 */
export function _checkUrl(
  raw: string,
  protocol?: RegExp,
  hostname?: RegExp,
  normalize?: boolean,
): string | null {
  const trimmed = raw.trim();
  if (!normalize && protocol?.source === "^https?$" && !/^https?:\/\//i.test(trimmed)) {
    return null;
  }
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

/**
 * Validates a URL string without trimming or mutating it (ArkType `string.url` semantics).
 */
export function _checkRawUrl(raw: string): boolean {
  if (!raw.includes(":")) return false;
  try {
    new URL(raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates a JWT string matching Zod v4's isValidJWT().
 */
export function _checkJwt(raw: string, alg?: string): boolean {
  try {
    const parts = raw.split(".");
    if (parts.length !== 3) return false;
    const header = parts[0];
    if (!header) return false;
    const parsed: unknown = JSON.parse(atob(header));
    if (typeof parsed !== "object" || parsed === null) return false;
    if ("typ" in parsed && Reflect.get(parsed, "typ") !== "JWT") return false;
    const hdrAlg: unknown = Reflect.get(parsed, "alg");
    if (!hdrAlg) return false;
    if (alg && (!("alg" in parsed) || hdrAlg !== alg)) return false;
    return true;
  } catch {
    return false;
  }
}

const IPV6_ALPHABET_RE = /^[0-9a-fA-F:.]+$/;

export function _checkIPv6(raw: string): boolean {
  if (!IPV6_ALPHABET_RE.test(raw)) return false;
  try {
    new URL(`http://[${raw}]`);
    return true;
  } catch {
    return false;
  }
}

export function _checkCIDRv6(raw: string): boolean {
  const parts = raw.split("/");
  if (parts.length !== 2) return false;
  const address = parts[0];
  const prefix = parts[1];
  if (!address || !prefix) return false;
  const prefixNum = Number(prefix);
  if (`${prefixNum}` !== prefix || prefixNum < 0 || prefixNum > 128) return false;
  return _checkIPv6(address);
}

export function _checkBase64(raw: string): boolean {
  if (raw === "") return true;
  if (/\s/.test(raw) || raw.length % 4 !== 0) return false;
  try {
    atob(raw);
    return true;
  } catch {
    return false;
  }
}

const B64URL_CHARSET_RE = /^[A-Za-z0-9_-]*$/;

export function _checkBase64URL(raw: string): boolean {
  if (!B64URL_CHARSET_RE.test(raw)) return false;
  const b64 = raw.replace(/[-_]/g, (c) => (c === "-" ? "+" : "/"));
  const padded = b64.padEnd(Math.ceil(b64.length / 4) * 4, "=");
  return _checkBase64(padded);
}

const CC_RE = /^\d(?:[ -]?\d){11,18}$/;
const CC_LUHN_DOUBLE = [0, 2, 4, 6, 8, 1, 3, 5, 7, 9];

export function _checkCreditCard(raw: string): boolean {
  if (!CC_RE.test(raw)) return false;
  const digits = raw.replace(/[- ]/g, "");
  let len = digits.length;
  let bit = 1;
  let sum = 0;
  while (len > 0) {
    const val = digits.charCodeAt(--len) - 48;
    bit ^= 1;
    sum += bit ? (CC_LUHN_DOUBLE[val] ?? 0) : val;
  }
  return sum % 10 === 0;
}

const IBAN_RE = /^[A-Z]{2}(?!00|01|99)\d{2}[A-Z0-9]{11,30}$/;

export function _checkIban(raw: string): boolean {
  if (!IBAN_RE.test(raw)) return false;
  let remainder = 0;
  const len = raw.length;
  for (let i = 4; i < len; i++) {
    const code = raw.charCodeAt(i);
    remainder = (code >= 65 ? remainder * 100 + (code - 55) : remainder * 10 + (code - 48)) % 97;
  }
  for (let i = 0; i < 4; i++) {
    const code = raw.charCodeAt(i);
    remainder = (code >= 65 ? remainder * 100 + (code - 55) : remainder * 10 + (code - 48)) % 97;
  }
  return remainder === 1;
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
 * Merges two parsed values for z.intersection() / v.intersect().
 * When `allowNaN` is true (Valibot), merges NaN with NaN.
 * Returns _ERR on incompatible merge.
 */
export function _mergeValues(a: unknown, b: unknown, allowNaN = false): unknown {
  if (a === b) return a;
  if (allowNaN && typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b)) {
    return a;
  }
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime() ? a : _ERR;
  }
  if (_isPlainObject(a) && _isPlainObject(b) && typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, av] of Object.entries(a)) {
      if (key === "__proto__") continue;
      out[key] = av;
    }
    for (const [key, bv] of Object.entries(b)) {
      if (key === "__proto__") continue;
      if (Object.hasOwn(out, key)) {
        const m = _mergeValues(out[key], bv, allowNaN);
        if (m === _ERR) return _ERR;
        out[key] = m;
      } else {
        out[key] = bv;
      }
    }
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return _ERR;
    const out = new Array<unknown>(a.length);
    for (let i = 0; i < a.length; i++) {
      const m = _mergeValues(a[i], b[i], allowNaN);
      if (m === _ERR) return _ERR;
      out[i] = m;
    }
    return out;
  }
  return _ERR;
}

const YUP_BOOL_TRUE_RE = /^(true|1)$/i;
const YUP_BOOL_FALSE_RE = /^(false|0)$/i;
const YUP_ISO_DATE_RE =
  /^(\d{4}|[+-]\d{6})(?:-?(\d{2})(?:-?(\d{2}))?)?(?:[ T]?(\d{2}):?(\d{2})(?::?(\d{2})(?:[,.](\d{1,}))?)?(?:(Z)|([+-])(\d{2})(?::?(\d{2}))?)?)?$/;

/**
 * Matches Yup v1 StringSchema's built-in non-strict cast transform.
 */
export function _yupCoerceString(v: unknown): unknown {
  if (typeof v === "string") return v;
  if (v instanceof String) return v.valueOf();
  if (v == null || Array.isArray(v)) return v;
  try {
    const obj = typeof v === "object" ? v : Object(v);
    const toStr: unknown = Reflect.get(obj, "toString");
    if (typeof toStr !== "function") return v;
    const str: unknown = Reflect.apply(toStr, v, []);
    if (str === "[object Object]") return v;
    return str;
  } catch {
    return v;
  }
}

/**
 * Matches Yup v1 NumberSchema's built-in non-strict cast transform.
 */
export function _yupCoerceNumber(v: unknown): unknown {
  if (typeof v === "number") return v;
  if (v instanceof Number) return v.valueOf();
  if (v === null || v === undefined) return v;
  if (typeof v === "string") {
    const stripped = v.replace(/\s/g, "");
    if (stripped === "") return Number.NaN;
    return +stripped;
  }
  if (typeof v === "symbol") return Number.NaN;
  try {
    return Number.parseFloat(String(v));
  } catch {
    return Number.NaN;
  }
}

/**
 * Matches Yup v1 BooleanSchema's built-in non-strict cast transform.
 */
export function _yupCoerceBoolean(v: unknown): unknown {
  if (typeof v === "boolean") return v;
  if (v instanceof Boolean) return v.valueOf();
  if (v === null || v === undefined) return v;
  let str: string;
  try {
    str = String(v);
  } catch {
    return v;
  }
  if (YUP_BOOL_TRUE_RE.test(str)) return true;
  if (YUP_BOOL_FALSE_RE.test(str)) return false;
  return v;
}

function parseYupIsoDate(str: string): number {
  const m = YUP_ISO_DATE_RE.exec(str);
  if (!m) return Date.parse(str);
  const year = Number(m[1]) || 0;
  const month = (Number(m[2]) || 1) - 1;
  const day = Number(m[3]) || 1;
  const hour = Number(m[4]) || 0;
  const minute = Number(m[5]) || 0;
  const second = Number(m[6]) || 0;
  const msStr = m[7];
  const ms = msStr ? Number(msStr.substring(0, 3)) || 0 : 0;
  const z = m[8];
  const sign = m[9];
  if (!z && !sign) {
    return new Date(year, month, day, hour, minute, second, ms).valueOf();
  }
  let totalMinutesOffset = 0;
  if (z !== "Z" && sign) {
    const hourOffset = Number(m[10]) || 0;
    const minuteOffset = Number(m[11]) || 0;
    totalMinutesOffset = hourOffset * 60 + minuteOffset;
    if (sign === "+") totalMinutesOffset = -totalMinutesOffset;
  }
  return Date.UTC(year, month, day, hour, minute + totalMinutesOffset, second, ms);
}

/**
 * Matches Yup v1 DateSchema's built-in non-strict cast transform.
 */
export function _yupCoerceDate(v: unknown): unknown {
  if (v === null || v === undefined) return v;
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v;
  let str: string;
  if (typeof v === "string") {
    str = v;
  } else {
    try {
      str = String(v);
    } catch {
      return v;
    }
  }
  const ms = parseYupIsoDate(str);
  return new Date(ms);
}

const TYPIA_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const TYPIA_DT_RE =
  /^([0-9]{4})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])[Tt]([01][0-9]|2[0-3]):([0-5][0-9]):([0-5][0-9]|60)(?:\.[0-9]+)?(?:[Zz]|([+-])([01][0-9]|2[0-3]):([0-5][0-9]))$/;
const TYPIA_TIME_RE =
  /^([01][0-9]|2[0-3]):([0-5][0-9]):([0-5][0-9]|60)(?:\.[0-9]+)?(?:[Zz]|([+-])([01][0-9]|2[0-3]):([0-5][0-9]))$/;

/**
 * Matches official typia's `_isFormatDateTime` (Gregorian calendar + UTC leap-second boundary).
 */
export function _checkTypiaDateTime(str: string): boolean {
  const m = TYPIA_DT_RE.exec(str);
  if (m === null) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const leap = month === 2 && (year % 400 === 0 || (year % 4 === 0 && year % 100 !== 0)) ? 1 : 0;
  const maxDay = (TYPIA_DAYS[month - 1] ?? 31) + leap;
  if (day > maxDay) return false;
  if (m[6] !== "60") return true;
  const instant = new Date(0);
  instant.setUTCFullYear(year, month - 1, day);
  instant.setUTCHours(Number(m[4]), Number(m[5]), 0, 0);
  const offset = m[7] === undefined ? 0 : (m[7] === "+" ? 1 : -1) * (Number(m[8]) * 60 + Number(m[9]));
  instant.setUTCMinutes(instant.getUTCMinutes() - offset);
  return (
    instant.getUTCHours() === 23 &&
    instant.getUTCMinutes() === 59 &&
    ((instant.getUTCMonth() === 5 && instant.getUTCDate() === 30) ||
      (instant.getUTCMonth() === 11 && instant.getUTCDate() === 31))
  );
}

/**
 * Matches official typia's `_isFormatTime` (RFC 3339 time + UTC 23:59 leap-second boundary).
 */
export function _checkTypiaTime(str: string): boolean {
  const m = TYPIA_TIME_RE.exec(str);
  if (m === null) return false;
  if (m[3] !== "60") return true;
  const offset = m[4] === undefined ? 0 : (m[4] === "+" ? 1 : -1) * (Number(m[5]) * 60 + Number(m[6]));
  return (((Number(m[1]) * 60 + Number(m[2]) - offset) % 1440) + 1440) % 1440 === 1439;
}

/**
 * Matches official typia's `_isFormatRegex`.
 */
export function _checkTypiaRegex(str: string): boolean {
  try {
    new RegExp(str);
    return true;
  } catch {
    return false;
  }
}

function decomposeDecimal(value: number): { readonly coef: bigint; readonly exp: number } | null {
  if (!Number.isFinite(value)) return null;
  const parts = value.toString().split("e");
  const mantissa = parts[0] ?? "0";
  const expText = parts[1] ?? "0";
  const neg = mantissa.startsWith("-");
  const unsigned = neg ? mantissa.slice(1) : mantissa;
  const dot = unsigned.indexOf(".");
  const decimals = dot === -1 ? 0 : unsigned.length - dot - 1;
  const digits = BigInt(unsigned.replace(".", ""));
  return { coef: neg ? -digits : digits, exp: Number(expText) - decimals };
}

/**
 * Matches official typia's `_isMultipleOf` using exact BigInt decimal decomposition.
 * Rejects non-finite values, non-positive divisors, and subnormal false-positives.
 */
export function _isDecimalMultipleOf(value: number, multipleOf: number): boolean {
  if (!Number.isFinite(value) || !Number.isFinite(multipleOf) || multipleOf <= 0) return false;
  if (Number.isSafeInteger(value) && Number.isSafeInteger(multipleOf)) {
    return value % multipleOf === 0;
  }
  const divisor = decomposeDecimal(multipleOf);
  const dividend = decomposeDecimal(value);
  if (divisor === null || dividend === null || divisor.coef <= 0n) return false;
  const expDiff = dividend.exp - divisor.exp;
  if (expDiff >= 0) {
    return (dividend.coef * 10n ** BigInt(expDiff)) % divisor.coef === 0n;
  }
  return dividend.coef % (divisor.coef * 10n ** BigInt(-expDiff)) === 0n;
}
