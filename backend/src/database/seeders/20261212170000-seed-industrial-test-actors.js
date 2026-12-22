'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bcrypt = require('bcrypt');

const DATABASE = 'sistema_enterprise_qa_industrial_disposable';
const RUNTIME = 'traceflow_test_disposable_app';
const MIGRATOR = 'traceflow_test_disposable_migrator';
const ACTORS = Object.freeze([
  { username:'qa_release_supervisor_almacen', role:'SUP_ALM', area:'ALMACEN' },
  { username:'qa_release_supervisor_extrusion', role:'SUPERVISOR_EXTRUSION', area:'EXTRUSION' },
  { username:'qa_release_admin_telares', role:'ADMIN_TELARES', area:'TELARES' },
  { username:'qa_release_supervisor_telares', role:'SUPERVISOR_TELARES', area:'TELARES' },
  { username:'qa_release_operator_telares', role:'OPERADOR_TELARES', area:'TELARES' },
  { username:'qa_release_admin_laminado', role:'ADMIN_LAMINADO', area:'LAMINADO' },
  { username:'qa_release_supervisor_laminado', role:'SUPERVISOR_LAMINADO', area:'LAMINADO' },
  { username:'qa_release_operator_laminado', role:'OPERADOR_LAMINADO', area:'LAMINADO' },
  { username:'qa_release_admin_liner_globo', role:'ADMIN_GLOBO', area:'GLOBO' },
  { username:'qa_release_supervisor_liner_globo', role:'SUPERVISOR_GLOBO', area:'GLOBO' },
  { username:'qa_release_operator_liner_globo', role:'OPERADOR_GLOBO', area:'GLOBO' },
  { username:'qa_release_admin_corte', role:'ADMIN_CORTE', area:'CORTE' },
]);

async function assertExactTarget(sequelize) {
  if (process.env.APP_ENV !== 'test' || process.env.DB_TEST_PROFILE !== 'industrial-disposable') throw new Error('TEST_ONLY actor seeder requires the explicit industrial-disposable profile.');
  const [[target]] = await sequelize.query(`select current_database() database,current_user role,host(inet_server_addr()) host,inet_server_port() port,pg_get_userbyid(d.datdba) owner,r.rolsuper,r.rolcreatedb,r.rolcreaterole,coalesce((select marker_value from public.traceflow_test_environment where marker_key='profile'),'') marker,(select count(*) from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and not t.tgisinternal and t.tgname like 'trg_qa_no_%') guard_count from pg_database d join pg_roles r on r.rolname=current_user where d.datname=current_database()`);
  if (!target || target.database !== DATABASE || target.role !== MIGRATOR || target.host !== '127.0.0.1' || Number(target.port)!==5432 || target.owner!==MIGRATOR || target.rolsuper || target.rolcreatedb || target.rolcreaterole || target.marker!=='traceflow-qa-industrial-disposable-v1' || Number(target.guard_count)!==60) throw new Error('TEST_ONLY actor seeder refused: target identity or protections differ.');
  const [[runtime]] = await sequelize.query(`select has_database_privilege(:runtime,current_database(),'CONNECT') can_connect,has_database_privilege(:runtime,current_database(),'CREATE') can_create,has_database_privilege(:runtime,current_database(),'TEMP') can_temp,exists(select 1 from pg_auth_members m join pg_roles r on r.oid=m.roleid where r.rolname=:runtime and m.roleid<>(select oid from pg_roles where rolname=:runtime)) has_membership`,{replacements:{runtime:RUNTIME}});
  if (!runtime.can_connect || runtime.can_create || runtime.can_temp || runtime.has_membership) throw new Error('TEST_ONLY actor seeder refused: runtime ACL differs from least-privilege target.');
}
function credentialRecord(actor,password) {
  const areaName = ({ALMACEN:'Almacén',EXTRUSION:'Extrusión',TELARES:'Telares',LAMINADO:'Laminado',GLOBO:'Liner/Globo',CORTE:'Corte'})[actor.area];
  return [`Rol: ${actor.role}`,`Área: QA TEST_ONLY ${areaName} (${actor.area})`,`Área (código): ${actor.area}`,`Usuario: ${actor.username}`,`Contraseña local vigente: ${password}`].join('\n');
}
module.exports = {
  async up(queryInterface) {
    const { sequelize } = queryInterface;
    await assertExactTarget(sequelize);
    const dir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(),'AppData','Local'),'TraceFlow','qa-industrial');
    fs.mkdirSync(dir,{recursive:true});
    const credentialPath=path.join(dir,'industrial-accounts.env');
    const existing = await sequelize.query('SELECT username, role_id, is_active FROM public.users WHERE username IN (:usernames)',{replacements:{usernames:ACTORS.map(a=>a.username)}}).then(([rows])=>rows);
    if (existing.length) {
      if (existing.length===ACTORS.length && fs.existsSync(credentialPath)) return;
      throw new Error('TEST_ONLY account set already exists but is incomplete or has no protected credential file; no passwords were reset.');
    }
    if (fs.existsSync(credentialPath)) throw new Error('Protected TEST_ONLY credential file exists without matching accounts; no overwrite attempted.');
    const [areaRows]=await sequelize.query('SELECT id,code FROM public.areas WHERE code IN (:codes) AND is_active=true AND description LIKE \'TEST_ONLY:%\'',{replacements:{codes:[...new Set(ACTORS.map(a=>a.area))]}});
    const areaIds=new Map(areaRows.map(a=>[a.code,Number(a.id)]));
    if (areaIds.size!==new Set(ACTORS.map(a=>a.area)).size) throw new Error('A TEST_ONLY process area is missing or not active.');
    const [roleRows]=await sequelize.query('SELECT id,code,area_id,is_active,deleted_at FROM public.roles WHERE code IN (:codes)',{replacements:{codes:[...new Set(ACTORS.map(a=>a.role))]}});
    const roles=new Map(roleRows.map(r=>[r.code,r]));
    for (const actor of ACTORS) {
      const role=roles.get(actor.role);
      if (!role || !role.is_active || role.deleted_at) throw new Error('An existing authorized area role is missing or inactive: '+actor.role+'.');
      const expectedArea=areaIds.get(actor.area);
      if (role.area_id!=null && Number(role.area_id)!==expectedArea) throw new Error('Existing role area conflicts with its QA process: '+actor.role+'.');
    }
    const now = new Date();
    const generated=[];
    for (const actor of ACTORS) generated.push({...actor,password:crypto.randomBytes(32).toString('base64url')});
    const records=[];
    const temporaryPath=path.join(dir,'.industrial-accounts-'+crypto.randomUUID()+'.tmp');
    try {
      await sequelize.transaction(async transaction=>{
        for (const actor of ACTORS) {
          const role=roles.get(actor.role);
          const areaId=areaIds.get(actor.area);
          if (role.area_id==null) await sequelize.query(`UPDATE public.roles SET area_id=:areaId,description=CASE WHEN description LIKE 'TEST_ONLY:%' THEN description ELSE 'TEST_ONLY: synthetic QA binding for existing role profile.' END,updated_at=NOW() WHERE id=:roleId AND area_id IS NULL`,{replacements:{areaId,roleId:role.id},transaction});
        }
        for (const actor of generated) {
          const role=roles.get(actor.role);
          const passwordHash=await bcrypt.hash(actor.password,12);
          const [inserted]=await sequelize.query(`INSERT INTO public.users(first_name,last_name,email,username,password_hash,role_id,is_active,must_change_password,created_at,updated_at) VALUES (:firstName,:lastName,:email,:username,:hash,:roleId,true,false,NOW(),NOW()) RETURNING id`,{replacements:{firstName:'QA TEST_ONLY',lastName:actor.role,email:actor.username+'@traceflow.invalid',username:actor.username,hash:passwordHash,roleId:role.id},transaction});
          if(inserted.length!==1) throw new Error('Synthetic actor insertion did not return one account.');
          records.push(credentialRecord(actor,actor.password));
        }
        const verify=await sequelize.query(`SELECT count(*)::int count FROM public.users u JOIN public.roles r ON r.id=u.role_id JOIN public.areas a ON a.id=r.area_id WHERE u.username IN (:usernames) AND u.is_active=true AND u.must_change_password=false AND a.code IN (:areas)`,{replacements:{usernames:ACTORS.map(a=>a.username),areas:[...new Set(ACTORS.map(a=>a.area))]},transaction}).then(([rows])=>rows[0]);
        if(Number(verify.count)!==ACTORS.length) throw new Error('Synthetic actor postcondition failed.');
      });
      const body=generated.map((actor,index)=>credentialRecord(actor,actor.password)).join('\n\n')+'\n';
      fs.writeFileSync(temporaryPath,body,{encoding:'utf8',mode:0o600,flag:'wx'});
      fs.renameSync(temporaryPath,credentialPath);
    } catch(error) {
      if(fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
      throw error;
    }
    console.log('TEST_ONLY synthetic accounts prepared: '+ACTORS.length+' existing roles; credentials saved to the local protected QA-industrial file.');
  },
  async down() { throw new Error('TEST_ONLY accounts are retained; restore the isolated QA industrial database from its verified snapshot.'); },
};
Object.defineProperty(module.exports,'__test',{enumerable:false,value:{DATABASE,RUNTIME,MIGRATOR,ACTORS,credentialRecord,assertExactTarget}});
