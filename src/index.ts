/**
 * KagedCap TypeScript SDK — solve reCAPTCHA, Ticketmaster tmpt/evaluate, and Kasada with an API key.
 *
 *   const kc = new KagedCapClient(process.env.KAGEDCAP_API_KEY!);
 *   // solve() submits to /v2/solve and polls until it lands — `deadlineMs` caps the whole wait.
 *   const { token } = await kc.solve({ sitekey: '6Lc…', url: 'https://…', action: 'login', enterprise: true });
 *
 *   // Or hand the job off and let the gateway POST you the result — no polling at all.
 *   const { id } = await kc.submitSolve({ sitekey: '6Lc…', url: 'https://…', callbackUrl: 'https://you/hook' });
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
  /** reCAPTCHA action. Optional: omit it for a no-action solve. Ignored for v2. */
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
  /**
   * Total budget in ms for the whole solve — the submit and every poll after it. Defaults to
   * {@link DEFAULT_DEADLINE_MS}. Running out throws `KagedCapError` with code `'timeout'`.
   */
  deadlineMs?: number;
  /** Abort the solve early. Honoured by the submit and by every poll in between. */
  signal?: AbortSignal;
  /**
   * URL the gateway posts the finished solve to, sent as `callback_url`. Must be public https —
   * the gateway resolves it at submit and rejects anything private with `callback_url_invalid`.
   */
  callbackUrl?: string;
  /**
   * Opaque key that makes a retried submit return the FIRST job rather than starting a second
   * one. Durable and cross-shard, so unlike a client-side guard it survives the dropped response
   * that made you retry. Sent as the `Idempotency-Key` header.
   */
  idempotencyKey?: string;
}

/**
 * Params for the legacy synchronous path. The async-only options are removed rather than
 * ignored: `/solve` has nowhere to put a callback and no poll loop to bound, so passing one
 * should not typecheck.
 */
export type SolveDeprecatedParams = Omit<SolveParams, 'deadlineMs' | 'signal' | 'callbackUrl' | 'idempotencyKey'>;

export interface SolveResult {
  success: boolean;
  token: string;
  task: string;
  score: number | null;
  verification: unknown | null;
  /** EPSF verdict — set only for an evaluate solve, null for every other family. */
  decision?: 'allow' | 'challenge' | 'block' | null;
  /** Job id — v2 only, so absent from {@link KagedCapClient.solveDeprecated}. */
  id?: string;
  /** Solver time in ms. The gateway omits it when it has no timing; never depend on it. */
  solve_ms?: number | null;
  /** Submit-to-completion time in ms. Absent as often as `solve_ms`. */
  elapsed_ms?: number | null;
}

/** Where a job is: 'running' means keep polling, the other two are terminal. */
export type SolveStatus = 'running' | 'done' | 'failed';

/** 202 reply from `POST /v2/solve`. The id is the only thing you need to keep. */
export interface SolveSubmission {
  success: boolean;
  id: string;
  /**
   * Normally 'running'. An idempotent replay of an already-finished job answers with THAT job's
   * status, so this is not safe to assume — {@link KagedCapClient.solve} polls immediately when
   * it comes back terminal instead of sleeping first.
   */
  status: SolveStatus;
}

/**
 * `GET /v2/solve/{id}`. The gateway stores each fleet's full result, so a finished job carries
 * the solved fields for its family: `token` (+ `score`/`verification`) for reCAPTCHA/tmpt,
 * `decision` for evaluate. `status` is the completion test — not `success`.
 */
export interface SolveJob {
  /** True only when `status` is 'done'. Branch on `status`, not on this. */
  success: boolean;
  id: string;
  status: SolveStatus;
  /**
   * The solved token — null while running, and null again once the gateway clears it about five
   * minutes after completion (a reCAPTCHA token is dead in ~2 anyway). For reCAPTCHA/tmpt a
   * 'done' job with a null token is an expired result, not an empty one; evaluate instead signals
   * expiry through a missing `decision`, since a 'challenge'/'block' token is legitimately empty.
   */
  token: string | null;
  /** reCAPTCHA score, when the finished solve carried one. */
  score?: number | null;
  /** reCAPTCHA verification block, when the finished solve carried one. */
  verification?: unknown | null;
  /** EPSF verdict — present on a finished evaluate job. */
  decision?: 'allow' | 'challenge' | 'block' | null;
  /** Error code, present once `status` is 'failed'. */
  error?: string;
  /** Timings the gateway may not have. Both are optional and may be null. */
  solve_ms?: number | null;
  elapsed_ms?: number | null;
  created_at: string;
  completed_at?: string;
  /** Callback delivery state — only present when the submit set a `callbackUrl`. */
  callback?: { delivered: boolean; attempts: number };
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
  /** Total budget in ms for the submit and every poll. Defaults to {@link DEFAULT_DEADLINE_MS}. */
  deadlineMs?: number;
  /** Abort the evaluate early — honoured by the submit and by every poll in between. */
  signal?: AbortSignal;
}

/** EPSF evaluate result. Replay `token` on the next APS step. */
export interface EvaluateResult {
  success: boolean;
  task: string;
  /** EPSF allow token. */
  token: string;
  decision: 'allow' | 'challenge' | 'block';
}

/**
 * A solve package on the calling API key: a fixed number of solves of one type per period.
 * Solves of that type on this key draw from it instead of balance.
 */
export interface Subscription {
  id: string;
  /** Package name, e.g. "v3 Enterprise · 50k / week". */
  package: string;
  /** Billing SKU it covers, e.g. "v3_enterprise". */
  sku: string;
  period: 'week' | 'month';
  status: 'active' | 'canceling' | 'past_due';
  quota: number;
  used: number;
  remaining: number;
  period_start: string | null;
  period_end: string | null;
  /** When the next period starts and `used` resets. Null when canceling or past due. */
  renews_at: string | null;
  /** When the package ends after a cancel. Null otherwise. */
  expires_at: string | null;
}

export interface Balance {
  amount_micros: string;
  held_micros: string;
  available_micros: string;
  /** Human string, e.g. "$4.94". */
  display: string;
  /** Solve packages on the key that made the call; empty when it has none. */
  subscriptions?: Subscription[];
}

export class KagedCapError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    /**
     * `request_id` off the error envelope. Absent on errors raised client-side (timeout,
     * canceled, network_error) — quote it when reporting a gateway failure to support.
     */
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = 'KagedCapError';
  }
}

export interface ClientOptions {
  baseUrl?: string;
  /**
   * Per-request timeout in ms (default 120000). This now bounds ONE HTTP call — a submit or a
   * single poll — not the whole solve; `deadlineMs` does that.
   */
  timeoutMs?: number;
  /** Delay between solve polls in ms. Defaults to {@link DEFAULT_POLL_INTERVAL_MS}. */
  pollIntervalMs?: number;
  fetch?: typeof fetch;
}

const DEFAULT_BASE_URL = 'https://api.kagedcap.io';

/** Budget a solve gets — submit plus polling — when the caller sets no `deadlineMs`. */
export const DEFAULT_DEADLINE_MS = 120_000;

/**
 * Delay between `/v2/solve/{id}` polls. Kept coarse deliberately: a poll is a shared-Postgres
 * read on every shard, and the gateway queues rather than sheds now, so tightening this buys
 * latency on fast solves at the cost of load on exactly the queue that is already backed up.
 * Lower it per client via `pollIntervalMs` if you need the tail.
 */
export const DEFAULT_POLL_INTERVAL_MS = 5_000;

/** Cancellation and the caller's total budget, threaded through the submit and every poll. */
interface Budget {
  signal?: AbortSignal;
  /** Wall clock (`Date.now()` basis) the whole solve has to be finished by. */
  deadlineAt: number;
  /** The budget that deadline came from, for the timeout message. */
  deadlineMs: number;
}

interface RequestOpts {
  body?: Record<string, unknown>;
  /** A solve's whole budget. Omit it for one-shot calls, which `timeoutMs` bounds on its own. */
  budget?: Budget;
  /** Cancellation for a call that has no budget; a budget brings its own. */
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

function budgetFor(params: Pick<SolveParams, 'deadlineMs' | 'signal'>): Budget {
  const deadlineMs = params.deadlineMs ?? DEFAULT_DEADLINE_MS;
  return { signal: params.signal, deadlineMs, deadlineAt: Date.now() + deadlineMs };
}

/**
 * EvaluateTask is the one family whose finished result is read from `decision` rather than
 * `token`: a 'challenge'/'block' verdict legitimately carries an empty token, so the token's
 * absence cannot stand in for the result's. Every other family reports its result as a `token`.
 */
function isEvaluateTask(task: Task): boolean {
  return task === 'EvaluateTask';
}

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

/** The task a solve runs as: an explicit one wins, otherwise derive it. */
function resolveTask(params: SolveDeprecatedParams): Task {
  return params.task ?? deriveTask(params.enterprise ?? false, Boolean(params.proxy), params.version ?? 'v3');
}

/**
 * The solve body. v2 takes exactly the v1 JSON plus `callback_url`, so both paths build it
 * here — two copies would let the sync and async contracts drift without anything failing.
 */
function solveBody(task: Task, params: SolveDeprecatedParams): Record<string, unknown> {
  return {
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
  };
}

export class KagedCapClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly apiKey: string,
    opts: ClientOptions = {},
  ) {
    if (!apiKey) throw new Error('KagedCapClient: apiKey is required');
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    if (!this.fetchImpl) throw new Error('KagedCapClient: no fetch available — pass one via options on older runtimes');
  }

  /**
   * Solve a captcha and return the token. Throws KagedCapError on failure.
   *
   * Handles reCAPTCHA, Ticketmaster tmpt and evaluate — all over the async path below. For
   * Kasada use {@link KagedCapClient.kasadaLogin} / {@link KagedCapClient.kasadaReload}; a Kasada
   * task has no token to return here and is rejected with `validation_error`.
   *
   * Blocks until the solve lands, exactly as it always has — but underneath it now submits to
   * `/v2/solve` and polls `/v2/solve/{id}` every `pollIntervalMs` rather than holding one long
   * request open. That is the whole point of v2: waiting no longer costs a socket, so a busy
   * fleet queues the job instead of refusing it with `concurrency_limit_exceeded`.
   *
   * `deadlineMs` is the budget for all of it — submit plus every poll — and defaults to
   * {@link DEFAULT_DEADLINE_MS}. Overrunning throws code `'timeout'`; aborting `signal` throws
   * `'canceled'`.
   */
  async solve(params: SolveParams): Promise<SolveResult> {
    const task = resolveTask(params);
    // reCAPTCHA, tmpt and evaluate all submit-and-poll: the job row now carries each one's full
    // result. Kasada is the exception — it has no token to hand back here, so it is refused
    // rather than routed to the async endpoint.
    if (isKasadaTask(task)) {
      throw new KagedCapError(
        0,
        'validation_error',
        `solve: ${task} has no token to return — use kasadaLogin() or kasadaReload()`,
      );
    }
    const budget = budgetFor(params);
    const submission = await this.submitJob(params, task, budget);
    return this.pollSolve(submission, task, budget);
  }

  /**
   * Submit a solve and return as soon as the gateway has accepted it (HTTP 202), without
   * waiting for the token. Pair it with `callbackUrl` to never poll at all, or with
   * {@link KagedCapClient.getSolve} to run your own loop.
   */
  async submitSolve(params: SolveParams): Promise<SolveSubmission> {
    const task = resolveTask(params);
    // reCAPTCHA, tmpt and evaluate are all valid async jobs. Kasada takes a differently shaped
    // input and returns no token, so there is no honest job id to hand back for it.
    if (isKasadaTask(task)) {
      throw new KagedCapError(
        0,
        'validation_error',
        `submitSolve: ${task} takes Kasada-shaped inputs — use kasadaLogin() or kasadaReload()`,
      );
    }
    return this.submitJob(params, task, budgetFor(params));
  }

  /**
   * Read a job's current state. `status` is the completion test — `success` is merely true when
   * status is 'done'. An id that is unknown *or* belongs to another account answers 404
   * `not_found`, on purpose: a job id must never confirm someone else's activity.
   */
  async getSolve(id: string, opts: { signal?: AbortSignal } = {}): Promise<SolveJob> {
    return this.request<SolveJob>('GET', `/v2/solve/${encodeURIComponent(id)}`, { signal: opts.signal });
  }

  /**
   * Solve a captcha over the legacy synchronous `/solve` endpoint — a single POST that holds the
   * connection open for the whole solve. Behaviour is unchanged from the old `solve()`: only
   * `timeoutMs` bounds the wait, and it is still the one path that returns the `verification`
   * block and a `score`.
   *
   * @deprecated Use {@link KagedCapClient.solve}, which submits the job and polls for it.
   */
  async solveDeprecated(params: SolveDeprecatedParams): Promise<SolveResult> {
    const task = resolveTask(params);
    return this.request<SolveResult>('POST', '/solve', { body: solveBody(task, params) });
  }

  /** Shared by solve() and submitSolve() so the two cannot drift apart. */
  private async submitJob(params: SolveParams, task: Task, budget: Budget): Promise<SolveSubmission> {
    return this.submitBody(
      { ...solveBody(task, params), callback_url: params.callbackUrl },
      budget,
      params.idempotencyKey,
    );
  }

  /**
   * POST a prepared body to `/v2/solve` and return the acceptance — the job id to poll. The one
   * place the submit happens, so solve() and evaluate() queue jobs the exact same way.
   */
  private async submitBody(
    body: Record<string, unknown>,
    budget: Budget,
    idempotencyKey?: string,
  ): Promise<SolveSubmission> {
    const submission = await this.request<SolveSubmission>('POST', '/v2/solve', {
      body,
      budget,
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
    });
    // A 202 without an id would send the poll loop at /v2/solve/undefined and grind out the
    // whole deadline before saying anything useful. Fail on the spot instead.
    if (!submission?.id) {
      throw new KagedCapError(0, 'internal_error', 'submit accepted the solve but returned no job id');
    }
    return submission;
  }

  /**
   * Poll `/v2/solve/{id}` until the job leaves 'running'.
   *
   * `task` is threaded in from the submit rather than read off the reply: the status payload
   * describes the job, not the v1 solve envelope, so it carries no task string at all and the
   * one we sent is the only honest source.
   */
  private async pollSolve(submission: SolveSubmission, task: Task, budget: Budget): Promise<SolveResult> {
    // Sleep before the first poll — the job is microseconds old — unless the submit already came
    // back terminal, which an idempotent replay of a finished job does.
    let sleepFirst = submission.status === 'running';
    for (;;) {
      if (sleepFirst) {
        const remaining = budget.deadlineAt - Date.now();
        if (remaining <= 0) throw deadlineExceeded(budget);
        await delay(Math.min(this.pollIntervalMs, remaining), budget.signal);
      }
      sleepFirst = true;
      const job = await this.request<SolveJob>('GET', `/v2/solve/${encodeURIComponent(submission.id)}`, { budget });
      if (job.status === 'done') return doneResult(job, task);
      if (job.status === 'failed') {
        const code = job.error || 'solve_failed';
        throw new KagedCapError(0, code, `solve ${submission.id} failed: ${code}`);
      }
      // Anything else — 'running', or a status this SDK predates — means "not finished yet".
      // Keep polling and let the deadline be the thing that gives up.
    }
  }

  /**
   * Start a Kasada session. Returns the full header set — keep the result and pass it to
   * `kasadaReload()` to refresh the session later.
   */
  async kasadaLogin(params: KasadaLoginParams): Promise<KasadaResult> {
    return this.request<KasadaResult>('POST', '/solve', {
      body: {
        task: 'KasadaLogin',
        site: params.site,
        url: params.url,
        proxy: params.proxy,
      },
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
      body: {
        task: 'KasadaReload',
        site: p.site,
        kpsdk_st: p.kpsdk_st,
        hash: p.hash,
        x_kpsdk_ct: p.x_kpsdk_ct,
        x_kpsdk_v: p.x_kpsdk_v,
        x_kpsdk_h: p.x_kpsdk_h,
      },
    });
  }

  /**
   * Evaluate a Ticketmaster EPSF step and return the allow token to replay on the next APS
   * request. Check `decision` — only 'allow' is a clean pass.
   *
   * Submits to `/v2/solve` and polls `/v2/solve/{id}`, exactly like {@link KagedCapClient.solve}:
   * `deadlineMs` bounds the whole wait and `signal` cancels it. Completion is read from
   * `decision`, not the token — a 'challenge'/'block' verdict comes back with an empty token.
   */
  async evaluate(params: EvaluateParams): Promise<EvaluateResult> {
    const budget = budgetFor(params);
    const submission = await this.submitBody(
      {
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
      },
      budget,
    );
    const result = await this.pollSolve(submission, 'EvaluateTask', budget);
    return {
      success: result.success,
      task: result.task,
      token: result.token,
      // pollSolve already raised `result_expired` if the decision was absent, so it is set here.
      decision: result.decision as 'allow' | 'challenge' | 'block',
    };
  }

  /** Current balance for the API key's account. */
  async checkBalance(): Promise<Balance> {
    return this.request<Balance>('GET', '/v1/balance');
  }

  private async request<T>(method: string, path: string, opts: RequestOpts = {}): Promise<T> {
    const { body, budget, headers } = opts;
    const signal = opts.signal ?? budget?.signal;
    if (signal?.aborted) throw canceled();
    // A single request never outlives what is left of the solve's budget.
    const timeoutMs = budget ? Math.min(this.timeoutMs, budget.deadlineAt - Date.now()) : this.timeoutMs;
    if (budget && timeoutMs <= 0) throw deadlineExceeded(budget);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers: {
          'x-api-key': this.apiKey,
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(stripUndefined(body)) : undefined,
        signal: controller.signal,
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        // Standard error envelope: { success, error, message, request_id }.
        throw new KagedCapError(
          res.status,
          String(data.error ?? 'error'),
          String(data.message ?? `HTTP ${res.status}`),
          typeof data.request_id === 'string' ? data.request_id : undefined,
        );
      }
      return data as T;
    } catch (err) {
      if (err instanceof KagedCapError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        // Three things abort a request; the caller needs to tell them apart.
        if (signal?.aborted) throw canceled();
        if (budget && Date.now() >= budget.deadlineAt) throw deadlineExceeded(budget);
        throw new KagedCapError(0, 'timeout', `request timed out after ${timeoutMs}ms`);
      }
      throw new KagedCapError(0, 'network_error', err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

/** Wait between polls, cut short by the caller's signal. */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(canceled());
    const onAbort = () => {
      clearTimeout(timer);
      reject(canceled());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Map a finished job onto the v1-shaped result callers already destructure, so swapping the
 * transport under `solve()` does not change what comes back out of it. The job row now carries
 * each family's full result, so `score`/`verification`/`decision` are read off it rather than
 * nulled.
 */
function doneResult(job: SolveJob, task: Task): SolveResult {
  const isEvaluate = isEvaluateTask(task);
  // A 'done' job whose result field is empty is an EXPIRED result, not an empty one: the gateway
  // clears results about five minutes after completion. The test is per family — evaluate reads
  // `decision` (a 'challenge'/'block' verdict carries an empty token on purpose), everything else
  // reads `token`. Returning an empty value here would fail verification silently, the worse
  // failure by far.
  if (isEvaluate ? !job.decision : !job.token) throw resultExpired(job.id);
  return {
    success: true,
    token: job.token ?? '',
    task,
    score: job.score ?? null,
    verification: job.verification ?? null,
    decision: isEvaluate ? (job.decision ?? null) : null,
    id: job.id,
    solve_ms: job.solve_ms ?? null,
    elapsed_ms: job.elapsed_ms ?? null,
  };
}

function canceled(): KagedCapError {
  return new KagedCapError(0, 'canceled', 'solve canceled by the caller');
}

function deadlineExceeded(budget: Budget): KagedCapError {
  return new KagedCapError(0, 'timeout', `solve deadline exceeded after ${budget.deadlineMs}ms`);
}

function resultExpired(id: string): KagedCapError {
  return new KagedCapError(
    0,
    'result_expired',
    `solve ${id} completed, but its token was cleared — the gateway drops tokens ~5 minutes after ` +
      'completion. Poll sooner, or use callbackUrl.',
  );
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
