const { errorResponse } = require('../shared/responses/apiResponse');

const errorMiddleware = (err, req, res, next) => {
  const statusCode = err.statusCode || (err.name === 'SequelizeValidationError' ? 400 : 500);
  const databaseError = process.env.DB_TEST_PROFILE === 'industrial-disposable' ? (err.parent || err.original) : null;
  const databaseObject = /permission denied for (?:table|relation|sequence) ([a-z_][a-z0-9_]*)/i.exec(String(databaseError?.message || ''))?.[1];
  const statementObject = /\b(?:INSERT INTO|UPDATE|FROM)\s+(?:"public"\.)?"?([a-z_][a-z0-9_]*)"?/i.exec(String(err.sql || ''))?.[1];
  const statementKind = /^\s*(SELECT|INSERT|UPDATE|DELETE)\b/i.exec(String(err.sql || ''))?.[1]?.toUpperCase();
  console.error(JSON.stringify({
    event: 'api_request_error',
    type: String(err.name || 'Error').slice(0, 80),
    code: String(err.code || 'UNCLASSIFIED').slice(0, 80),
    statusCode,
    method: req.method,
    path: req.path,
    ...(databaseError?.code && /^[A-Z0-9]{5}$/.test(databaseError.code) ? { databaseCode: databaseError.code } : {}),
    ...(databaseObject ? { databaseObject } : {}),
    ...(databaseError?.code === '42501' && statementObject ? { statementObject, statementKind } : {}),
  }));
  const isClientError = statusCode >= 400 && statusCode < 500;
  const message = isClientError ? (err.message || 'Solicitud inválida') : 'Ocurrió un error interno en el servidor';
  const errors = err.errors || (process.env.NODE_ENV === 'development' ? [err.message] : []);

  return errorResponse(
    res,
    message,
    errors,
    statusCode
  );
};

module.exports = errorMiddleware;
