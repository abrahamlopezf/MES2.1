import { useCallback, useEffect, useMemo, useState } from 'react';
import { FilterX, Plus, RefreshCw, Search } from '@/design-system/components/Icon/googleIconCompat';
import CollapsibleFilterPanel from '@/components/shared/CollapsibleFilterPanel';
import { Link, Navigate } from 'react-router-dom';

import { Button } from '../../../design-system';
import { Input } from '../../../design-system/components/Input/Input';
import ErrorState from '../../../components/feedback/ErrorState';
import LoadingState from '../../../components/feedback/LoadingState';
import EmptyState from '../../../components/feedback/EmptyState';

import { useAuthStore } from '../../../store/authStore';
import { includesNormalized } from '../../../utils/filters';

import {
  createRoleRequest,
  deleteRoleRequest,
  getRolesRequest,
  updateRoleRequest,
} from '../services/rolesApi';
import { getPermissionsRequest } from '../../permissions/services/permissionsApi';

import RoleForm from '../components/RoleForm';
import RolesGrid from '../components/RolesTable'; // Kept the import path for the grid
import ConfirmDialog from '../../../components/ui/ConfirmDialog.jsx';
import Alert from '../../../components/ui/Alert.jsx';
import { isAdminUser, isAreaAdminUser, isSupervisorUser, getUserAreaCode } from '../../../utils/authHelpers';
import { getAreasRequest } from '../../areas/services/areasApi';

const getApiErrorMessage = (error) => {
  const baseMessage =
    error.friendlyMessage ||
    error.response?.data?.message ||
    'Ocurrió un problema al procesar la solicitud.';
  const validationErrors = error.response?.data?.errors;
  if (Array.isArray(validationErrors) && validationErrors.length > 0) {
    const details = validationErrors.map((item) => item.message || item.field).filter(Boolean).join(' ');
    return `${baseMessage} ${details}`;
  }
  return baseMessage;
};

const RolesPage = () => {
  const { hasPermission, user: currentUser } = useAuthStore();
  const canReadRoles = hasPermission('roles.read') || isAreaAdminUser(currentUser) || (isAdminUser(currentUser) && !isSupervisorUser(currentUser));
  


  const canCreate = hasPermission('roles.create') || isAreaAdminUser(currentUser) || (isAdminUser(currentUser) && !isSupervisorUser(currentUser));
  const canUpdate = hasPermission('roles.update') || isAreaAdminUser(currentUser);
  const canDelete = hasPermission('roles.delete');
  const canViewUsers = hasPermission('users.read');

  const [roles, setRoles] = useState([]);
  const [permissions, setPermissions] = useState([]);
  const [areas, setAreas] = useState([]);

  const [selectedRole, setSelectedRole] = useState(null);
  const [roleToDelete, setRoleToDelete] = useState(null);
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [error, setError] = useState(null);
  const [successMessage, setSuccessMessage] = useState(null);

  const [searchTerm, setSearchTerm] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');

  const filteredRoles = useMemo(() => {
    return roles
      .filter((role) => {
        const permissionText = role.permissions
          ?.map((permission) => `${permission.name} ${permission.code} ${permission.module}`)
          .join(' ');

        const searchableText = [role.name, role.code, role.description, permissionText].filter(Boolean).join(' ');
        const matchesSearch = includesNormalized(searchableText, searchTerm);

        const matchesType = typeFilter === 'system' ? role.is_system : typeFilter === 'custom' ? !role.is_system : true;
        const matchesStatus = statusFilter === 'active' ? role.is_active : statusFilter === 'inactive' ? !role.is_active : true;

        return matchesSearch && matchesType && matchesStatus;
      })
      .sort((a, b) => a.id - b.id);
  }, [roles, searchTerm, typeFilter, statusFilter]);

  const hasActiveFilters = Boolean(searchTerm || typeFilter || statusFilter);

  const loadRolesData = useCallback(async () => {
    if (!canReadRoles) return;
    setIsLoading(true);
    setError(null);
    try {
      const isGlobalRoleAdmin = isAdminUser(currentUser) && !isSupervisorUser(currentUser);
      const userAreaCode = getUserAreaCode(currentUser);
      const knownAreaIds = { ALMACEN: 1, EXTRUSION: 2, TELARES: 3, LAMINADO: 4, GLOBO: 5, CORTE: 6 };
      const currentArea = currentUser?.area || currentUser?.role?.area || {
        id: currentUser?.role?.area_id ?? knownAreaIds[userAreaCode],
        code: userAreaCode,
        name: {
          ALMACEN: 'Almacén',
          EXTRUSION: 'Extrusión',
          TELARES: 'Telares',
          LAMINADO: 'Laminado',
          GLOBO: 'Liner/Globo',
          CORTE: 'Corte',
        }[userAreaCode] || 'Área asignada',
      };
      const [rolesResponse, permissionsResponse, areasResponse] = await Promise.all([
        getRolesRequest(),
        getPermissionsRequest(),
        isGlobalRoleAdmin
          ? getAreasRequest().then((response) => ({
            ...response,
            data: (response.data || []).filter((area) => area.is_active !== false),
          }))
          : Promise.resolve({ data: currentArea?.id ? [currentArea] : [] }),
      ]);
      setRoles(rolesResponse.data || []);
      setPermissions(permissionsResponse.data || []);
      setAreas(areasResponse.data || []);
    } catch (requestError) {
      setError(getApiErrorMessage(requestError));
    } finally {
      setIsLoading(false);
    }
  }, [canReadRoles, currentUser]);

  useEffect(() => {
    if (canReadRoles) loadRolesData();
  }, [canReadRoles, loadRolesData]);

  if (!canReadRoles) {
    return <Navigate to="/users" replace />;
  }

  const clearFilters = () => {
    setSearchTerm('');
    setTypeFilter('');
    setStatusFilter('');
  };

  const openCreateForm = () => {
    setSelectedRole(null);
    setIsFormOpen(true);
    setSuccessMessage(null);
    setError(null);
  };

  const openEditForm = (targetRole) => {
    setSelectedRole(targetRole);
    setIsFormOpen(true);
    setSuccessMessage(null);
    setError(null);
  };

  const closeForm = () => {
    setSelectedRole(null);
    setIsFormOpen(false);
  };

  const handleSubmitRole = async (payload) => {
    setIsSubmitting(true);
    setError(null);
    setSuccessMessage(null);
    try {
      if (selectedRole) {
        const response = await updateRoleRequest(selectedRole.id, payload);
        setRoles((currentRoles) => currentRoles.map((item) => (item.id === selectedRole.id ? response.data : item)));
        setSuccessMessage('Rol actualizado correctamente.');
      } else {
        const response = await createRoleRequest(payload);
        setRoles((currentRoles) => [...currentRoles, response.data]);
        setSuccessMessage('Rol creado correctamente.');
      }
      closeForm();
    } catch (requestError) {
      setError(getApiErrorMessage(requestError));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!roleToDelete) return;
    setIsDeleting(true);
    setError(null);
    setSuccessMessage(null);
    try {
      const response = await deleteRoleRequest(roleToDelete.id);
      setRoles((currentRoles) => currentRoles.map((item) => (item.id === roleToDelete.id ? response.data : item)));
      setSuccessMessage('Rol desactivado correctamente.');
      setRoleToDelete(null);
    } catch (requestError) {
      setError(getApiErrorMessage(requestError));
    } finally {
      setIsDeleting(false);
    }
  };

  if (isLoading) {
    return <LoadingState title="Cargando roles" message="Estamos consultando roles y permisos del sistema." />;
  }

  if (error && !roles.length) {
    return (
      <ErrorState
        title="No pudimos cargar roles"
        message={error}
        action={<Button onClick={loadRolesData}><RefreshCw className="mr-2 h-4 w-4" /> Intentar nuevamente</Button>}
      />
    );
  }

  return (
    <div className="space-y-4 px-4 sm:px-6 md:px-8 pt-2 pb-4 md:pb-6 pb-32 sm:pb-12 overflow-x-hidden">
      {/* Mobile Navigation Tabs */}
      {canViewUsers && (
        <div className="lg:hidden flex bg-muted/30 p-1 rounded-lg w-full mb-2 border border-border">
          <Link to="/users" className="flex-1 text-center py-2 px-4 rounded-md hover:bg-muted/80 text-muted-foreground font-bold text-sm transition-colors">Usuarios</Link>
          <Link to="/roles" className="flex-1 text-center py-2 px-4 rounded-md bg-background shadow-sm font-bold text-sm text-foreground">Roles</Link>
        </div>
      )}

      <div className="flex flex-col md:flex-row justify-between items-start md:items-end gap-4 mb-2 w-full">
        <div className="flex-1 w-full min-w-[250px]">
          <h1 className="text-3xl font-black text-foreground tracking-tight">Gestión de Roles</h1>
          <p className="text-muted-foreground font-semibold mt-1">Consulta roles del sistema y administra roles personalizados.</p>
        </div>
        <div className="flex w-full md:w-auto items-center gap-2 shrink-0">
          <Button variant="secondary" onClick={loadRolesData} className="font-bold shadow-sm flex-1 md:flex-none justify-center h-12 text-sm">
            <RefreshCw className="w-5 h-5 md:mr-2" />
            <span className="hidden md:inline">Actualizar</span>
          </Button>
          {canCreate && (
            <Button onClick={openCreateForm} size="lg" className="font-bold shadow-sm flex-1 md:flex-none justify-center h-12 text-sm">
              <Plus className="w-5 h-5 mr-2" />
              Nuevo Rol
            </Button>
          )}
        </div>
      </div>

      <div className="space-y-4">
        {!canCreate && (
          <Alert variant="info" title="Modo solo consulta" message="Tu usuario puede consultar roles, pero no crear roles en su ámbito." />
        )}
        {successMessage && <Alert variant="success" title="Operación correcta" message={successMessage} />}
        {error && <Alert variant="danger" title="Revisa la operación" message={error} />}

        <CollapsibleFilterPanel title="Filtros de búsqueda" summary={`${filteredRoles.length} de ${roles.length} roles${typeFilter ? ' · Tipo aplicado' : ''}${statusFilter ? ' · Estado aplicado' : ''}${searchTerm ? ` · ${searchTerm}` : ''}`} actions={hasActiveFilters && <Button variant="ghost" size="sm" onClick={clearFilters} className="min-h-11 text-muted-foreground hover:text-foreground"><FilterX className="w-4 h-4 sm:mr-2" /><span className="hidden sm:inline">Limpiar filtros</span></Button>}>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
              <div className="relative md:col-span-12 lg:col-span-6">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <Input
                  placeholder="Buscar roles por nombre..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="!pl-10 font-medium"
                />
              </div>
            
            <div className="md:col-span-6 lg:col-span-3">
              <select
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm font-medium ring-offset-background placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/50 focus:border-primary disabled:cursor-not-allowed disabled:opacity-50"
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value)}
              >
                <option value="">Todos los tipos</option>
                <option value="system">Base del sistema</option>
                <option value="custom">Personalizado</option>
              </select>
            </div>

            <div className="md:col-span-6 lg:col-span-3">
              <select
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm font-medium ring-offset-background placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/50 focus:border-primary disabled:cursor-not-allowed disabled:opacity-50"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
              >
                <option value="">Todos los estados</option>
                <option value="active">Activos</option>
                <option value="inactive">Inactivos</option>
              </select>
            </div>
          </div>
          
          <div className="mt-3 text-right text-xs font-medium text-muted-foreground">
            Mostrando <strong>{filteredRoles.length}</strong> de <strong>{roles.length}</strong> roles.
          </div>
        </CollapsibleFilterPanel>

        {isFormOpen && (
          <RoleForm
            role={selectedRole}
            permissions={permissions}
            areas={areas}
            templates={roles.filter((item) => item.area_id && item.is_active !== false && !['SUPERADMIN', 'ADMIN', 'ADMIN_GENERAL', 'ADMIN_GRAL'].includes(item.code))}
            currentUser={currentUser}
            isSubmitting={isSubmitting}
            onSubmit={handleSubmitRole}
            onCancel={closeForm}
          />
        )}

        {!filteredRoles.length ? (
          <EmptyState
            title="No encontramos roles"
            message={hasActiveFilters ? 'No hay roles que coincidan con los filtros.' : 'Cuando crees roles, aparecerán aquí.'}
            action={
              hasActiveFilters ? (
                <Button variant="secondary" onClick={clearFilters}><FilterX className="mr-2 w-4 h-4"/> Limpiar filtros</Button>
              ) : canCreate ? (
                <Button onClick={openCreateForm}><Plus className="mr-2 w-4 h-4"/> Crear primer rol</Button>
              ) : null
            }
          />
        ) : (
          <RolesGrid
            roles={filteredRoles}
            canUpdate={canUpdate}
            canDelete={canDelete}
            onEdit={openEditForm}
            onDelete={setRoleToDelete}
          />
        )}
      </div>

      <ConfirmDialog
        open={Boolean(roleToDelete)}
        title="Desactivar rol"
        message={roleToDelete ? `¿Seguro que deseas desactivar el rol ${roleToDelete.name}?` : ''}
        confirmLabel="Sí, desactivar"
        cancelLabel="Cancelar"
        variant="danger"
        isLoading={isDeleting}
        onConfirm={handleConfirmDelete}
        onClose={() => setRoleToDelete(null)}
      />
    </div>
  );
};

export default RolesPage;
