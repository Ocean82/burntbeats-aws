/**
 * Centralized API client with auth injection, retry, and error normalization.
 *
 * All API calls should route through this client to get consistent behavior:
 * - Automatic Bearer token injection from Clerk
 * - Exponential backoff retry on transient failures
 * - Normalized error responses
 * - Request timeout via AbortController
 *
 * Binary downloads (blob/arrayBuffer) intentionally bypass this client — use raw
 * `fetch` with auth headers in stems.ts, speech.ts, midiSource.ts, etc.
 */
import { authHeaders } from "./auth";
import { traceHeaders } from "../lib/sentry";
import { fetchWithRetry, type RetryConfig } from "./retry";

/** Normalized API response — always has either data or error, never both. */
export interface ApiResponse<T> {
  data: T | null;
  error: string | null;
  status: number;
}

export interface ApiRequestOptions {
  /** Override retry configuration for this request. */
  retry?: RetryConfig | false;
  /** Request timeout in ms. Default: 30000. */
  timeout?: number;
  /** Additional headers to merge. */
  headers?: Record<string, string>;
  /** AbortSignal for external cancellation. */
  signal?: AbortSignal;
  /** Called before each retry (for showing "retrying..." UI). */
  onRetry?: (attempt: number, delayMs: number) => void;
  /** Cache key for deduplicating identical requests within TTL. */
  cacheKey?: string;
  /** Cache TTL in ms. Default: 30000. Ignored if cacheKey is absent. */
  cacheTtlMs?: number;
}

const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 50;

// ── Response cache (for stable endpoints like /health, billing/subscription) ──
interface CacheEntry<T> {
  value: ApiResponse<T>;
  expiresAt: number;
  accessOrder: number;
}

const responseCache = new Map<string, CacheEntry<unknown>>();
let cacheAccessCounter = 0;

function getCacheEntry<T>(key: string): ApiResponse<T> | undefined {
  const entry = responseCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    responseCache.delete(key);
    return undefined;
  }
  entry.accessOrder = ++cacheAccessCounter;
  return entry.value as ApiResponse<T>;
}

function setCacheEntry(key: string, value: ApiResponse<unknown>, ttlMs: number): void {
  if (responseCache.size >= MAX_CACHE_ENTRIES && !responseCache.has(key)) {
    let oldestKey: string | undefined;
    let oldestOrder = Infinity;
    for (const [k, v] of responseCache.entries()) {
      if (v.accessOrder < oldestOrder) {
        oldestOrder = v.accessOrder;
        oldestKey = k;
      }
    }
    if (oldestKey !== undefined) {
      responseCache.delete(oldestKey);
    }
  }
  responseCache.set(key, { value, expiresAt: Date.now() + ttlMs, accessOrder: ++cacheAccessCounter });
}

export function clearResponseCache(): void {
  responseCache.clear();
}

function headersFingerprint(headers?: Record<string, string>): string {
  if (!headers || Object.keys(headers).length === 0) return "";
  const sorted = Object.entries(headers).sort(([a], [b]) => a.localeCompare(b));
  return sorted.map(([k, v]) => `${k}:${v}`).join(";");
}

function authHeadersFingerprint(headers?: Record<string, string>): string {
  if (!headers || Object.keys(headers).length === 0) return "auth:none";
  const sorted = Object.entries(headers).sort(([a], [b]) => a.localeCompare(b));
  return sorted.map(([k, v]) => `${k.toLowerCase()}:${fingerprintValue(v)}`).join(";");
}

function fingerprintValue(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** Get the API base URL (empty string for same-origin). */
function getBaseUrl(): string {
  return import.meta.env.VITE_API_BASE_URL || "";
}

/** Extract a user-facing error message from a response body. */
async function extractErrorMessage(response: Response): Promise<string> {
  try {
    const body = await response.json();
    if (typeof body.error === "string") return body.error;
    if (typeof body.detail === "string") return body.detail;
    if (typeof body.message === "string") return body.message;
  } catch {
    // Response body is not JSON — use status text
  }
  return response.statusText || `Request failed (${response.status})`;
}

/**
 * Make an authenticated GET request with retry.
 */
export async function apiGet<T>(
  path: string,
  options: ApiRequestOptions = {},
): Promise<ApiResponse<T>> {
  return apiRequest<T>("GET", path, undefined, options);
}

/**
 * Make an authenticated POST request with JSON body and retry.
 */
export async function apiPost<T>(
  path: string,
  body?: unknown,
  options: ApiRequestOptions = {},
): Promise<ApiResponse<T>> {
  return apiRequest<T>("POST", path, body, options);
}

/**
 * Make an authenticated POST request with FormData body and retry.
 */
/**
 * Make an authenticated PUT request with JSON body and retry.
 */
export async function apiPut<T>(
  path: string,
  body?: unknown,
  options: ApiRequestOptions = {},
): Promise<ApiResponse<T>> {
  return apiRequest<T>("PUT", path, body, options);
}

/**
 * Make an authenticated DELETE request with retry.
 */
export async function apiDelete<T = void>(
  path: string,
  options: ApiRequestOptions = {},
): Promise<ApiResponse<T>> {
  return apiRequest<T>("DELETE", path, undefined, options);
}

export async function apiPostForm<T>(
  path: string,
  formData: FormData,
  options: ApiRequestOptions = {},
): Promise<ApiResponse<T>> {
  const url = `${getBaseUrl()}${path}`;
  const timeout = options.timeout ?? DEFAULT_TIMEOUT;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  // Combine external signal with timeout
  const signal = options.signal
    ? combineSignals(options.signal, controller.signal)
    : controller.signal;

  try {
    const auth = await authHeaders();
    const headers: Record<string, string> = {
      ...auth,
      ...traceHeaders(),
      ...(options.headers || {}),
    };
    // Don't set Content-Type for FormData — browser sets it with boundary

    const retryConfig: RetryConfig | undefined =
      options.retry === false
        ? { maxAttempts: 1 }
        : { onRetry: options.onRetry, ...(options.retry || {}) };

    const response = await fetchWithRetry(
      url,
      {
        method: "POST",
        headers,
        body: formData,
        signal,
      },
      retryConfig,
    );

    if (response.ok || response.status === 202) {
      const data = (await response.json()) as T;
      return { data, error: null, status: response.status };
    }

    const error = await extractErrorMessage(response);
    return { data: null, error, status: response.status };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      return { data: null, error: "Request timed out", status: 0 };
    }
    const message =
      err instanceof Error ? err.message : "Network error";
    return { data: null, error: message, status: 0 };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Core request function — handles auth, retry, timeout, and error normalization.
 */
async function apiRequest<T>(
  method: string,
  path: string,
  body?: unknown,
  options: ApiRequestOptions = {},
): Promise<ApiResponse<T>> {
  const cacheTtl = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  try {
    const auth = await authHeaders();
    const hFingerprint = headersFingerprint(options.headers);
    const authFingerprint = authHeadersFingerprint(auth);
    const cacheKey = options.cacheKey
      ? `${method}:${options.cacheKey}:${authFingerprint}:${hFingerprint}`
      : undefined;

    if (cacheKey) {
      const cached = getCacheEntry<T>(cacheKey);
      if (cached) return cached;
    }

    const url = `${getBaseUrl()}${path}`;
    const timeout = options.timeout ?? DEFAULT_TIMEOUT;

    const controller = new AbortController();
    timeoutId = setTimeout(() => controller.abort(), timeout);

    const signal = options.signal
      ? combineSignals(options.signal, controller.signal)
      : controller.signal;

    const headers: Record<string, string> = {
      ...auth,
      ...traceHeaders(),
      ...(options.headers || {}),
    };

    const init: RequestInit = { method, headers, signal };

    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    const retryConfig: RetryConfig | undefined =
      options.retry === false
        ? { maxAttempts: 1 }
        : { onRetry: options.onRetry, ...(options.retry || {}) };

    const response = await fetchWithRetry(url, init, retryConfig);

    let result: ApiResponse<T>;
    if (response.ok || response.status === 202) {
      if (response.status === 204) {
        result = { data: null as unknown as T, error: null, status: 204 };
      } else {
        const data = (await response.json()) as T;
        result = { data, error: null, status: response.status };
      }
    } else {
      const error = await extractErrorMessage(response);
      result = { data: null, error, status: response.status };
    }

    if (cacheKey && result.error === null) {
      setCacheEntry(cacheKey, result, cacheTtl);
    }

    return result;
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      return { data: null, error: "Request timed out", status: 0 };
    }
    const message =
      err instanceof Error ? err.message : "Network error";
    return { data: null, error: message, status: 0 };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

/**
 * Combine multiple AbortSignals — aborts when any signal fires.
 */
function combineSignals(...signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      return controller.signal;
    }
    signal.addEventListener("abort", () => controller.abort(signal.reason), {
      once: true,
    });
  }
  return controller.signal;
}
