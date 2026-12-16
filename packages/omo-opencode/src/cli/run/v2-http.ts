import { isRecord } from "@oh-my-opencode/utils"

export class V2HttpError extends Error {
  constructor(readonly status: number, readonly method: string, readonly path: string, detail?: string) {
    super(`OpenCode ${method} ${path} returned HTTP ${status}${detail ? `: ${detail}` : ""}`)
  }
}

export class V2RunClient {
  private readonly base: URL

  constructor(baseUrl: string, private readonly authorization?: string) {
    this.base = new URL(baseUrl)
    this.base.pathname = `${this.base.pathname.replace(/\/+$/, "")}/api/`
  }

  async hasLegacyHealth(signal: AbortSignal): Promise<boolean> {
    const health = await this.request("../global/health", { signal })
    return isRecord(health) && health.healthy === true && typeof health.version === "string" &&
      /^1\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(health.version)
  }

  async request(path: string, options: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<unknown> {
    const { method = "GET", body, signal } = options
    const headers = new Headers({ Accept: "application/json" })
    if (this.authorization) headers.set("Authorization", this.authorization)
    if (body !== undefined) headers.set("Content-Type", "application/json")
    const timeout = AbortSignal.timeout(10_000)
    const response = await fetch(new URL(path, this.base), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (response.status === 204) return undefined
    if (!response.headers.get("content-type")?.includes("application/json")) {
      await response.body?.cancel().catch(() => undefined)
      throw new V2HttpError(response.status, method, path, "expected JSON")
    }
    if (!response.ok) {
      const value: unknown = await response.json().catch(() => undefined)
      const detail = isRecord(value) && typeof value.message === "string" ? value.message : undefined
      throw new V2HttpError(response.status, method, path, detail)
    }
    return response.json()
  }
}

export function isV2Version(value: unknown): boolean {
  return typeof value === "string" && /^2\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(value)
}

export async function readV2ServerPid(client: V2RunClient, signal: AbortSignal): Promise<number | undefined> {
  try {
    const info = await client.request("info", { signal })
    if (isRecord(info) && isV2Version(info.version) && typeof info.pid === "number" &&
        Number.isSafeInteger(info.pid) && info.pid > 0 && Array.isArray(info.urls)) {
      return info.pid
    }
  } catch (error) {
    if (error instanceof V2HttpError && [200, 404, 405].includes(error.status)) return undefined
    throw error
  }
}

export function responseData(value: unknown): unknown {
  return isRecord(value) ? value.data : undefined
}
