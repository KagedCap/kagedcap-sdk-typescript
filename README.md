<p align="center"><img src="https://kagedcap.io/kc-logo.svg" width="260" alt="KagedCap"></p>

# KagedCap TypeScript SDK

Solve reCAPTCHA v3 and v3 Enterprise tokens with a single API key. TypeScript-first,
zero dependencies (uses the runtime's built-in `fetch`).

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
  // Send a real desktop UA — the token embeds it, so match the browser your traffic presents.
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  enterprise: true,
});
console.log(token);
```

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
`proxy_required`, `proxy_not_allowed`, `validation_error`.

## API

- `new KagedCapClient(apiKey, { baseUrl?, timeoutMs?, fetch? })`
- `solve(params) → { success, token, task, score, verification }`
- `checkBalance() → { available_micros, display, … }`

Only successful solves are billed.
