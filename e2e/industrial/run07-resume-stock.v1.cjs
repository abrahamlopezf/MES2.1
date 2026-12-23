'use strict';
const { receiptFolio } = require('./industrial-receipt-folio.v1.cjs');
function matchesResumeStock({ mode, namespace, receiptIndex, lots, inventoryKg }) {
  if (mode==='source-mixed' || mode==='prepared-pair') {
    const count=mode==='prepared-pair' ? 2 : 1;
    if (!Array.isArray(lots) || lots.length!==(receiptIndex===1 ? count+1 : 1)) return false;
    const folio=receiptFolio(namespace,'RUN-07',receiptIndex), original=lots.filter(l=>l.folio===folio);
    if (original.length!==1 || original[0].is_active!==false || Number(original[0].initial_amount)<=0 || Number(original[0].available_amount)!==0) return false;
    const mixed=lots.filter(l=>l.folio!==folio);
    // The inventory endpoint sums active lots, rather than inventories.amount.
    // The only allowed nonzero stock is the single source MIX, bound to the
    // independently verified preparation and container before any dispatch.
    if (mixed.length && receiptIndex!==1) return false;
    if (Number(inventoryKg)!==mixed.length*250) return false;
    if (new Set(mixed.map(l=>Number(l.qr_id))).size!==mixed.length || new Set(mixed.map(l=>l.folio)).size!==mixed.length) return false;
    return mixed.every(l=>l.is_active===true && /^MIX-EXT-\d+$/.test(String(l.folio)) &&
      Number(l.qr_id)>0 && Number(l.qr_code?.id)===Number(l.qr_id) &&
      /^EXT-\d{9}$/.test(String(l.qr_code?.qr_code||'')) && Number(l.initial_amount)===250 && Number(l.available_amount)===250 &&
      l.notes==='Lote de Mezcla generado en Extrusión (1 contenedor(es))');
  }
  if (!['started','fulfilled'].includes(mode) || !Array.isArray(lots) || lots.length !== 1 || !Number.isFinite(Number(inventoryKg))) return false;
  const lot = lots[0];
  if (lot.folio !== receiptFolio(namespace,'RUN-07',receiptIndex)) return false;
  if (mode === 'fulfilled') return lot.is_active === false && Number(lot.initial_amount) > 0 &&
    Number(lot.available_amount) === 0 && Number(inventoryKg) === 0;
  return lot.is_active === true && Number(lot.available_amount) > 0 && Number(lot.available_amount) === Number(inventoryKg);
}
function matchesProvenSourceMix(stockLots, proof) {
  if (!Array.isArray(stockLots) || !proof) return false;
  const lots=stockLots.flatMap(({materialId,lots})=>lots.filter(l=>l.is_active===true && Number(l.available_amount)>0)
    .map(l=>({materialId,lot:l})));
  if (lots.length!==1) return false;
  const {materialId,lot}=lots[0];
  return Number(materialId)===Number(proof.mixLotMaterialId) && Number(lot.id)===Number(proof.mixLotId) &&
    lot.folio===proof.mixLotFolio && Number(lot.qr_id)===Number(proof.mixQrId) &&
    Number(lot.qr_code?.id)===Number(proof.mixQrId) && lot.qr_code?.qr_code===proof.containerQr;
}
function matchesProvenPairStock(stockLots, proof) {
  if (!Array.isArray(stockLots) || !Array.isArray(proof?.lots) || proof.lots.length!==2) return false;
  const active=stockLots.flatMap(({materialId,lots})=>lots.filter(l=>l.is_active===true && Number(l.available_amount)>0)
    .map(l=>({materialId,lot:l})));
  return active.length===2 && proof.lots.every(expected=>active.filter(({materialId,lot})=>Number(materialId)===Number(expected.materialId) &&
    Number(lot.id)===Number(expected.id) && lot.folio===expected.folio && Number(lot.qr_id)===Number(expected.qrId) &&
    Number(lot.qr_code?.id)===Number(expected.qrId) && lot.qr_code?.qr_code===expected.qrCode).length===1);
}
module.exports = { matchesResumeStock, matchesProvenSourceMix, matchesProvenPairStock };
