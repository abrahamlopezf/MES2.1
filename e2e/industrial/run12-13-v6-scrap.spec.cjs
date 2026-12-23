'use strict';

// Opt-in only. PREP and EXEC are separate, serialized operator actions.
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('@playwright/test');
const { parseProfileAccounts, roleCode, areaCode } = require('../qa-authentication/credential-parser.cjs');
const { assertAuthorizedLocalAppData } = require('./run07-production-change.provisioner.v3.cjs');
const { loadWarehouseAdminCredentials } = require('./run11-visible-runner.v2.cjs');
const { assertIndustrialTargetResponse, readIndustrialExpectedInstanceId } = require('./industrial-target-preflight.cjs');
const industrialGlobalSetup = require('./industrial-global-setup.v6.cjs');
const { loadMixApprover } = require('./run-mix-approver.v4.cjs');
const { loginVisible, apiGet } = require('./run12-13-mix-preparation.v6.cjs');
const { ownsActiveSession, loadIncomingSupervisor } = require('./run12-13-active-supervisor.v1.cjs');
const { prepareProtectedScenario, executeProtectedScenario } = require('./run12-13-v6-execution.cjs');
const { API_ORIGIN } = require('./run12-13-scrap.v6.cjs');

function readAccounts(relativePath) {
  const local = fs.realpathSync(process.env.LOCALAPPDATA);
  const file = path.join(local, 'TraceFlow', relativePath);
  const stat = fs.lstatSync(file);
  const resolved = fs.realpathSync(file);
  const rel = path.relative(path.join(local, 'TraceFlow'), resolved);
  if (!stat.isFile() || stat.isSymbolicLink() || !rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Protected account source is outside the authorized local store.');
  }
  return parseProfileAccounts(fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, ''));
}
function findActor(role, area) {
  const accounts = readAccounts(path.join('qa-industrial', 'industrial-accounts.env'));
  const prefix = role === 'SUP_ALM' ? /^qa_/i : /^qa_release_/i;
  const matches = accounts.filter((a) => roleCode(a.role) === role && areaCode(a.area) === area && prefix.test(a.username || '') && a.password);
  if (matches.length !== 1) throw new Error(`A unique protected ${role}/${area} account is required.`);
  return matches[0];
}
function findApprover() {
  return loadMixApprover(process.env.LOCALAPPDATA);
}

test('Industrial synthetic scrap preparation or execution', async ({ browser, page }) => {
  const runId = process.env.TRACEFLOW_RUN12_13_RUN;
  const mode = process.env.TRACEFLOW_RUN12_13_MODE;
  test.skip(!['RUN-12', 'RUN-13'].includes(runId) || !['PREP', 'EXEC'].includes(mode), 'Explicit run and mode required.');
  if (process.env.TRACEFLOW_RUN12_13_V6_REVIEWED !== '1') throw new Error('Reviewed V6 execution required.');
  if (process.env.TRACEFLOW_INDUSTRIAL_WRITE_LEASE !== runId) throw new Error('The exclusive industrial writer lease is required.');
  if (mode === 'PREP' && process.env.TRACEFLOW_RUN12_13_PREP_REVIEWED !== '1') throw new Error('Reviewed preparation is required.');
  if (mode === 'EXEC' && process.env.TRACEFLOW_RUN12_13_EXECUTION_REVIEWED !== '1') throw new Error('Reviewed execution is required.');
  assertAuthorizedLocalAppData(process.env.LOCALAPPDATA);
  const expectedInstanceId = readIndustrialExpectedInstanceId();
  const health = await page.request.get(`${API_ORIGIN}/api/health/test-target`, { timeout: 10000 });
  assertIndustrialTargetResponse(health.status(), await health.json(), expectedInstanceId);
  await industrialGlobalSetup();
  let processPage = page;
  let incomingContext;
  let adminContext;
  let stockContext;
  try {
    const supervisor = findActor('SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const initialUser = await loginVisible(page, supervisor, 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
    const session = await apiGet(page, '/api/extrusion/shifts/session/active');
    if (!ownsActiveSession(session, initialUser.id)) {
      const incoming = loadIncomingSupervisor(process.env.LOCALAPPDATA, expectedInstanceId);
      incomingContext = await browser.newContext();
      processPage = await incomingContext.newPage();
      const incomingUser = await loginVisible(processPage, incoming, 'SUPERVISOR_EXTRUSION', 'EXTRUSION');
      const current = await apiGet(processPage, '/api/extrusion/shifts/session/active');
      if (!ownsActiveSession(current, incomingUser.id) || Number(current.id) !== Number(session?.id) || Number(incomingUser.id) === Number(initialUser.id)) {
        throw new Error('Neither approved TEST_ONLY supervisor owns the same live, unexpired, non-handoff shift.');
      }
    }
    if (mode === 'EXEC') {
      await executeProtectedScenario({ runId, page: processPage });
      return;
    }
    const admin = loadWarehouseAdminCredentials(path.join(process.env.LOCALAPPDATA, 'TraceFlow', 'qa-industrial'));
    const stock = findActor('SUP_ALM', 'ALMACEN');
    const approver = findApprover();
    adminContext = await browser.newContext();
    stockContext = await browser.newContext();
    const adminPage = await adminContext.newPage();
    const stockPage = await stockContext.newPage();
    await Promise.all([loginVisible(adminPage, admin, 'ADMIN_ALM', 'ALMACEN'), loginVisible(stockPage, stock, 'SUP_ALM', 'ALMACEN')]);
    await prepareProtectedScenario({ runId, adminPage, processPage, stockPage, approver });
  } finally { await Promise.all([incomingContext, adminContext, stockContext].filter(Boolean).map(context => context.close())); }
});
