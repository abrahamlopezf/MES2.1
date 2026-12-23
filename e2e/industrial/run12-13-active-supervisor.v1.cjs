'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseCredentialAssignments, roleCode, areaCode } = require('../qa-authentication/credential-parser.cjs');

function ownsActiveSession(session, userId) {
  return session?.status === 'ABIERTO' && Number.isInteger(Number(session.id)) && Number(session.id) > 0 &&
    Number.isInteger(Number(userId)) && Number(userId) > 0 && Number(session.supervisor_id || session.supervisor?.id) === Number(userId) &&
    !session.handoff_ready_at && session.is_expired === false;
}

function loadIncomingSupervisor(localDataDir, expectedInstanceId) {
  const store = fs.realpathSync(path.join(localDataDir, 'TraceFlow', 'qa-industrial'));
  const local = fs.realpathSync(localDataDir);
  const file = path.join(store, 'run16-handoff-supervisor.env');
  const stat = fs.lstatSync(file);
  const real = fs.realpathSync(file);
  const relative = path.relative(local, store);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !stat.isFile() || stat.isSymbolicLink() || path.dirname(real) !== store) {
    throw new Error('Protected incoming supervisor source is outside the authorized store.');
  }
  const source = fs.readFileSync(real, 'utf8').replace(/^\uFEFF/, '');
  const fields = parseCredentialAssignments(source);
  const instance = /^DB_TEST_INSTANCE_ID\s*=\s*([a-f0-9-]{36})\s*$/im.exec(source)?.[1];
  const account = { username: fields.get('QA_USERNAME'), password: fields.get('QA_PASSWORD'),
    role: roleCode(fields.get('QA_ROLE')), area: areaCode(fields.get('QA_AREA')) };
  if (instance !== expectedInstanceId || !/^ACCOUNT_PURPOSE\s*=\s*TEST_ONLY_RUN16_INCOMING_SUPERVISOR\s*$/im.test(source) ||
      account.username !== 'qa_run16_supervisor_extrusion_incoming' || account.password?.length < 32 ||
      account.role !== 'SUPERVISOR_EXTRUSION' || account.area !== 'EXTRUSION') {
    throw new Error('Protected incoming supervisor does not match the approved TEST_ONLY identity.');
  }
  return account;
}

module.exports = { ownsActiveSession, loadIncomingSupervisor };
