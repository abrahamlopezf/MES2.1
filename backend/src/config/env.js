// Forzar zona horaria oficial del sistema a CDMX (CST / UTC-6)
process.env.TZ = process.env.TZ || 'America/Mexico_City';
const path = require('path');
const dotenv = require('dotenv');
dotenv.config();
if (process.env.DB_TEST_PROFILE === 'disposable') {
  dotenv.config({ path: path.resolve(__dirname, '../../.env.disposable.local'), override: true });
}

const { validateAndResolveDbConfig } = require('./dbGuard');

const dbConfig = validateAndResolveDbConfig(process.env);

if (dbConfig.isRemoteEnv) {
  const origins = String(process.env.CLIENT_URL || '').split(',').map((origin) => origin.trim()).filter(Boolean);
  if (!origins.length) {
    throw new Error(`CLIENT_URL es obligatorio en APP_ENV='${dbConfig.appEnv}'.`);
  }
  for (const origin of origins) {
    let parsed;
    try { parsed = new URL(origin); } catch { parsed = null; }
    if (!parsed || parsed.protocol !== 'https:' || parsed.origin !== origin.replace(/\/$/, '') ||
        ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname) || parsed.hostname.endsWith('.example.com')) {
      throw new Error(`CLIENT_URL debe contener únicamente orígenes HTTPS autorizados para APP_ENV='${dbConfig.appEnv}'.`);
    }
  }
}

const env = {
  timezone: process.env.TIMEZONE || 'America/Mexico_City',
  timezoneStandard: process.env.TIMEZONE_STANDARD_CODE || 'CST',
  utcOffset: process.env.UTC_OFFSET || '-06:00',
  appEnv: dbConfig.appEnv,
  nodeEnv: dbConfig.nodeEnv,

  isLocal: dbConfig.appEnv === 'local',
  isTest: dbConfig.appEnv === 'test',
  isUat: dbConfig.appEnv === 'uat',
  isProduction: dbConfig.appEnv === 'production',
  isRemoteEnv: dbConfig.isRemoteEnv,

  databaseUrl: dbConfig.databaseUrl,

  port: Number(process.env.PORT) || 4000,

  clientUrl: process.env.CLIENT_URL || 'http://localhost:5173',

  db: {
    host: dbConfig.host,
    port: dbConfig.port,
    name: dbConfig.name,
    user: dbConfig.user,
    password: dbConfig.password,
    ssl: dbConfig.ssl,
  },

  jwt: {
    secret:
      process.env.JWT_SECRET ||
      (dbConfig.isRemoteEnv ? null : 'development_secret'),

    expiresIn: process.env.JWT_EXPIRES_IN || '12h',
  },
};

if (env.isRemoteEnv && (!env.jwt.secret || Buffer.byteLength(env.jwt.secret) < 32)) {
  throw new Error('JWT_SECRET debe tener al menos 32 bytes en ambientes remotos (UAT / Producción).');
}

module.exports = env;
