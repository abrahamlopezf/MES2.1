import { EventBus } from '../../core/platform/EventBus/EventBus';
import { MES_EVENTS } from '../../core/platform/EventBus/DomainEvents';

export class ResolveQrCommand {
  type = 'RESOLVE_QR_COMMAND';
  payload: { qrCode: string };

  constructor(qrCode: string) {
    this.payload = { qrCode };
  }

  execute() {
    EventBus.emit('COMMAND_DISPATCHED', { command: this.type, payload: this.payload });
    setTimeout(() => {
      EventBus.emit(MES_EVENTS.QR_RESOLVED, { qrCode: this.payload.qrCode, status: 'VALID' });
    }, 200);
  }
}

export interface SubmitReceptionRequest {
  qrCode: string;
  materialId: number;
  unitId: number;
  quantity: number;
  presentationQuantity: number;
  presentationUnit: string;
  folio: string;
  rack?: string;
  supplierId?: number | string;
  observations?: string;
  unitCost?: number;
  totalCost?: number;
}

export const toReceptionApiPayload = (request: SubmitReceptionRequest) => ({
  qr_code_value: request.qrCode,
  material_id: request.materialId,
  location_id: request.rack,
  unit_id: request.unitId,
  quantity: Number(request.quantity),
  presentation_quantity: Number(request.presentationQuantity),
  presentation_unit: request.presentationUnit,
  supplier_id: request.supplierId
    ? (String(request.supplierId).startsWith('NEW:') ? request.supplierId : Number(request.supplierId))
    : null,
  notes: request.observations,
  folio: request.folio,
  unit_cost: request.unitCost,
  total_cost: request.totalCost,
});

export class SubmitReceptionCommand {
  type = 'SUBMIT_RECEPTION_COMMAND';
  payload: SubmitReceptionRequest;

  constructor(request: SubmitReceptionRequest) {
    this.payload = request;
  }

  execute() {
    EventBus.emit('COMMAND_DISPATCHED', { command: this.type, payload: this.payload });
  }
}
