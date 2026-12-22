'use strict';

const PERMISSIONS = Object.freeze([
  { code: 'inventory.view', name: 'View inventory', module: 'Warehouse', description: 'View inventory' },
  { code: 'charts.read', name: 'Read charts', module: 'Dashboard', description: 'View authorized charts.' },
  { code: 'dashboard.read', name: 'Read dashboard', module: 'Dashboard', description: 'View the authorized operational dashboard.' },
  { code: 'operations.area.read', name: 'Read area operations', module: 'Operations', description: 'View operational data within the assigned area.' },
  { code: 'operations.area.write', name: 'Update area operations', module: 'Operations', description: 'Execute authorized operational actions within the assigned area.' },
  { code: 'qr.events.read', name: 'Read QR events', module: 'QR', description: 'View authorized QR events.' },
  { code: 'qr.history.read', name: 'Read QR history', module: 'QR', description: 'View authorized QR traceability history.' },
  { code: 'qr.read', name: 'Read QR identity', module: 'QR', description: 'Read QR identity and status.' },
  { code: 'scrap.create', name: 'Create scrap records', module: 'Scrap', description: 'Register scrap within the authorized area.' },
  { code: 'scrap.view', name: 'Read scrap records', module: 'Scrap', description: 'View scrap records within the authorized area.' },
  { code: 'warehouse.orders.create', name: 'Create warehouse orders', module: 'Warehouse', description: 'Create authorized warehouse consumption orders.' },
]);

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      for (const permission of PERMISSIONS) {
        await queryInterface.sequelize.query(`
          INSERT INTO public.permissions (code, name, module, description, created_at, updated_at)
          SELECT :code, :name, :module, :description, NOW(), NOW()
           WHERE NOT EXISTS (SELECT 1 FROM public.permissions WHERE code = :code)
        `, { replacements: permission, transaction });
      }
    });
  },
  async down() {
    // Keep canonical definitions; versioned role profiles may depend on them.
  },
  __test: { PERMISSIONS },
};
