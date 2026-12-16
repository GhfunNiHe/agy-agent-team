import { isRecord } from "../hooks/shared.js";
import { TeamError, type TeamErrorCode } from "../types.js";
import type { Redactor } from "./config.js";

export function errorCodeOf(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const code = error.code;
  return typeof code === "string" ? code : undefined;
}

export function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

export function runtimeError(
  code: TeamErrorCode,
  message: string,
  details: Record<string, unknown> = {},
): TeamError {
  return new TeamError(code, message, details);
}

/** Unexpected failures keep a redacted message; the MCP layer maps them to TEAM_INTERNAL_ERROR. */
export function sanitizeUnexpected(error: unknown, redact: Redactor): Error {
  const message = redact(errorMessageOf(error));
  return new Error(message.length > 0 ? message : "the external teammate runtime failed unexpectedly");
}

export function fsFailure(action: string, target: string, error: unknown, redact: Redactor): TeamError {
  const code = errorCodeOf(error);
  const unauthorized = code === "EACCES" || code === "EPERM";
  return new TeamError(
    unauthorized ? "TEAM_UNAUTHORIZED" : "TEAM_TASK_PERSISTENCE_UNCONFIRMED",
    redact("could not " + action + " " + target),
    { path: target, cause: redact(errorMessageOf(error)) },
  );
}

export function unsafeStateError(redact: Redactor, message: string, details: Record<string, unknown>): TeamError {
  return new TeamError("TEAM_STATE_CORRUPT", redact(message), details);
}
