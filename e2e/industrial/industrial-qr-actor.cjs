'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseProfileAccounts, roleCode, areaCode } = require('../qa-authentication/credential-parser.cjs');

function selectIndustrialQrActor(accounts) {
  const eligible = accounts.filter((account) => ['SUPERADMIN', 'ADMIN_GENERAL', 'ADMIN_GRAL', 'ADMIN'].includes(roleCode(account.role)) &&
    areaCode(account.area) === null && /^qa_/i.test(account.username || '') && account.password);
  const preferred = eligible.filter((account) => roleCode(account.role) === 'SUPERADMIN');
  const selected = preferred.length ? preferred : eligible;
  if (selected.length !== 1) throw new Error('A unique protected global QA QR actor is required.');
  return selected[0];
}

function loadIndustrialQrActor(localDataDir) {
  const root = fs.realpathSync(path.join(localDataDir, 'TraceFlow'));
  const file = path.join(root, 'qa-access-credentials', 'qa-manual-access.txt');
  const stat = fs.lstatSync(file);
  const real = fs.realpathSync(file);
  const relative = path.relative(root, real);
  if (!stat.isFile() || stat.isSymbolicLink() || !relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Protected QA QR actor source is invalid.');
  }
  return selectIndustrialQrActor(parseProfileAccounts(fs.readFileSync(real, 'utf8')));
}

function assertIndustrialQrActor(user, expectedRole) {
  const role = roleCode(user?.role?.code || user?.role);
  const area = areaCode(user?.area?.code || user?.role?.area?.code);
  const permissions = Array.isArray(user?.permissions) ? user.permissions.map((p) => String(p).toLowerCase()) : [];
  if (!Number(user?.id) || role !== roleCode(expectedRole) || area !== null ||
      !['qr.generate', 'qr.create'].some((p) => permissions.includes(p))) {
    throw new Error('Live global QA actor did not prove QR generation permission.');
  }
  return Object.freeze({ role, area, permission: permissions.includes('qr.generate') ? 'qr.generate' : 'qr.create' });
}

function assertWarehouseIndustrialQrActor(user) {
  const role = roleCode(user?.role?.code || user?.role);
  const area = areaCode(user?.area?.code || user?.role?.area?.code);
  const permissions = Array.isArray(user?.permissions) ? user.permissions.map((p) => String(p?.code || p).toLowerCase()) : [];
  if (!Number(user?.id) || !['ADMIN_ALM', 'ADMIN_ALMACEN'].includes(role) || area !== 'ALMACEN' ||
      !['qr.generate', 'qr.create'].some((p) => permissions.includes(p))) {
    throw new Error('Live warehouse QA actor did not prove own-area QR generation permission.');
  }
  return Object.freeze({ role, area, permission: permissions.includes('qr.generate') ? 'qr.generate' : 'qr.create' });
}

module.exports = { selectIndustrialQrActor, loadIndustrialQrActor, assertIndustrialQrActor, assertWarehouseIndustrialQrActor };
