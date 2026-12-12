import { isMap, isScalar, isSeq, parseAllDocuments, type Node } from "yaml";
import { invalid, safeInteger, type Fields } from "./value.js";

function sourceText(source: string): void {
  if (
    typeof source !== "string" ||
    !source.isWellFormed() ||
    Buffer.byteLength(source) > 256 * 1024
  )
    return invalid();
}

function decimal(lexeme: string): number {
  const value = safeInteger(Number(lexeme));
  return String(value) === lexeme ? value : invalid();
}

export function jsonSource(source: string): unknown {
  sourceText(source);
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return invalid();
  }
  // Parse grammar first, then inspect original lexemes before accepting rounded
  // numbers, duplicate names or strings containing unpaired surrogate escapes.
  const stack: (Set<string> | null)[] = [];
  let last = "";
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}[\]:]|-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/g;
  for (const [token] of source.matchAll(tokens)) {
    switch (token) {
      case "{":
      case "[":
        if (stack.length >= 64) return invalid();
        stack.push(token === "{" ? new Set() : null);
        break;
      case "}":
      case "]":
        stack.pop();
        break;
      case ":": {
        const names = stack.at(-1)!;
        if (names.has(last)) return invalid();
        names.add(last);
        break;
      }
      default:
        if (token.startsWith('"')) {
          last = JSON.parse(token) as string;
          if (!last.isWellFormed()) return invalid();
        } else decimal(token);
    }
  }
  return value;
}

function plainScalar(value: string): unknown {
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null" || value === "~") return null;
  if (/^-?(?:0|[1-9][0-9]*)(?![\s\S])/.test(value)) return decimal(value);
  if (
    /^[+-]?(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:e[+-]?[\d_]+)?$/i.test(value) ||
    /^[+-]?(?:0[xob][\da-f_]+|\.(?:inf|nan))$/i.test(value)
  )
    return invalid();
  return value;
}

function readNode(node: Node, depth: number): unknown {
  if (depth >= 64 || node.tag || ("anchor" in node && node.anchor)) return invalid();
  if (isMap(node)) {
    const obj: Fields = Object.create(null) as Fields;
    for (const pair of node.items) {
      if (!isScalar(pair.key) || !pair.value) return invalid();
      const key = readNode(pair.key, depth + 1);
      if (typeof key !== "string" || key === "<<" || Object.hasOwn(obj, key)) return invalid();
      obj[key] = readNode(pair.value as Node, depth + 1);
    }
    return obj;
  }
  if (isSeq(node)) {
    return node.items.map((item) => (item === null ? null : readNode(item as Node, depth + 1)));
  }
  if (!isScalar(node) || typeof node.value !== "string" || !node.value.isWellFormed())
    return invalid();
  return node.type === "PLAIN" ? plainScalar(node.value) : node.value;
}

export function yamlSource(source: string): unknown {
  sourceText(source);
  if (/^%/m.test(source) || source.startsWith("\uFEFF")) return invalid();
  const documents = parseAllDocuments(source, { schema: "failsafe", strict: true });
  const document = documents[0];
  if (
    documents.length !== 1 ||
    !document?.contents ||
    document.errors.length ||
    document.warnings.length
  )
    return invalid();
  return readNode(document.contents, 0);
}
