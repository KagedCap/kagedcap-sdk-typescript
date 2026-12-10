<p align="center"><img src="https://kagedcap.io/kc-logo.svg" width="260" alt="KagedCap"></p>

# KagedCap TypeScript SDK

Solve reCAPTCHA (v3, v3 Enterprise, v2), Ticketmaster tmpt, Ticketmaster EPSF evaluate, and
Kasada with a single API key. TypeScript-first, zero dependencies (uses the runtime's built-in `fetch`).

## Install

```bash
npm install @kagedcap/sdk
# or: pnpm add @kagedcap/sdk / yarn add @kagedcap/sdk
```

Requires Node 18+ (or any runtime with a global `fetch`).

## Quick start

```ts
import { KagedCapClient } from '@kagedcap/sdk';

const kc = new KagedCapClient(process.env.KAGEDCAP_API_KEY!);

// ProxyLess Enterprise solve — resolves when the token is ready.
const { token } = await kc.solve({
  sitekey: '6LcvL3UrAAAAAO_9u8Seiuf-I6F_tP_jSS-zndXV',
  url: 'https://www.ticketmaster.com',
  action: 'Event',
  enterprise: true,
});
console.log(token);
```

## How solving works

`solve()` awaits the token, the way it always has. What changed underneath is the transport: it
now submits the job to `POST /v2/solve`, gets an id back immediately, and polls
`GET /v2/solve/{id}` every 5 seconds until the job finishes — instead of holding one long HTTP
request open for the whole solve.

That matters when the fleet is busy. Waiting no longer occupies a socket on either end, so a
queued solve waits its turn rather than being turned away with `concurrency_limit_exceeded`.

Two knobs bound it:

```ts
const kc = new KagedCapClient(key, { pollIntervalMs: 2_000 }); // default 5000

const { token } = await kc.solve({
  sitekey: '6Lc…',
  url: 'https://example.com/login',
  action: 'login',
  deadlineMs: 45_000,   // whole solve: submit + every poll. Default 120000.
  signal: ac.signal,    // AbortSignal — cancels the submit or the wait between polls
});
```

Overrunning `deadlineMs` throws `KagedCapError` with code `timeout`; aborting `signal` throws
`canceled`. `timeoutMs` on the client is unchanged in meaning but now bounds a *single* HTTP
call — a submit or one poll — not the whole solve.

### Don't want to poll?

Pass a `callbackUrl` and the gateway POSTs the finished solve to you. Use `submitSolve` to hand
the job off and return right away:

```ts
const { id } = await kc.submitSolve({
  sitekey: '6Lc…',
  url: 'https://example.com/login',
  action: 'login',
  callbackUrl: 'https://your.app/kagedcap-hook', // public https only
  idempotencyKey: crypto.randomUUID(),           // safe to retry the submit
});

// …or run your own loop against the job:
const job = await kc.getSolve(id);
job.status;   // 'running' | 'done' | 'failed'  ← the completion test
job.token;    // string once done — null while running, and null again after it expires
job.callback; // { delivered, attempts } when the submit set a callbackUrl
```

Branch on `status`, never on `success` — `success` is simply true when `status === 'done'`.

`idempotencyKey` is durable and works across shards: retrying a submit with the same key returns
the *first* job's id instead of starting a second solve, which is what makes a retry after a
dropped response safe.

### Results expire

The gateway clears a token about five minutes after the solve completes (a reCAPTCHA token is
dead in ~2 minutes anyway). A poll that lands after that gets `status: 'done'` with a null token,
and the SDK raises code `result_expired` rather than handing you an empty string that would fail
verification silently. Poll sooner, or use a `callbackUrl`.

### The old synchronous call

The single-request endpoint is still there, renamed:

```ts
// One POST /solve, connection held open for the whole solve. Bounded by timeoutMs only.
const res = await kc.solveDeprecated({ sitekey: '6Lc…', url: 'https://…', action: 'login', secretKey });
res.verification; // ← only this path returns the verification block and a score
```

It takes the same params minus the async-only ones (`deadlineMs`, `signal`, `callbackUrl`),
and it is the one call that still returns `score` / `verification`: the v2 status payload
carries neither, so `solve()` reports both as `null`. Every call carries an `Idempotency-Key` —
yours, or a UUIDv4 minted per call — so a request the API never saw (a dropped connection, or
a page the edge made itself) is retried within `timeoutMs` with the same key, and the key comes
back on `res.idempotencyKey`. A `429` / `5xx` that came from the API is never retried on this
path, and no retry is sent more than 100 s after the first attempt (see [Retries](#retries)).

## Retries

Railway's edge in front of the gateway sheds load with a bare `429` before a request reaches
the API, and the API itself answers `429` / `5xx` when a fleet is saturated. Since 1.0.1 the SDK
retries those instead of failing the solve — on by default, no code change needed. The policy
below is shared by every KagedCap SDK.

**What is retried.** HTTP `429`, `500`, `502`, `503`, `504` and transport failures (connection
refused/reset, DNS, a per-request timeout), on:

- the v2 submit (`POST /v2/solve`) inside `solve()`, `submitSolve()` and `evaluate()`;
- the v2 poll (`GET /v2/solve/{id}`) inside `solve()` / `evaluate()`, and `getSolve()`.

**The v1 `solveDeprecated()` is different.** Every call carries an `Idempotency-Key` (yours,
or one the SDK mints), and it retries only failures the API never saw: a transport error, or a
`429` / `502` / `503` / `504` *without* our JSON envelope — the page Railway or Cloudflare
serves when the request was shed before the gateway. A `429` / `5xx` that carries the envelope
(an `error` field) came from the API, and is **not** retried: the gateway claims the key as its
very first step and holds it for 120 s, so a same-key retry can only answer
`409 idempotency_conflict`, and the only honest outcome is the original error — which is what
you get, straight away. Should a retry meet that `409` anyway, the error you get is the last
transient failure (with `.attempts`), not the `409`. And because that claim lapses after 120 s,
no v1 retry is *sent* more than 100 s (`V1_RETRY_WINDOW_MS`) after the call's first attempt —
past it the gateway would no longer deduplicate but run, and bill, a second solve. When the
window closes you get the last real response, with `.attempts` and `.waitedMs` and a message
that says why, exactly as when the budget runs out.

**Never retried**, whatever status they arrive with: `validation_error`, `unauthorized`,
`key_revoked`, `account_suspended`, `insufficient_funds`, `key_spend_cap_reached`,
`proxy_invalid`, `proxy_required`, `proxy_not_allowed`, `unsupported_task`, `action_required`,
`callback_url_invalid`, `not_found`, `idempotency_conflict`, `key_frozen`,
`subscription_quota_exhausted`, `subscription_past_due`, `host_not_allowed` — and a job whose
poll body says `status: 'failed'`, which is the solve's verdict. On v2 a `5xx` on the *submit*
says nothing about the solve (the verdict comes through the poll), so it is transient.

**Backoff.** Exponential with full jitter: the wait before retry *n* is random in
`[50 ms, min(250ms · 2ⁿ, 5s)]`. No wait is ever shorter than 50 ms — not for a `Retry-After`
of `0` or garbage (both fall back to the backoff), and not for a `0`/negative
`initialBackoffMs`, which means the default. A `Retry-After` header (seconds or HTTP-date) is
honoured instead of the backoff, capped at 10 s; the value exposed on the error is capped at
24 h, and a date outside the years 1970–9999 is ignored. Between polls that *did* answer,
`pollIntervalMs` still applies.

**Deadline.** Retries continue until `deadlineMs` runs out (`timeoutMs` for `getSolve` and
`solveDeprecated`). The remaining budget is checked *before* each attempt is counted, and a
retry is not started with less than 500 ms left — an attempt the deadline would cut off cannot
succeed. When the budget runs out you get the **last real response's** `.status`, `.code` and
`.requestId` (never the status of a trailing attempt the deadline cut short), so
`e.code === 'rate_limited'` still works, plus `.attempts`, `.waitedMs` and a message that says
so:

```
submit: gave up after 14 attempts over 119872ms — last response HTTP 429 error: HTTP 429
```

If nothing ever answered — the very first request ran past the deadline — the code is `timeout`,
and `.attempts` is `1`.

**Cancelling.** Aborting `signal` during a backoff, or mid-request, rejects with code `canceled`
at once; nothing further is retried.

**Idempotency.** Every v2 submit and every v1 `solveDeprecated()` call carries an
`Idempotency-Key`: yours, or a UUIDv4 the SDK generates per call and reuses on each retry of
that request. A retry after a `5xx` that actually landed therefore returns the original job
instead of queuing — and billing — a second one. The key is on
`SolveSubmission.idempotencyKey`, `SolveResult.idempotencyKey` (both paths) and
`KagedCapError.idempotencyKey`.

**Tuning or turning it off:**

```ts
new KagedCapClient(key, { retry: false });                       // never retry
new KagedCapClient(key, { retry: { maxAttempts: 3 } });          // bound attempts
new KagedCapClient(key, { retry: { initialBackoffMs: 500, maxBackoffMs: 8_000, maxRetryAfterMs: 30_000 } });
```

Defaults are exported as `DEFAULT_RETRY`; the floors as `MIN_BACKOFF_MS` (50) and
`MIN_ATTEMPT_BUDGET_MS` (500). A retry field that would break the arithmetic (zero, negative,
NaN) is replaced by its default rather than refused.

## User agent

The token embeds the UA it was minted under, so every solve carries one. Omit `userAgent` and
the SDK sends `DEFAULT_USER_AGENT` — the same Chrome desktop profile the solver fleets run, so
the token agrees with the identity that produced it. Pass your own to override it:

```ts
import { DEFAULT_USER_AGENT } from '@kagedcap/sdk';

console.log(DEFAULT_USER_AGENT);
// Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36

await kc.solve({ sitekey: '6Lc…', url: 'https://example.com', action: 'login', userAgent: myUa });
```

Kasada is the exception — it takes no `userAgent` at all. `kasadaLogin` returns the identity it
actually used in `headers` / `user_agent`; replay that.

## Solving with a proxy

Pass `proxy` and the SDK selects the proxied task variant automatically:

```ts
const res = await kc.solve({
  sitekey: '6Lc…',
  url: 'https://example.com/login',
  action: 'login',
  enterprise: false,
  proxy: 'http://user:pass@1.2.3.4:8080', // or host:port:user:pass
});
```

You can also set `task` explicitly (`ReCaptchaV3Task`, `ReCaptchaV3TaskProxyLess`,
`ReCaptchaV3EnterpriseTask`, `ReCaptchaV3EnterpriseTaskProxyLess`).

## Kasada

Kasada is a two-step flow. `kasadaLogin` starts a session (requires a proxy — the token is
IP-bound) and returns the full header set. Keep that result and pass it to `kasadaReload` to
refresh the session — the SDK carries the session's `kpsdk_st`, `hash`, and `x_kpsdk_*` values
into the reload request for you (`hash` + `x_kpsdk_ct` are required for a valid refreshed cd).

```ts
// Start a session — reuse `proxy` on the request the token is minted for.
const login = await kc.kasadaLogin({ site: 'ticketmaster', proxy: 'http://user:pass@1.2.3.4:8080' });

// Send these with your request:
//   login.headers  → user-agent + sec-ch-ua* headers
//   login.x_kpsdk_ct / x_kpsdk_cd / x_kpsdk_v / x_kpsdk_h → x-kpsdk-* headers

// Later, refresh the session (no proxy needed):
const fresh = await kc.kasadaReload(login); // resends login.kpsdk_st + hash + x_kpsdk_*
console.log(fresh.x_kpsdk_cd);
```

Kasada results have **no `token`** — replay `headers` and the `x_kpsdk_*` values instead.

## Evaluate (Ticketmaster EPSF)

`evaluate` runs the EPSF step in front of a phone verification or a queue join and returns the
allow token to replay on the next APS request. `url` and `proxy` are required.

Leave `action` unset and the URL host picks it: `auth.*` hosts verify a phone, any other
Ticketmaster host joins a queue. Only pass `action` when you need to override that.

```ts
// Phone verify — auth.* host, so the action is implied.
const verify = await kc.evaluate({
  url: 'https://auth.ticketmaster.com/verify',
  proxy: 'http://user:pass@1.2.3.4:8080',
  phone_number: '+12025550123', // country prefix required
});
console.log(verify.decision); // 'allow' | 'challenge' | 'block'

// Queue join — note the camelCase queueId / eventId.
const queue = await kc.evaluate({
  url: 'https://www.ticketmaster.com/event/…',
  proxy: 'http://user:pass@1.2.3.4:8080',
  queueId: 'e5f1…',
  eventId: '0E005F…',
});
console.log(queue.token); // EPSF allow token → send on the next APS step
```

`userAgent` matters here: the solver picks the whole device profile from it (platform, screen,
GPU, client hints). Omit it and you get `DEFAULT_USER_AGENT`, same as `solve`.

Like `solve`, `evaluate` submits to `POST /v2/solve` and polls `GET /v2/solve/{id}`, so it takes
the same `deadlineMs` / `signal` bounds. Completion is read from `decision`, not the token: a
`challenge` or `block` verdict is a finished result that comes back with an empty `token`.

### Kasada — on by default

Ticketmaster's EPSF endpoint sits behind Kasada, so an evaluate harvests a Kasada token and
presents it on the EPSF post unless you say otherwise. The harvest is billed to **us** — you pay
for the evaluate alone.

```ts
// Default: a token is harvested first, and the solve runs as the browser that harvested it.
const verify = await kc.evaluate({
  url: 'https://auth.ticketmaster.com/verify',
  proxy: 'http://user:pass@1.2.3.4:8080',
});

// Opt out for the old ~3s path.
await kc.evaluate({ url, proxy, kasada: false });
```

There are three states, not two — and omitting `kasada` is not the same as `true`:

| `kasada` | harvests? | if the harvest fails |
|---|---|---|
| omitted (default) | yes | falls back to a tokenless solve, reported in the note |
| `true` | yes | **fails the solve** |
| `false` | no | — |

Use `true` when a tokenless result is worthless to you: a solve that quietly omitted the token
bills as a pass and is then refused by APS, where the cause is invisible. The default's fallback
exists so that having this on cannot turn a solve that would have worked into a failure.

**It takes over the browser identity.** Whenever Kasada is on and you have not passed
`userAgent`, the SDK omits it entirely — the harvester picks its own browser and the solver
builds the reCAPTCHA to match it, so the token and the fingerprint presenting it are earned by
the same machine. A Kasada token replayed under a different user-agent than harvested it is the
self-contradiction the check looks for. Pass `userAgent` only if your own request will replay
that exact UA. On the `kasada: false` path the SDK still sends `DEFAULT_USER_AGENT`, as before.

**It is much slower.** Measured over the 48h to 2026-12-03: a harvest is p50 ~16s and p95 ~55s
against an evaluate that is ~3s by itself, and 62.8% succeeded. The gateway's own 55s dispatch
budget is the ceiling here, not `deadlineMs`, so raising `deadlineMs` does not rescue a slow
harvest.

## Check balance

```ts
const bal = await kc.checkBalance();
console.log(bal.display); // "$4.94"
```

## Errors

Failures throw `KagedCapError` with `.status`, `.code`, `.message`, and `.requestId` (the
gateway's `request_id` — quote it to support; absent on errors raised locally):

```ts
import { KagedCapError } from '@kagedcap/sdk';

try {
  await kc.solve({ /* … */ });
} catch (e) {
  if (e instanceof KagedCapError && e.code === 'insufficient_funds') {
    // top up your balance
  }
}
```

From the gateway (`.code`, paired with the HTTP `.status`): `unauthorized` (401),
`account_suspended` (403), `host_not_allowed` (403 — the key's allowlist doesn't cover the page
host), `not_found` (404 — unknown job id, or one that isn't yours; same answer either way),
`validation_error` (400), `proxy_invalid` (400 — proxy malformed or disallowed, rejected
pre-flight before any solve runs), `callback_url_invalid` (400), `proxy_unreachable` (**422** —
the solve ran and *your* proxy never answered, so it isn't billed; this was `502` before
2026-09-24), `insufficient_funds` (402), `key_spend_cap_reached` (402),
`subscription_quota_exhausted` (402), `subscription_past_due` (402), `idempotency_conflict` (409),
`concurrency_limit_exceeded` (429), `key_frozen` (429 — the key auto-freezes after a burst of
failed solves, usually bad proxies), `rate_limited` (429), `overloaded` (429), `solve_failed`
(502 — a solve was attempted and failed; not billed, and blindly retrying won't help),
`solve_timeout` (504 — the solve ran past its deadline; not billed), `no_capacity` (503),
`solver_unavailable` (503 — a node was picked but couldn't be reached), `maintenance` (503),
`proxyless_disabled` (503), `internal_error` (500).

On the v2 path the SDK already retries `rate_limited` / `overloaded` /
`concurrency_limit_exceeded` (429), the `503`s, `solve_timeout` (504) and `500` with backoff
until your deadline — see [Retries](#retries) — so an error with one of those codes means the
whole budget was spent on them; `.attempts` and `.waitedMs` say how. `key_frozen` (429) is never
retried — it is a decision about the key, not a load condition. On the v1 path no API-made
`429` / `5xx` is retried at all. `proxy_unreachable` (422) is never retried anywhere: a real
attempt ran, so fix the proxy.

Raised by the SDK itself, with `.status` 0: `timeout` (`deadlineMs` ran out before anything
answered), `canceled` (`signal` aborted), `result_expired` (the token was cleared before you
polled), `network_error`.

## API

- `new KagedCapClient(apiKey, { baseUrl?, timeoutMs?, pollIntervalMs?, fetch?, retry? })`
- `solve(params) → { success, token, task, score, verification, id?, solve_ms?, elapsed_ms?, idempotencyKey? }` — submits and polls until done
- `submitSolve(params) → { success, id, status, idempotencyKey }` — submits only; pair with `callbackUrl` or `getSolve`
- `getSolve(id, { signal? }) → { success, id, status, token, error?, solve_ms?, elapsed_ms?, created_at, completed_at?, callback? }`
- `solveDeprecated(params) → { success, token, task, score, verification, idempotencyKey }` — the old single-request `POST /solve`
- `kasadaLogin({ proxy, site?, url? }) → KasadaResult` (headers + `x_kpsdk_*`, no token)
- `kasadaReload(loginResult | { kpsdk_st, hash, x_kpsdk_ct, x_kpsdk_v?, x_kpsdk_h? }) → KasadaResult` (`hash` + `x_kpsdk_ct` required)
- `evaluate({ url, proxy, action?, phone_number?, queueId?, eventId?, userAgent?, kasada?, deadlineMs?, signal? }) → { success, task, token, decision }` — submits to `/v2/solve` and polls
- `checkBalance() → { available_micros, display, … }`
- `DEFAULT_USER_AGENT` — the UA a solve sends when you don't pass one
- `DEFAULT_DEADLINE_MS` (120000) / `DEFAULT_POLL_INTERVAL_MS` (5000)
- `DEFAULT_RETRY` — `{ maxAttempts: Infinity, initialBackoffMs: 250, maxBackoffMs: 5000, maxRetryAfterMs: 10000 }`; `MIN_BACKOFF_MS` (50), `MIN_ATTEMPT_BUDGET_MS` (500), `MAX_RETRY_AFTER_MS` (24 h), `V1_RETRY_WINDOW_MS` (100000); `retryDelayMs(retryIndex, policy?, retryAfterMs?)` computes one wait

`solve` params: `sitekey`, `url`, `action?`, `task?`, `version?`, `enterprise?`, `proxy?`,
`userAgent?`, `device?`, `enhanced?`, `secretKey?`, `idempotencyKey?`, plus the async-only
`deadlineMs?`, `signal?`, `callbackUrl?`.

`solve` and `evaluate` both submit to `/v2/solve` and poll for the result. `kasadaLogin`,
`kasadaReload` and `checkBalance` still make a single synchronous request.

Only successful solves are billed.
