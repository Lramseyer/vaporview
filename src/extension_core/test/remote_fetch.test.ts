import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { fetchRemoteBytes } from '../remote_fetch';

async function withServer(
  handler: Parameters<typeof createServer>[1],
  run: (url: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('fetchRemoteBytes returns the response body', async () => {
  await withServer((_req, res) => { res.end('abc'); }, async (url) => {
    assert.deepEqual(await fetchRemoteBytes(url, {}), new Uint8Array([97, 98, 99]));
  });
});

test('fetchRemoteBytes rejects on an HTTP error status', async () => {
  await withServer((_req, res) => { res.statusCode = 500; res.end(); }, async (url) => {
    await assert.rejects(fetchRemoteBytes(url, {}), /status: 500/);
  });
});

test('fetchRemoteBytes gives up on a server that never answers', { timeout: 5000 }, async () => {
  await withServer(() => { /* accept the request and never respond */ }, async (url) => {
    await assert.rejects(fetchRemoteBytes(url, {}, 100), /Timed out after 100 ms/);
  });
});
