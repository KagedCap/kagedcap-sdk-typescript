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
  // Copied from the API's RECAPTCHA_V2_TASKS / TMPT_TASKS 2026-12-10. `Task` is a closed union
  // over this array, so a task missing here is one a TypeScript caller cannot name at all —
  // these three had shipped server-side without ever reaching this list.
  'ReCaptchaV2EnterpriseTask',
  'ReCaptchaV2EnterpriseTaskProxyLess',
  'TicketmasterTmptTask',
  'TicketmasterTmptTaskEnterprise',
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
   * that made you retry. Sent as the `Idempotency-Key` header; the SDK mints a UUIDv4 per call
   * when you pass none, so every request carries one.
   */
  idempotencyKey?: string;
}

/**
 * Params for the legacy synchronous path. The async-only options are removed rather than
 * ignored: `/solve` has nowhere to put a callback and no poll loop to bound, so passing one
 * should not typecheck.
 *
 * `idempotencyKey` stays (2026-10-20): it is what makes a `/solve` retry safe. The SDK mints one
 * when you pass none, so every call retries the failures the API never saw — pass your own to
 * pick the key you will search for; see {@link KagedCapClient.solveDeprecated}.
 */
export type SolveDeprecatedParams = Omit<SolveParams, 'deadlineMs' | 'signal' | 'callbackUrl'>;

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
  /**
   * The `Idempotency-Key` the request went out with — yours, or the one the SDK generated. Set
   * on both paths; filled in client-side, the gateway does not echo it. Quote it to find a
   * suspect job.
   */
  idempotencyKey?: string;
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
  /**
   * The `Idempotency-Key` the submit went out with — yours, or the one the SDK generated for the
   * call. Filled in client-side; the gateway does not echo it. Resubmitting with it returns this
   * same job.
   */
  idempotencyKey?: string;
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
  /**
   * User agent — selects the whole device profile, not just the header. Sent as
   * {@link DEFAULT_USER_AGENT} only on the `kasada: false` path; whenever Kasada is on,
   * leaving it unset is what lets the harvester's own identity through. See
   * {@link EvaluateParams.kasada}.
   */
  userAgent?: string;
  /**
   * Whether to present a Kasada token on the EPSF post. **On when omitted** — the endpoint
   * sits behind Kasada, so a token is the normal path. The harvest is run for you and billed
   * to us, not to your account: you pay for the evaluate alone.
   *
   * Omitted and `true` are not the same, and the difference is what happens when the harvest
   * fails:
   * - omitted — on, and a failed harvest falls back to a tokenless solve with a note, so
   *   turning it on cannot make a solve that would have worked fail.
   * - `true` — on, and a failed harvest fails the solve. Use it when a tokenless result is
   *   worthless to you: a solve that quietly omitted the token bills as a pass and is then
   *   refused by APS, where the cause is invisible.
   * - `false` — off, for a ~3s evaluate instead of a token.
   *
   * Whenever it is on it TAKES OVER the browser identity unless you pin `userAgent`: the
   * harvester picks its own browser and the solver builds the reCAPTCHA to match, so the token
   * and the fingerprint presenting it are earned by the same machine. A Kasada token replayed
   * under a different UA than harvested it is the self-contradiction the check looks for.
   *
   * Much slower. Measured over 48h to 2026-12-03: a harvest is p50 ~16s and p95 ~55s against a
   * ~3s evaluate, and 62.8% succeeded. The gateway's own 55s dispatch budget is the ceiling,
   * so a larger `deadlineMs` does not rescue a slow harvest.
   */
  kasada?: boolean;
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

/** What the retry loop knew when it gave up, attached to the error for debugging. */
export interface KagedCapErrorDetails {
  /** `Retry-After` off the response, in ms, when the gateway or its edge sent one. */
  retryAfterMs?: number;
  /** HTTP attempts made for this call, including the one that produced the error. */
  attempts?: number;
  /** Wall-clock ms spent across every attempt and the backoff between them. */
  waitedMs?: number;
  /** The `Idempotency-Key` the request carried, so a suspect job can be found gateway-side. */
  idempotencyKey?: string;
}

export class KagedCapError extends Error {
  readonly retryAfterMs?: number;
  readonly attempts?: number;
  readonly waitedMs?: number;
  readonly idempotencyKey?: string;

  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    /**
     * `request_id` off the error envelope. Absent on errors raised client-side (timeout,
     * canceled, network_error) — quote it when reporting a gateway failure to support.
     */
    public readonly requestId?: string,
    details: KagedCapErrorDetails = {},
  ) {
    super(message);
    this.name = 'KagedCapError';
    this.retryAfterMs = details.retryAfterMs;
    this.attempts = details.attempts;
    this.waitedMs = details.waitedMs;
    this.idempotencyKey = details.idempotencyKey;
  }
}

/**
 * How transient failures are retried. Every field is optional; the defaults are
 * {@link DEFAULT_RETRY}. Pass `retry: false` on the client to switch retries off entirely.
 *
 * A value that would break the arithmetic is replaced, not refused: a zero, negative or NaN
 * backoff means the default (a 0 would otherwise spin), a cap below the initial backoff is
 * raised to it, and a `maxAttempts` below 1 means one attempt.
 */
export interface RetryOptions {
  /**
   * Total HTTP attempts a call may make, the first one included. Defaults to `Infinity` — the
   * caller's `deadlineMs` (or `timeoutMs` for single-request calls) is the real bound. `1` means
   * never retry.
   */
  maxAttempts?: number;
  /** First backoff in ms; doubles on every retry. Default 250. */
  initialBackoffMs?: number;
  /** Ceiling for the doubled backoff in ms. Default 5000. */
  maxBackoffMs?: number;
  /** Ceiling for an honoured `Retry-After` in ms. Default 10000. */
  maxRetryAfterMs?: number;
}

/**
 * Retry defaults (2026-10-20). Exponential backoff with full jitter: the wait before retry n is
 * uniform in [{@link MIN_BACKOFF_MS}, min(250ms · 2^n, 5s)]; a `Retry-After` header replaces
 * that, capped at 10s. No attempt cap — the deadline is the bound.
 */
export const DEFAULT_RETRY: Readonly<Required<RetryOptions>> = Object.freeze({
  maxAttempts: Infinity,
  initialBackoffMs: 250,
  maxBackoffMs: 5_000,
  maxRetryAfterMs: 10_000,
});

/**
 * The shortest wait the loop ever takes before a retry (2026-10-20): the floor of the jitter
 * range, and what a `Retry-After` of 0 or garbage falls back to. Nothing — not the header, not
 * the configured policy — can make a retry fire sooner than this.
 */
export const MIN_BACKOFF_MS = 50;

/**
 * A retry is not started with less than this much budget left. An attempt the deadline is about
 * to cut off cannot succeed, and reporting it would hide the last real response from the caller.
 * The FIRST attempt of a call is exempt: it runs with whatever budget the caller gave it.
 */
export const MIN_ATTEMPT_BUDGET_MS = 500;

/**
 * Longest `Retry-After` the SDK exposes on an error, in ms (24h). The wait it actually takes is
 * capped separately by `maxRetryAfterMs`.
 */
export const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * How long after a v1 `/solve` call's FIRST attempt was sent a retry may still go out
 * (2026-10-20). The gateway claims the `Idempotency-Key` with `SET NX EX 120` and never renews
 * it, so 120s after the first attempt reached it the claim is gone — and a retry sent after that
 * is not deduplicated but run, and billed, as a fresh solve. 100s leaves 20s for the first
 * attempt's own travel time and clock drift. v1 only: a v2 retry replays a queued job and the
 * submit never holds a connection open for the solve's duration.
 */
export const V1_RETRY_WINDOW_MS = 100_000;

export interface ClientOptions {
  baseUrl?: string;
  /**
   * Per-request timeout in ms (default 120000). This now bounds ONE HTTP call — a submit or a
   * single poll — not the whole solve; `deadlineMs` does that. For the single-request calls
   * that retry ({@link KagedCapClient.getSolve} and {@link KagedCapClient.solveDeprecated}) it
   * is also the budget the retries must fit in.
   */
  timeoutMs?: number;
  /** Delay between solve polls in ms. Defaults to {@link DEFAULT_POLL_INTERVAL_MS}. */
  pollIntervalMs?: number;
  fetch?: typeof fetch;
  /**
   * Retry policy for transient failures — on by default with {@link DEFAULT_RETRY}. `false`
   * disables retries; an object overrides individual fields.
   */
  retry?: RetryOptions | false;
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
  // A zero/negative/NaN deadline would make every budget check pass vacuously and the poll loop
  // spin, so it means the default. Infinity is allowed: it is an explicit "no deadline".
  const given = params.deadlineMs;
  const deadlineMs = typeof given === 'number' && given > 0 ? given : DEFAULT_DEADLINE_MS;
  return { signal: params.signal, deadlineMs, deadlineAt: Date.now() + deadlineMs };
}

/*
 * Retries (2026-10-20).
 *
 * Why: Railway's edge in front of the dedicated gateway and the poll service sheds load with a
 * bare HTTP 429 — not our JSON envelope — before the request reaches the API at all, at the
 * rate of several hundred thousand submits an hour under peak. The API itself also answers
 * 429 (`concurrency_limit_exceeded` / `overloaded` / `rate_limited`) and 5xx when a fleet is
 * saturated. Every one of those would have succeeded a second later; failing the solve on the
 * first one threw customers' solves away for nothing.
 */

/** Which contract the retried call is under — it changes what a 5xx means (see isTransient). */
type RetryKind = 'submit' | 'poll' | 'sync';

/**
 * What the loop needs to know about a failed attempt that the public error does not carry:
 * whether a response came wrapped in our JSON envelope (so it came from the API, not the edge),
 * and whether it was the deadline — not the per-request timeout — that cut a request short.
 */
interface AttemptFacts {
  envelope?: boolean;
  deadline?: boolean;
}
const attemptFacts = new WeakMap<KagedCapError, AttemptFacts>();

/** Statuses that say "not now" rather than "no": the edge shed, overload, a dead hop. */
const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);

/** The subset the edge in front of the gateway produces on its own — Railway/Cloudflare pages. */
const EDGE_TRANSIENT_STATUSES = new Set([429, 502, 503, 504]);

/** Why a v1 retry loop stopped early: appended to the error when {@link V1_RETRY_WINDOW_MS} closes it. */
const V1_WINDOW_CLOSED =
  `retry refused: over ${V1_RETRY_WINDOW_MS}ms since the first attempt — the gateway's 120s ` +
  'Idempotency-Key claim is about to lapse, so a retry would run a second solve';

/**
 * Error codes that mean the request itself is wrong, or a decision the gateway has already
 * made about it. Retrying one of these can only produce the same answer, whatever the status
 * it arrived with. Shared with every other KagedCap SDK (2026-10-20).
 */
const NEVER_RETRY_CODES = new Set([
  'validation_error',
  'unauthorized',
  'key_revoked',
  'account_suspended',
  'insufficient_funds',
  'key_spend_cap_reached',
  'proxy_invalid',
  'proxy_required',
  'proxy_not_allowed',
  'unsupported_task',
  'action_required',
  'callback_url_invalid',
  'not_found',
  'idempotency_conflict',
  'key_frozen',
  'subscription_quota_exhausted',
  'subscription_past_due',
  'host_not_allowed',
]);

/**
 * Whether a failed attempt is worth repeating.
 *
 * Transient: HTTP 429/500/502/503/504 and transport faults — connection refused/reset, EOF,
 * DNS, a per-request timeout (code `network_error` or `timeout`; the deadline running out
 * mid-request also carries `timeout`, and the loop separates that out before asking here).
 *
 * The v1 sync `/solve` is the exception (2026-10-20). The gateway claims the Idempotency-Key as
 * its FIRST step (`SET NX EX 120`) and never releases it early, so once a request has reached
 * the API a same-key retry can only answer 409 `idempotency_conflict` — pointless, and it would
 * bury the real error. A response that carries our JSON envelope (an `error` field) came from
 * the API, so for 'sync' only transport faults and envelope-less 429/502/503/504 — pages the
 * edge made itself, for a request the gateway never saw — are retried. On v2 the submit only
 * queues the job and an idempotent replay returns the first one, so every transient status is
 * retried there; the solve's own verdict arrives through the poll body (`status: 'failed'`),
 * which never reaches this function.
 */
function isTransient(err: KagedCapError, kind: RetryKind): boolean {
  if (NEVER_RETRY_CODES.has(err.code)) return false;
  if (err.status === 0) return err.code === 'network_error' || err.code === 'timeout';
  if (kind === 'sync') return !attemptFacts.get(err)?.envelope && EDGE_TRANSIENT_STATUSES.has(err.status);
  return TRANSIENT_STATUSES.has(err.status);
}

/** A positive finite number, or the fallback — what every retry field must be to be usable. */
function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** The policy the loop runs: the caller's fields over {@link DEFAULT_RETRY}, made safe. */
function resolveRetry(opts: RetryOptions | undefined): Readonly<Required<RetryOptions>> {
  const initialBackoffMs = positiveOr(opts?.initialBackoffMs, DEFAULT_RETRY.initialBackoffMs);
  const maxBackoffMs = Math.max(initialBackoffMs, positiveOr(opts?.maxBackoffMs, DEFAULT_RETRY.maxBackoffMs));
  const given = opts?.maxRetryAfterMs;
  const maxRetryAfterMs = typeof given === 'number' && Number.isFinite(given) && given >= 0 ? given : DEFAULT_RETRY.maxRetryAfterMs;
  const attempts = opts?.maxAttempts;
  // NaN means the default; anything below one attempt means one attempt (`Infinity` is fine).
  const maxAttempts = typeof attempts === 'number' && !Number.isNaN(attempts) ? Math.max(1, attempts) : DEFAULT_RETRY.maxAttempts;
  return Object.freeze({ maxAttempts, initialBackoffMs, maxBackoffMs, maxRetryAfterMs });
}

/**
 * How long to wait before retry number `retryIndex` (0 for the first retry). A `Retry-After`
 * from the server is honoured instead of the backoff, capped at `maxRetryAfterMs`; otherwise
 * exponential backoff with full jitter — uniform in [{@link MIN_BACKOFF_MS},
 * min(initial · 2^retryIndex, max)] — so a herd of clients shed at the same instant does not
 * come back in lockstep. The result is never below {@link MIN_BACKOFF_MS}, whatever the inputs:
 * a `Retry-After` of 0 or garbage falls back to the backoff, and a non-finite or non-positive
 * policy field falls back to its default.
 */
export function retryDelayMs(
  retryIndex: number,
  policy: Readonly<Required<RetryOptions>> = DEFAULT_RETRY,
  retryAfterMs?: number,
): number {
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    const honoured = Math.min(retryAfterMs, positiveOr(policy.maxRetryAfterMs, 0));
    if (honoured > 0) return Math.max(MIN_BACKOFF_MS, honoured);
  }
  const initial = positiveOr(policy.initialBackoffMs, DEFAULT_RETRY.initialBackoffMs);
  const max = positiveOr(policy.maxBackoffMs, DEFAULT_RETRY.maxBackoffMs);
  // 2 ** retryIndex overflows to Infinity past 1023; min() keeps that at the cap, NaN is guarded.
  const doubled = initial * 2 ** Math.max(0, retryIndex);
  const backoff = Number.isFinite(doubled) ? Math.min(doubled, max) : max;
  const ceiling = Math.max(MIN_BACKOFF_MS, backoff);
  return MIN_BACKOFF_MS + Math.random() * (ceiling - MIN_BACKOFF_MS);
}

/**
 * `Retry-After` is either delay-seconds or an HTTP-date; both become ms from now. Everything is
 * clamped BEFORE any arithmetic (2026-10-20): seconds to [0, 24h], dates to the years 1970–9999,
 * and the result to [0, {@link MAX_RETRY_AFTER_MS}] — so the value on the error is never
 * negative, NaN or astronomically large. Garbage is `undefined`, which means "no header".
 */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const text = value.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.min(Number(text), MAX_RETRY_AFTER_MS / 1000) * 1000;
  // An HTTP-date always spells a day and a month; without this gate V8 reads "-5" as a date in 2001.
  if (!/[A-Za-z]{3}/.test(text)) return undefined;
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return undefined;
  const year = new Date(at).getUTCFullYear();
  if (year < 1970 || year > 9999) return undefined;
  return Math.min(Math.max(0, at - Date.now()), MAX_RETRY_AFTER_MS);
}

/**
 * A fresh UUIDv4 for the `Idempotency-Key` the SDK sends when the caller supplied none. It only
 * needs to be unique per call, so the `Math.random` fallback for runtimes without WebCrypto on
 * the global (Node 18 unflagged) is acceptable.
 */
function newIdempotencyKey(): string {
  const webCrypto = globalThis.crypto;
  if (typeof webCrypto?.randomUUID === 'function') return webCrypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof webCrypto?.getRandomValues === 'function') webCrypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Same error, with what the retry loop learned attached. Keeps status/code/requestId intact. */
function withDetails(err: KagedCapError, details: KagedCapErrorDetails): KagedCapError {
  return new KagedCapError(err.status, err.code, err.message, err.requestId, { retryAfterMs: err.retryAfterMs, ...details });
}

/**
 * The error a caller gets once retrying is over. It keeps the reported failure's status, code
 * and request id — so `e.code === 'rate_limited'` keeps working — and says in the message what
 * was tried: attempts, total wait, and that last response. `note` is appended when the loop
 * stopped for a reason the last response alone does not explain.
 */
function retriesExhausted(
  what: string,
  last: KagedCapError,
  details: KagedCapErrorDetails,
  note?: string,
): KagedCapError {
  const lastResponse = last.status > 0 ? `HTTP ${last.status} ${last.code}` : last.code;
  const suffix = note ? ` (${note})` : '';
  return new KagedCapError(
    last.status,
    last.code,
    `${what}: gave up after ${details.attempts} attempts over ${details.waitedMs}ms — last response ${lastResponse}: ${last.message}${suffix}`,
    last.requestId,
    { retryAfterMs: last.retryAfterMs, ...details },
  );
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
  /** Resolved retry policy; undefined when the caller switched retries off. */
  private readonly retry?: Readonly<Required<RetryOptions>>;

  constructor(
    private readonly apiKey: string,
    opts: ClientOptions = {},
  ) {
    if (!apiKey) throw new Error('KagedCapClient: apiKey is required');
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    // A zero/NaN/Infinite timeout would arm setTimeout with nonsense and either abort every
    // request at once or never; it means the default, like a bad retry field does.
    this.timeoutMs = positiveOr(opts.timeoutMs, 120_000);
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    if (!this.fetchImpl) throw new Error('KagedCapClient: no fetch available — pass one via options on older runtimes');
    this.retry = opts.retry === false ? undefined : resolveRetry(opts.retry);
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
   *
   * A 429 or 5xx on the submit or on a poll, or a dropped connection, is retried with backoff
   * inside that budget (see {@link RetryOptions}); the submit carries an `Idempotency-Key` so a
   * retry can never queue the solve twice. When the budget runs out on retries, the error keeps
   * the last response's status and code and reports the attempt count.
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
    // A read is idempotent, so a 429/5xx on it is retried within `timeoutMs` — the only bound a
    // single-request call has. A 404 is a verdict and comes straight back.
    const budget = this.singleCallBudget(opts.signal);
    return this.retrying('getSolve', 'poll', budget, undefined, () =>
      this.request<SolveJob>('GET', `/v2/solve/${encodeURIComponent(id)}`, { budget }),
    );
  }

  /**
   * Solve a captcha over the legacy synchronous `/solve` endpoint — a single POST that holds the
   * connection open for the whole solve. Behaviour is unchanged from the old `solve()`: only
   * `timeoutMs` bounds the wait, and it is still the one path that returns the `verification`
   * block and a `score`.
   *
   * Retries (2026-10-20): every call carries an `Idempotency-Key` — yours, or a UUIDv4 minted
   * once per call and resent unchanged on every retry, exactly as the v2 submit does — so a
   * retry after a dropped response can never run the solve twice. Within `timeoutMs` as the
   * total budget, ONLY failures the API never saw are retried: a dropped connection, or an
   * envelope-less 429/502/503/504 page made by the edge in front of the gateway. A 429/5xx that
   * carries our JSON envelope is not retried: the gateway claims the key as its very first step
   * and holds it for 120s, so a retry could only answer 409 `idempotency_conflict` and hide the
   * real error — you get that first error straight away. Should a retry meet that 409 anyway,
   * the error is the last transient failure, with the attempt count, not the 409. And because
   * that claim lapses, no retry is sent more than {@link V1_RETRY_WINDOW_MS} after the first
   * attempt — past it the gateway would run a second solve instead of deduplicating. The key the
   * call used comes back on `result.idempotencyKey` (or `error.idempotencyKey`).
   *
   * @deprecated Use {@link KagedCapClient.solve}, which submits the job and polls for it.
   */
  async solveDeprecated(params: SolveDeprecatedParams): Promise<SolveResult> {
    const task = resolveTask(params);
    const body = solveBody(task, params);
    const key = params.idempotencyKey ?? newIdempotencyKey();
    const budget = this.singleCallBudget();
    const result = await this.retrying('solveDeprecated', 'sync', budget, key, () =>
      this.request<SolveResult>('POST', '/solve', { body, budget, headers: { 'Idempotency-Key': key } }),
    );
    return { ...result, idempotencyKey: key };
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
    // One key per call, reused on every retry of the submit (2026-10-20). A 5xx or a dropped
    // connection may come back from a submit that DID land, and without the key the retry
    // would queue — and bill — a second solve. With it the gateway hands back the first job.
    const key = idempotencyKey ?? newIdempotencyKey();
    const submission = await this.retrying('submit', 'submit', budget, key, () =>
      this.request<SolveSubmission>('POST', '/v2/solve', { body, budget, headers: { 'Idempotency-Key': key } }),
    );
    // A 202 without an id would send the poll loop at /v2/solve/undefined and grind out the
    // whole deadline before saying anything useful. Fail on the spot instead.
    if (!submission?.id) {
      throw new KagedCapError(0, 'internal_error', 'submit accepted the solve but returned no job id', undefined, {
        idempotencyKey: key,
      });
    }
    return { ...submission, idempotencyKey: key };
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
    const what = `poll ${submission.id}`;
    for (;;) {
      if (sleepFirst) {
        const remaining = budget.deadlineAt - Date.now();
        if (remaining <= 0) throw deadlineExceeded(budget, what);
        await delay(Math.min(this.pollIntervalMs, remaining), budget.signal);
      }
      sleepFirst = true;
      // A shed or failed poll is retried with backoff inside `retrying`; the poll interval above
      // only separates polls that got an answer.
      const job = await this.retrying(what, 'poll', budget, submission.idempotencyKey, () =>
        this.request<SolveJob>('GET', `/v2/solve/${encodeURIComponent(submission.id)}`, { budget }),
      );
      if (job.status === 'done') return doneResult(job, task, submission.idempotencyKey);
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
        // WITHHELD whenever Kasada is on, which is now the `undefined` case too since the
        // server defaults it on: the harvester picks the identity and the solver builds the
        // reCAPTCHA to match it, and that only happens while this field is absent. Sending the
        // default would pin an identity the harvester never used. An explicit userAgent still
        // wins, and the opt-out path keeps solve()'s default exactly.
        userAgent: params.userAgent || (params.kasada === false ? DEFAULT_USER_AGENT : undefined),
        // Passed through as-is, `false` included: the server owns the default, so an opt-out
        // that arrived as an absent field would read as the default and silently get a harvest.
        kasada: params.kasada,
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

  /**
   * The budget a single-request call retries within: `timeoutMs` in total. The first attempt
   * gets exactly the timeout it always had; retries fit in whatever that attempt left.
   */
  private singleCallBudget(signal?: AbortSignal): Budget {
    return { signal, deadlineMs: this.timeoutMs, deadlineAt: Date.now() + this.timeoutMs };
  }

  /**
   * Run `attempt` until it succeeds, fails for a reason retrying cannot fix, or the budget is
   * spent. The remaining budget is checked BEFORE an attempt is counted, and a retry is not
   * started with less than {@link MIN_ATTEMPT_BUDGET_MS} left — the first attempt runs with
   * whatever the caller gave it. A v1 retry is also not started once {@link V1_RETRY_WINDOW_MS}
   * has passed since the first attempt was sent. Each retry waits {@link retryDelayMs} first.
   * `what` names the call in the final error, which reports the last real HTTP response (else
   * the last transport fault, else the deadline itself) — never an attempt the deadline cut short.
   */
  private async retrying<T>(
    what: string,
    kind: RetryKind,
    budget: Budget,
    idempotencyKey: string | undefined,
    attempt: () => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    let attempts = 0;
    /** The last transient failure of any kind, and the last one that was an actual response. */
    let last: KagedCapError | undefined;
    let lastResponse: KagedCapError | undefined;
    const details = (): KagedCapErrorDetails => ({ attempts, waitedMs: Date.now() - startedAt, idempotencyKey });
    const giveUp = (note?: string): KagedCapError => {
      const reported = lastResponse ?? last;
      return reported ? retriesExhausted(what, reported, details(), note) : deadlineExceeded(budget, what, details());
    };
    /** v1 only: a retry sent `afterMs` from now would leave the window the gateway deduplicates in. */
    const pastWindow = (afterMs: number): boolean =>
      kind === 'sync' && Date.now() - startedAt + afterMs > V1_RETRY_WINDOW_MS;
    for (;;) {
      const remaining = budget.deadlineAt - Date.now();
      if (remaining <= 0 || (attempts > 0 && remaining < MIN_ATTEMPT_BUDGET_MS)) throw giveUp();
      if (attempts > 0 && pastWindow(0)) throw giveUp(V1_WINDOW_CLOSED);
      attempts++;
      try {
        return await attempt();
      } catch (err) {
        if (!(err instanceof KagedCapError)) throw err;
        // The deadline cutting a request short is not a transient fault, it is the end — and the
        // attempt it cut is not a response, so it never replaces the last real one.
        if (attemptFacts.get(err)?.deadline) throw giveUp();
        // A v1 retry answered 409: an earlier attempt did reach the gateway, which still holds
        // the key. The honest outcome is that earlier failure, not a complaint about the key.
        if (kind === 'sync' && err.code === 'idempotency_conflict' && attempts > 1) {
          throw giveUp('retry refused: the gateway still holds this Idempotency-Key');
        }
        if (!this.retry || !isTransient(err, kind)) throw withDetails(err, details());
        last = err;
        if (err.status > 0) lastResponse = err;
        if (attempts >= this.retry.maxAttempts) throw giveUp();
        const sleepMs = retryDelayMs(attempts - 1, this.retry, err.retryAfterMs);
        if (sleepMs + MIN_ATTEMPT_BUDGET_MS > budget.deadlineAt - Date.now()) throw giveUp();
        if (pastWindow(sleepMs)) throw giveUp(V1_WINDOW_CLOSED);
        await delay(sleepMs, budget.signal);
      }
    }
  }

  private async request<T>(method: string, path: string, opts: RequestOpts = {}): Promise<T> {
    const { body, budget, headers } = opts;
    const signal = opts.signal ?? budget?.signal;
    if (signal?.aborted) throw canceled();
    // Built before the try so a bad baseUrl or an unserialisable body throws as itself, at
    // once, rather than as a `network_error` the loop would spend the whole budget retrying.
    const url = new URL(this.baseUrl + path).toString();
    const payload = body ? JSON.stringify(stripUndefined(body)) : undefined;
    const what = `${method} ${path}`;
    // A single request never outlives what is left of the solve's budget. Which of the two —
    // deadline or per-request timeout — arms the timer is decided here, by cause; it is not
    // re-derived from the clock when the timer fires, because a timer can fire a few ms early.
    const remaining = budget ? budget.deadlineAt - Date.now() : Infinity;
    const deadlineBound = remaining <= this.timeoutMs;
    const timeoutMs = deadlineBound ? remaining : this.timeoutMs;
    if (budget && timeoutMs <= 0) throw deadlineExceeded(budget, what);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await this.fetchImpl(url, {
        method,
        headers: {
          'x-api-key': this.apiKey,
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: payload,
        signal: controller.signal,
      });
      const parsed: unknown = await res.json().catch(() => ({}));
      const data = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
      if (!res.ok) {
        // Standard error envelope: { success, error, message, request_id }. A page the edge made
        // itself (Railway's bare 429, a Cloudflare 502) carries no envelope, so code/message fall
        // back to the bare status — and the loop keys off `status`, so it is still handled. The
        // envelope's presence is remembered: it is what tells "the API said no" from "the edge
        // never let it through", which the v1 sync path has to know (see isTransient).
        const envelope = data.error != null;
        const err = new KagedCapError(
          res.status,
          envelope ? String(data.error) : 'error',
          String(data.message ?? `HTTP ${res.status}`),
          typeof data.request_id === 'string' ? data.request_id : undefined,
          { retryAfterMs: parseRetryAfter(res.headers?.get('retry-after') ?? null) },
        );
        attemptFacts.set(err, { envelope });
        throw err;
      }
      return data as T;
    } catch (err) {
      if (err instanceof KagedCapError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        // Three things abort a request; the caller needs to tell them apart.
        if (signal?.aborted) throw canceled();
        if (budget && deadlineBound) throw deadlineExceeded(budget, what);
        throw new KagedCapError(0, 'timeout', `${what}: request timed out after ${timeoutMs}ms`);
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
function doneResult(job: SolveJob, task: Task, idempotencyKey?: string): SolveResult {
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
    idempotencyKey,
  };
}

function canceled(): KagedCapError {
  return new KagedCapError(0, 'canceled', 'solve canceled by the caller');
}

/**
 * The budget running out. Public code is `timeout`, like a per-request timeout; the retry loop
 * tells the two apart through {@link attemptFacts}, because one is transient and one is the end.
 * With `details` (attempts made, time spent) the message says what was tried before it ran out.
 */
function deadlineExceeded(budget: Budget, what: string, details?: KagedCapErrorDetails): KagedCapError {
  const tried = details ? ` after ${details.attempts} attempts over ${details.waitedMs}ms` : '';
  const err = new KagedCapError(0, 'timeout', `${what}: deadline of ${budget.deadlineMs}ms exceeded${tried}`, undefined, details);
  attemptFacts.set(err, { deadline: true });
  return err;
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
