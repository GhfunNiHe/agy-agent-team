import { once } from "node:events";
import { lstat, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const RETRYABLE_RM_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EMFILE"]);
const LOCAL_LOW = "home/AppData/LocalLow";

async function rmOnceOrRetry(target, attempts = 4, baseDelayMs = 100) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      lastError = error;
      if (!RETRYABLE_RM_CODES.has(error?.code) || attempt + 1 >= attempts) throw error;
      await delay(baseDelayMs * (attempt + 1));
    }
  }
  if (lastError) throw lastError;
}

function isLocalLow(relative) {
  return relative === LOCAL_LOW || relative.startsWith(`${LOCAL_LOW}/`);
}

// Inspect only the fixture root and observed real directories. Report links as
// entries, without opening their targets. The path checks are not atomic.
async function listRemainingEntries(root, inventory, relative = "") {
  const path = relative ? join(root, relative) : root;
  let operation = "lstat";
  let entries;
  try {
    const stat = await lstat(path);
    const link = stat.isSymbolicLink();
    if (link || !stat.isDirectory()) {
      inventory.remaining.push({ relative, link });
      return;
    }
    operation = "readdir";
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== "ENOENT") inventory.unreadable.push({ relative, operation, error });
    return;
  }
  for (const entry of entries) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    const link = entry.isSymbolicLink();
    if (!link && entry.isDirectory()) {
      const count = inventory.remaining.length + inventory.unreadable.length;
      await listRemainingEntries(root, inventory, rel);
      if (inventory.remaining.length + inventory.unreadable.length === count) inventory.remaining.push({ relative: rel });
    } else {
      inventory.remaining.push({ relative: rel, link });
    }
  }
}

function errorReason(error) {
  return error?.code ?? error?.message ?? String(error);
}

async function reportScratchResidue(scratch, failure, allowLocalLow) {
  const root = resolve(scratch);
  const inventory = { remaining: [], unreadable: [] };
  try {
    await listRemainingEntries(root, inventory);
  } catch (error) {
    inventory.unreadable.push({ relative: "", operation: "enumerate", error });
  }
  const { remaining, unreadable } = inventory;
  const tolerated = allowLocalLow && !unreadable.length && remaining.length > 0
    && remaining.every(({ relative }) => isLocalLow(relative));
  const owner = relative => isLocalLow(relative) ? "system-associated LocalLow area" : "fixture-owned scratch";
  const reason = `rm: ${errorReason(failure)}`;
  const outcome = tolerated ? "incomplete (tolerated LocalLow residue)" : "failed";
  const lines = [`Smoke scratch cleanup ${outcome}; root: ${root}; ${reason}; handle owner unknown`];
  for (const { relative, link } of remaining) {
    lines.push(`  ${join(root, relative)} — ${owner(relative)}; ${reason}${link ? "; link not followed" : ""}`);
  }
  for (const { relative, operation, error } of unreadable) {
    lines.push(`  ${join(root, relative)} — ${owner(relative)}; unreadable (${operation}: ${errorReason(error)})`);
  }
  if (!remaining.length && !unreadable.length) lines.push("  No residual entries observed.");
  try {
    console.warn(lines.join("\n"));
  } catch { /* Diagnostics must not affect the cleanup outcome. */ }
  return tolerated;
}

// Remove an isolated smoke scratch directory quickly without hanging on Windows
// when a system IME or shell helper injected into headless Edge keeps a log file
// open under home/AppData/LocalLow after the browser itself has exited.
// All fixture-owned paths (edge profile, workspaces, home/.gemini, Local/Roaming)
// still have to be removed; only the final root retry can permit LocalLow residue.
async function removeWindowsScratchDir(scratch) {
  try {
    await rm(scratch, { recursive: true, force: true });
    return;
  } catch (error) {
    if (!RETRYABLE_RM_CODES.has(error?.code)) throw error;
  }
  for (const entry of await readdir(scratch, { withFileTypes: true }).catch(() => [])) {
    if (entry.name !== "home") await rmOnceOrRetry(join(scratch, entry.name));
  }
  const homeDir = join(scratch, "home");
  for (const entry of await readdir(homeDir, { withFileTypes: true }).catch(() => [])) {
    if (entry.name !== "AppData") await rmOnceOrRetry(join(homeDir, entry.name));
  }
  const appDataDir = join(homeDir, "AppData");
  for (const entry of await readdir(appDataDir, { withFileTypes: true }).catch(() => [])) {
    if (entry.name !== "LocalLow") await rmOnceOrRetry(join(appDataDir, entry.name));
  }
  try {
    await rmOnceOrRetry(scratch, 3, 120);
    return;
  } catch (error) {
    if (!RETRYABLE_RM_CODES.has(error?.code)) throw error;
    return { error };
  }
}

export async function removeScratchDir(scratch, { strict = false } = {}) {
  let failure;
  let allowLocalLow = false;
  try {
    if (strict || process.platform !== "win32") {
      await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
      return;
    }
    const finalRetry = await removeWindowsScratchDir(scratch);
    if (!finalRetry) return;
    failure = finalRetry.error;
    allowLocalLow = true;
  } catch (error) {
    failure = error;
  }
  try {
    if (await reportScratchResidue(scratch, failure, allowLocalLow)) return;
  } catch { /* An unexpected diagnostic fault cannot replace the removal failure. */ }
  throw failure;
}

// Arm the close listener *before* the CDP request: Edge can exit before it replies.
// The close event also waits for the stdio handles, unlike exit.
export async function closeFixtureBrowser(browser, socket, cdp) {
  // On Windows the Edge compatibility launcher can exit immediately after
  // handing the CDP endpoint to a second browser. Closing the socket alone
  // would leave that browser alive holding the profile and TMP handles.
  const running = browser?.pid && browser.exitCode === null && browser.signalCode === null;
  const connected = socket?.readyState === WebSocket.OPEN;
  if (!running && !connected) {
    socket?.close();
    return;
  }
  const closed = once(running ? browser : socket, "close");
  const grace = setTimeout(() => {
    if (running && browser.exitCode === null && browser.signalCode === null) browser.kill();
  }, 3000);
  let deadline;
  try {
    if (connected) {
      // Chromium may close the socket instead of acknowledging Browser.close.
      void cdp("Browser.close").catch(() => {});
    } else browser.kill();
    await Promise.race([closed, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(Error("Isolated browser did not close its handles")), 8000);
    })]);
  } finally {
    clearTimeout(grace);
    clearTimeout(deadline);
    socket?.close();
  }
}

// Preserve the first business failure even when a second failure occurs in cleanup.
export async function finishFixture(primary, steps) {
  const errors = primary ? [primary] : [];
  for (const [phase, close] of steps) {
    try { await close(); }
    catch (cause) { errors.push(new Error(`Fixture cleanup (${phase}): ${cause.message}`, { cause })); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, "Smoke exercise and/or teardown failed", { cause: errors[0] });
}
