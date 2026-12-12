import { HeimdallError } from "./errors.js";

function invalid(): never {
  throw new HeimdallError("invalid_argument");
}

// Arrays are disabled unless the specific contract accepts collections.
// JSON.parse establishes grammar. Scan the original lexemes before accepting
// a decoded number or member name, so rounding and duplicate keys fail closed.
export function readObjectJSON(source: string, allowArrays = false): unknown {
  if (Buffer.byteLength(source) > 256 * 1024 || !source.isWellFormed()) return invalid();
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return invalid();
  }
  const keys: Set<string>[] = [];
  let lastString = "";
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}[\]:]|-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/g;
  for (const [lexeme] of source.matchAll(tokens)) {
    switch (lexeme) {
      case "{":
        if (keys.length >= 32) return invalid();
        keys.push(new Set());
        break;
      case "]":
      case "}":
        keys.pop();
        break;
      case "[":
        if (!allowArrays || keys.length >= 32) return invalid();
        keys.push(new Set());
        break;
      case ":": {
        const names = keys.at(-1)!;
        if (names.has(lastString)) return invalid();
        names.add(lastString);
        break;
      }
      default:
        if (lexeme.startsWith('"')) {
          lastString = JSON.parse(lexeme) as string;
          if (!lastString.isWellFormed()) return invalid();
        } else {
          const number = Number(lexeme);
          if (!Number.isSafeInteger(number) || String(number) !== lexeme) return invalid();
        }
    }
  }
  return value;
}
