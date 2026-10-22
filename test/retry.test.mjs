// Retry policy tests (2026-10-20). Runs against a local fake gateway on 127.0.0.1 — no network.
// `npm test` builds first; the suite imports the compiled dist/ so it exercises what ships.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

import {
  KagedCapClient,
  KagedCapError,
  DEFAULT_RETRY,
  MIN_BACKOFF_MS,
  MIN_ATTEMPT_BUDGET_MS,
  MAX_RETRY_AFTER_MS,
  V1_RETRY_WINDOW_MS,
  retryDelayMs,
} from '../dist/index.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** What our API sends: the JSON envelope with an `error` field. */
const envelope = (status, error, message = error, headers = {}) => ({
  status,
  headers,
  body: { success: false, error, message, request_id: `req_${status}_${error}` },
});
const accepted = { status: 202, body: { success: true, id: 'job_1', status: 'running' } };
const done = { status: 200, body: { success: true, id: 'job_1', status: 'done', token: 'tok', created_at: 'now' } };
/** What the Railway/Cloudflare edge sends: a bare status with a text body, no JSON envelope. */
const edgePage = (status, headers = {}) => ({ status, headers, raw: `edge ${status}` });
const edgeShed = (headers = {}) => edgePage(429, headers);
/** A request the fake gateway never answers — the deadline or an abort has to end it. */
const hang = { hang: true };

/**
 * Fake gateway. `script` maps "METHOD /path" to a queue of replies; the last reply in a queue
 * repeats forever. Every request is logged with its headers and arrival time.
 */
async function fakeGateway(script) {
  const queues = Object.fromEntries(Object.entries(script).map(([k, v]) => [k, [...v]]));
  const requests = [];
  const server = createServer((req, res) => {
    const key = `${req.method} ${req.url}`;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({ key, headers: req.headers, at: Date.now(), body: Buffer.concat(chunks).toString() });
      const queue = queues[key];
      const reply = queue?.length > 1 ? queue.shift() : queue?.[0];
      if (!reply) {
        res.writeHead(500, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'unscripted', message: key }));
      }
      if (reply.hang) return;
      if (reply.raw !== undefined) {
        res.writeHead(reply.status, { 'content-type': 'text/plain', ...reply.headers });
        return res.end(reply.raw);
      }
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
      res.end(JSON.stringify(reply.body));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    of: (key) => requests.filter((r) => r.key === key),
    close: () => {
      // Hung requests hold their sockets open; drop them so close() does not wait on them.
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

const fastRetry = { initialBackoffMs: 5, maxBackoffMs: 20 };
/** With the 50ms floor, `fastRetry` waits are exactly MIN_BACKOFF_MS; that is the real cap. */
const fastMaxWait = Math.max(MIN_BACKOFF_MS, fastRetry.maxBackoffMs);
const client = (gw, opts = {}) =>
  new KagedCapClient('test-key', { baseUrl: gw.baseUrl, pollIntervalMs: 10, timeoutMs: 2_000, retry: fastRetry, ...opts });
const solveParams = { sitekey: '6Lc', url: 'https://example.com', action: 'login', deadlineMs: 2_000 };
const v1Params = { sitekey: '6Lc', url: 'https://example.com', action: 'login' };
const solved = { status: 200, body: { success: true, token: 'tok', task: 'ReCaptchaV3TaskProxyLess', score: 0.9, verification: null } };

test('submit 429 → 429 → 202 succeeds and every attempt carries the same Idempotency-Key', async () => {
  const gw = await fakeGateway({
    'POST /v2/solve': [edgeShed(), envelope(429, 'rate_limited'), accepted],
    'GET /v2/solve/job_1': [done],
  });
  try {
    const result = await client(gw).solve(solveParams);
    assert.equal(result.token, 'tok');
    const submits = gw.of('POST /v2/solve');
    assert.equal(submits.length, 3);
    const keys = new Set(submits.map((r) => r.headers['idempotency-key']));
    assert.equal(keys.size, 1, 'all three submits must carry one key');
    assert.match([...keys][0], UUID_V4);
    assert.equal(result.idempotencyKey, [...keys][0], 'the result exposes the key the submit used');
  } finally {
    await gw.close();
  }
});

test('a caller-supplied idempotencyKey is sent unchanged on every retry', async () => {
  const gw = await fakeGateway({
    'POST /v2/solve': [envelope(503, 'no_capacity'), accepted],
    'GET /v2/solve/job_1': [done],
  });
  try {
    const submission = await client(gw).submitSolve({ ...solveParams, idempotencyKey: 'mine-123' });
    assert.equal(submission.id, 'job_1');
    assert.equal(submission.idempotencyKey, 'mine-123');
    assert.deepEqual(
      gw.of('POST /v2/solve').map((r) => r.headers['idempotency-key']),
      ['mine-123', 'mine-123'],
    );
  } finally {
    await gw.close();
  }
});

test('poll 503 → 502 → 200 done succeeds', async () => {
  const gw = await fakeGateway({
    'POST /v2/solve': [accepted],
    'GET /v2/solve/job_1': [envelope(503, 'solver_unavailable'), envelope(502, 'internal_error'), done],
  });
  try {
    const result = await client(gw).solve(solveParams);
    assert.equal(result.token, 'tok');
    assert.equal(gw.of('GET /v2/solve/job_1').length, 3);
  } finally {
    await gw.close();
  }
});

test('poll 404 fails immediately with not_found', async () => {
  const gw = await fakeGateway({
    'POST /v2/solve': [accepted],
    'GET /v2/solve/job_1': [envelope(404, 'not_found', 'Unknown job')],
  });
  try {
    await assert.rejects(client(gw).solve(solveParams), (e) => {
      assert.ok(e instanceof KagedCapError);
      assert.equal(e.status, 404);
      assert.equal(e.code, 'not_found');
      assert.equal(e.requestId, 'req_404_not_found');
      assert.equal(e.attempts, 1);
      return true;
    });
    assert.equal(gw.of('GET /v2/solve/job_1').length, 1);
  } finally {
    await gw.close();
  }
});

test('400 on submit fails immediately with no retry', async () => {
  const gw = await fakeGateway({ 'POST /v2/solve': [envelope(400, 'validation_error', 'sitekey required')] });
  try {
    await assert.rejects(client(gw).solve(solveParams), (e) => {
      assert.equal(e.status, 400);
      assert.equal(e.code, 'validation_error');
      assert.equal(e.message, 'sitekey required');
      return true;
    });
    assert.equal(gw.of('POST /v2/solve').length, 1);
  } finally {
    await gw.close();
  }
});

test('terminal codes are never retried, whatever status they arrive with', async () => {
  const terminal = [
    [429, 'key_frozen'],
    [403, 'host_not_allowed'],
    [402, 'subscription_quota_exhausted'],
    [402, 'subscription_past_due'],
    [409, 'idempotency_conflict'],
    [503, 'proxy_required'],
    [500, 'unsupported_task'],
    [401, 'unauthorized'],
    [402, 'insufficient_funds'],
  ];
  for (const [status, code] of terminal) {
    const gw = await fakeGateway({ 'POST /v2/solve': [envelope(status, code)] });
    try {
      await assert.rejects(client(gw).solve(solveParams), (e) => {
        assert.equal(e.status, status, code);
        assert.equal(e.code, code);
        assert.equal(e.attempts, 1, `${code} must not be retried`);
        return true;
      });
      assert.equal(gw.of('POST /v2/solve').length, 1, `${code} must not be retried`);
    } finally {
      await gw.close();
    }
  }
});

test('a job that reports status failed is a verdict, not retried', async () => {
  const gw = await fakeGateway({
    'POST /v2/solve': [accepted],
    'GET /v2/solve/job_1': [{ status: 200, body: { success: false, id: 'job_1', status: 'failed', token: null, error: 'solve_failed', created_at: 'now' } }],
  });
  try {
    await assert.rejects(client(gw).solve(solveParams), (e) => e.code === 'solve_failed');
    assert.equal(gw.of('GET /v2/solve/job_1').length, 1);
  } finally {
    await gw.close();
  }
});

test('constant 429 ends at the deadline with an error naming 429 and the exact attempt count', async () => {
  const gw = await fakeGateway({ 'POST /v2/solve': [edgeShed()] });
  try {
    const deadlineMs = 1_000;
    // The loop stops once less than MIN_ATTEMPT_BUDGET_MS (plus one wait) is left, so the last
    // attempt lands at least that early; it must never run past the deadline itself.
    const earliestEnd = deadlineMs - MIN_ATTEMPT_BUDGET_MS - fastMaxWait - 100;
    const started = Date.now();
    await assert.rejects(client(gw).solve({ ...solveParams, deadlineMs }), (e) => {
      assert.ok(e instanceof KagedCapError);
      assert.equal(e.status, 429);
      assert.ok(e.attempts > 1, `expected several attempts, got ${e.attempts}`);
      assert.equal(e.attempts, gw.of('POST /v2/solve').length, 'attempts must equal the HTTP calls made');
      assert.match(e.message, /429/);
      assert.match(e.message, new RegExp(`after ${e.attempts} attempts`));
      assert.match(e.message, /over \d+ms/);
      assert.match(e.idempotencyKey, UUID_V4);
      assert.ok(e.waitedMs >= earliestEnd, `gave up too early: waitedMs ${e.waitedMs}`);
      return true;
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= earliestEnd, `ended too early: ${elapsed}ms`);
    assert.ok(elapsed < deadlineMs + 500, `ran past the deadline: ${elapsed}ms`);
  } finally {
    await gw.close();
  }
});

test('the deadline cutting a retry short reports the last real response, not a timeout', async () => {
  // 429 first, then a request that never answers: the deadline aborts it. The error must still
  // say 429 — the only response the gateway actually gave — and count both attempts.
  const gw = await fakeGateway({ 'POST /v2/solve': [edgeShed(), hang] });
  try {
    const deadlineMs = 1_000;
    const started = Date.now();
    await assert.rejects(client(gw).solve({ ...solveParams, deadlineMs }), (e) => {
      assert.ok(e instanceof KagedCapError);
      assert.equal(e.status, 429, `expected the 429 to be reported, got ${e.status} ${e.code}`);
      assert.equal(e.attempts, 2);
      assert.equal(gw.of('POST /v2/solve').length, 2);
      assert.match(e.message, /after 2 attempts/);
      assert.ok(e.waitedMs >= deadlineMs - 50, `waitedMs ${e.waitedMs} should span the deadline`);
      return true;
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= deadlineMs - 50 && elapsed < deadlineMs + 600, `elapsed ${elapsed}ms`);
  } finally {
    await gw.close();
  }
});

test('a first attempt the deadline cuts short, with nothing ever answered, is a timeout', async () => {
  const gw = await fakeGateway({ 'POST /v2/solve': [hang] });
  try {
    await assert.rejects(client(gw).solve({ ...solveParams, deadlineMs: 300 }), (e) => {
      assert.ok(e instanceof KagedCapError);
      assert.equal(e.status, 0);
      assert.equal(e.code, 'timeout');
      assert.equal(e.attempts, 1);
      assert.match(e.message, /deadline of 300ms exceeded after 1 attempts over \d+ms/);
      return true;
    });
    assert.equal(gw.of('POST /v2/solve').length, 1);
  } finally {
    await gw.close();
  }
});

test('a retry is not started with less than MIN_ATTEMPT_BUDGET_MS left', async () => {
  // Budget 600ms, one 429 at ~0ms: a retry would start with ~550ms left — allowed. A second 429
  // at ~55ms leaves ~495ms, below the floor, so the loop stops with exactly two attempts.
  const gw = await fakeGateway({ 'POST /v2/solve': [edgeShed()] });
  try {
    await assert.rejects(client(gw).solve({ ...solveParams, deadlineMs: 600 }), (e) => {
      assert.equal(e.status, 429);
      assert.ok(e.attempts >= 1 && e.attempts <= 3, `attempts ${e.attempts}`);
      assert.equal(e.attempts, gw.of('POST /v2/solve').length);
      assert.ok(e.waitedMs < 600 - MIN_ATTEMPT_BUDGET_MS + fastMaxWait + 100, `waited ${e.waitedMs}ms`);
      return true;
    });
  } finally {
    await gw.close();
  }
});

test('Retry-After: 2 is honoured on the retry', async () => {
  const gw = await fakeGateway({
    'POST /v2/solve': [edgeShed({ 'retry-after': '2' }), accepted],
    'GET /v2/solve/job_1': [done],
  });
  try {
    const result = await client(gw).solve({ ...solveParams, deadlineMs: 6_000 });
    assert.equal(result.token, 'tok');
    const [first, second] = gw.of('POST /v2/solve');
    const gap = second.at - first.at;
    assert.ok(gap >= 1_900 && gap < 3_000, `expected ~2000ms between submits, got ${gap}ms`);
  } finally {
    await gw.close();
  }
});

test('Retry-After as an HTTP-date is honoured too', async () => {
  const at = new Date(Date.now() + 1_000).toUTCString();
  const gw = await fakeGateway({
    'POST /v2/solve': [envelope(503, 'overloaded', 'overloaded', { 'retry-after': at }), accepted],
    'GET /v2/solve/job_1': [done],
  });
  try {
    await client(gw).solve({ ...solveParams, deadlineMs: 6_000 });
    const [first, second] = gw.of('POST /v2/solve');
    const gap = second.at - first.at;
    // HTTP-dates have one-second resolution, so the wait can land anywhere from ~50ms to 1s.
    assert.ok(gap >= MIN_BACKOFF_MS - 15 && gap < 1_200, `expected 50ms..1s between submits, got ${gap}ms`);
  } finally {
    await gw.close();
  }
});

test('Retry-After on the error is clamped: never negative, NaN or past 24h; garbage is absent', async () => {
  const farFuture = new Date(Date.now() + 400 * 24 * 3600 * 1000).toUTCString();
  const cases = {
    two: { header: '2', expect: 2_000 },
    padded: { header: ' 3 ', expect: 3_000 },
    zero: { header: '0', expect: 0 },
    huge: { header: '99999999999999999999', expect: MAX_RETRY_AFTER_MS },
    exponent: { header: '1e3', expect: undefined },
    hex: { header: '0x10', expect: undefined },
    negative: { header: '-5', expect: undefined },
    garbage: { header: 'soon', expect: undefined },
    infinity: { header: 'Infinity', expect: undefined },
    past: { header: 'Thu, 01 Jan 1970 00:00:00 GMT', expect: 0 },
    before1970: { header: 'Mon, 01 Jan 1900 00:00:00 GMT', expect: undefined },
    year10000: { header: 'Sat, 01 Jan 10000 00:00:00 GMT', expect: undefined },
    farFuture: { header: farFuture, expect: MAX_RETRY_AFTER_MS },
  };
  const script = Object.fromEntries(
    Object.entries(cases).map(([id, { header }]) => [`GET /v2/solve/${id}`, [envelope(503, 'overloaded', 'overloaded', { 'retry-after': header })]]),
  );
  const gw = await fakeGateway(script);
  try {
    const kc = client(gw, { retry: false });
    for (const [id, { header, expect }] of Object.entries(cases)) {
      await assert.rejects(kc.getSolve(id), (e) => {
        const got = e.retryAfterMs;
        assert.ok(got === undefined || (Number.isFinite(got) && got >= 0 && got <= MAX_RETRY_AFTER_MS), `${id} (${header}): ${got}`);
        if (expect === undefined) assert.equal(got, undefined, `${id} (${header})`);
        else assert.ok(Math.abs(got - expect) <= 1_000, `${id} (${header}): expected ~${expect}, got ${got}`);
        return true;
      });
    }
  } finally {
    await gw.close();
  }
});

test('backoff is jittered within [MIN_BACKOFF_MS, cap], and Retry-After is capped and floored', () => {
  for (let retry = 0; retry <= 12; retry++) {
    const cap = Math.max(MIN_BACKOFF_MS, Math.min(DEFAULT_RETRY.initialBackoffMs * 2 ** retry, DEFAULT_RETRY.maxBackoffMs));
    const samples = Array.from({ length: 200 }, () => retryDelayMs(retry, DEFAULT_RETRY));
    for (const d of samples) assert.ok(d >= MIN_BACKOFF_MS && d <= cap, `retry ${retry}: ${d}ms outside [${MIN_BACKOFF_MS}, ${cap}]`);
    assert.ok(new Set(samples).size > 1, `retry ${retry}: no jitter`);
  }
  assert.equal(retryDelayMs(0, DEFAULT_RETRY, 60_000), DEFAULT_RETRY.maxRetryAfterMs);
  assert.equal(retryDelayMs(0, DEFAULT_RETRY, 1_500), 1_500);
  // A Retry-After shorter than the floor is raised to it.
  assert.equal(retryDelayMs(0, DEFAULT_RETRY, 10), MIN_BACKOFF_MS);
  // A Retry-After of 0, negative, NaN or absent falls back to the (floored) backoff.
  for (const bad of [0, -1, NaN, Infinity, undefined]) {
    const d = retryDelayMs(3, DEFAULT_RETRY, bad);
    assert.ok(d >= MIN_BACKOFF_MS && d <= 2_000, `Retry-After ${bad}: ${d}`);
  }
});

test('no wait is ever shorter than MIN_BACKOFF_MS, whatever the policy says', () => {
  const broken = [
    { ...DEFAULT_RETRY, initialBackoffMs: 0, maxBackoffMs: 0 },
    { ...DEFAULT_RETRY, initialBackoffMs: -100, maxBackoffMs: -1 },
    { ...DEFAULT_RETRY, initialBackoffMs: NaN, maxBackoffMs: NaN },
    { ...DEFAULT_RETRY, initialBackoffMs: Infinity, maxBackoffMs: Infinity },
    { ...DEFAULT_RETRY, initialBackoffMs: 1, maxBackoffMs: 1 },
    { ...DEFAULT_RETRY, maxRetryAfterMs: 0 },
    { ...DEFAULT_RETRY, maxRetryAfterMs: NaN },
  ];
  for (const policy of broken) {
    for (const retry of [0, 1, 10, 1_100, NaN]) {
      for (const retryAfter of [undefined, 0, 1, 5_000]) {
        const d = retryDelayMs(retry, policy, retryAfter);
        assert.ok(Number.isFinite(d) && d >= MIN_BACKOFF_MS, `${JSON.stringify(policy)} retry ${retry} ra ${retryAfter}: ${d}`);
        assert.ok(d <= Math.max(DEFAULT_RETRY.maxBackoffMs, DEFAULT_RETRY.maxRetryAfterMs), `${d} too long`);
      }
    }
  }
});

test('a zero initial backoff configured on the client means the default, not a spin', async () => {
  const gw = await fakeGateway({ 'POST /v2/solve': [envelope(503, 'no_capacity'), accepted], 'GET /v2/solve/job_1': [done] });
  try {
    const kc = client(gw, { retry: { initialBackoffMs: 0, maxBackoffMs: 0 } });
    const result = await kc.solve(solveParams);
    assert.equal(result.token, 'tok');
    const [first, second] = gw.of('POST /v2/solve');
    const gap = second.at - first.at;
    // Default policy: first retry waits in [50ms, 250ms].
    assert.ok(gap >= MIN_BACKOFF_MS - 15 && gap < DEFAULT_RETRY.initialBackoffMs + 200, `gap ${gap}ms`);
  } finally {
    await gw.close();
  }
});

test('live retries are spaced within [MIN_BACKOFF_MS, cap] on the wire', async () => {
  const gw = await fakeGateway({ 'POST /v2/solve': [envelope(503, 'no_capacity')] });
  try {
    const retry = { initialBackoffMs: 2, maxBackoffMs: 30, maxAttempts: 12 };
    const cap = Math.max(MIN_BACKOFF_MS, retry.maxBackoffMs);
    await assert.rejects(client(gw, { retry }).solve({ ...solveParams, deadlineMs: 5_000 }), (e) => {
      assert.equal(e.status, 503);
      assert.equal(e.code, 'no_capacity');
      assert.equal(e.attempts, 12);
      return true;
    });
    const times = gw.of('POST /v2/solve').map((r) => r.at);
    assert.equal(times.length, 12);
    for (let i = 1; i < times.length; i++) {
      const gap = times[i] - times[i - 1];
      // A gap below the floor would mean a wait shorter than MIN_BACKOFF_MS; a gap near 2× the
      // cap would mean the backoff is not capped. Scheduling slop only.
      assert.ok(gap >= MIN_BACKOFF_MS - 15, `gap ${i} was ${gap}ms, floor is ${MIN_BACKOFF_MS}ms`);
      assert.ok(gap <= cap + 100, `gap ${i} was ${gap}ms, cap is ${cap}ms`);
    }
  } finally {
    await gw.close();
  }
});

test('retry: false turns retries off', async () => {
  const gw = await fakeGateway({ 'POST /v2/solve': [envelope(429, 'overloaded'), accepted], 'GET /v2/solve/job_1': [done] });
  try {
    await assert.rejects(client(gw, { retry: false }).solve(solveParams), (e) => e.status === 429 && e.code === 'overloaded');
    assert.equal(gw.of('POST /v2/solve').length, 1);
  } finally {
    await gw.close();
  }
});

test('transport failures are retried: connection refused then success', async () => {
  // A closed port first, then a live gateway — swap the base URL under the client via fetch.
  const gw = await fakeGateway({ 'POST /v2/solve': [accepted], 'GET /v2/solve/job_1': [done] });
  const dead = await fakeGateway({});
  await dead.close();
  try {
    let calls = 0;
    const fetchImpl = (url, init) => {
      calls++;
      const target = calls === 1 ? String(url).replace(gw.baseUrl, dead.baseUrl) : url;
      return fetch(target, init);
    };
    const result = await client(gw, { fetch: fetchImpl }).solve(solveParams);
    assert.equal(result.token, 'tok');
    assert.equal(gw.of('POST /v2/solve').length, 1);
    assert.equal(calls, 3); // refused submit, accepted submit, one poll
  } finally {
    await gw.close();
  }
});

test('a bad baseUrl fails at once as a TypeError, not as a network_error retried for the budget', async () => {
  const kc = new KagedCapClient('test-key', { baseUrl: 'not a url', retry: fastRetry });
  const started = Date.now();
  await assert.rejects(kc.solve({ ...solveParams, deadlineMs: 5_000 }), (e) => {
    assert.ok(!(e instanceof KagedCapError), `expected the raw error, got KagedCapError ${e.code}`);
    assert.equal(e.name, 'TypeError');
    return true;
  });
  assert.ok(Date.now() - started < 500, 'must not have spent the budget retrying');
});

test('v1 sync solve retries edge pages and transport faults only, with the same key', async () => {
  const gw = await fakeGateway({ 'POST /solve': [edgeShed(), edgePage(503), edgePage(502), edgePage(504), solved] });
  try {
    const res = await client(gw).solveDeprecated({ ...v1Params, idempotencyKey: 'k1' });
    assert.equal(res.token, 'tok');
    assert.equal(res.idempotencyKey, 'k1');
    assert.deepEqual(gw.of('POST /solve').map((r) => r.headers['idempotency-key']), ['k1', 'k1', 'k1', 'k1', 'k1']);
  } finally {
    await gw.close();
  }
});

test('a bare v1 sync solve mints one Idempotency-Key per call and retries an edge 503 with it', async () => {
  const gw = await fakeGateway({ 'POST /solve': [edgePage(503), solved] });
  try {
    const res = await client(gw).solveDeprecated(v1Params);
    assert.equal(res.token, 'tok');
    const keys = gw.of('POST /solve').map((r) => r.headers['idempotency-key']);
    assert.equal(keys.length, 2, 'the edge 503 is retried once');
    assert.match(keys[0], UUID_V4);
    assert.equal(keys[1], keys[0], 'the retry resends the minted key unchanged');
    assert.equal(res.idempotencyKey, keys[0], 'the result exposes the minted key');
    // Two calls never share a key.
    await client(gw).solveDeprecated(v1Params);
    assert.notEqual(gw.of('POST /solve').at(-1).headers['idempotency-key'], keys[0]);
  } finally {
    await gw.close();
  }
});

test('a bare v1 sync solve never retries an envelope 429 — one request, the error itself', async () => {
  const gw = await fakeGateway({ 'POST /solve': [envelope(429, 'overloaded'), solved] });
  try {
    await assert.rejects(client(gw).solveDeprecated(v1Params), (e) => {
      assert.ok(e instanceof KagedCapError);
      assert.equal(e.status, 429);
      assert.equal(e.code, 'overloaded');
      assert.equal(e.requestId, 'req_429_overloaded');
      assert.equal(e.attempts, 1);
      assert.match(e.idempotencyKey, UUID_V4, 'the error carries the key the request went out with');
      return true;
    });
    const requests = gw.of('POST /solve');
    assert.equal(requests.length, 1);
    assert.match(requests[0].headers['idempotency-key'], UUID_V4);
  } finally {
    await gw.close();
  }
});

test('v1 sync solve sends no retry once V1_RETRY_WINDOW_MS has passed since the first attempt', async () => {
  // A sync solve can hold its connection open for a long time before the edge gives up on it
  // with a bare 503. The clock is faked so the first attempt appears to take that long; past
  // the window the gateway's key claim is about to lapse, so a retry would run a second solve.
  const realNow = Date.now;
  let skewMs = 0;
  Date.now = () => realNow() + skewMs;
  /** A fetch that moves the clock forward by `byMs` while the FIRST attempt is in flight. */
  const slowFirstAttempt = (byMs) => {
    let calls = 0;
    return async (url, init) => {
      const res = await fetch(url, init);
      if (++calls === 1) skewMs = byMs;
      return res;
    };
  };
  const timeoutMs = 10 * V1_RETRY_WINDOW_MS; // the budget must not be what stops the loop
  const closed = await fakeGateway({ 'POST /solve': [edgePage(503), solved] });
  const open = await fakeGateway({ 'POST /solve': [edgePage(503), solved] });
  const v2 = await fakeGateway({ 'POST /v2/solve': [edgePage(503), accepted], 'GET /v2/solve/job_1': [done] });
  try {
    await assert.rejects(
      client(closed, { fetch: slowFirstAttempt(V1_RETRY_WINDOW_MS + 1_000), timeoutMs }).solveDeprecated(v1Params),
      (e) => {
        assert.ok(e instanceof KagedCapError);
        assert.equal(e.status, 503, `expected the edge 503 to be reported, got ${e.status} ${e.code}`);
        assert.equal(e.attempts, 1);
        assert.ok(e.waitedMs >= V1_RETRY_WINDOW_MS, `waitedMs ${e.waitedMs} should span the window`);
        assert.match(e.idempotencyKey, UUID_V4);
        assert.match(e.message, /gave up after 1 attempts over \d+ms/);
        assert.match(e.message, /retry refused: over 100000ms since the first attempt/);
        return true;
      },
    );
    assert.equal(closed.of('POST /solve').length, 1, 'no retry may be sent past the window');

    // Inside the window the retry goes out as usual.
    skewMs = 0;
    const res = await client(open, { fetch: slowFirstAttempt(V1_RETRY_WINDOW_MS - 5_000), timeoutMs }).solveDeprecated(v1Params);
    assert.equal(res.token, 'tok');
    assert.equal(open.of('POST /solve').length, 2);

    // v2 is not bound by the window: its retry replays the queued job.
    skewMs = 0;
    const result = await client(v2, { fetch: slowFirstAttempt(V1_RETRY_WINDOW_MS + 1_000), timeoutMs }).solve({ ...solveParams, deadlineMs: timeoutMs });
    assert.equal(result.token, 'tok');
    assert.equal(v2.of('POST /v2/solve').length, 2);
  } finally {
    Date.now = realNow;
    await closed.close();
    await open.close();
    await v2.close();
  }
});

test('v1 sync solve retries a dropped connection with the same key', async () => {
  const gw = await fakeGateway({ 'POST /solve': [solved] });
  const dead = await fakeGateway({});
  await dead.close();
  try {
    let calls = 0;
    const fetchImpl = (url, init) => {
      calls++;
      return fetch(calls === 1 ? String(url).replace(gw.baseUrl, dead.baseUrl) : url, init);
    };
    const res = await client(gw, { fetch: fetchImpl }).solveDeprecated({ ...v1Params, idempotencyKey: 'k-net' });
    assert.equal(res.token, 'tok');
    assert.equal(calls, 2);
    assert.deepEqual(gw.of('POST /solve').map((r) => r.headers['idempotency-key']), ['k-net']);
  } finally {
    await gw.close();
  }
});

test('v1 sync solve never retries a 429/5xx that carries the API envelope, even with a key', async () => {
  for (const [status, code] of [[503, 'no_capacity'], [429, 'overloaded'], [504, 'solve_timeout'], [500, 'internal_error'], [502, 'solve_failed']]) {
    const gw = await fakeGateway({ 'POST /solve': [envelope(status, code), solved] });
    try {
      await assert.rejects(client(gw).solveDeprecated({ ...v1Params, idempotencyKey: 'k2' }), (e) => {
        assert.equal(e.status, status, code);
        assert.equal(e.code, code);
        assert.equal(e.attempts, 1, `${code} reached the API, so a retry could only answer 409`);
        return true;
      });
      assert.equal(gw.of('POST /solve').length, 1, code);
    } finally {
      await gw.close();
    }
  }
});

test('v1 sync solve: a 409 on a retry surfaces the last transient error, not the conflict', async () => {
  const gw = await fakeGateway({ 'POST /solve': [edgePage(503), envelope(409, 'idempotency_conflict', 'A request with this Idempotency-Key is already in flight.')] });
  try {
    await assert.rejects(client(gw).solveDeprecated({ ...v1Params, idempotencyKey: 'k3' }), (e) => {
      assert.ok(e instanceof KagedCapError);
      assert.equal(e.status, 503, `expected the edge 503, got ${e.status} ${e.code}`);
      assert.notEqual(e.code, 'idempotency_conflict');
      assert.equal(e.attempts, 2);
      assert.equal(e.idempotencyKey, 'k3');
      assert.match(e.message, /gave up after 2 attempts/);
      assert.match(e.message, /Idempotency-Key/);
      return true;
    });
    assert.equal(gw.of('POST /solve').length, 2);
  } finally {
    await gw.close();
  }
});

test('v2 submit treats a 5xx solve_failed as transient — the verdict comes from the poll', async () => {
  const gw = await fakeGateway({
    'POST /v2/solve': [envelope(502, 'solve_failed'), accepted],
    'GET /v2/solve/job_1': [done],
  });
  try {
    const result = await client(gw).solve(solveParams);
    assert.equal(result.token, 'tok');
    assert.equal(gw.of('POST /v2/solve').length, 2);
  } finally {
    await gw.close();
  }
});

test('getSolve retries a 503 and still returns not_found straight away', async () => {
  const gw = await fakeGateway({
    'GET /v2/solve/a': [envelope(503, 'maintenance'), done],
    'GET /v2/solve/b': [envelope(404, 'not_found')],
  });
  try {
    const kc = client(gw);
    assert.equal((await kc.getSolve('a')).status, 'done');
    assert.equal(gw.of('GET /v2/solve/a').length, 2);
    await assert.rejects(kc.getSolve('b'), (e) => e.code === 'not_found');
    assert.equal(gw.of('GET /v2/solve/b').length, 1);
  } finally {
    await gw.close();
  }
});

test('getSolve names itself when its budget runs out', async () => {
  const gw = await fakeGateway({ 'GET /v2/solve/slow': [hang] });
  try {
    await assert.rejects(client(gw, { timeoutMs: 300 }).getSolve('slow'), (e) => {
      assert.equal(e.code, 'timeout');
      assert.equal(e.attempts, 1);
      assert.match(e.message, /^getSolve: deadline of 300ms exceeded/);
      return true;
    });
  } finally {
    await gw.close();
  }
});

test('aborting the signal during a backoff raises canceled, not the transient error', async () => {
  const gw = await fakeGateway({ 'POST /v2/solve': [edgeShed({ 'retry-after': '5' })] });
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(client(gw).solve({ ...solveParams, signal: ac.signal, deadlineMs: 30_000 }), (e) => e.code === 'canceled');
    assert.equal(gw.of('POST /v2/solve').length, 1);
  } finally {
    await gw.close();
  }
});

test('aborting the signal mid-request raises canceled, and nothing is retried', async () => {
  const gw = await fakeGateway({ 'POST /v2/solve': [hang] });
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const started = Date.now();
    await assert.rejects(client(gw).solve({ ...solveParams, signal: ac.signal, deadlineMs: 30_000 }), (e) => {
      assert.equal(e.code, 'canceled');
      assert.equal(e.status, 0);
      return true;
    });
    assert.ok(Date.now() - started < 1_000, 'must return as soon as the abort fires');
    assert.equal(gw.of('POST /v2/solve').length, 1);
  } finally {
    await gw.close();
  }
});
