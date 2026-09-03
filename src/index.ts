/**
 * KagedCap TypeScript SDK — solve reCAPTCHA, Ticketmaster tmpt/evaluate, and Kasada with an API key.
 *
 *   const kc = new KagedCapClient(process.env.KAGEDCAP_API_KEY!);
 *   const { token } = await kc.solve({ sitekey: '6Lc…', url: 'https://…', action: 'login', enterprise: true });
 *
 *   // Kasada — the login session keeps its headers and resends them on reload.
 *   const login = await kc.kasadaLogin({ site: 'ticketmaster', proxy });
 *   const fresh = await kc.kasadaReload(login);
 *
 *   // Ticketmaster EPSF — the URL host decides whether it's a phone verify or a queue join.
 *   const { token, decision } = await kc.evaluate({ url: 'https://auth.ticketmaster.com/…', proxy });
 */

/**
 * User agent sent when a solve omits one. The gateway never fills a UA in, but the solver
 * fleets run this exact Chrome desktop profile — defaulting to it here means the token embeds
 * the identity the solver actually presents instead of contradicting it. Bump the Chrome
 * version on this line when the fleets move.
 */
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';

export const TASKS = [
  'ReCaptchaV3Task',
  'ReCaptchaV3TaskProxyLess',
  'ReCaptchaV3EnterpriseTask',
  'ReCaptchaV3EnterpriseTaskProxyLess',
  'ReCaptchaV2Task',
  'ReCaptchaV2TaskProxyLess',
  'TicketmasterTmptTask',
  'EvaluateTask',
  'KasadaLogin',
  'KasadaReload',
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
  /** User agent the token is minted under. Defaults to {@link DEFAULT_USER_AGENT}. */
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

/** Inputs to start a Kasada session (KasadaLogin). */
export interface KasadaLoginParams {
  /** Proxy — required; the Kasada token is IP-bound, so reuse it on the target request. */
  proxy: string;
  /** Kasada site flow, e.g. 'ticketmaster'. Defaults server-side when omitted. */
  site?: string;
  /** Optional informational page URL. */
  url?: string;
}

/** Inputs to refresh a Kasada session (KasadaReload). */
export interface KasadaReloadParams {
  /** Server timestamp from a prior KasadaLogin — the base for the refreshed x-kpsdk-cd. */
  kpsdk_st: number;
  /** Session PoW hash (sessionHash) from the prior KasadaLogin — required; the cd seed embeds it. */
  hash?: string;
  /** Session token from the prior KasadaLogin — required; its leading chars seed the cd. */
  x_kpsdk_ct?: string;
  x_kpsdk_v?: string;
  x_kpsdk_h?: string;
  site?: string;
}

/**
 * Kasada solve result. Unlike reCAPTCHA/tmpt there is no `token` — replay `headers`
 * (user-agent + client hints) with your request and send the `x_kpsdk_*` values. Pass
 * this whole object back to `kasadaReload()` to keep a session fresh.
 */
export interface KasadaResult {
  success: boolean;
  task: string;
  site: string;
  /** Identity headers to send with the request (user-agent + sec-ch-ua*). */
  headers: Record<string, string>;
  x_kpsdk_ct: string;
  x_kpsdk_cd: string;
  x_kpsdk_v: string;
  x_kpsdk_h: string;
  kpsdk_st: number | null;
  /** Session PoW hash (sessionHash) — pass back to kasadaReload() to refresh the cd. */
  hash: string;
  /** Kasada's trust verdict: true = high-trust token. */
  reload: boolean;
  user_agent: string;
}

/** Inputs for a Ticketmaster EPSF evaluate (EvaluateTask). */
export interface EvaluateParams {
  /** Ticketmaster page URL — required; its host is what picks the default action. */
  url: string;
  /** Proxy — required; the EPSF token is scored against the IP that requested it. */
  proxy: string;
  /**
   * Which step to evaluate. Deliberately not defaulted: leave it unset and the host decides —
   * `auth.*` verifies a phone, every other Ticketmaster host joins a queue — and sending a
   * value here would override that.
   */
  action?: 'verify_phone' | 'join_queue';
  /** Phone with country prefix, e.g. '+12025550123' — verify_phone only. */
  phone_number?: string;
  /** Queue id — join_queue only. */
  queueId?: string;
  /** Event id — join_queue only. */
  eventId?: string;
  /** User agent — selects the whole device profile, not just the header. Defaults to {@link DEFAULT_USER_AGENT}. */
  userAgent?: string;
}

/** EPSF evaluate result. Replay `token` on the next APS step. */
export interface EvaluateResult {
  success: boolean;
  task: string;
  /** EPSF allow token. */
  token: string;
  decision: 'allow' | 'challenge' | 'block';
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

/**
 * Kasada is identity-bound: the gateway strips `userAgent` for that fleet and the harvester
 * reports the identity it actually used, so we must never invent one for these tasks.
 */
function isKasadaTask(task: Task): boolean {
  return task === 'KasadaLogin' || task === 'KasadaReload';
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
      // An explicit userAgent always wins; an empty one counts as absent.
      userAgent: isKasadaTask(task) ? params.userAgent : params.userAgent || DEFAULT_USER_AGENT,
      device: params.device,
      enhanced: params.enhanced,
      secretKey: params.secretKey,
    });
  }

  /**
   * Start a Kasada session. Returns the full header set — keep the result and pass it to
   * `kasadaReload()` to refresh the session later.
   */
  async kasadaLogin(params: KasadaLoginParams): Promise<KasadaResult> {
    return this.request<KasadaResult>('POST', '/solve', {
      task: 'KasadaLogin',
      site: params.site,
      url: params.url,
      proxy: params.proxy,
    });
  }

  /**
   * Refresh a Kasada session (no proxy needed). Pass the `KasadaLogin` result directly — its
   * `kpsdk_st` and `x_kpsdk_*` values are resent for you — or supply explicit
   * `KasadaReloadParams`.
   */
  async kasadaReload(session: KasadaResult | KasadaReloadParams): Promise<KasadaResult> {
    const p = toKasadaReloadParams(session);
    if (p.kpsdk_st == null) {
      throw new KagedCapError(0, 'validation_error', 'kasadaReload: kpsdk_st is required — pass the KasadaLogin result or an explicit kpsdk_st');
    }
    return this.request<KasadaResult>('POST', '/solve', {
      task: 'KasadaReload',
      site: p.site,
      kpsdk_st: p.kpsdk_st,
      hash: p.hash,
      x_kpsdk_ct: p.x_kpsdk_ct,
      x_kpsdk_v: p.x_kpsdk_v,
      x_kpsdk_h: p.x_kpsdk_h,
    });
  }

  /**
   * Evaluate a Ticketmaster EPSF step and return the allow token to replay on the next APS
   * request. Check `decision` — only 'allow' is a clean pass.
   */
  async evaluate(params: EvaluateParams): Promise<EvaluateResult> {
    return this.request<EvaluateResult>('POST', '/solve', {
      task: 'EvaluateTask',
      url: params.url,
      proxy: params.proxy,
      // Omitted unless the caller asked for one — that's what lets the host-based default apply.
      action: params.action,
      phone_number: params.phone_number,
      queueId: params.queueId,
      eventId: params.eventId,
      // Same default as solve(): the UA the solver fleets actually run.
      userAgent: params.userAgent || DEFAULT_USER_AGENT,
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

/**
 * Normalize either a KasadaLogin result or explicit reload params into reload inputs,
 * carrying the session's kpsdk_st + x_kpsdk_* forward. This is what lets a login's headers
 * flow straight into the reload request.
 */
export function toKasadaReloadParams(session: KasadaResult | KasadaReloadParams): KasadaReloadParams {
  if ('x_kpsdk_cd' in session) {
    return {
      kpsdk_st: session.kpsdk_st ?? (undefined as unknown as number),
      hash: session.hash,
      x_kpsdk_ct: session.x_kpsdk_ct,
      x_kpsdk_v: session.x_kpsdk_v,
      x_kpsdk_h: session.x_kpsdk_h,
      site: session.site,
    };
  }
  return session;
}
