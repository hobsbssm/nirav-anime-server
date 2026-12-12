'use strict';
/* Employee management + WhatsApp welcome tests (admin 1.1). */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nirav-staff-test-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';
delete process.env.WHATSAPP_TOKEN; delete process.env.WHATSAPP_PHONE_ID;
const { server } = require('../src/server');

let base, passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name, extra || ''); }
}
async function call(method, p, body, token) {
  const r = await fetch(base + p, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;

  await call('POST', '/api/admin/setup', { username: 'owner', email: 'o@example.com', password: 'test-password-123' });
  let r = await call('POST', '/api/admin/login', { username: 'owner', password: 'test-password-123' });
  const token = r.json.token;

  // create employee: full name, mobile (Yemen local), granular permissions, auto temp password
  r = await call('POST', '/api/admin/staff', {
    full_name: 'أحمد الموظف', username: 'ahmed', email: 'ahmed@example.com',
    mobile: '777123456', role: 'episode_manager', permissions: ['dashboard', 'episodes'],
  }, token);
  check('create employee with name/mobile/permissions', r.status === 201 &&
    r.json.full_name === 'أحمد الموظف' && r.json.mobile === '777123456' &&
    JSON.stringify(r.json.permissions) === '["dashboard","episodes"]', r.text);
  check('temp password generated + forced change', !!r.json.tempPassword && r.json.must_change_password === 1);
  const empId = r.json.id, tempPw = r.json.tempPassword;
  check('whatsapp wa.me link with Yemen country code + prefilled message',
    r.json.whatsapp.waMeUrl.startsWith('https://wa.me/967777123456?text=') &&
    decodeURIComponent(r.json.whatsapp.waMeUrl).includes('ahmed') &&
    decodeURIComponent(r.json.whatsapp.waMeUrl).includes(tempPw), r.text);
  check('cloud whatsapp honestly not configured', r.json.whatsapp.cloudConfigured === false && r.json.whatsapp.cloudSent === false);
  check('message warns not to share + first-login steps',
    /لا تشارك/.test(r.json.whatsapp.message) && /أول دخول/.test(r.json.whatsapp.message));

  // employee login with temp password -> blocked until change
  r = await call('POST', '/api/admin/login', { username: 'ahmed', password: tempPw });
  check('employee login + mustChangePassword flag', r.status === 200 && r.json.admin.mustChangePassword === true, r.text);
  const empToken = r.json.token;
  r = await call('GET', '/api/admin/dashboard', undefined, empToken);
  check('API blocked until password changed', r.status === 403 && r.json.error === 'must_change_password', r.text);
  r = await call('POST', '/api/admin/change-password',
    { currentPassword: tempPw, newPassword: 'ahmed-new-pass-123' }, empToken);
  check('employee changes password', r.status === 200, r.text);
  r = await call('POST', '/api/admin/login', { username: 'ahmed', password: 'ahmed-new-pass-123' });
  const empToken2 = r.json.token;
  r = await call('GET', '/api/admin/dashboard', undefined, empToken2);
  check('dashboard allowed after change (granular perm)', r.status === 200, r.text);
  r = await call('GET', '/api/admin/anime', undefined, empToken2);
  check('granular permissions deny anime section', r.status === 403, r.text);
  r = await call('GET', '/api/admin/episodes', undefined, empToken2);
  check('granular permissions allow episodes', r.status === 200, r.text);

  // edit fields + permissions
  r = await call('PUT', `/api/admin/staff/${empId}`,
    { full_name: 'أحمد المعدّل', mobile: '+967 777 999 888', permissions: ['dashboard', 'episodes', 'anime'] }, token);
  check('edit employee fields + permissions', r.status === 200 && r.json.full_name === 'أحمد المعدّل' &&
    r.json.permissions.includes('anime'), r.text);
  r = await call('GET', '/api/admin/anime', undefined, empToken2);
  check('permission toggle takes effect', r.status === 200, r.text);

  // suspend -> sessions revoked immediately
  r = await call('PUT', `/api/admin/staff/${empId}`, { active: 0 }, token);
  check('suspend employee', r.status === 200 && r.json.active === 0, r.text);
  r = await call('GET', '/api/admin/dashboard', undefined, empToken2);
  check('suspension revokes session immediately', r.status === 401, r.text);
  r = await call('POST', '/api/admin/login', { username: 'ahmed', password: 'ahmed-new-pass-123' });
  check('suspended cannot login', r.status === 401, r.text);

  // reactivate + whatsapp resend (new temp password)
  r = await call('PUT', `/api/admin/staff/${empId}`, { active: 1 }, token);
  check('reactivate employee', r.status === 200 && r.json.active === 1);
  r = await call('POST', `/api/admin/staff/${empId}/whatsapp`, {}, token);
  check('whatsapp resend issues NEW temp password + wa.me link',
    r.status === 200 && r.json.tempPassword && r.json.tempPassword !== tempPw &&
    r.json.whatsapp.waMeUrl.includes('wa.me/967777999888'), r.text);
  const tempPw2 = r.json.tempPassword;
  r = await call('POST', '/api/admin/login', { username: 'ahmed', password: 'ahmed-new-pass-123' });
  check('old password dead after resend', r.status === 401);
  r = await call('POST', '/api/admin/login', { username: 'ahmed', password: tempPw2 });
  check('new temp password works + forced change again',
    r.status === 200 && r.json.admin.mustChangePassword === true, r.text);

  // reset-password endpoint
  r = await call('POST', `/api/admin/staff/${empId}/reset-password`, {}, token);
  check('reset-password endpoint', r.status === 200 && !!r.json.tempPassword && !!r.json.whatsapp.waMeUrl, r.text);

  // list + audit (no password values in audit)
  r = await call('GET', '/api/admin/staff', undefined, token);
  check('staff list with allPermissions + whatsapp config flag',
    r.status === 200 && r.json.allPermissions.includes('ai') && r.json.whatsappCloudConfigured === false &&
    r.json.items.some((x) => x.username === 'ahmed' && x.full_name === 'أحمد المعدّل'), r.text);
  r = await call('GET', '/api/admin/audit?action=staff.', undefined, token);
  const acts = (r.json.items || []).map((x) => x.action);
  check('audit: create/update/suspend/reactivate/whatsapp',
    acts.includes('staff.create') && acts.includes('staff.update') && acts.includes('staff.suspend') &&
    acts.includes('staff.reactivate') && acts.includes('staff.whatsapp_send'), acts.join(','));
  check('audit never contains password values',
    !JSON.stringify(r.json).includes(tempPw) && !JSON.stringify(r.json).includes(tempPw2));

  // hard delete + protections
  r = await call('DELETE', '/api/admin/staff/1?hard=1', undefined, token);
  check('cannot delete yourself', r.status === 400, r.text);
  r = await call('DELETE', `/api/admin/staff/${empId}?hard=1`, undefined, token);
  check('hard delete employee', r.status === 200, r.text);
  r = await call('GET', '/api/admin/staff', undefined, token);
  check('employee gone after delete', !r.json.items.some((x) => x.username === 'ahmed'));

  // regression spot-checks
  r = await call('GET', '/api/admin/automation', undefined, token);
  check('automation intact', r.status === 200);
  r = await call('GET', '/api/public/homepage');
  check('public API intact', r.status === 200);

  console.log(`\nStaff tests: ${passed} passed, ${failed} failed`);
  server.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
