// Libre CMMS - Copyright (C) 2026 CreativeMed LLC
// SPDX-License-Identifier: AGPL-3.0-or-later
'use strict';
// Regression: a request target of "//" parses as a protocol-relative URL and used
// to throw inside the request handler, killing the server process. It must be a
// 400 and the server must keep serving.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'libre-robust-'));
process.env.LIBRE_DATA_DIR = dir;
process.env.LIBRE_CONFIG = path.join(dir, 'none.json');
const { handle, db } = require('../server/server');

// Raw socket: the HTTP client normalizes "//", the wire does not.
const CRLF = String.fromCharCode(13, 10);
const raw = (port, target) => new Promise((resolve, reject) => {
  const sock = net.connect(port, '127.0.0.1', () => {
    sock.write('GET ' + target + ' HTTP/1.1' + CRLF + 'Host: localhost' + CRLF + 'Connection: close' + CRLF + CRLF);
  });
  let buf = '';
  sock.on('data', d => { buf += d; });
  sock.on('end', () => resolve({ status: Number((buf.match(/^HTTP\/1\.1 (\d+)/) || [])[1]), body: buf }));
  sock.on('error', reject);
});

test('malformed request target does not take the server down', async (t) => {
  const server = http.createServer(handle);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  t.after(() => { server.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  // "//" and "///" resolve to an empty host and are rejected; "//foo" parses as a
  // host with an empty path. Neither may throw.
  for (const target of ['//', '///']) {
    const r = await raw(port, target);
    assert.equal(r.status, 400, `${target} is rejected`);
  }
  const odd = await raw(port, '//foo');
  assert.ok(odd.status < 500, 'a protocol-relative target does not fault the handler');
  const health = await raw(port, '/api/health');
  assert.equal(health.status, 200, 'server still answers after malformed targets');
  assert.match(health.body, /"ok":true/);
});
