import React, { useMemo, useState } from 'react';
import { FilterX, Plus, RefreshCw, Search, LayoutGrid, List } from '@/design-system/components/Icon/googleIconCompat';
import CollapsibleFilterPanel from '@/components/shared/CollapsibleFilterPanel';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams, Link } from 'react-router-dom';

import { Alert } from '@/components/ui/alert.tsx';
import { Card, Button, Input, TopBar } from '../../../design-system';

import EmptyState from '@/components/feedback/EmptyState';
import ErrorState from '@/components/feedback/ErrorState';
import LoadingState from '@/components/feedback/LoadingState';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

import { useUsersQuery } from '../hooks/useUsers';
import { getRolesRequest } from '../../roles/services/rolesApi';
import { includesNormalized } from '@/utils/filters';
import { PermissionGate } from '@/shared/components/auth/PermissionGate';
import { useAuthStore } from '@/store/authStore';
import { isAdminUser, isSupervisorUser, isAreaAdminUser, getUserAreaCode } from '@/utils/authHelpers';

import UserForm from '../components/UserForm';
import UsersGrid from '../components/UsersTable';
import UsersList from '../components/UsersList';
import { User } from '../types/user';

const UsersPage: React.FC = () => {
  const [selectedUser, setSelectedUser] = useState<User | null>(null);
  const [isFormOpen, setIsFormOpen] = useState(false);

  const [searchTerm, setSearchTerm] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('list');

  // Queries
  const { data: users = [], isLoading, isError, error, refetch } = useUsersQuery();
  
  // Queries temporales para selectores (se refactorizarán en sus propios módulos luego)
  const { data: rolesResponse } = useQuery({
    queryKey: ['roles'],
    queryFn: getRolesRequest,
  });

  const { user: currentUser, hasPermission } = useAuthStore();
  const currentRoleCode = (currentUser?.role?.code || '').toUpperCase();
  const isGlobalAdmin = isAdminUser(currentUser);
  const isSuperAdmin = currentRoleCode === 'SUPERADMIN';
  const isAreaAdmin = !isGlobalAdmin && isAreaAdminUser(currentUser);
  const isSupervisor = isSupervisorUser(currentUser);
  const isTelaresSupervisor = currentRoleCode === 'SUPERVISOR_TELARES';
  const isWarehouseUser = !isGlobalAdmin && (['ADMIN_ALM', 'SUP_ALM', 'WAREHOUSEMAN'].includes(currentRoleCode) ||
                          currentUser?.area?.code === 'ALMACEN' ||
                          currentUser?.area?.code === 'ALM');
  const isExtrusionAdmin = !isGlobalAdmin && (['ADMIN_EXT', 'ADMIN_EXTRUSION'].includes(currentRoleCode) ||
                          currentUser?.area?.code === 'EXTRUSION');
  const isTelaresAdmin = !isGlobalAdmin && !isSupervisor && (['ADMIN_TELARES', 'ADMIN_TEL'].includes(currentRoleCode) ||
                          getUserAreaCode(currentUser) === 'TELARES');
  const isLaminadoAdmin = !isGlobalAdmin && !isSupervisor && currentRoleCode === 'ADMIN_LAMINADO';
  const isGloboAdmin = !isGlobalAdmin && !isSupervisor && currentRoleCode === 'ADMIN_GLOBO';
  const isTelaresUser = isTelaresAdmin || isTelaresSupervisor;
  const canViewRoles = !isAreaAdmin && hasPermission('roles.read');
  
  const [searchParams, setSearchParams] = useSearchParams();

  React.useEffect(() => {
    const openUserId = searchParams.get('openUser');
    if (openUserId && users.length > 0 && !isFormOpen) {
      const targetUser = users.find((u) => String(u.id) === openUserId);
      if (targetUser) {
        setSelectedUser(targetUser);
        setIsFormOpen(true);
        searchParams.delete('openUser');
        setSearchParams(searchParams, { replace: true });
      }
    }
  }, [searchParams, users, isFormOpen, setSearchParams]);

  // Ocultamos el rol SUPERADMIN para todos los que no son SuperAdmin
  let roles = (rolesResponse?.data || []).filter((r: any) => isSuperAdmin || r.code !== 'SUPERADMIN');

  if (isSupervisor) {
    if (currentRoleCode === 'SUP_ALM') {
      roles = roles.filter((r: any) => Number(r.area_id || r.area?.id) === 1 && Number(r.level) < Number(currentUser?.role?.level));
    } else if (isTelaresSupervisor) {
      roles = roles.filter((r: any) => ['SUPERVISOR_TELARES', 'OPERADOR_TELARES'].includes(String(r.code || '').toUpperCase()));
    } else if (currentRoleCode === 'SUPERVISOR_EXTRUSION') {
      roles = roles.filter((r: any) => ['SUPERVISOR_EXTRUSION', 'OPERADOR_EXTRUSION'].includes(String(r.code || '').toUpperCase()));
    } else {
      roles = roles.filter((r: any) => r.code === 'EMPLEADO' || r.code?.includes('EMPLEADO'));
    }
  }

  if (isWarehouseUser) {
    roles = roles.filter((r: any) => 
      r.code === 'ADMIN_ALM' || 
      r.code === 'WAREHOUSEMAN' || 
      r.name?.toUpperCase().includes('ALMAC') ||
      r.area?.code === 'ALMACEN' ||
      r.area?.code === 'ALM' ||
      Number(r.area_id || r.area?.id) === 1
    );
  }

  if (isExtrusionAdmin) {
    roles = roles.filter((r: any) => ['SUPERVISOR_EXTRUSION', 'OPERADOR_EXTRUSION'].includes(String(r.code || '').toUpperCase()));
  }
  if (isTelaresAdmin) {
    roles = roles.filter((r: any) => ['SUPERVISOR_TELARES', 'OPERADOR_TELARES'].includes(String(r.code || '').toUpperCase()));
  }
  if (isLaminadoAdmin) {
    roles = roles.filter((r: any) => ['SUPERVISOR_LAMINADO', 'OPERADOR_LAMINADO'].includes(String(r.code || '').toUpperCase()));
  }
  if (isGloboAdmin) {
    roles = roles.filter((r: any) => ['SUPERVISOR_GLOBO', 'OPERADOR_GLOBO'].includes(String(r.code || '').toUpperCase()));
  }

  const filteredUsers = useMemo(() => {
    return users
      .filter((user) => {
        // Ocultar usuarios que sean SuperAdmin si el usuario actual no lo es
        const userIsSuperAdmin = user.rolNombre.toUpperCase().includes('SUPERADMIN');
        if (!isSuperAdmin && userIsSuperAdmin) return false;

        // Para usuarios de Almacén (ADMIN_ALM), solo se mostrarán los que son de almacén
        if (isWarehouseUser || currentRoleCode === 'SUP_ALM') {
          const areaUpper = (user.areaNombre || '').toUpperCase();
          const rolUpper = (user.rolNombre || '').toUpperCase();
          const isFromAlm = areaUpper.includes('ALMAC') || 
                            areaUpper === 'ALM' || 
                            rolUpper.includes('ALMAC') || 
                            rolUpper.includes('WAREHOUSE') ||
                            rolUpper.includes('SUP_ALM');
          if (!isFromAlm) return false;
        }

        // Para usuarios de Extrusión (ADMIN_EXT), solo se mostrarán los que son de extrusión
        if (isExtrusionAdmin) {
          const areaUpper = (user.areaNombre || '').toUpperCase();
          const rolUpper = (user.rolNombre || '').toUpperCase();
          const isFromExt = areaUpper.includes('EXTRUSI') || 
                            rolUpper.includes('EXTRUSI');
          if (!isFromExt) return false;
        }

        if (isTelaresUser) {
          const areaUpper = (user.areaNombre || '').toUpperCase();
          const rolUpper = (user.rolNombre || '').toUpperCase();
          const isFromTelares = areaUpper.includes('TELAR') || rolUpper.includes('TELAR');
          if (!isFromTelares) return false;
        }

        if (isLaminadoAdmin || isGloboAdmin) {
          const expectedArea = isLaminadoAdmin ? 'LAMINADO' : 'GLOBO';
          const areaUpper = (user.areaNombre || '').toUpperCase();
          const roleUpper = (user.rolNombre || '').toUpperCase();
          if (!areaUpper.includes(expectedArea) && !roleUpper.includes(expectedArea)) return false;
        }

        const searchableText = [
          user.nombres,
          user.apellidos,
          user.username,
          user.numeroNomina,
          user.correo,
          user.telefono,
          user.rolNombre,
          user.areaNombre,
        ]
          .filter(Boolean)
          .join(' ');

        const matchesSearch = includesNormalized(searchableText, searchTerm);
        const matchesRole = roleFilter ? String(user.rolId) === String(roleFilter) : true;
        const matchesStatus = statusFilter ? user.status === statusFilter : true;

        return matchesSearch && matchesRole && matchesStatus;
      })
      .sort((a, b) => Number(a.id) - Number(b.id));
  }, [users, searchTerm, roleFilter, statusFilter, isWarehouseUser, isExtrusionAdmin, isTelaresUser, isLaminadoAdmin, isGloboAdmin, isSuperAdmin, currentRoleCode]);

  const groupedUsers = useMemo(() => {
    const groups: Record<string, User[]> = {};
    
    filteredUsers.forEach(user => {
      // Si no tiene areaNombre, asumimos 'Global'
      const area = user.areaNombre || 'Global';
      if (!groups[area]) {
        groups[area] = [];
      }
      groups[area].push(user);
    });

    // Ordenar dentro de cada grupo por nombre de rol
    Object.values(groups).forEach(group => {
      group.sort((a, b) => a.rolNombre.localeCompare(b.rolNombre));
    });

    // Ordenar las llaves (Global primero, luego alfabéticamente)
    return Object.fromEntries(
      Object.entries(groups).sort(([areaA], [areaB]) => {
        if (areaA === 'Global') return -1;
        if (areaB === 'Global') return 1;
        return areaA.localeCompare(areaB);
      })
    );
  }, [filteredUsers]);

  const hasActiveFilters = Boolean(searchTerm || roleFilter || statusFilter);

  const clearFilters = () => {
    setSearchTerm('');
    setRoleFilter('');
    setStatusFilter('');
  };

  const openCreateForm = () => {
    setSelectedUser(null);
    setIsFormOpen(true);
  };

  const openEditForm = (targetUser: User) => {
    setSelectedUser(targetUser);
    setIsFormOpen(true);
  };

  const closeForm = () => {
    setSelectedUser(null);
    setIsFormOpen(false);
  };

  if (isLoading) {
    return <LoadingState title="Cargando usuarios" message="Sincronizando con el servidor..." />;
  }

  if (isError) {
    return (
      <ErrorState
        title="Error al cargar usuarios"
        message={error instanceof Error ? error.message : 'Ocurrió un error inesperado'}
        action={
          <Button onClick={() => refetch()}>
            <RefreshCw className="mr-2 h-4 w-4" /> Intentar nuevamente
          </Button>
        }
      />
    );
  }

  return (
    <div className="space-y-4 px-4 sm:px-6 md:px-8 pt-2 pb-4 md:pb-6 pb-32 sm:pb-12 overflow-x-hidden">
      
      {/* Mobile Navigation Tabs */}
      {canViewRoles && (
        <div className="lg:hidden flex bg-muted/30 p-1 rounded-lg w-full mb-2 border border-border">
          <Link to="/users" className="flex-1 text-center py-2 px-4 rounded-md bg-background shadow-sm font-bold text-sm text-foreground">Usuarios</Link>
          <Link to="/roles" className="flex-1 text-center py-2 px-4 rounded-md hover:bg-muted/80 text-muted-foreground font-bold text-sm transition-colors">Roles</Link>
        </div>
      )}

      <div className="flex flex-col md:flex-row justify-between items-start md:items-end gap-4 mb-2 w-full">
        <div className="flex-1 w-full min-w-[250px]">
          <h1 className="text-3xl font-black text-foreground tracking-tight">Gestión de Usuarios</h1>
          <p className="text-muted-foreground font-semibold mt-1">{isExtrusionAdmin ? 'Consulta y administra únicamente usuarios de Extrusión.' : isTelaresUser ? 'Consulta y administra únicamente usuarios de Telares.' : 'Administra accesos, roles y áreas del personal.'}</p>
        </div>
        {(hasPermission('users.create') || currentRoleCode === 'SUP_ALM') && (
          <Button onClick={openCreateForm} size="lg" className="font-bold shadow-sm w-full md:w-auto h-12 text-sm shrink-0">
            <Plus className="w-5 h-5 mr-2" />
            Nuevo Usuario
          </Button>
        )}
      </div>

      <div className="space-y-4">
          <CollapsibleFilterPanel
            title="Filtros de búsqueda"
            summary={`${filteredUsers.length} de ${users.length} usuarios${roleFilter ? ' · Rol aplicado' : ''}${statusFilter ? ' · Estado aplicado' : ''}${searchTerm ? ` · ${searchTerm}` : ''}`}
            actions={<div className="flex items-center gap-2">
              {hasActiveFilters && <Button variant="ghost" size="sm" onClick={clearFilters} className="min-h-11 text-muted-foreground hover:text-foreground"><FilterX className="w-4 h-4 sm:mr-2" /><span className="hidden sm:inline">Limpiar filtros</span></Button>}
                <div className="flex items-center gap-1 bg-secondary/50 p-1 rounded-md shrink-0">
                  <button
                      type="button"
                      onClick={() => setViewMode('list')}
                      className={`p-1.5 rounded-sm text-sm flex items-center justify-center transition-colors ${viewMode === 'list' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}
                      title="Vista de lista"
                  >
                      <List size={18} />
                  </button>
                  <button
                      type="button"
                      onClick={() => setViewMode('grid')}
                      className={`p-1.5 rounded-sm text-sm flex items-center justify-center transition-colors ${viewMode === 'grid' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}
                      title="Vista de tarjetas"
                  >
                      <LayoutGrid size={18} />
                  </button>
                </div>
            </div>}
          >

            <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
              <div className="relative md:col-span-12 lg:col-span-6">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <Input
                  placeholder="Nómina, Nombre, Correo..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="!pl-10 font-medium"
                />
              </div>
              
              <div className="md:col-span-6 lg:col-span-3">
                <Select 
                  value={roleFilter || "all"} 
                  onValueChange={(val) => setRoleFilter(val === "all" ? "" : val)}
                >
                  <SelectTrigger className="h-10 border-input bg-background font-medium focus:ring-2 focus:ring-primary/50">
                    <SelectValue placeholder="Todos los roles" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Todos los roles</SelectItem>
                    {roles.map((r: any) => (
                      <SelectItem key={r.id} value={r.id.toString()}>{r.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="md:col-span-6 lg:col-span-3">
                <Select 
                  value={statusFilter || "all"} 
                  onValueChange={(val) => setStatusFilter(val === "all" ? "" : val)}
                >
                  <SelectTrigger className="h-10 border-input bg-background font-medium focus:ring-2 focus:ring-primary/50">
                    <SelectValue placeholder="Todos los estados" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Todos los estados</SelectItem>
                    <SelectItem value="ACTIVE">Activos</SelectItem>
                    <SelectItem value="INACTIVE">Inactivos</SelectItem>
                    <SelectItem value="PENDING">Pendientes</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            
            <div className="mt-3 text-right text-xs text-muted-foreground">
              Mostrando <strong>{filteredUsers.length}</strong> de <strong>{users.length}</strong> usuarios.
            </div>
          </CollapsibleFilterPanel>

          {isFormOpen && (
            <UserForm user={selectedUser} roles={roles} onClose={closeForm} />
          )}

          {!filteredUsers.length ? (
            <EmptyState
              title="No encontramos usuarios"
              message={
                hasActiveFilters
                  ? 'No hay usuarios que coincidan con los filtros.'
                  : 'Cuando crees usuarios, aparecerán aquí.'
              }
            />
          ) : (
            <div className="space-y-8">
              {Object.entries(groupedUsers).map(([area, groupUsers]) => (
                <div key={area} className="space-y-4">
                  <div className="flex items-center gap-3 border-b border-border pb-2">
                    <h2 className="text-xl font-bold text-foreground m-0">{area}</h2>
                    <span className="bg-primary/10 text-primary text-xs font-bold px-2 py-0.5 rounded-full">
                      {groupUsers.length}
                    </span>
                  </div>
                  {viewMode === 'list' ? (
                    <UsersList users={groupUsers} onEdit={openEditForm} />
                  ) : (
                    <UsersGrid users={groupUsers} onEdit={openEditForm} />
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
    </div>
  );
};

export default UsersPage;
