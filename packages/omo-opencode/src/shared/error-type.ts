import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"

export function errorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string" && error.length > 0) return error
  if (isPlainRecord(error) && typeof error.message === "string" && error.message.length > 0) return error.message
  return error === undefined || error === null ? "unknown error" : String(error)
}
