import { trackActivity } from "./activity-events.js";
import { emitAllow, emitEmpty, readHookPayload, textField } from "./shared.js";

async function main(): Promise<void> {
  // The manifest marks the pre-tool invocation so even missing/malformed input
  // gets the required decision. The event name also works for direct callers.
  let preToolUse = process.argv[2] === "--pre-tool-use";
  try {
    const input = await readHookPayload();
    if (input === null) return;
    const eventName = textField(input.hookEventName);
    preToolUse ||= eventName === "PreToolUse";
    await trackActivity(input, eventName);
  } catch {
    // Activity collection is best effort and never grants tool permissions.
  } finally {
    if (preToolUse) emitAllow();
    else emitEmpty();
  }
}

void main();
