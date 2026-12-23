const getHealthStatus = (environment = process.env.APP_ENV || process.env.NODE_ENV || 'local') => {
  return {
    service: 'Sistema Web Enterprise',
    status: 'OK',
    environment,
    timestamp: new Date().toISOString(),
  };
};

module.exports = {
  getHealthStatus,
};
