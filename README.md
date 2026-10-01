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

It takes the same params minus the async-only ones (`deadlineMs`, `signal`, `callbackUrl`,
`idempotencyKey`), and it is the one call that still returns `score` / `verification`: the v2
status payload carries neither, so `solve()` reports both as `null`.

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

Retry `rate_limited` / `overloaded` / `concurrency_limit_exceeded` (429), the `503`s and
`solve_timeout` (504) with backoff. Never blindly retry `solve_failed` (502) or `proxy_unreachable`
(422): a real attempt ran, so fix the input — for 422 it's always the proxy.

Raised by the SDK itself, with `.status` 0: `timeout` (`deadlineMs` ran out), `canceled`
(`signal` aborted), `result_expired` (the token was cleared before you polled), `network_error`.

## API

- `new KagedCapClient(apiKey, { baseUrl?, timeoutMs?, pollIntervalMs?, fetch? })`
- `solve(params) → { success, token, task, score, verification, id?, solve_ms?, elapsed_ms? }` — submits and polls until done
- `submitSolve(params) → { success, id, status }` — submits only; pair with `callbackUrl` or `getSolve`
- `getSolve(id, { signal? }) → { success, id, status, token, error?, solve_ms?, elapsed_ms?, created_at, completed_at?, callback? }`
- `solveDeprecated(params) → { success, token, task, score, verification }` — the old single-request `POST /solve`
- `kasadaLogin({ proxy, site?, url? }) → KasadaResult` (headers + `x_kpsdk_*`, no token)
- `kasadaReload(loginResult | { kpsdk_st, hash, x_kpsdk_ct, x_kpsdk_v?, x_kpsdk_h? }) → KasadaResult` (`hash` + `x_kpsdk_ct` required)
- `evaluate({ url, proxy, action?, phone_number?, queueId?, eventId?, userAgent?, deadlineMs?, signal? }) → { success, task, token, decision }` — submits to `/v2/solve` and polls
- `checkBalance() → { available_micros, display, … }`
- `DEFAULT_USER_AGENT` — the UA a solve sends when you don't pass one
- `DEFAULT_DEADLINE_MS` (120000) / `DEFAULT_POLL_INTERVAL_MS` (5000)

`solve` params: `sitekey`, `url`, `action?`, `task?`, `version?`, `enterprise?`, `proxy?`,
`userAgent?`, `device?`, `enhanced?`, `secretKey?`, plus the async-only `deadlineMs?`, `signal?`,
`callbackUrl?`, `idempotencyKey?`.

`solve` and `evaluate` both submit to `/v2/solve` and poll for the result. `kasadaLogin`,
`kasadaReload` and `checkBalance` still make a single synchronous request.

Only successful solves are billed.
