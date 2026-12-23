'use strict';
const sameId=(a,b)=>Number.isSafeInteger(Number(a)) && Number(a)>0 && Number(a)===Number(b);
function check(ok,message) { if (!ok) throw Object.assign(new Error(message),{code:'RUN07_BOARD_SELECTION_UNSAFE'}); }
function assertBoardSelection({group,active,waiting},refs,scenario) {
  const machine=group?.machine, candidates=(group?.waiting||[]).filter(q=>sameId(q.id,refs?.waitingQueue?.id) &&
    q.consumption_order_qr_id===refs?.waitingQueue?.qr);
  check(sameId(machine?.id,refs?.extruderId) && sameId(machine?.id,scenario?.extruderId) &&
    machine?.code===scenario?.extruderCode && typeof machine?.name==='string' && machine.name &&
    sameId(active?.id,refs?.activeQueue?.id) && active?.consumption_order_qr_id===refs?.activeQueue?.qr &&
    active?.status==='ACTIVA' && sameId(active?.extruder_id,machine.id) &&
    sameId(waiting?.id,refs?.waitingQueue?.id) && waiting?.consumption_order_qr_id===refs?.waitingQueue?.qr &&
    waiting?.status==='EN_ESPERA' && sameId(waiting?.extruder_id,machine.id) && candidates.length===1 &&
    sameId(candidates[0].formula_id,refs?.waitingQueue?.formulaId) &&
    sameId(active?.formula_id,refs?.activeQueue?.formulaId),
  'Machine and both exact bound queue identities are required before selecting the board card.');
  return machine;
}
async function selectBoundQueueCard(page,queues,refs,scenario) {
  const machine=assertBoardSelection(queues,refs,scenario);
  const navigation=page.getByRole('group',{name:'Seleccionar extrusora'});
  const button=navigation.getByRole('button').filter({has:page.getByText(machine.name,{exact:true})});
  await button.first().waitFor({state:'visible'});
  check(await button.count()===1,'Bound machine navigation is missing or ambiguous.');
  if (await button.getAttribute('aria-pressed')!=='true') await button.click();
  const panel=page.locator('#selected-machine-details');
  const heading=panel.getByRole('heading',{name:machine.name,exact:true});
  await heading.waitFor({state:'visible'});
  check(await button.getAttribute('aria-pressed')==='true','Bound machine is not selected.');
  const card=panel.locator('article').filter({has:page.getByText(refs.waitingQueue.qr,{exact:true})});
  check(await card.count()===1,'Bound waiting QR card is missing or ambiguous.');
  const details=card.locator('xpath=ancestor::details[1]');
  if (await details.count()===1 && await details.getAttribute('open')===null) await details.locator('summary').click();
  await card.waitFor({state:'visible'});
  return card;
}
module.exports={assertBoardSelection,selectBoundQueueCard};
