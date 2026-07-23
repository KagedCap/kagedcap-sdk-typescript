/**
 * KagedCap TypeScript SDK — solve reCAPTCHA v3 tokens with an API key.
 *
 *   const kc = new KagedCapClient(process.env.KAGEDCAP_API_KEY!);
 *   const { token } = await kc.solve({ sitekey: '6Lc…', url: 'https://…', action: 'login', enterprise: true });
 */

export const TASKS = [
  'ReCaptchaV3Task',
  'ReCaptchaV3TaskProxyLess',
  'ReCaptchaV3EnterpriseTask',
  'ReCaptchaV3EnterpriseTaskProxyLess',
  'ReCaptchaV2Task',
  'ReCaptchaV2TaskProxyLess',
] as const;
export type Task = (typeof TASKS)[number];

export interface SolveParams {
  /** reCAPTCHA site key. */
  sitekey: string;
  /** Page URL the captcha appears on. */
  url: string;
  /** reCAPTCHA action — required for v3, ignored for v2. */
  action?: string;
  /** Explicit task — overrides `version`/`enterprise`/`proxy` derivation when set. */
  task?: Task;
  /** reCAPTCHA version: 'v3' (default) or 'v2' (invisible). Ignored if `task` is set. */
  version?: 'v2' | 'v3';
  /** Convenience: pick the Enterprise task family (v3 only). Ignored if `task` is set. */
  enterprise?: boolean;
  /** Proxy (`host:port:user:pass` or `scheme://user:pass@host:port`). Omit for a ProxyLess solve. */
  proxy?: string;
  userAgent?: string;
  device?: 'desktop' | 'mobile';
  enhanced?: boolean;
  /** Your reCAPTCHA secret key, if you want a verified score back. */
  secretKey?: string;
}

export interface SolveResult {
  success: boolean;
  token: string;
  task: string;
  score: number | null;
  verification: unknown | null;
}

export interface Balance {
  amount_micros: string;
  held_micros: string;
  available_micros: string;
  /** Human string, e.g. "$4.94". */
  display: string;
}

export class KagedCapError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'KagedCapError';
  }
}

export interface ClientOptions {
  baseUrl?: string;
  /** Per-request timeout in ms (default 120000 — solves can take up to ~60s). */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const DEFAULT_BASE_URL = 'https://api.kagedcap.io';

/** Derive the task string from version, the enterprise flag, and whether a proxy is present. */
export function deriveTask(enterprise: boolean, hasProxy: boolean, version: 'v2' | 'v3' = 'v3'): Task {
  const suffix = hasProxy ? 'Task' : 'TaskProxyLess';
  if (version === 'v2') return `ReCaptchaV2${suffix}` as Task; // no enterprise variant for v2 yet
  const base = enterprise ? 'ReCaptchaV3Enterprise' : 'ReCaptchaV3';
  return `${base}${suffix}` as Task;
}

export class KagedCapClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly apiKey: string,
    opts: ClientOptions = {},
  ) {
    if (!apiKey) throw new Error('KagedCapClient: apiKey is required');
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    if (!this.fetchImpl) throw new Error('KagedCapClient: no fetch available — pass one via options on older runtimes');
  }

  /** Solve a captcha and return the token. Throws KagedCapError on failure. */
  async solve(params: SolveParams): Promise<SolveResult> {
    const task = params.task ?? deriveTask(params.enterprise ?? false, Boolean(params.proxy), params.version ?? 'v3');
    return this.request<SolveResult>('POST', '/solve', {
      task,
      url: params.url,
      sitekey: params.sitekey,
      action: params.action,
      proxy: params.proxy,
      userAgent: params.userAgent,
      device: params.device,
      enhanced: params.enhanced,
      secretKey: params.secretKey,
    });
  }

  /** Current balance for the API key's account. */
  async checkBalance(): Promise<Balance> {
    return this.request<Balance>('GET', '/v1/balance');
  }

  private async request<T>(method: string, path: string, body?: Record<string, unknown>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers: { 'x-api-key': this.apiKey, 'content-type': 'application/json' },
        body: body ? JSON.stringify(stripUndefined(body)) : undefined,
        signal: controller.signal,
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        throw new KagedCapError(res.status, String(data.error ?? 'error'), String(data.message ?? `HTTP ${res.status}`));
      }
      return data as T;
    } catch (err) {
      if (err instanceof KagedCapError) throw err;
      if (err instanceof Error && err.name === 'AbortError') throw new KagedCapError(0, 'timeout', `request timed out after ${this.timeoutMs}ms`);
      throw new KagedCapError(0, 'network_error', err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timer);
    }
  }
}

function stripUndefined(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}
