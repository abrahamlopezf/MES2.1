function createQrError(message, statusCode, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

function assertQrStatus(qr, code, allowedStatuses) {
  if (!qr) throw createQrError('El QR ' + code + ' no existe en el sistema.', 404, 'QR_NOT_FOUND');
  if (!allowedStatuses.includes(qr.status)) {
    throw createQrError('El QR ' + code + ' se encuentra en estado ' + qr.status + ' y no puede ser procesado. Estados permitidos: ' + allowedStatuses.join(', ') + '.', 409, 'QR_STATUS_NOT_ALLOWED');
  }
  return qr;
}

class QrDomainService {
  /**
   * Valida si un QR existe y si se encuentra en un estado permitido.
   * Lanza un error de dominio si falla la validación.
   */
  async validateQrStatus(code, allowedStatuses = ['AVAILABLE'], transaction = null) {
    const { QrCode } = require('../../database/models');
    const qr = await QrCode.findOne({
      where: { qr_code: code },
      transaction
    });



    return assertQrStatus(qr, code, allowedStatuses);
  }

  /**
   * Activa un QR disponible, cambiándolo a estado ACTIVE.
   */
  async activateQr(qrCodeRecord, transaction = null) {
    const activatableStatuses = ['GENERATED', 'UNASSIGNED', 'ASSIGNED', 'GENERADO', 'DISPONIBLE'];
    if (!activatableStatuses.includes(qrCodeRecord.status)) {
      throw Object.assign(new Error(`El QR ${qrCodeRecord.qr_code} no puede ser activado porque su estado actual es ${qrCodeRecord.status}.`), { statusCode: 409, code: 'QR_ACTIVATION_NOT_ALLOWED' });
    }

    // Traceability uses the Spanish states as live operational states. Keep them
    // intact; only the legacy English lifecycle transitions to ACTIVE.
    if (['GENERATED', 'UNASSIGNED', 'ASSIGNED'].includes(qrCodeRecord.status)) {
      qrCodeRecord.status = 'ACTIVE';
      await qrCodeRecord.save({ transaction });
    }

    return qrCodeRecord;
  }
}

module.exports = Object.assign(new QrDomainService(), { assertQrStatus });
