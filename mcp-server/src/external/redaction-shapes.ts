/** Aliases become object keys and log labels, so they stay deliberately narrow. */
export const MAX_MODEL_ALIAS_LENGTH = 256;

/** Internal proof observer; only receives a digest of the rules the redactor actually uses. */
export type RedactionRuleObserver = (fingerprint: string) => void;

/** Redacts every known credential and every common credential shape in a string. */
export type Redactor = (text: string) => string;

export const REDACTED = "[redacted]";
/** Header values that are only a scheme word; the credential follows them. */
const CREDENTIAL_SCHEMES: ReadonlySet<string> = new Set(["bearer", "basic", "token", "digest"]);

/** Generic credential shapes: redacted even when the value was never loaded. */
const SHAPE_OPENAI_KEY = /\bsk-[A-Za-z0-9_-]{8,}\b/gu;
const SHAPE_BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu;
const SHAPE_HEADER =
  /\b(x-api-key|api[-_]?key|authorization|access[-_]?token|client[-_]?secret)("?\s*[:=]\s*)(["']?)([A-Za-z0-9._~+/=:@-]{4,})/giu;

/** Redacts generic credential shapes (API keys, Bearer tokens, secret headers) without needing a loaded registry. */
export function redactCredentialShapes(text: string): string {
  if (typeof text !== "string" || text.length === 0) return text;
  let output = text.replace(SHAPE_OPENAI_KEY, REDACTED);
  output = output.replace(SHAPE_BEARER, `$1${REDACTED}`);
  return output.replace(
    SHAPE_HEADER,
    (match: string, name: string, separator: string, quote: string, value: string): string => {
      // A bare scheme word is not the credential; the bearer rule above already
      // handled the value that follows it.
      if (CREDENTIAL_SCHEMES.has(value.toLowerCase())) return match;
      return `${name}${separator}${quote}${REDACTED}`;
    },
  );
}

const CONSERVATIVE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/sk-ant-[A-Za-z0-9_-]{8,}/gu, "[redacted]"],
  [/sk-[A-Za-z0-9_-]{8,}/gu, "[redacted]"],
  [/AIza[0-9A-Za-z_-]{20,}/gu, "[redacted]"],
  [/gh[pousr]_[A-Za-z0-9]{20,}/gu, "[redacted]"],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, "$1[redacted]"],
  [/((?:api[-_ ]?key|access[-_ ]?token|secret|password|token)\s*[:=]\s*)[^\s,;]+/giu, "$1[redacted]"],
];

// Every conservative rule requires one of these literals (the assignment
// alternatives all end in key, token, secret or password). Keep /iu here:
// Unicode case folding also applies to the original Bearer/assignment rules.
const CONSERVATIVE_CANDIDATE = /sk-|AIza|gh[pousr]_|bearer\s|(?:key|token|secret|password)\s*[:=]/iu;

export function conservativeRedact(text: string): string {
  // The shortest possible match is "token=x". Most display strings need no
  // replacement, so avoid six scans without skipping configured literal keys.
  if (text.length < 7 || !CONSERVATIVE_CANDIDATE.test(text)) return text;
  let output = text;
  for (const [pattern, replacement] of CONSERVATIVE_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return output;
}
