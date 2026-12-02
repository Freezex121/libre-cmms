// Libre CMMS - Copyright (C) 2026 CreativeMed LLC
// SPDX-License-Identifier: AGPL-3.0-or-later
'use strict';
// Nuvolo-rule PM compliance: a PM counts when it closed inside the period, or when
// it is parked in a state that documents why the device could not be inspected.
// Anything else is untouched and scores zero. Added on top of the stock report.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'libre-compliance-'));
process.env.LIBRE_DATA_DIR = dir;
process.env.LIBRE_CONFIG = path.join(dir, 'none.json');
const { handle, db } = require('../server/server');

let base; let cookie = '';
async function api(method, url, body) {
  const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', 'X-Libre': '1', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const text = await res.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

test('Nuvolo-rule compliance reports', async (t) => {
  const server = http.createServer(handle);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  assert.equal((await api('POST', '/api/setup', { username: 'admin', full_name: 'Admin User', password: 'Password123', sample_data: true, email: 'admin@example.org' })).status, 200);
  assert.equal((await api('POST', '/api/auth/login', { username: 'admin', password: 'Password123' })).status, 200);

  const from = '2026-01-01'; const to = '2026-12-31';
  const wos = db.prepare(`SELECT * FROM work_orders WHERE pm_schedule_id IS NOT NULL AND status <> 'Cancelled' ORDER BY id`).all();
  assert.ok(wos.length >= 5, 'sample data carries PM work orders');
  const set = (id, fields) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE work_orders SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map(k => fields[k]), id);
  };
  // Force every PM into a batch inside the range so the arithmetic is exact.
  for (const w of wos) set(w.id, { due_date: '2026-06-15', completed_at: null, unable_to_locate: 0, vendor_id: null });

  const [performed, blocked, utl, untouched, cancelled] = wos;
  set(performed.id, { status: 'Closed', completed_at: '2026-06-14T09:00:00' });
  set(blocked.id, { status: 'Awaiting Parts' });
  set(utl.id, { status: 'Open', unable_to_locate: 1 });
  set(untouched.id, { status: 'Open' });
  if (cancelled) set(cancelled.id, { status: 'Cancelled' });
  for (const w of wos.slice(5)) set(w.id, { status: 'Completed', completed_at: '2026-06-30T12:00:00' });

  await t.test('documented-block report counts a close and a documented block, not an untouched PM', async () => {
    const r = await api('GET', `/api/reports/pm_compliance_documented?from=2026-06-01&to=2026-06-30`);
    assert.equal(r.status, 200);
    const tot = r.data.rows.reduce((a, x) => ({
      scheduled: a.scheduled + x.scheduled, performed: a.performed + x.performed,
      blocked: a.blocked + x.blocked, untouched: a.untouched + x.untouched,
    }), { scheduled: 0, performed: 0, blocked: 0, untouched: 0 });
    assert.equal(tot.scheduled, wos.length - (cancelled ? 1 : 0), 'cancelled PMs drop out of the denominator');
    assert.equal(tot.blocked, 2, 'awaiting parts and unable to locate both count as documented blocks');
    assert.equal(tot.performed, 1 + Math.max(0, wos.length - 5), 'closes inside the month are performed');
    assert.equal(tot.untouched, wos.length - (cancelled ? 1 : 0) - tot.performed - tot.blocked);
    const row = r.data.rows[0];
    assert.ok(Math.abs(row.compliance_pct - Math.round(100 * (row.performed + row.blocked) / row.scheduled * 100) / 100) < 0.01);
  });

  await t.test('untouched PMs are listed with a plain-language reason', async () => {
    const r = await api('GET', `/api/reports/pm_not_counted?from=2026-06-01&to=2026-06-30`);
    assert.equal(r.status, 200);
    const numbers = r.data.rows.map(x => x.wo_number);
    assert.ok(numbers.includes(untouched.wo_number), 'untouched PM appears');
    assert.ok(!numbers.includes(performed.wo_number), 'a closed PM does not appear');
    assert.ok(!numbers.includes(blocked.wo_number), 'a documented block does not appear');
    assert.ok(!numbers.includes(utl.wo_number), 'an unable-to-locate PM does not appear');
    const row = r.data.rows.find(x => x.wo_number === untouched.wo_number);
    assert.match(row.reason, /Not started/i);
  });

  await t.test('dashboard exposes the same rule for the current month', async () => {
    const d = await api('GET', '/api/dashboard');
    assert.equal(d.status, 200);
    const k = d.data.kpi || d.data;
    assert.ok('pm_documented_pct' in k, 'dashboard carries the documented-block KPI');
    assert.equal(typeof k.pm_documented_untouched, 'number');
  });
});
