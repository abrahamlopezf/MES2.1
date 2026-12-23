import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const qaMode = mode === 'qa';
  const apiUrl = env.VITE_API_URL || (qaMode ? '' : 'http://127.0.0.1:4000/api');
  const expectedApiPort = qaMode ? '4001' : '4000';
  const deployEnv = String(env.VITE_ENV || '').trim().toLowerCase();

  for (const key of Object.keys(env)) {
    if (/^VITE_/.test(key) && /(SECRET|PASSWORD|TOKEN|DATABASE|DB_URL|ENCRYPTION|JWT)/i.test(key)) {
      throw new Error(`Variable sensible ${key} no puede exponerse al navegador mediante VITE_.`);
    }
  }

  if (mode === 'production' && !deployEnv) {
    throw new Error('Build remoto requiere VITE_ENV=uat o VITE_ENV=production explícito.');
  }
  if (qaMode && deployEnv !== 'test') {
    throw new Error('Build QA requiere VITE_ENV=test explícito.');
  }
  if (mode === 'uat' && deployEnv !== 'uat') {
    throw new Error('Build UTA requiere VITE_ENV=uat explícito.');
  }
  if (mode === 'development' && deployEnv && deployEnv !== 'local') {
    throw new Error('Vite local requiere VITE_ENV=local; no puede usar una API remota.');
  }

  if (['uat', 'production'].includes(deployEnv)) {
    let parsedApi;
    try { parsedApi = new URL(apiUrl); } catch { parsedApi = null; }
    const host = parsedApi?.hostname?.toLowerCase() || '';
    if (!parsedApi || parsedApi.protocol !== 'https:' || parsedApi.pathname.replace(/\/$/, '') !== '/api') {
      throw new Error(`Build ${deployEnv} requiere VITE_API_URL HTTPS con ruta /api.`);
    }
    if (['localhost', '127.0.0.1', '::1'].includes(host) || /example\.com$/i.test(host)) {
      throw new Error(`Build ${deployEnv} rechazado: VITE_API_URL apunta a un dominio local o de ejemplo.`);
    }
    if (deployEnv === 'production' && /(^|[.-])uat([.-]|$)/i.test(host)) {
      throw new Error('Build productivo rechazado: VITE_API_URL apunta a UTA.');
    }
    if (deployEnv === 'uat' && /(^|[.-])prod(uction)?([.-]|$)/i.test(host)) {
      throw new Error('Build UTA rechazado: VITE_API_URL apunta a producción.');
    }
    if (String(env.VITE_ENABLE_MOCKING || '').trim().toLowerCase() !== 'false') {
      throw new Error(`Build ${deployEnv} requiere VITE_ENABLE_MOCKING=false explícito.`);
    }
  }

  if (qaMode) {
    let parsedApi;
    try { parsedApi = new URL(apiUrl); } catch { parsedApi = null; }
    if (!parsedApi || !['127.0.0.1', 'localhost', '[::1]'].includes(parsedApi.hostname) || parsedApi.port !== expectedApiPort) {
      throw new Error('Modo QA requiere VITE_API_URL loopback con puerto 4001; configura frontend/.env.qa antes de iniciar.');
    }
  }

  return {
    plugins: [react(), tailwindcss()],
    server: {
      host: '127.0.0.1',
      port: qaMode ? 5174 : 5173,
      strictPort: true,
    },
    resolve: {
      alias: {
        '@': path.resolve(process.cwd(), './src'),
        '@app': path.resolve(process.cwd(), './src/app'),
        '@core': path.resolve(process.cwd(), './src/core'),
        '@shared': path.resolve(process.cwd(), './src/shared'),
        '@modules': path.resolve(process.cwd(), './src/modules'),
      },
      extensions: ['.mjs', '.js', '.mts', '.ts', '.tsx', '.jsx', '.json'],
    },
  };
});
