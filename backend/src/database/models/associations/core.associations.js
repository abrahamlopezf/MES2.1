'use strict';

function applyCoreAssociations(db) {
  db.Role.belongsToMany(db.Permission, {
    through: 'role_permissions',
    foreignKey: 'role_id',
    otherKey: 'permission_id',
    as: 'permissions',
  });

  db.Permission.belongsToMany(db.Role, {
    through: 'role_permissions',
    foreignKey: 'permission_id',
    otherKey: 'role_id',
    as: 'roles',
  });

  db.User.belongsTo(db.Role, {
    foreignKey: 'role_id',
    as: 'role',
  });

  db.Role.hasMany(db.User, {
    foreignKey: 'role_id',
    as: 'users',
  });

  // Role -> Area
  db.Role.belongsTo(db.Area, {
    foreignKey: 'area_id',
    as: 'area',
  });
  db.Area.hasMany(db.Role, {
    foreignKey: 'area_id',
    as: 'roles',
  });

  // Role -> Subarea
  db.Role.belongsTo(db.Subarea, {
    foreignKey: 'subarea_id',
    as: 'subarea',
  });
  db.Subarea.hasMany(db.Role, {
    foreignKey: 'subarea_id',
    as: 'roles',
  });

  // Area -> Subarea
  db.Subarea.belongsTo(db.Area, {
    foreignKey: 'area_id',
    as: 'area',
  });
  db.Area.hasMany(db.Subarea, {
    foreignKey: 'area_id',
    as: 'subareas',
  });

  // Area -> Location
  db.Area.hasMany(db.Location, {
    foreignKey: 'area_id',
    as: 'locations',
  });

  // Catalog models with self-registered associate()
  [
    'MaterialCode',
    'MaterialFamily',
    'MaterialBrand',
    'MaterialType',
    'Location',
    'Material',
    'MaterialUnit',
    'WipInventory',
    'Tag',
  ].forEach((modelName) => {
    if (db[modelName].associate) {
      db[modelName].associate(db);
    }
  });

  // Ranking & Material
  db.Material.belongsTo(db.Ranking, {
    foreignKey: 'ranking_id',
    as: 'ranking',
  });

  db.Ranking.hasMany(db.Material, {
    foreignKey: 'ranking_id',
    as: 'materials',
  });

  // Notifications & Users
  db.Notification.belongsTo(db.User, {
    foreignKey: 'recipient_id',
    as: 'recipient',
  });

  db.Notification.belongsTo(db.User, {
    foreignKey: 'sender_id',
    as: 'sender',
  });

  db.User.hasMany(db.Notification, {
    foreignKey: 'recipient_id',
    as: 'notifications',
  });

  // Password Resets
  db.PasswordReset.belongsTo(db.User, {
    foreignKey: 'user_id',
    as: 'user',
  });
}

module.exports = { applyCoreAssociations };
