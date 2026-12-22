import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import {
  Airplay,
  RefreshCw,
  Layers,
  Package,
  ArrowRight,
  TrendingUp,
  Clock,
  ShieldCheck,
  Plus,
  Coins,
  QrCode as QrIcon,
  Search,
  CheckCircle2,
  Calendar,
  User,
  Scale,
  Maximize2,
} from '@/design-system/components/Icon/googleIconCompat';
import { useAuthStore } from '../../../store/authStore';
import { useThemeStore } from '../../../store/themeStore';
import { canViewCosts } from '../../../utils/authHelpers';
import { globoApi } from '../services/globoApi';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { PrepareRollMaterialsModal } from '../../../shared/components/wip/PrepareRollMaterialsModal';
import { ScanAndTransformModal } from '../../../shared/components/wip/ScanAndTransformModal';
import { CorteProcessPickupPanel } from '../../../shared/components/wip/CorteProcessPickupPanel';
import { TelaresScrapObservationForm } from '../../../shared/components/wip/TelaresScrapObservationForm';

export const GloboWipPage: React.FC = () => {
  const { user } = useAuthStore();
  const { theme } = useThemeStore();
  const isDark = theme === 'dark';
  const allowCosts = canViewCosts(user);
  const navigate = useNavigate();

  const [activeTab, setActiveTab] = useState<'rolls' | 'warehouse' | 'incoming' | 'history' | 'scrap'>('rolls');
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedRollForPreparation, setSelectedRollForPreparation] = useState<any | null>(null);
  const [isScanModalOpen, setIsScanModalOpen] = useState(false);
  const [scanInitialQr, setScanInitialQr] = useState('');

  const { data: wipData, isLoading, isFetching, refetch } = useQuery({
    queryKey: ['globo-wip-summary'],
    queryFn: () => globoApi.getWipSummary(),
    refetchInterval: 15000,
  });

  const macro = wipData?.macro;
  const rollsInFloor = wipData?.rolls_in_floor || [];
  const rollsIncoming = wipData?.rolls_incoming || [];
  const warehouseMaterials = wipData?.warehouse_materials || [];
  const recentTransformed = wipData?.recent_transformed || [];
  const scrapLogs = wipData?.scrap_logs || [];
  const telaresScrapObservations = wipData?.telares_scrap_observations || [];

  const filteredRolls = rollsInFloor.filter(
    (r) =>
      r.roll_code?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      r.qr_code?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      r.loom?.code?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      r.bom?.name?.toLowerCase().includes(searchTerm.toLowerCase())
  );

  const filteredWarehouse = warehouseMaterials.filter(
    (w) =>
      w.name?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      w.internal_code?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      w.folio_lote?.toLowerCase().includes(searchTerm.toLowerCase())
  );

  return (
    <div className={`p-4 md:p-6 min-h-screen ${isDark ? 'bg-slate-950 text-slate-100' : 'bg-slate-50 text-slate-900'}`}>
      {/* Header */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 mb-6">
        <div>
          <div className="flex items-center gap-2">
            <span className="p-2 bg-orange-500/20 text-orange-500 rounded-lg">
              <Airplay className="h-6 w-6" />
            </span>
            <h1 className="text-2xl md:text-3xl font-extrabold tracking-tight">
              WIP interno y de piso de Liner/Globo
            </h1>
          </div>
          <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
            Custodia en tiempo real de rollos de telares en espera de proceso, insumos de almacén y PTIs terminados.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <Button
            variant="outline"
            onClick={() => refetch()}
            disabled={isFetching}
            className="flex items-center gap-1.5 text-xs font-semibold"
          >
            <RefreshCw className={`h-4 w-4 ${isFetching ? 'animate-spin' : ''}`} />
            Actualizar
          </Button>

          <Button
            onClick={() => navigate('/warehouse/orders?area_id=5&area_name=Globo')}
            variant="outline"
            className="flex items-center gap-1.5 text-xs font-semibold text-purple-600 dark:text-purple-400 border-purple-500/30 hover:bg-purple-500/10"
          >
            <Plus className="h-4 w-4" />
            Solicitar Insumos ODC
          </Button>

          <Button
            onClick={() => {
              setScanInitialQr('');
              setIsScanModalOpen(true);
            }}
            className="bg-orange-600 hover:bg-orange-700 text-white font-black flex items-center gap-2 shadow-lg shadow-orange-600/30 cursor-pointer"
          >
            <QrIcon className="h-4 w-4" />
            Iniciar proceso con QR
          </Button>
        </div>
      </div>

      {/* Macro KPIs Strip */}
      <div className={`grid grid-cols-2 ${allowCosts ? 'lg:grid-cols-5' : 'lg:grid-cols-4'} gap-3.5 mb-6`}>
        <div className={`p-4 rounded-xl border ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'} shadow-sm`}>
          <div className="flex items-center justify-between text-slate-500">
            <span className="text-xs font-bold uppercase tracking-wider">Rollos en Piso</span>
            <Layers className="h-4 w-4 text-orange-500" />
          </div>
          <p className="text-2xl md:text-3xl font-black mt-1 text-orange-500">
            {macro?.total_rolls_in_floor || 0}
          </p>
          <p className="text-xs text-slate-400 mt-0.5">
            {macro?.total_meters_in_floor?.toLocaleString() || 0} metros tela
          </p>
        </div>

        <div className={`p-4 rounded-xl border ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'} shadow-sm`}>
          <div className="flex items-center justify-between text-slate-500">
            <span className="text-xs font-bold uppercase tracking-wider">Kilos Tela WIP</span>
            <Scale className="h-4 w-4 text-blue-500" />
          </div>
          <p className="text-2xl md:text-3xl font-black mt-1 text-blue-500">
            {macro?.total_weight_fabric_kg?.toLocaleString() || 0} <span className="text-sm font-bold text-slate-400">KG</span>
          </p>
          <p className="text-xs text-slate-400 mt-0.5">Tejido crudo en espera</p>
        </div>

        <div className={`p-4 rounded-xl border ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'} shadow-sm`}>
          <div className="flex items-center justify-between text-slate-500">
            <span className="text-xs font-bold uppercase tracking-wider">Insumos Almacén</span>
            <Package className="h-4 w-4 text-purple-500" />
          </div>
          <p className="text-2xl md:text-3xl font-black mt-1 text-purple-500">
            {macro?.total_warehouse_materials_kg?.toLocaleString() || 0} <span className="text-sm font-bold text-slate-400">KG</span>
          </p>
          <p className="text-xs text-slate-400 mt-0.5">Aditivos y pigmentos en piso</p>
        </div>

        <div className={`p-4 rounded-xl border ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'} shadow-sm`}>
          <div className="flex items-center justify-between text-slate-500">
            <span className="text-xs font-bold uppercase tracking-wider">En Tránsito Telares</span>
            <Clock className="h-4 w-4 text-amber-500" />
          </div>
          <p className="text-2xl md:text-3xl font-black mt-1 text-amber-500">
            {macro?.total_rolls_incoming || 0}
          </p>
          <p className="text-xs text-slate-400 mt-0.5">Próximos a recibir</p>
        </div>

        {allowCosts && (
          <div className={`p-4 rounded-xl border ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'} shadow-sm col-span-2 lg:col-span-1`}>
            <div className="flex items-center justify-between text-slate-500">
              <span className="text-xs font-bold uppercase tracking-wider">Valuación WIP Globo</span>
              <Coins className="h-4 w-4 text-emerald-500" />
            </div>
            {macro?.total_valuation_mxn != null ? (
              <>
                <p className="text-2xl font-black mt-1 text-emerald-500">
                  ${Number(macro.total_valuation_mxn).toLocaleString('es-MX', { minimumFractionDigits: 2 })}
                </p>
                <p className="text-xs text-slate-400 mt-0.5">Tela + Insumos en custodia</p>
              </>
            ) : <p className="text-xs text-slate-400 mt-2">Sin valuación disponible</p>}
          </div>
        )}
      </div>

      {/* Navigation Tabs */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 mb-4">
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => setActiveTab('rolls')}
            className={`px-4 py-2 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 ${
              activeTab === 'rolls'
                ? 'bg-orange-600 text-white shadow-md'
                : isDark
                ? 'bg-slate-900 text-slate-300 hover:bg-slate-800'
                : 'bg-white text-slate-700 hover:bg-slate-100 border'
            }`}
          >
            <Layers className="h-4 w-4" />
            Rollos en Piso Globo ({rollsInFloor.length})
          </button>

          <button
            onClick={() => setActiveTab('warehouse')}
            className={`px-4 py-2 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 ${
              activeTab === 'warehouse'
                ? 'bg-purple-600 text-white shadow-md'
                : isDark
                ? 'bg-slate-900 text-slate-300 hover:bg-slate-800'
                : 'bg-white text-slate-700 hover:bg-slate-100 border'
            }`}
          >
            <Package className="h-4 w-4" />
            Insumos Almacén en Piso ({warehouseMaterials.length})
          </button>

          <button
            onClick={() => setActiveTab('incoming')}
            className={`px-4 py-2 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 ${
              activeTab === 'incoming'
                ? 'bg-amber-600 text-white shadow-md'
                : isDark
                ? 'bg-slate-900 text-slate-300 hover:bg-slate-800'
                : 'bg-white text-slate-700 hover:bg-slate-100 border'
            }`}
          >
            <Clock className="h-4 w-4" />
            En Tránsito hacia Globo ({rollsIncoming.length})
          </button>

          <button
            onClick={() => setActiveTab('history')}
            className={`px-4 py-2 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 ${
              activeTab === 'history'
                ? 'bg-emerald-600 text-white shadow-md'
                : isDark
                ? 'bg-slate-900 text-slate-300 hover:bg-slate-800'
                : 'bg-white text-slate-700 hover:bg-slate-100 border'
            }`}
          >
            <CheckCircle2 className="h-4 w-4" />
            PTIs Procesados Recientes ({recentTransformed.length})
          </button>
          <button onClick={() => setActiveTab('scrap')} className={`px-4 py-2 rounded-xl text-xs font-black flex items-center gap-1.5 ${activeTab === 'scrap' ? 'bg-rose-600 text-white shadow-md' : isDark ? 'bg-slate-900 text-slate-300 hover:bg-slate-800' : 'bg-white text-slate-700 hover:bg-slate-100 border'}`}>
            <Scale className="h-4 w-4" /> Merma / Scrap ({scrapLogs.length})
          </button>
        </div>

        <div className="relative w-full sm:w-64">
          <Search className="absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
          <Input
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Buscar..."
            className="pl-8 h-9 text-xs bg-transparent"
          />
        </div>
      </div>

      {/* Content for Tabs */}
      {isLoading ? (
        <div className="text-center py-16 text-slate-500">Cargando inventario WIP de Globo...</div>
      ) : activeTab === 'rolls' ? (
        /* TAB 1: Rollos en Piso Globo */
        filteredRolls.length === 0 ? (
          <div className="text-center py-12 rounded-xl border border-dashed border-slate-700 text-slate-400 bg-white/5">
            No hay rollos físicos en custodia de Globo en este momento.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {filteredRolls.map((roll) => (
              <div
                key={roll.id}
                className={`p-4 rounded-xl border transition-all ${
                  isDark ? 'bg-slate-900 border-slate-800 hover:border-orange-500/50' : 'bg-white border-slate-200'
                } shadow-sm`}
              >
                <div className="flex justify-between items-start gap-2 mb-2">
                  <div>
                    <span className="font-mono text-sm font-black text-orange-500 bg-orange-500/10 px-2 py-0.5 rounded border border-orange-500/30">
                      {roll.roll_code}
                    </span>
                    <span className="text-[11px] font-bold text-slate-400 block mt-1">
                      QR: {roll.qr_code}
                    </span>
                  </div>
                  <span className="text-xs px-2 py-0.5 rounded bg-orange-500/20 text-orange-400 font-bold">
                    EN GLOBO
                  </span>
                </div>

                <div className="text-xs space-y-1 my-3 p-2.5 rounded bg-slate-100 dark:bg-slate-800/60">
                  <div className="flex justify-between">
                    <span className="text-slate-500">Telar Origen:</span>
                    <strong className="text-slate-800 dark:text-slate-200">
                      {roll.loom ? `${roll.loom.code} (${roll.loom.name})` : 'N/A'}
                    </strong>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">BOM Tela:</span>
                    <strong className="text-slate-800 dark:text-slate-200 truncate max-w-[180px]">
                      {roll.bom?.name || 'Estándar'}
                    </strong>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Metros / Peso:</span>
                    <strong className="text-slate-800 dark:text-slate-200 font-mono">
                      {roll.meters} m | {roll.weight_kg} kg
                    </strong>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Ancho / Gramaje:</span>
                    <strong className="text-slate-800 dark:text-slate-200">
                      {roll.width_cm} cm | {roll.grammage_g_per_m} g/m
                    </strong>
                  </div>
                </div>

                <div className="flex justify-between items-center text-xs pt-2 border-t border-slate-200 dark:border-slate-800">
                  <span className="text-slate-500 flex items-center gap-1">
                    <User className="h-3.5 w-3.5" />
                    {roll.operator}
                  </span>
                  <Button
                    size="sm"
                    onClick={() => navigate(`/production/globo?qr=${roll.qr_code}`)}
                    className="h-7 text-xs bg-orange-600 hover:bg-orange-700 text-white font-bold"
                  >
                    Procesar Rollo
                    <ArrowRight className="h-3 w-3 ml-1" />
                  </Button>
                </div>
                <TelaresScrapObservationForm area="GLOBO" roll={roll} onSaved={() => refetch()} />
              </div>
            ))}
          </div>
        )
      ) : activeTab === 'warehouse' ? (
        /* TAB 2: Insumos de Almacén */
        filteredWarehouse.length === 0 ? (
          <div className="text-center py-12 rounded-xl border border-dashed border-slate-700 text-slate-400 bg-white/5">
            No hay materias primas o insumos registrados en el piso de Globo. Solicite una ODC desde Almacén.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {filteredWarehouse.map((w) => (
              <div
                key={w.id}
                className={`p-4 rounded-xl border ${
                  isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'
                } shadow-sm`}
              >
                <div className="flex justify-between items-start gap-2 mb-2">
                  <div>
                    <span className="text-xs font-mono font-bold text-purple-400">{w.internal_code}</span>
                    <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100">{w.name}</h4>
                  </div>
                  <span className="text-xs px-2 py-0.5 rounded bg-purple-500/20 text-purple-400 font-bold">
                    WIP PISO
                  </span>
                </div>

                <div className="text-xs space-y-1 my-3 p-2.5 rounded bg-slate-100 dark:bg-slate-800/60">
                  <div className="flex justify-between">
                    <span className="text-slate-500">Folio Lote:</span>
                    <strong className="text-slate-800 dark:text-slate-200 font-mono">{w.folio_lote}</strong>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">QR Bulto/Contenedor:</span>
                    <strong className="text-slate-800 dark:text-slate-200 font-mono">{w.qr_code}</strong>
                  </div>
                  <div className="flex justify-between items-center pt-1 border-t border-slate-200 dark:border-slate-700">
                    <span className="text-slate-500">Stock en Piso:</span>
                    <span className="text-base font-black text-purple-500 font-mono">{w.amount_kg} KG</span>
                  </div>
                  {allowCosts && w.total_cost_mxn != null && (
                    <div className="flex justify-between items-center text-emerald-500 pt-1">
                      <span>Valuación:</span>
                      <strong className="font-mono">${w.total_cost_mxn.toLocaleString('es-MX', { minimumFractionDigits: 2 })}</strong>
                    </div>
                  )}
                </div>

                <div className="text-[11px] text-slate-500 flex items-center gap-1">
                  <Calendar className="h-3 w-3" />
                  Recibido: {new Date(w.received_at).toLocaleDateString()}
                </div>
              </div>
            ))}
          </div>
        )
      ) : activeTab === 'scrap' ? (
        <div className="space-y-6"><section><h2 className="mb-3 text-lg font-bold">Defectos de Telares detectados al desenrollar</h2>{telaresScrapObservations.length === 0 ? <div className="rounded-xl border border-dashed border-slate-700 p-6 text-center text-slate-400">Aún no hay defectos reportados.</div> : <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">{telaresScrapObservations.map((row: any) => <article key={row.id} className="rounded-xl border border-amber-500/30 bg-slate-900/70 p-4"><div className="flex justify-between gap-2"><strong className="font-mono text-amber-200">Rollo #{row.roll_id}</strong><time className="text-xs text-slate-400">{new Date(row.created_at).toLocaleString()}</time></div><p className="mt-2 text-sm">QR {row.source_qr} · {row.meter_start}–{row.meter_end} m</p><p className="text-sm text-amber-100">{row.scrap_meters} m · ~{row.estimated_weight_kg} kg estimados</p><p className="mt-1 text-xs text-slate-400">Causa: Telares · Detectó {row.recorded_by} · {row.reason}</p></article>)}</div>}</section><section><h2 className="mb-3 text-lg font-bold">Merma propia de Globo</h2>{scrapLogs.length === 0 ? <div className="rounded-xl border border-dashed border-slate-700 p-6 text-center text-slate-400">No hay registros de merma de proceso.</div> : <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">{scrapLogs.map((log: any) => <article key={log.id} className="rounded-xl border border-rose-500/30 bg-slate-900/70 p-4"><div className="flex flex-wrap justify-between gap-2"><strong className="font-mono text-rose-300">{log.output_pti_code}</strong><time className="text-xs text-slate-400">{new Date(log.created_at).toLocaleString()}</time></div><p className="mt-1 text-sm text-slate-300">Ficha {log.specification_code} · {log.recorded_by}</p><p className="mt-2 font-mono text-sm text-rose-200">{log.scrap_meters} m · {log.scrap_weight_kg ?? 'Sin pesar'}{log.scrap_weight_kg == null ? '' : ' kg'}</p>{log.reason && <p className="mt-1 text-xs text-slate-400">Motivo: {log.reason}</p>}</article>)}</div>}</section></div>
      ) : activeTab === 'incoming' ? (
        <div className="space-y-5">
        <CorteProcessPickupPanel area="GLOBO" onReceived={() => refetch()} />
        {/* Rollos con ruta a Globo pero aún no recogidos bajo una orden de Corte */}
        {rollsIncoming.length === 0 ? (
          <div className="text-center py-12 rounded-xl border border-dashed border-slate-700 text-slate-400 bg-white/5">
            No hay rollos de Telares pendientes de recogida para Globo.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {rollsIncoming.map((roll) => (
              <div
                key={roll.id}
                className={`p-4 rounded-xl border ${
                  isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'
                } shadow-sm`}
              >
                <div className="flex justify-between items-start gap-2 mb-2">
                  <span className="font-mono text-sm font-black text-amber-500">{roll.roll_code}</span>
                  <span className="text-xs px-2 py-0.5 rounded bg-amber-500/20 text-amber-400 font-bold">
                    PRÓXIMO A GLOBO
                  </span>
                </div>
                <div className="text-xs space-y-1 my-3 p-2.5 rounded bg-slate-100 dark:bg-slate-800/60">
                  <div className="flex justify-between">
                    <span className="text-slate-500">Telar Origen:</span>
                    <strong>{roll.loom?.code || 'N/A'}</strong>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Metros / Peso:</span>
                    <strong>{roll.meters} m | {roll.weight_kg} kg</strong>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Ruta Programada:</span>
                    <strong className="text-orange-400">{roll.route?.join(' → ')}</strong>
                  </div>
                </div>

                <div className="flex items-center gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setSelectedRollForPreparation(roll)}
                    className="flex-1 text-xs border-amber-500/40 text-amber-500 hover:bg-amber-500/10 font-bold"
                  >
                    🔍 Verificar WIP
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => {
                      setScanInitialQr(roll.qr_code);
                      setIsScanModalOpen(true);
                    }}
                    className="flex-1 text-xs bg-orange-600 hover:bg-orange-700 text-white font-bold"
                  >
                    📷 Recibir Rollo
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
        </div>
      ) : (
        /* TAB 4: PTIs Procesados Recientes */
        recentTransformed.length === 0 ? (
          <div className="text-center py-12 rounded-xl border border-dashed border-slate-700 text-slate-400 bg-white/5">
            Aún no hay rollos registrados como finalizados en la etapa Globo el día de hoy.
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-100 dark:bg-slate-900 text-slate-500 font-bold uppercase">
                <tr>
                  <th className="p-3">Rollo / QR</th>
                  <th className="p-3">BOM Base</th>
                  <th className="p-3">Metros Salida</th>
                  <th className="p-3">Peso Salida</th>
                  <th className="p-3">Operador</th>
                  <th className="p-3">Fecha Término</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {recentTransformed.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-100/50 dark:hover:bg-slate-800/50">
                    <td className="p-3 font-mono font-bold text-orange-500">{item.roll_code}</td>
                    <td className="p-3">{item.bom_name}</td>
                    <td className="p-3 font-mono">{item.meters_out} m</td>
                    <td className="p-3 font-mono">{item.weight_out_kg} kg</td>
                    <td className="p-3">{item.operator}</td>
                    <td className="p-3 text-slate-400">{new Date(item.finished_at).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      )}

      {/* Modal para Preparar Materiales / ODC */}
      <PrepareRollMaterialsModal
        isOpen={Boolean(selectedRollForPreparation)}
        onClose={() => setSelectedRollForPreparation(null)}
        area="GLOBO"
        roll={selectedRollForPreparation}
        api={globoApi}
        onOdcCreated={() => refetch()}
      />

      {/* Modal para Escanear QR y Transformar Rollo */}
      <ScanAndTransformModal
        isOpen={isScanModalOpen}
        onClose={() => {
          setIsScanModalOpen(false);
          setScanInitialQr('');
        }}
        area="GLOBO"
        initialQr={scanInitialQr}
        api={globoApi}
        onSuccess={() => refetch()}
      />
    </div>
  );
};
export default GloboWipPage;
