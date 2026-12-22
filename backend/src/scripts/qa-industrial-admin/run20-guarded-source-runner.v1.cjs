'use strict';

// Fail-closed orchestration contract. The caller supplies a client already
// pinned by the existing industrial target guard. Queries here are SELECT-only.
const preflight = require('./run20-source-fixture-preflight.v1.cjs');
const crypto = require('node:crypto');
const run20v2 = require('./run20-source-fixture-contract.v2.cjs');
const run20v9 = require('./industrial-run20-fixture-extension.v9.cjs');

const READS = Object.freeze({
  unit: `SELECT id, code, is_active FROM public.material_units WHERE code = $1 AND is_active = TRUE`,
  sourceQr: `SELECT q.id, q.qr_code, q.batch_id, q.status, q.is_active, q.entity_id, q.used_at,
                    b.batch_code, b.status AS batch_status, b.notes AS batch_notes
               FROM public.qr_codes q JOIN public.qr_batches b ON b.id = q.batch_id
              WHERE q.qr_code = $1`,
  sourceArea: `SELECT id, code, is_active FROM public.areas WHERE code = $1 AND is_active = TRUE`,
  collisions: `SELECT 'material_families' AS table_name, code AS natural_key FROM public.material_families WHERE code=$1
               UNION ALL SELECT 'material_codes',code FROM public.material_codes WHERE code=$2
               UNION ALL SELECT 'materials',internal_code FROM public.materials WHERE internal_code=$3
               UNION ALL SELECT 'pti_products',code FROM public.pti_products WHERE code=ANY($4::text[])
               UNION ALL SELECT 'production_boms',code FROM public.production_boms WHERE code=$5
               UNION ALL SELECT 'laminado_specifications',code FROM public.laminado_specifications WHERE code=$6
               UNION ALL SELECT 'viajero_rolls',roll_code FROM public.viajero_rolls WHERE roll_code=$7
               UNION ALL SELECT 'traceable_items',reference_folio FROM public.traceable_items WHERE reference_folio=$7`,
  subarea: `SELECT id,nomenclature,is_active FROM public.subareas WHERE nomenclature=$1 AND is_active=TRUE`,
  activeLaminadoSpecifications: `SELECT COUNT(*)::int AS count FROM public.laminado_specifications WHERE is_active=TRUE`,
  loom: `SELECT id, code, is_active, status, current_bom_id, current_wip_kg, current_spools_count,
                total_rolls_produced, active_warp_rack_id, active_weft_rack_id
           FROM public.looms WHERE id = $1`,
  loomRuns: `SELECT COUNT(*)::int AS count FROM public.loom_runs WHERE loom_id = $1 AND status IN ('INICIADO','EN_PROCESO','ACTIVO')`,
  loomQueues: `SELECT COUNT(*)::int AS count FROM public.viajero_rolls WHERE loom_id = $1 AND status IN ('EN_PROCESO','PENDIENTE')`,
  loomRolls: `SELECT COUNT(*)::int AS count FROM public.viajero_rolls WHERE loom_id = $1`,
});

function requireOne(result, label) {
  if (result?.rowCount !== 1) throw Object.assign(new Error(`RUN-20 preflight missing ${label}`), { code: 'RUN20_FK_MISSING' });
  return result.rows[0];
}
async function resolvePrerequisites(client, { plan, parentV8, fixture, qrArtifact }) {
  if (!client || typeof client.query !== 'function') throw new TypeError('A pinned PostgreSQL client is required.');
  const f = fixture.fixtureValues || fixture;
  const sourceBinding = qrArtifact?.sourceRoll;
  if (qrArtifact?.testOnly !== true || qrArtifact?.runId !== 'RUN-20' ||
      sourceBinding?.fixtureQrRef !== f.sourceRoll.qrRef || !Number.isSafeInteger(Number(sourceBinding?.qrCodeId)) ||
      typeof sourceBinding?.qrCode !== 'string' || !sourceBinding.qrCode ||
      qrArtifact?.batches?.sourceRoll?.area !== 'TELARES' || Number(qrArtifact?.warehouseReaderId) === Number(qrArtifact?.creatorUserId)) {
    throw Object.assign(new Error('RUN-20 needs a sealed official TEST_ONLY QR binding for the exact source plan.'), { code: 'RUN20_QR_ARTIFACT_INVALID' });
  }
  const unit = requireOne(await client.query(READS.unit, ['KG']), 'active KG unit');
  const qr = requireOne(await client.query(READS.sourceQr, [sourceBinding.qrCode]), 'official source QR');
  if (qr.status !== 'GENERATED' || qr.is_active !== true || qr.entity_id != null || qr.used_at != null ||
      qr.batch_status !== 'CREATED' || !String(qr.batch_notes || '').includes('TEST_ONLY') ||
      Number(qr.id) !== Number(sourceBinding.qrCodeId)) {
    throw Object.assign(new Error('RUN-20 source QR must be virgin and issued by an official TEST_ONLY batch.'), { code: 'RUN20_QR_NOT_VIRGIN' });
  }
  const sourceArea = requireOne(await client.query(READS.sourceArea, [f.sourceRoll.originAreaCode || 'TELARES']), 'active source area');
  const destination = requireOne(await client.query(READS.sourceArea, [f.sourceRoll.custodyAreaCode]), 'active custody area');
  const subarea = requireOne(await client.query(READS.subarea, ['TR']), 'active TELARES_ROLLO subarea');
  const activeSpecsResult = await client.query(READS.activeLaminadoSpecifications);
  const activeLaminadoSpecificationCount = Number(activeSpecsResult.rows?.[0]?.count);
  const collisionResult = await client.query(READS.collisions, [f.recipeWip.materialFamilyCode, f.recipeWip.materialCatalogCode,
    f.recipeWip.materialInternalCode, [f.sourcePti.code, f.specification.outputPtiCode], f.inputBom.code,
    f.specification.code, f.sourceRoll.sourceRef]);
  if (collisionResult.rowCount !== 0) throw Object.assign(new Error('RUN-20 one or more of the eight TEST_ONLY catalog keys already exists.'), { code: 'RUN20_NATURAL_KEY_COLLISION' });
  if (f.sourceRoll.custodyAreaCode !== 'LAMINADO' || sourceArea.id === destination.id) {
    throw Object.assign(new Error('RUN-20 custody areas must be distinct and destination must be Laminado.'), { code: 'RUN20_AREA_INVALID' });
  }
  const expectedLoom = parentV8?.document?.inserted?.looms?.[0];
  if (!expectedLoom) throw Object.assign(new Error('RUN-20 exact V8 TEST_ONLY loom reference is missing.'), { code: 'RUN20_LOOM_NOT_IDLE' });
  const loom = requireOne(await client.query(READS.loom, [expectedLoom.id]), 'sealed V8 TEST_ONLY loom');
  const [runs, queues, rolls] = await Promise.all([
    client.query(READS.loomRuns, [loom.id]), client.query(READS.loomQueues, [loom.id]), client.query(READS.loomRolls, [loom.id]),
  ]);
  const readback = { ...plan.readOnlyReadback, activeLaminadoSpecificationCount, testOnlyLoom: loom,
    loomActiveRunCount: Number(runs.rows?.[0]?.count), loomOpenQueueCount: Number(queues.rows?.[0]?.count),
    loomExistingRollCount: Number(rolls.rows?.[0]?.count), testOnlyLoomReadOnly: true };
  const eligibility = preflight.assertRun20ReadOnlyPreflight(readback, parentV8);
  return Object.freeze({ eligibility, unit, sourceQr: qr, sourceQrBinding: sourceBinding, sourceArea, custodyArea: destination, subarea,
    activeLaminadoSpecificationCount, loom: Object.freeze(loom), noWritesPerformed: true });
}

async function runGuardedSourceFixture({ client, plan, parentV8, fixturePlan, qrArtifact, verifyBefore, verifyAfter }) {
  const prerequisites = await resolvePrerequisites(client, { plan, parentV8, fixture: fixturePlan, qrArtifact });
  return insertRun20TenRows(client, { fixturePlan, parentV8, prerequisites, verifyBefore, verifyAfter });
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
function sha256(value) { return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex'); }
const INSERT_SQL = Object.freeze({
  material_families: `INSERT INTO public.material_families (code,name,description,is_active,created_at,updated_at) VALUES($1,$2,$3,TRUE,NOW(),NOW()) RETURNING *`,
  material_codes: `INSERT INTO public.material_codes (code,name,description,is_active,created_at,updated_at) VALUES($1,$2,$3,TRUE,NOW(),NOW()) RETURNING *`,
  materials: `INSERT INTO public.materials (family_id,material_code_id,internal_consecutive,internal_code,name,description,base_unit_id,stock_unit_id,traceability_level,minimum_stock,status,is_active,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7,'UNIT',0,'ACTIVE',TRUE,NOW(),NOW()) RETURNING *`,
  pti_products: `INSERT INTO public.pti_products (code,name,specifications,extrusion_machine_number,extrusion_machine_id,telares_subarea_code,tape_type,color,denier,tape_count,tape_count_tolerance,tape_width_mm,transformed_cost_index,unit_weight_kg,empty_spool_weight_kg,unit_weight_includes_spool_tare,unit_price,formula_id,material_id,is_active,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,0,$17,$18,TRUE,NOW(),NOW()) RETURNING *`,
  production_boms: `INSERT INTO public.production_boms (code,name,subarea_id,product_kind,output_color,output_width_value,output_width_unit,output_weight_kg,is_provisional,description,target_width_cm,target_weight_g_per_m,output_product_name,expected_output_quantity,expected_output_unit,standard_output_meters,default_route,allowed_routes,fabric_type,tape_color,is_active,created_at,updated_at) VALUES($1,$2,$3,'ROLLO_TELA',$4,150,'CM',$5,FALSE,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,'PLANA','N/A',TRUE,NOW(),NOW()) RETURNING *`,
  production_bom_items: `INSERT INTO public.production_bom_items (bom_id,role,pti_product_id,material_id,ratio_percentage,consumption_g_per_m,consumption_per_meter,consumption_per_meter_unit,required_quantity,required_unit,notes,created_at,updated_at) VALUES($1,'AMBOS',$2,NULL,100,200,NULL,'KG',$3,'KG',$4,NOW(),NOW()) RETURNING *`,
  laminated_specs: `INSERT INTO public.laminado_specifications (code,output_pti_code,configuration_status,is_catalog_master,name,description,lamination_type,target_width_cm,coating_grammage_g_per_m2,output_product_name,expected_output_quantity,expected_output_unit,standard_output_meters,standard_waste_percentage,cost_transformation_index,loom_roll_requirements,is_active,created_at,updated_at) VALUES($1,$2,'APROBADA',FALSE,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1,'{}'::jsonb,TRUE,NOW(),NOW()) RETURNING *`,
  laminated_materials: `INSERT INTO public.laminado_specification_materials (laminado_spec_id,material_id,quantity,unit,notes,created_at,updated_at) VALUES($1,$2,$3,$4,$5,NOW(),NOW()) RETURNING *`,
  viajero_rolls: `INSERT INTO public.viajero_rolls
    (qr_code,virgin_qr_code_id,roll_code,loom_id,bom_id,product_kind,meters,weight_kg,width_cm,grammage_g_per_m,
     route,current_stage,next_allowed_stage,stages_history,status,is_active)
    VALUES($1,$2,$3,$4,$5,'ROLLO_TELA',$6,$7,$8,$9,$10::jsonb,$11,$12,$13::jsonb,'DISPONIBLE',TRUE) RETURNING *`,
  traceable_items: `INSERT INTO public.traceable_items
    (qr_code_id,item_type,product_name,origin_area_id,current_area_id,quantity_initial,quantity_current,unit,status,
     reference_folio,metadata,notes,created_by)
    VALUES($1,'FINISHED_PRODUCT',$2,$3,$3,$4,$4,'KG','DISPONIBLE',$5,$6::jsonb,$7,NULL) RETURNING *`,
});
const SOURCE_COLUMNS = Object.freeze({
  viajero_rolls: Object.freeze(['qr_code','virgin_qr_code_id','roll_code','loom_id','bom_id','product_kind','meters','weight_kg','width_cm','grammage_g_per_m','route','current_stage','next_allowed_stage','stages_history','status','is_active']),
  traceable_items: Object.freeze(['qr_code_id','item_type','product_name','origin_area_id','current_area_id','quantity_initial','quantity_current','unit','status','reference_folio','metadata','notes','created_by']),
});

async function insertRun20TenRows(client, { fixturePlan, parentV8, prerequisites, verifyBefore, verifyAfter }) {
  run20v2.assertPlan(fixturePlan);
  if (!prerequisites?.eligibility?.eligibleForInsertPreflight || prerequisites.noWritesPerformed !== true ||
      typeof verifyBefore !== 'function' || typeof verifyAfter !== 'function') {
    throw Object.assign(new Error('RUN-20 exact fixture plan, read-only references and verifiers required.'), { code: 'RUN20_INSERT_GATE' });
  }
  const f = fixturePlan.fixtureValues;
  if (!f?.testOnly || f.sourceRoll?.measurementSource !== run20v2.WEIGHT_PROVENANCE ||
      f.sourceRoll.weightKg !== 20 || f.sourceRoll.meters !== 100 || f.sourceRoll.widthCm !== 150) {
    throw Object.assign(new Error('RUN-20 synthetic roll measurements/provenance mismatch.'), { code: 'RUN20_PROVENANCE_INVALID' });
  }
  let open = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE'); open = true;
    const before = await verifyBefore(client);
    if (before?.exactTarget !== true || before?.guards !== 60 || before?.fingerprintMatchesParent !== true ||
        before?.machineQueueSnapshotUnchanged !== true || before?.testOnlyLoomIdle !== true ||
        before?.activeLaminadoSpecificationCount !== 0 || before?.collisionsClear !== true) {
      throw Object.assign(new Error('RUN-20 pre-DML fingerprint, guards, snapshot, loom or catalog precondition mismatch.'), { code: 'RUN20_INSERT_GATE' });
    }
    const source = f.sourceRoll, recipe = f.recipeWip, spec = f.specification, ptiData = f.sourcePti;
    const parentFormula = parentV8.document.inserted.formulas[0];
    const parentPti = parentV8.document.inserted.pti_products[0];
    const rows = [];
    const add = async (table, sql, args, naturalKey) => {
      if (!Object.hasOwn(run20v9.TABLE_DELTAS, table) || !run20v9.CATALOG_INSERT_ALLOWLIST[table] && !run20v2.SOURCE_FIXTURE_INSERTS[table]) {
        throw Object.assign(new Error(`RUN-20 table not authorized: ${table}`), { code: 'RUN20_TABLE_NOT_ALLOWED' });
      }
      const result = await client.query(sql, args);
      if (result.rowCount !== 1 || !result.rows?.[0]) throw new Error(`RUN-20 expected one INSERT RETURNING row for ${table}`);
      const allowed = run20v9.CATALOG_INSERT_ALLOWLIST[table] || run20v2.SOURCE_FIXTURE_INSERTS[table];
      const insertedColumns = sql.match(/\(([^)]+)\)\s*VALUES/i)?.[1].split(',').map(x => x.trim()).filter(x => /^[a-z_]+$/i.test(x));
      if (!insertedColumns?.length || insertedColumns.some(column => !allowed.includes(column))) throw new Error(`RUN-20 insert columns exceed allowlist for ${table}`);
      rows.push({ table, returningRow: result.rows[0], insertedColumns, rowSha256: sha256(result.rows[0]),
        testOnly: true, namespace: fixturePlan.namespace, naturalKey });
      return result.rows[0];
    };
    const family = await add('material_families', INSERT_SQL.material_families,
      [recipe.materialFamilyCode, `${fixturePlan.namespace} TEST_ONLY family`, `${fixturePlan.namespace}; TEST_ONLY synthetic source material family.`], recipe.materialFamilyCode);
    const materialCode = await add('material_codes', INSERT_SQL.material_codes,
      [recipe.materialCatalogCode, `${fixturePlan.namespace} TEST_ONLY coating`, `${fixturePlan.namespace}; TEST_ONLY synthetic material code.`], recipe.materialCatalogCode);
    const material = await add('materials', INSERT_SQL.materials,
      [family.id, materialCode.id, '001', recipe.materialInternalCode, `${fixturePlan.namespace} TEST_ONLY coating material`,
        `${fixturePlan.namespace}; TEST_ONLY synthetic recipe input; ${recipe.quantitySource}`, prerequisites.unit.id], recipe.materialInternalCode);
    const pti = await add('pti_products', INSERT_SQL.pti_products,
      [ptiData.code, `${fixturePlan.namespace} TEST_ONLY source PTI`, `${fixturePlan.namespace}; ${ptiData.weightProvenance}`,
        ptiData.extrusionMachineNumber, parentPti.extrusion_machine_id, ptiData.telaresSubareaCode, parentPti.tape_type,
        parentPti.color, parentPti.denier, parentPti.tape_count, parentPti.tape_count_tolerance, parentPti.tape_width_mm,
        parentPti.transformed_cost_index, ptiData.unitWeightKg, ptiData.emptySpoolWeightKg,
        ptiData.unitWeightIncludesSpoolTare, parentFormula.id, material.id], ptiData.code);
    const bom = await add('production_boms', INSERT_SQL.production_boms,
      [f.inputBom.code, `${fixturePlan.namespace} TEST_ONLY source BOM`, prerequisites.subarea.id,
        `${fixturePlan.namespace} TEST_ONLY synthetic`, source.weightKg,
        `${fixturePlan.namespace}; TEST_ONLY synthetic source; ${source.measurementSource}`,
        f.inputBom.targetWidthCm, 200, `${fixturePlan.namespace} TEST_ONLY source roll`, 1, 'ROLLO', source.meters,
        JSON.stringify(f.inputBom.defaultRoute), JSON.stringify(f.inputBom.allowedRoutes)], f.inputBom.code);
    await add('production_bom_items', INSERT_SQL.production_bom_items,
      [bom.id, pti.id, source.weightKg, `${fixturePlan.namespace}; TEST_ONLY synthetic 20 kg material requirement.`], `${bom.code}:${pti.code}`);
    const laminadoSpec = await add('laminado_specifications', INSERT_SQL.laminated_specs,
      [spec.code, spec.outputPtiCode, `${fixturePlan.namespace} TEST_ONLY 1:N spec`,
        `${fixturePlan.namespace}; ${spec.coatingGrammageProvenance}`, spec.laminationType, source.widthCm,
        spec.coatingGrammageGPerM2, spec.outputProductName, spec.expectedOutputQuantity, spec.expectedOutputUnit,
        spec.standardOutputMeters, spec.standardWastePercentage], spec.code);
    await add('laminado_specification_materials', INSERT_SQL.laminated_materials,
      [laminadoSpec.id, material.id, spec.materials[0].quantity, spec.materials[0].unit,
        `${fixturePlan.namespace}; ${spec.materials[0].quantitySource}`], `${spec.code}:${material.id}`);
    const qr = prerequisites.sourceQr, area = prerequisites.sourceArea, loom = prerequisites.loom;
    const route = source.route, provenance = { classification: 'TEST_ONLY_SYNTHETIC', measurementSource: source.measurementSource,
      disclaimer: 'NOT A PHYSICAL SCALE READING', fixtureId: fixturePlan.fixtureId, runId: 'RUN-20' };
    const gramsPerMeter = Number((source.weightKg * 1000 / source.meters).toFixed(2));
    const roll = await add('viajero_rolls', INSERT_SQL.viajero_rolls,
      [qr.qr_code, qr.id, source.sourceRef, loom.id, bom.id, source.meters, source.weightKg, source.widthCm,
        gramsPerMeter, JSON.stringify(route), source.currentStage, source.nextAllowedStage,
        JSON.stringify([{ stage: 'TELARES', status: 'TEST_ONLY_FIXTURE', provenance }])], source.sourceRef);
    await add('traceable_items', INSERT_SQL.traceable_items,
      [qr.id, `${fixturePlan.namespace} TEST_ONLY source roll`, area.id, source.weightKg, roll.roll_code,
        JSON.stringify({ ...provenance, meters: source.meters, width_cm: source.widthCm, weight_kg: source.weightKg, route }),
        `${provenance.classification}; ${provenance.disclaimer}`], roll.roll_code);
    if (rows.length !== 10) throw new Error(`RUN-20 expected exactly 10 inserted rows; received ${rows.length}`);
    const after = await verifyAfter(client, before, rows);
    if (after?.exactExpectedDeltas !== true || after?.historicalBaselineUnchanged !== true || after?.guards !== 60 ||
        after?.machineQueueSnapshotUnchanged !== true || after?.operationalDeltaMatchesReturning !== true) {
      throw Object.assign(new Error('RUN-20 post-DML fingerprint, guards, snapshot or delta mismatch.'), { code: 'RUN20_POSTWRITE_VERIFY' });
    }
    await client.query('COMMIT'); open = false;
    return Object.freeze({ rows, operations: Object.freeze(['INSERT']), committed: true, after,
      tableDeltas: run20v9.TABLE_DELTAS });
  } catch (error) { if (open) await client.query('ROLLBACK').catch(() => {}); throw error; }
}

module.exports = { READS, INSERT_SQL, SOURCE_COLUMNS, resolvePrerequisites, runGuardedSourceFixture,
  insertRun20TenRows, canonicalJson, sha256 };
