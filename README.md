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

// ProxyLess Enterprise solve
const { token, score } = await kc.solve({
  sitekey: '6LcvL3UrAAAAAO_9u8Seiuf-I6F_tP_jSS-zndXV',
  url: 'https://www.ticketmaster.com',
  action: 'Event',
  enterprise: true,
});
console.log(token);
```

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

## Check balance

```ts
const bal = await kc.checkBalance();
console.log(bal.display); // "$4.94"
```

## Errors

Failures throw `KagedCapError` with `.status`, `.code`, and `.message`:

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

Common codes: `unauthorized`, `insufficient_funds`, `solve_failed`, `solve_timeout`,
`proxy_required`, `proxy_not_allowed`, `validation_error`, `concurrency_limit_exceeded`, `key_frozen`.

## API

- `new KagedCapClient(apiKey, { baseUrl?, timeoutMs?, fetch? })`
- `solve(params) → { success, token, task, score, verification }`
- `kasadaLogin({ proxy, site?, url? }) → KasadaResult` (headers + `x_kpsdk_*`, no token)
- `kasadaReload(loginResult | { kpsdk_st, hash, x_kpsdk_ct, x_kpsdk_v?, x_kpsdk_h? }) → KasadaResult` (`hash` + `x_kpsdk_ct` required)
- `evaluate({ url, proxy, action?, phone_number?, queueId?, eventId?, userAgent? }) → { success, task, token, decision }`
- `checkBalance() → { available_micros, display, … }`
- `DEFAULT_USER_AGENT` — the UA a solve sends when you don't pass one

Only successful solves are billed.
