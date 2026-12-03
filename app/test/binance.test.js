// Stream watchdog: a connection that stops sending without closing (laptop sleep, network change) is reopened.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';

const turn = () => new Promise((r) => setImmediate(r));

test('a silent connection that never closes is dropped and opened again', { timeout: 10_000 }, async () => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  process.env.BINANCE_WS_URL = `ws://127.0.0.1:${server.address().port}`; // read when binance.js loads
  const { createStream } = await import('../src/binance.js');

  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  const warn = mock.method(console, 'warn', () => {});
  let opens = 0;
  const stream = createStream(['btcusdt@aggTrade'], { onOpen: () => opens++, onKline() {}, onTicker() {}, onTrade() {} });
  const [[first]] = await Promise.all([once(server, 'connection'), stream.start()]);
  while (!opens) await turn();

  // The server stays silent and keeps the socket open: like a half-open TCP connection after sleep.
  const dropped = once(first, 'close');
  mock.timers.tick(70_000);
  await dropped;
  assert.match(String(warn.mock.calls[0].arguments[0]), /stream silent for 70 s/);
  let reopened = false;
  server.once('connection', () => { reopened = true; });
  while (!reopened) { // the reconnect delay, once the client has handled its close
    mock.timers.tick(1000);
    await turn();
  }
  while (opens < 2) await turn();

  // Clean up: the client's next reconnect must land on a fake timer, which reset() then drops.
  const warned = warn.mock.callCount();
  server.close();
  for (const c of server.clients) c.terminate();
  while (warn.mock.callCount() === warned) await turn();
  mock.timers.reset();
  warn.mock.restore();
});
