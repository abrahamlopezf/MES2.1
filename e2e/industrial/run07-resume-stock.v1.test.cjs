'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { matchesResumeStock, matchesProvenSourceMix, matchesProvenPairStock } = require('./run07-resume-stock.v1.cjs');
const { receiptFolio } = require('./industrial-receipt-folio.v1.cjs');
test('fulfilled recovery accepts only the exact exhausted lot and zero inventory', () => {
  const namespace = 'TFQA-CERT-EXT-V2-TEST';
  const lot = { folio:receiptFolio(namespace,'RUN-07',2), is_active:false, initial_amount:87.5, available_amount:0 };
  const input = { mode:'fulfilled', namespace, receiptIndex:2, lots:[lot], inventoryKg:0 };
  assert.equal(matchesResumeStock(input), true);
  for (const altered of [{...input, inventoryKg:1}, {...input, lots:[lot,lot]}, {...input, receiptIndex:1},
    {...input, lots:[{...lot,is_active:true}]}, {...input,lots:[{...lot,available_amount:1}]}, {...input,lots:[{...lot,initial_amount:0}]}]) {
    assert.equal(matchesResumeStock(altered), false);
  }
});
test('started recovery requires intact positive stock', () => {
  const namespace = 'TFQA-CERT-EXT-V2-TEST';
  const lot = { folio:receiptFolio(namespace,'RUN-07',1), is_active:true, initial_amount:225, available_amount:225 };
  const input = { mode:'started', namespace, receiptIndex:1, lots:[lot], inventoryKg:225 };
  assert.equal(matchesResumeStock(input), true);
  assert.equal(matchesResumeStock({...input,inventoryKg:224}), false);
});

test('source MIX stock must equal the sole active lot and bind to the proven container', () => {
  const namespace='TFQA-CERT-EXT-V2-TEST';
  const original={id:15,folio:receiptFolio(namespace,'RUN-07',1),is_active:false,initial_amount:225,available_amount:0};
  const mix={id:21,folio:'MIX-EXT-1797355875273',is_active:true,initial_amount:250,available_amount:250,
    qr_id:37,qr_code:{id:37,qr_code:'EXT-000000032'},notes:'Lote de Mezcla generado en Extrusión (1 contenedor(es))'};
  const input={mode:'source-mixed',namespace,receiptIndex:1,lots:[original,mix],inventoryKg:250};
  assert.equal(matchesResumeStock(input),true);
  assert.equal(matchesResumeStock({...input,receiptIndex:2}),false);
  assert.equal(matchesResumeStock({...input,inventoryKg:0}),false);
  assert.equal(matchesResumeStock({...input,lots:[original,mix,mix]}),false);
  assert.equal(matchesResumeStock({...input,lots:[original,{...mix,qr_id:38}]}),false);
  const stock=[{materialId:1905,lots:input.lots}], proof={mixLotId:21,mixLotMaterialId:1905,mixLotFolio:mix.folio,mixQrId:37,containerQr:mix.qr_code.qr_code};
  assert.equal(matchesProvenSourceMix(stock,proof),true);
  for (const altered of [{...proof,mixLotId:22},{...proof,mixLotMaterialId:1906},{...proof,mixQrId:38},{...proof,containerQr:'OTHER'}]) {
    assert.equal(matchesProvenSourceMix(stock,altered),false);
  }
});

test('prepared pair allows only two exact proven MIX lots and 500 kg',()=>{
  const namespace='TEST_ONLY',original={id:15,folio:receiptFolio(namespace,'RUN-07',1),is_active:false,initial_amount:225,available_amount:0};
  const mixes=[37,38].map((id,i)=>({id:21+i,folio:`MIX-EXT-${123+i}`,qr_id:id,qr_code:{id,qr_code:`EXT-00000003${i+2}`},
    is_active:true,initial_amount:250,available_amount:250,notes:'Lote de Mezcla generado en Extrusión (1 contenedor(es))'}));
  const input={mode:'prepared-pair',namespace,receiptIndex:1,lots:[original,...mixes],inventoryKg:500};
  assert.equal(matchesResumeStock(input),true);
  assert.equal(matchesResumeStock({...input,inventoryKg:250}),false);
  assert.equal(matchesResumeStock({...input,lots:[original,mixes[0],mixes[0]]}),false);
  const proof={lots:mixes.map(l=>({id:l.id,materialId:1905,folio:l.folio,qrId:l.qr_id,qrCode:l.qr_code.qr_code}))};
  assert.equal(matchesProvenPairStock([{materialId:1905,lots:input.lots}],proof),true);
  proof.lots[1].qrId=99;
  assert.equal(matchesProvenPairStock([{materialId:1905,lots:input.lots}],proof),false);
});
