import { createHmac, randomBytes } from "node:crypto";

let key: Buffer | undefined;

/** Compare the actual credential rules in-process; never expose or persist this digest. */
export function redactionRuleFingerprint(values: Iterable<string | undefined>): string {
  key ??= randomBytes(32);
  return createHmac("sha256", key).update(JSON.stringify([...values])).digest("base64url");
}
