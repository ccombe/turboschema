import type {
  BigIntCheckIR,
  DateCheckIR,
  LengthCheckIR,
  NumberCheckIR,
  RegexSpec,
  SizeCheckIR,
  StringCheckIR,
} from "@turboschema/ir";
import { jsPrimitive, jsString } from "./emit-parse-helpers.ts";

export interface CheckEmitHooks {
  useRuntime(name: string): void;
  addRegex(spec: RegexSpec): string;
  failStmt(msgExpr: string, propSegExpr?: string): string;
}

export function emitStringPredLine(
  hooks: CheckEmitHooks,
  pred: "trimmed" | "lowercased" | "uppercased" | "capitalized" | "uncapitalized",
  vVar: string,
  indent: string,
  propSegExpr?: string,
): string {
  switch (pred) {
    case "trimmed":
      return `${indent}if (${vVar} !== ${vVar}.trim()) ${hooks.failStmt('"expected trimmed string"', propSegExpr)}`;
    case "lowercased":
      return `${indent}if (${vVar} !== ${vVar}.toLowerCase()) ${hooks.failStmt('"expected lowercase string"', propSegExpr)}`;
    case "uppercased":
      return `${indent}if (${vVar} !== ${vVar}.toUpperCase()) ${hooks.failStmt('"expected uppercase string"', propSegExpr)}`;
    case "capitalized":
      return `${indent}if (${vVar}.length > 0 && ${vVar}[0].toUpperCase() !== ${vVar}[0]) ${hooks.failStmt('"expected capitalized string"', propSegExpr)}`;
    case "uncapitalized":
      return `${indent}if (${vVar}.length > 0 && ${vVar}[0].toLowerCase() !== ${vVar}[0]) ${hooks.failStmt('"expected uncapitalized string"', propSegExpr)}`;
  }
}

export function emitStringChecks(
  hooks: CheckEmitHooks,
  checks: ReadonlyArray<StringCheckIR>,
  utf16 = false,
): string[] {
  const lines: string[] = [];
  for (const c of checks) {
    switch (c.kind) {
      case "min_length":
        if (utf16 || c.min <= 1) {
          lines.push(`  if (v.length < ${c.min}) return _fail("string length < ${c.min}");`);
        } else {
          hooks.useRuntime("_codePointLength");
          lines.push(
            `  if (v.length < ${c.min} || (v.length < ${c.min * 2} && _codePointLength(v) < ${c.min})) return _fail("string length < ${c.min}");`,
          );
        }
        break;
      case "max_length":
        if (utf16) {
          lines.push(`  if (v.length > ${c.max}) return _fail("string length > ${c.max}");`);
        } else {
          hooks.useRuntime("_codePointLength");
          lines.push(
            `  if (v.length > ${c.max} && _codePointLength(v) > ${c.max}) return _fail("string length > ${c.max}");`,
          );
        }
        break;
      case "length_equals":
        if (utf16) {
          lines.push(`  if (v.length !== ${c.length}) return _fail("string length !== ${c.length}");`);
        } else {
          hooks.useRuntime("_codePointLength");
          lines.push(
            `  if (v.length < ${c.length} || v.length > ${c.length * 2} || _codePointLength(v) !== ${c.length}) return _fail("string length !== ${c.length}");`,
          );
        }
        break;
      case "starts_with":
        lines.push(`  if (!v.startsWith(${jsString(c.prefix)})) return _fail("expected prefix");`);
        break;
      case "ends_with":
        lines.push(`  if (!v.endsWith(${jsString(c.suffix)})) return _fail("expected suffix");`);
        break;
      case "includes": {
        const pos = c.position !== undefined ? `, ${c.position}` : "";
        lines.push(`  if (!v.includes(${jsString(c.needle)}${pos})) return _fail("missing substring");`);
        break;
      }
      case "regex": {
        const reName = hooks.addRegex(c.pattern);
        if (c.allowEmpty) {
          lines.push(`  if (v !== "" && !${reName}.test(v)) return _fail(${jsString(`invalid ${c.format}`)});`);
        } else {
          lines.push(`  if (!${reName}.test(v)) return _fail(${jsString(`invalid ${c.format}`)});`);
        }
        break;
      }
      case "is_normalized":
        lines.push(`  if (v !== v.${c.op}()) return _fail(${jsString(`string not ${c.op}`)});`);
        break;
      case "url": {
        if (c.preserveRaw) {
          hooks.useRuntime("_checkUrlRaw");
          lines.push(`  if (!_checkUrlRaw(v)) return _fail("invalid url");`);
        } else {
          hooks.useRuntime("_checkUrl");
          const proto = c.protocol ? hooks.addRegex(c.protocol) : "undefined";
          const host = c.hostname ? hooks.addRegex(c.hostname) : "undefined";
          const norm = c.normalize ? "true" : "false";
          lines.push(
            `  { const _u = _checkUrl(v, ${proto}, ${host}, ${norm}); if (_u === null) return _fail("invalid url"); v = _u; }`,
          );
        }
        break;
      }
      case "jwt": {
        hooks.useRuntime("_checkJwt");
        const alg = c.alg !== undefined ? jsString(c.alg) : "undefined";
        lines.push(`  if (!_checkJwt(v, ${alg})) return _fail("invalid jwt");`);
        break;
      }
      case "ipv6":
        hooks.useRuntime("_checkIPv6");
        lines.push(`  if (!_checkIPv6(v)) return _fail("invalid ipv6");`);
        break;
      case "cidrv6":
        hooks.useRuntime("_checkCIDRv6");
        lines.push(`  if (!_checkCIDRv6(v)) return _fail("invalid cidrv6");`);
        break;
      case "base64":
        hooks.useRuntime("_checkBase64");
        lines.push(`  if (!_checkBase64(v)) return _fail("invalid base64");`);
        break;
      case "base64url":
        hooks.useRuntime("_checkBase64URL");
        lines.push(`  if (!_checkBase64URL(v)) return _fail("invalid base64url");`);
        break;
      case "credit_card":
        hooks.useRuntime("_checkCreditCard");
        lines.push(`  if (!_checkCreditCard(v)) return _fail("invalid credit_card");`);
        break;
      case "iban":
        hooks.useRuntime("_checkIban");
        lines.push(`  if (!_checkIban(v)) return _fail("invalid iban");`);
        break;
      case "typia_date_time":
        hooks.useRuntime("_checkTypiaDateTime");
        lines.push(`  if (!_checkTypiaDateTime(v)) return _fail("invalid date-time");`);
        break;
      case "typia_time":
        hooks.useRuntime("_checkTypiaTime");
        lines.push(`  if (!_checkTypiaTime(v)) return _fail("invalid time");`);
        break;
      case "typia_regex":
        hooks.useRuntime("_checkTypiaRegex");
        lines.push(`  if (!_checkTypiaRegex(v)) return _fail("invalid regex");`);
        break;
      case "string_pred":
        lines.push(emitStringPredLine(hooks, c.pred, "v", "  "));
        break;
      case "overwrite":
        if (c.op === "capitalize") {
          lines.push(`  if (v.length > 0) v = v[0].toUpperCase() + v.slice(1);`);
        } else if (c.op === "uncapitalize") {
          lines.push(`  if (v.length > 0) v = v[0].toLowerCase() + v.slice(1);`);
        } else {
          lines.push(`  v = v.${c.op}();`);
        }
        break;
    }
  }
  return lines;
}

export function emitNumberChecks(
  hooks: CheckEmitHooks,
  checks: ReadonlyArray<NumberCheckIR>,
  allowNaN = false,
): string[] {
  const lines: string[] = [];
  for (const c of checks) {
    switch (c.kind) {
      case "format":
        switch (c.format) {
          case "integer":
            lines.push(`  if (!Number.isInteger(v)) return _fail("expected integer");`);
            break;
          case "safeint":
            lines.push(`  if (!Number.isSafeInteger(v)) return _fail("expected safe integer");`);
            break;
          case "int32":
            lines.push(
              `  if (!Number.isInteger(v) || v < -2147483648 || v > 2147483647) return _fail("expected int32");`,
            );
            break;
          case "uint32":
            lines.push(
              `  if (!Number.isInteger(v) || v < 0 || v > 4294967295) return _fail("expected uint32");`,
            );
            break;
          case "float32":
            lines.push(
              `  if (v < -3.4028234663852886e38 || v > 3.4028234663852886e38) return _fail("expected float32");`,
            );
            break;
          case "float64":
            break;
        }
        break;
      case "gt": {
        const cmp = c.inclusive ? ">=" : ">";
        const cond = allowNaN
          ? `!(v ${cmp} ${jsPrimitive(c.value)})`
          : `v ${c.inclusive ? "<" : "<="} ${jsPrimitive(c.value)}`;
        lines.push(`  if (${cond}) return _fail("expected number ${cmp} ${c.value}");`);
        break;
      }
      case "lt": {
        const cmp = c.inclusive ? "<=" : "<";
        const cond = allowNaN
          ? `!(v ${cmp} ${jsPrimitive(c.value)})`
          : `v ${c.inclusive ? ">" : ">="} ${jsPrimitive(c.value)}`;
        lines.push(`  if (${cond}) return _fail("expected number ${cmp} ${c.value}");`);
        break;
      }
      case "multiple_of":
        if (c.decimal) {
          hooks.useRuntime("_isDecimalMultipleOf");
          lines.push(
            `  if (!_isDecimalMultipleOf(v, ${jsPrimitive(c.value)})) return _fail("expected multiple of ${c.value}");`,
          );
        } else if (c.exact) {
          lines.push(`  if (v % ${jsPrimitive(c.value)} !== 0) return _fail("expected multiple of ${c.value}");`);
        } else if (c.decimalFixed) {
          hooks.useRuntime("_effectRemainder");
          lines.push(
            `  if (_effectRemainder(v, ${jsPrimitive(c.value)}) !== 0) return _fail("expected multiple of ${c.value}");`,
          );
        } else {
          hooks.useRuntime("_floatSafeRemainder");
          lines.push(
            `  if (_floatSafeRemainder(v, ${jsPrimitive(c.value)}) !== 0) return _fail("expected multiple of ${c.value}");`,
          );
        }
        break;
    }
  }
  return lines;
}

export function emitBigIntChecks(checks: ReadonlyArray<BigIntCheckIR>): string[] {
  const lines: string[] = [];
  for (const c of checks) {
    switch (c.kind) {
      case "format":
        if (c.format === "int64") {
          lines.push(
            `  if (v < -9223372036854775808n || v > 9223372036854775807n) return _fail("expected int64");`,
          );
        } else {
          lines.push(
            `  if (v < 0n || v > 18446744073709551615n) return _fail("expected uint64");`,
          );
        }
        break;
      case "gt": {
        const op = c.inclusive ? "<" : "<=";
        lines.push(`  if (v ${op} ${c.value.toString()}n) return _fail("bigint too small");`);
        break;
      }
      case "lt": {
        const op = c.inclusive ? ">" : ">=";
        lines.push(`  if (v ${op} ${c.value.toString()}n) return _fail("bigint too big");`);
        break;
      }
      case "multiple_of":
        if (c.value === 0n) {
          lines.push(`  return _fail("cannot be multiple of 0n");`);
        } else {
          lines.push(`  if (v % ${c.value.toString()}n !== 0n) return _fail("bigint not multiple");`);
        }
        break;
    }
  }
  return lines;
}

export function emitDateChecks(checks: ReadonlyArray<DateCheckIR>, allowInvalid = false): string[] {
  if (checks.length === 0) return [];
  const lines = [`  const _t = v.getTime();`];
  for (const c of checks) {
    if (c.kind === "gt") {
      const cmp = c.inclusive ? ">=" : ">";
      const cond = allowInvalid ? `!(_t ${cmp} ${c.valueMs})` : `_t ${c.inclusive ? "<" : "<="} ${c.valueMs}`;
      lines.push(`  if (${cond}) return _fail("date too early");`);
    } else {
      const cmp = c.inclusive ? "<=" : "<";
      const cond = allowInvalid ? `!(_t ${cmp} ${c.valueMs})` : `_t ${c.inclusive ? ">" : ">="} ${c.valueMs}`;
      lines.push(`  if (${cond}) return _fail("date too late");`);
    }
  }
  return lines;
}

export function emitLengthChecks(checks: ReadonlyArray<LengthCheckIR>): string[] {
  const lines: string[] = [];
  for (const c of checks) {
    switch (c.kind) {
      case "min_length":
        lines.push(`  if (v.length < ${c.min}) return _fail("array length < ${c.min}");`);
        break;
      case "max_length":
        lines.push(`  if (v.length > ${c.max}) return _fail("array length > ${c.max}");`);
        break;
      case "length_equals":
        lines.push(`  if (v.length !== ${c.length}) return _fail("array length !== ${c.length}");`);
        break;
    }
  }
  return lines;
}

export function emitSizeChecks(checks: ReadonlyArray<SizeCheckIR>, label: string, targetVar = "v"): string[] {
  const lines: string[] = [];
  for (const c of checks) {
    switch (c.kind) {
      case "min_size":
        lines.push(`  if (${targetVar}.size < ${c.min}) return _fail("${label} size < ${c.min}");`);
        break;
      case "max_size":
        lines.push(`  if (${targetVar}.size > ${c.max}) return _fail("${label} size > ${c.max}");`);
        break;
      case "size_equals":
        lines.push(`  if (${targetVar}.size !== ${c.size}) return _fail("${label} size !== ${c.size}");`);
        break;
    }
  }
  return lines;
}
