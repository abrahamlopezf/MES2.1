const receiveMaterialUseCase = require('./useCases/receiveMaterial.useCase');
const { ReceiveMaterialSchema } = require('./dto/reception.dto');

class ReceptionController {
  /**
   * Ejecuta la recepción de material orquestando DTO validation y Use Case.
   */
  async receiveMaterial(req, res) {
    try {
      // 1. DTO Validation
      const parseResult = ReceiveMaterialSchema.safeParse(req.body);
      if (!parseResult.success) {
        return res.status(400).json({
          message: 'Error de validación de datos',
          errors: parseResult.error.format()
        });
      }

      // El usuario viene del JWT auth middleware
      const userId = req.user.id;

      // 2. Application Logic (Use Case)
      const result = await receiveMaterialUseCase.execute(parseResult.data, userId);

      // 3. Response
      return res.status(200).json(result);

    } catch (error) {
      if (process.env.DB_TEST_PROFILE === 'industrial-disposable') {
        const dbError = error.parent || error.original;
        const object = /permission denied for (?:table|relation|sequence) ([a-z_][a-z0-9_]*)/i.exec(String(dbError?.message || ''))?.[1];
        const statement = /^\s*(SELECT|INSERT|UPDATE|DELETE)\b/i.exec(String(error.sql || ''))?.[1]?.toUpperCase();
        const source = /[\\/]backend[\\/]src[\\/](modules[\\/][a-z0-9_\\/.\-]+\.js:\d+:\d+)/i.exec(String(error.stack || ''))?.[1];
        console.error(JSON.stringify({ event: 'api_request_error', type: String(error.name || 'Error').slice(0, 80),
          statusCode: error.statusCode || 500, method: req.method, path: req.path,
          ...(source ? { source } : {}),
          ...(dbError?.code && /^[A-Z0-9]{5}$/.test(dbError.code) ? { databaseCode: dbError.code } : {}),
          ...(object ? { databaseObject: object, statementKind: statement } : {}) }));
      } else {
        console.error('Error en ReceptionController.receiveMaterial:', error);
      }
      
      // Manejo de errores de negocio vs errores de sistema
      const status = error.statusCode || (error.message.includes('no existe') || error.message.includes('estado') ? 400 : 500);
      
      return res.status(status).json({
        message: 'No se pudo completar la recepción',
        error: process.env.DB_TEST_PROFILE === 'industrial-disposable' && status >= 500 ? undefined : error.message
      });
    }
  }
}

module.exports = new ReceptionController();
