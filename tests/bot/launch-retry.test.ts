import test from 'node:test';
import assert from 'node:assert/strict';
import { keepLaunched } from '../../src/bot/launch-retry';

// The bot's launch rejects when Telegram can't be reached at start (21 Dec:
// "Bot polling crashed … getMe failed") or on a 409 Conflict while two
// instances poll during a deploy. Without a retry the server stays up with a
// deaf bot. keepLaunched relaunches until it runs, unless the app is stopping.

function harness(results: Array<'fail' | 'run' | 'end'>, opts: { stopAfter?: number } = {}) {
  let calls = 0;
  const waits: number[] = [];
  const errors: number[] = [];
  let stopping = false;
  const launch = () => {
    const r = results[Math.min(calls, results.length - 1)];
    calls++;
    if (opts.stopAfter !== undefined && calls >= opts.stopAfter) stopping = true;
    if (r === 'fail') return Promise.reject(new Error(`network ${calls}`));
    if (r === 'end') return Promise.resolve();
    return new Promise<void>(() => {}); // polling: never settles while running
  };
  const run = keepLaunched(launch, {
    isStopping: () => stopping,
    sleep: async ms => { waits.push(ms); },
    onError: (_e, attempt) => { errors.push(attempt); },
  });
  return { run, calls: () => calls, waits, errors };
}

const tick = () => new Promise(r => setImmediate(r));

test('launch retry: failures at start are retried with growing waits until it runs', async () => {
  const h = harness(['fail', 'fail', 'fail', 'run']);
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(h.calls(), 4);
  assert.deepEqual(h.waits, [2000, 5000, 10000]);
  assert.deepEqual(h.errors, [1, 2, 3]);
});

test('launch retry: waits stop growing at one minute', async () => {
  const h = harness([...Array(8).fill('fail'), 'run']);
  for (let i = 0; i < 30; i++) await tick();
  assert.equal(h.calls(), 9);
  assert.deepEqual(h.waits, [2000, 5000, 10000, 30000, 60000, 60000, 60000, 60000]);
});

test('launch retry: a launch that ends normally (bot stopped) is not relaunched', async () => {
  const h = harness(['end']);
  await h.run;
  assert.equal(h.calls(), 1);
  assert.deepEqual(h.waits, []);
});

test('launch retry: no relaunch once the app is shutting down', async () => {
  const h = harness(['fail', 'fail', 'run'], { stopAfter: 1 });
  await h.run;
  assert.equal(h.calls(), 1);
  assert.deepEqual(h.waits, []);
});

test('launch retry: a bot that ran a while and then crashed starts again from the short wait', async () => {
  let now = 0;
  let calls = 0;
  const waits: number[] = [];
  const launch = () => {
    calls++;
    if (calls === 1) return Promise.reject(new Error('start failed'));
    if (calls === 2) { now += 10 * 60 * 1000; return Promise.reject(new Error('409 after 10 min')); }
    return new Promise<void>(() => {});
  };
  keepLaunched(launch, { isStopping: () => false, sleep: async ms => { waits.push(ms); }, now: () => now });
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(calls, 3);
  assert.deepEqual(waits, [2000, 2000]);
});

// A real Telegraf bot against a local fake Telegram that drops the first two
// connections (as the network did at boot on 21 Dec): it must reconnect and poll.
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { Telegraf } from 'telegraf';

test('launch retry: a real Telegraf bot reconnects after a network error at start, then stops cleanly', async () => {
  let dropped = 0;
  const methods: string[] = [];
  const server = http.createServer((req, res) => {
    const method = (req.url || '').split('/').pop() || '';
    if (dropped < 2) { dropped++; req.socket.destroy(); return; }
    methods.push(method);
    const result = method === 'getMe'
      ? { id: 1, is_bot: true, first_name: 'Test', username: 'test_bot' }
      : method === 'getUpdates' ? [] : true;
    setTimeout(() => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, result })); }, method === 'getUpdates' ? 50 : 0);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const bot = new Telegraf('123:TEST', { telegram: { apiRoot: `http://127.0.0.1:${port}` } });
  let stopping = false;
  const errors: number[] = [];
  const run = keepLaunched(() => bot.launch(), {
    isStopping: () => stopping,
    sleep: ms => new Promise(r => setTimeout(r, ms / 1000)),
    onError: (_e, attempt) => errors.push(attempt),
  });
  for (let i = 0; i < 100 && !methods.includes('getUpdates'); i++) await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(errors, [1, 2]);
  assert.ok(methods.includes('getMe') && methods.includes('getUpdates'), methods.join(','));
  stopping = true;
  bot.stop('test');
  await run;
  server.closeAllConnections();
  await new Promise(r => server.close(r));
});

// The retry logs Telegram errors on every attempt; their stack may hold the
// bot token in the API URL. Logger.error redacts it in message and stack.
import { Logger } from '../../src/utils/logger';

test('Logger.error never prints a Telegram bot token', () => {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try {
    const err = new Error('request to https://api.telegram.org/bot123456:AAH-secret_Token/getMe failed');
    err.stack = `FetchError: request to https://api.telegram.org/bot123456:AAH-secret_Token/getMe failed\n    at x (y.js:1:1)`;
    Logger.error('send failed https://api.telegram.org/bot123456:AAH-secret_Token/sendPhoto', err);
  } finally {
    console.error = orig;
  }
  const out = lines.join('\n');
  assert.doesNotMatch(out, /AAH-secret_Token/);
  assert.match(out, /bot123456:\[REDACTED\]\/getMe/);
  assert.match(out, /bot123456:\[REDACTED\]\/sendPhoto/);
});
