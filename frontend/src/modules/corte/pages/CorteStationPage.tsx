import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { AlertTriangle, ClipboardList, Layers, Package, PackageCheck, Plus, QrCode, RefreshCw, Scissors, Trash2 } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { QrScannerButton } from '../../../shared/components/scan/QrScannerButton';
import { AreaScrapControlPanel } from '../../../shared/components/wip/AreaScrapControlPanel';
import axiosClient from '../../../api/axiosClient';
import { corteApi } from '../../../api/corte.api';

export default function CorteStationPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<'receive' | 'cut' | 'odc' | 'scrap'>('receive');
  const [directQr, setDirectQr] = useState('');

  // Optional Warehouse ODC request state
  const [odcPartId, setOdcPartId] = useState('');
  const [odcItems, setOdcItems] = useState<Array<{ material_id: string; quantity: string }>>([]);
  const [odcNotes, setOdcNotes] = useState('');

  // Bundle cutting form
  const [sourceRollId, setSourceRollId] = useState<string>('');
  const [cutPartSpecId, setCutPartSpecId] = useState<string>('');
  const [bigbagModelId, setBigbagModelId] = useState<string>('');
  const [virginQr, setVirginQr] = useState('');
  const [piecesCount, setPiecesCount] = useState('50');
  const [metersConsumed, setMetersConsumed] = useState('');
  const [scrapWeightKg, setScrapWeightKg] = useState('0');
  const [keepRollRemnant, setKeepRollRemnant] = useState(true);
  const [notes, setNotes] = useState('');

  const wipQuery = useQuery({
    queryKey: ['corte-wip-all'],
    queryFn: corteApi.getWip,
    refetchInterval: 15000,
  });
  const partsQuery = useQuery({
    queryKey: ['corte-cut-parts-active'],
    queryFn: () => corteApi.listCutParts(false),
  });
  const modelsQuery = useQuery({
    queryKey: ['corte-bigbag-models-active'],
    queryFn: () => corteApi.listBigBagModels(false),
  });
  const bundlesQuery = useQuery({
    queryKey: ['corte-bundles'],
    queryFn: corteApi.listBundles,
    refetchInterval: 15000,
  });
  const scrapQuery = useQuery({
    queryKey: ['corte-scrap-summary'],
    queryFn: corteApi.getScrapSummary,
    enabled: activeTab === 'scrap',
  });
  const warehouseWipQuery = useQuery({
    queryKey: ['corte-warehouse-wip'],
    queryFn: corteApi.getWarehouseWip,
    enabled: activeTab === 'odc',
  });
  const warehouseMaterialsQuery = useQuery({
    queryKey: ['corte-odc-materials-catalog'],
    queryFn: async () => (await axiosClient.get('/materials', { params: { page: 1, pageSize: 250, status: 'ACTIVE' } })).data?.data ?? [],
    enabled: activeTab === 'odc',
  });
  const warehouseMaterials: Array<{ id: number; internal_code: string; name: string; base_unit?: { code?: string } }> =
    Array.isArray(warehouseMaterialsQuery.data) ? warehouseMaterialsQuery.data : [];

  const createOdcMutation = useMutation({
    mutationFn: () => corteApi.createCorteOdc({
      items: odcItems
        .filter((row) => Number(row.material_id) > 0 && Number(row.quantity) > 0)
        .map((row) => ({ material_id: Number(row.material_id), quantity: Number(row.quantity) })),
      notes: odcNotes || undefined,
      cut_part_code: parts.find((p) => String(p.id) === odcPartId)?.code || null,
    }),
    onSuccess: (data) => {
      toast.success(data?.message || 'ODC creada hacia Almacén.');
      setOdcItems([]);
      setOdcNotes('');
      setOdcPartId('');
      queryClient.invalidateQueries({ queryKey: ['corte-warehouse-wip'] });
    },
    onError: (err: any) => toast.error(err?.response?.data?.message || err?.message || 'No se pudo generar la ODC.'),
  });

  const directPickupMutation = useMutation({
    mutationFn: (qrCode: string) => corteApi.directPickupScan(qrCode),
    onSuccess: (data) => {
      toast.success(data?.message || 'Rollo recibido directamente en Corte.');
      setDirectQr('');
      queryClient.invalidateQueries({ queryKey: ['corte-wip-all'] });
    },
    onError: (err: any) => toast.error(err?.response?.data?.message || err?.message || 'No se pudo recibir el rollo.'),
  });

  const createBundleMutation = useMutation({
    mutationFn: () => corteApi.createBundle({
      source_roll_id: Number(sourceRollId),
      cut_part_spec_id: Number(cutPartSpecId),
      bigbag_model_id: bigbagModelId ? Number(bigbagModelId) : null,
      virgin_qr_code: virginQr,
      pieces_count: Number(piecesCount),
      meters_consumed: Number(metersConsumed),
      scrap_weight_kg: Number(scrapWeightKg || 0),
      keep_roll_remnant: keepRollRemnant,
      notes: notes || undefined,
    }),
    onSuccess: (data) => {
      toast.success(data?.message || 'Atado de corte etiquetado con QR.');
      setVirginQr('');
      setMetersConsumed('');
      setScrapWeightKg('0');
      setNotes('');
      queryClient.invalidateQueries({ queryKey: ['corte-wip-all'] });
      queryClient.invalidateQueries({ queryKey: ['corte-bundles'] });
      queryClient.invalidateQueries({ queryKey: ['corte-scrap-summary'] });
    },
    onError: (err: any) => toast.error(err?.response?.data?.message || err?.message || 'Error al registrar atado.'),
  });

  const wipRolls = wipQuery.data || [];
  const parts = partsQuery.data || [];
  const models = modelsQuery.data || [];
  const bundles = bundlesQuery.data || [];

  const handleSelectPart = (id: string) => {
    setCutPartSpecId(id);
    const spec = parts.find((p) => String(p.id) === id);
    if (spec?.default_bundle_size) setPiecesCount(String(spec.default_bundle_size));
  };

  return (
    <main className="min-h-screen bg-slate-50 p-4 text-slate-900 dark:bg-slate-950 dark:text-slate-100 sm:p-6">
      <header className="mb-6 flex flex-col justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Estación de Corte (QR-First)</h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
            Recibe rollos directos de Telares, Laminado o Liner/Globo y genera atados trazados con 1 QR por paquete.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" className="min-h-11" onClick={() => navigate('/corte/laminado-orders')}>
            <ClipboardList className="mr-2 h-4 w-4" />Órdenes a Laminado / Liner
          </Button>
          <Button variant="outline" className="min-h-11" onClick={() => navigate('/corte/catalogos')}>
            <Layers className="mr-2 h-4 w-4" />Catálogos de Corte
          </Button>
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() => { wipQuery.refetch(); bundlesQuery.refetch(); warehouseWipQuery.refetch(); }}
          >
            <RefreshCw className="mr-2 h-4 w-4" />Actualizar
          </Button>
        </div>
      </header>

      <div className="mb-6 flex flex-wrap gap-2" role="tablist" aria-label="Flujo de Corte">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'receive'}
          onClick={() => setActiveTab('receive')}
          className={`flex min-h-11 items-center gap-2 rounded-xl border px-4 py-2 text-sm font-bold ${
            activeTab === 'receive'
              ? 'border-blue-600 bg-blue-600 text-white'
              : 'border-slate-300 bg-white text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
          }`}
        >
          <QrCode className="h-4 w-4" />
          1. Recibir Rollos & WIP ({wipRolls.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'cut'}
          onClick={() => setActiveTab('cut')}
          className={`flex min-h-11 items-center gap-2 rounded-xl border px-4 py-2 text-sm font-bold ${
            activeTab === 'cut'
              ? 'border-blue-600 bg-blue-600 text-white'
              : 'border-slate-300 bg-white text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
          }`}
        >
          <Scissors className="h-4 w-4" />
          2. Cortar y Etiquetar Atado ({bundles.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'odc'}
          onClick={() => setActiveTab('odc')}
          className={`flex min-h-11 items-center gap-2 rounded-xl border px-4 py-2 text-sm font-bold ${
            activeTab === 'odc'
              ? 'border-purple-600 bg-purple-600 text-white'
              : 'border-slate-300 bg-white text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
          }`}
        >
          <Package className="h-4 w-4" />
          3. Insumos / ODC Almacén
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'scrap'}
          onClick={() => setActiveTab('scrap')}
          className={`flex min-h-11 items-center gap-2 rounded-xl border px-4 py-2 text-sm font-bold ${
            activeTab === 'scrap'
              ? 'border-rose-600 bg-rose-600 text-white'
              : 'border-slate-300 bg-white text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
          }`}
        >
          <AlertTriangle className="h-4 w-4" />
          4. Merma / Scrap
        </button>
      </div>

      {activeTab === 'receive' && (
        <div className="space-y-6">
          <section className="rounded-2xl border border-blue-200 bg-white p-5 shadow-sm dark:border-blue-900 dark:bg-slate-900">
            <h2 className="text-lg font-bold">Recogida Directa desde Telares (sin Laminado/Liner)</h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
              Escanea un rollo libre de Tejido para asignarlo directamente a la custodia de Corte. Los rollos apartados para Venta se bloquean automáticamente.
            </p>
            <div className="mt-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-end">
              <label className="text-sm font-semibold">
                QR del rollo de Telares
                <Input
                  value={directQr}
                  onChange={(e) => setDirectQr(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && directQr.trim()) directPickupMutation.mutate(directQr.trim()); }}
                  placeholder="Escanea el QR viajero del rollo"
                  className="mt-1 min-h-12 font-mono"
                />
              </label>
              <QrScannerButton title="Escanear rollo de Telares" onScan={(val) => directPickupMutation.mutate(val)} />
              <Button
                type="button"
                className="min-h-12"
                disabled={!directQr.trim() || directPickupMutation.isPending}
                onClick={() => directPickupMutation.mutate(directQr.trim())}
              >
                {directPickupMutation.isPending ? 'Validando…' : 'Recibir en Corte'}
              </Button>
            </div>
          </section>

          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <h2 className="mb-4 text-lg font-bold">Rollos Disponibles en WIP de Corte</h2>
            {wipRolls.length === 0 ? (
              <p className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-600 dark:border-slate-700 dark:text-slate-400">
                No hay rollos en WIP de Corte. Escanea un rollo de Telares arriba o recibe rollos en Solicitudes a Laminado/Liner.
              </p>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {wipRolls.map((r) => (
                  <article key={r.id} className="rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="font-mono font-bold text-blue-700 dark:text-blue-300">{r.roll_code}</p>
                        <p className="text-xs text-slate-600 dark:text-slate-400">QR: {r.qr_code}</p>
                      </div>
                      <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-bold text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200">
                        {r.source_origin}
                      </span>
                    </div>
                    <p className="mt-2 text-sm font-semibold">{r.product_name || r.bom?.name || 'Rollo disponible'}</p>
                    <p className="mt-1 font-mono text-sm font-bold">{r.meters} m · {r.weight_kg} kg</p>
                  </article>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {activeTab === 'cut' && (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,460px)_minmax(0,1fr)]">
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <h2 className="mb-4 text-lg font-bold">Registrar Atado / Paquete de Corte (1 QR)</h2>
            <form
              className="space-y-3"
              onSubmit={(e) => { e.preventDefault(); createBundleMutation.mutate(); }}
            >
              <label className="block text-sm font-semibold">
                1. Rollo origen (WIP de Corte)
                <select
                  required
                  value={sourceRollId}
                  onChange={(e) => setSourceRollId(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  <option value="">Selecciona rollo disponible…</option>
                  {wipRolls.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.roll_code} · {r.meters} m ({r.source_origin})
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-sm font-semibold">
                2. Pieza cortada (Catálogo de Corte)
                <select
                  required
                  value={cutPartSpecId}
                  onChange={(e) => handleSelectPart(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  <option value="">Selecciona pieza…</option>
                  {parts.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.code} · {p.name} {p.is_universal ? '(Universal)' : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-sm font-semibold">
                3. Destino / Modelo BigBag (opcional)
                <select
                  value={bigbagModelId}
                  onChange={(e) => setBigbagModelId(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  <option value="">Stock Universal / Libre (sin modelo específico)</option>
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.code} · {m.name}
                    </option>
                  ))}
                </select>
              </label>
              <div className="grid grid-cols-3 gap-2">
                <label className="block text-xs font-semibold">
                  Piezas en atado
                  <Input required type="number" min="1" value={piecesCount} onChange={(e) => setPiecesCount(e.target.value)} className="mt-1 min-h-11 font-mono" />
                </label>
                <label className="block text-xs font-semibold">
                  Metros usados
                  <Input required type="number" step="0.01" min="0.1" value={metersConsumed} onChange={(e) => setMetersConsumed(e.target.value)} className="mt-1 min-h-11 font-mono" />
                </label>
                <label className="block text-xs font-semibold">
                  Merma / Retazo (kg)
                  <Input type="number" step="0.01" min="0" value={scrapWeightKg} onChange={(e) => setScrapWeightKg(e.target.value)} className="mt-1 min-h-11 font-mono" />
                </label>
              </div>
              <label className="flex min-h-11 items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-semibold dark:border-slate-700 dark:bg-slate-950">
                <input type="checkbox" checked={keepRollRemnant} onChange={(e) => setKeepRollRemnant(e.target.checked)} />
                Conservar remanente de rollo en WIP para siguiente turno
              </label>
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2">
                <label className="block text-sm font-semibold">
                  4. QR Virgen del Atado
                  <Input
                    required
                    value={virginQr}
                    onChange={(e) => setVirginQr(e.target.value)}
                    placeholder="Escanea QR virgen de Corte"
                    className="mt-1 min-h-11 font-mono"
                  />
                </label>
                <QrScannerButton title="Escanear QR virgen de Corte" onScan={(val) => setVirginQr(val)} />
              </div>
              <Button type="submit" className="min-h-12 w-full" disabled={createBundleMutation.isPending}>
                <PackageCheck className="mr-2 h-4 w-4" />
                {createBundleMutation.isPending ? 'Registrando atado…' : 'Generar Atado y Vincular QR'}
              </Button>
            </form>
          </section>

          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <h2 className="mb-4 text-lg font-bold">Atados / Paquetes Generados en Corte</h2>
            {bundles.length === 0 ? (
              <p className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-600 dark:border-slate-700 dark:text-slate-400">
                Todavía no hay atados etiquetados.
              </p>
            ) : (
              <div className="space-y-3">
                {bundles.map((b) => (
                  <article key={b.id} className="rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <strong className="font-mono text-blue-700 dark:text-blue-300">{b.bundle_code}</strong>
                        <span className="ml-2 font-mono text-xs text-slate-600 dark:text-slate-400">QR: {b.qr_code}</span>
                      </div>
                      <span className="rounded-full bg-blue-100 px-2.5 py-0.5 text-xs font-bold text-blue-800 dark:bg-blue-900/50 dark:text-blue-200">
                        {b.pieces_count} pzas
                      </span>
                    </div>
                    <p className="mt-1 text-sm font-semibold">
                      {b.part_spec?.code} · {b.part_spec?.name}
                    </p>
                    <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                      Destino: <strong>{b.bigbag_model ? `${b.bigbag_model.code} (${b.bigbag_model.name})` : 'Stock Universal / Libre'}</strong> · Rollo origen: {b.source_roll?.roll_code || '—'} · Consumido: {b.meters_consumed} m
                      {b.scrap_weight_kg > 0 ? ` · Merma: ${b.scrap_weight_kg} kg` : ''}
                    </p>
                  </article>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {activeTab === 'odc' && (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,460px)_minmax(0,1fr)]">
          <section className="rounded-2xl border border-purple-200 bg-white p-5 shadow-sm dark:border-purple-900/60 dark:bg-slate-900">
            <h2 className="text-lg font-bold">Solicitar Material a Almacén (ODC de Corte)</h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
              Úsalo solo cuando ciertas piezas requieran insumos adicionales de Almacén (cintas, hilos, etiquetas, empaques, etc.).
            </p>
            <div className="mt-4 space-y-3">
              <label className="block text-sm font-semibold">
                Precargar insumos de una Pieza (opcional)
                <select
                  value={odcPartId}
                  onChange={(e) => {
                    setOdcPartId(e.target.value);
                    const spec = parts.find((p) => String(p.id) === e.target.value);
                    if (spec?.optional_materials?.length) {
                      setOdcItems(spec.optional_materials.map((m) => ({
                        material_id: String(m.material_id),
                        quantity: String(m.quantity_per_bundle),
                      })));
                    }
                  }}
                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  <option value="">Selección manual de materiales…</option>
                  {parts.filter((p) => (p.optional_materials?.length || 0) > 0).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.code} · {p.name} ({p.optional_materials?.length} insumo(s))
                    </option>
                  ))}
                </select>
              </label>

              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold">Materiales a solicitar</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-10"
                  onClick={() => setOdcItems((prev) => [...prev, { material_id: warehouseMaterials[0] ? String(warehouseMaterials[0].id) : '', quantity: '1' }])}
                >
                  <Plus className="mr-1 h-4 w-4" />Agregar material
                </Button>
              </div>

              {odcItems.length === 0 ? (
                <p className="rounded-xl border border-dashed border-slate-300 p-4 text-center text-xs text-slate-600 dark:border-slate-700 dark:text-slate-400">
                  Agrega uno o más materiales de Almacén para generar la Orden de Consumo (ODC).
                </p>
              ) : (
                <div className="space-y-2">
                  {odcItems.map((row, idx) => (
                    <div key={idx} className="grid grid-cols-[minmax(0,1fr)_96px_44px] items-center gap-2">
                      <select
                        value={row.material_id}
                        onChange={(e) => {
                          const next = [...odcItems];
                          next[idx] = { ...next[idx], material_id: e.target.value };
                          setOdcItems(next);
                        }}
                        className="min-h-11 rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                      >
                        <option value="">Selecciona material…</option>
                        {warehouseMaterials.map((wm) => (
                          <option key={wm.id} value={wm.id}>
                            {wm.internal_code} · {wm.name} ({wm.base_unit?.code || 'KG'})
                          </option>
                        ))}
                      </select>
                      <Input
                        type="number"
                        step="0.01"
                        min="0.01"
                        value={row.quantity}
                        onChange={(e) => {
                          const next = [...odcItems];
                          next[idx] = { ...next[idx], quantity: e.target.value };
                          setOdcItems(next);
                        }}
                        className="min-h-11 font-mono text-xs"
                        placeholder="Cant."
                      />
                      <Button
                        type="button"
                        variant="outline"
                        className="min-h-11 px-2 text-rose-600"
                        onClick={() => setOdcItems((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}

              <label className="block text-sm font-semibold">
                Notas de la solicitud (opcional)
                <Input
                  value={odcNotes}
                  onChange={(e) => setOdcNotes(e.target.value)}
                  placeholder="Ej. Insumo para lote de válvulas turno 2"
                  className="mt-1 min-h-11"
                />
              </label>

              <Button
                type="button"
                className="min-h-12 w-full bg-purple-600 text-white hover:bg-purple-700"
                disabled={odcItems.length === 0 || createOdcMutation.isPending}
                onClick={() => createOdcMutation.mutate()}
              >
                {createOdcMutation.isPending ? 'Generando ODC…' : 'Enviar ODC a Almacén'}
              </Button>
            </div>
          </section>

          <section className="space-y-4">
            <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
              <h2 className="mb-3 text-lg font-bold">Insumos de Almacén en Piso de Corte</h2>
              {(warehouseWipQuery.data?.warehouse_materials || []).length === 0 ? (
                <p className="rounded-xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-600 dark:border-slate-700 dark:text-slate-400">
                  No hay insumos de Almacén en WIP de Corte actualmente.
                </p>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  {(warehouseWipQuery.data?.warehouse_materials || []).map((item) => (
                    <article key={item.id} className="rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-950">
                      <p className="font-semibold text-sm">{item.name}</p>
                      <p className="text-xs font-mono text-slate-500">{item.internal_code || '—'} · QR: {item.qr_code || '—'}</p>
                      <p className="mt-1 font-mono text-sm font-bold text-purple-700 dark:text-purple-300">
                        {item.quantity_current} {item.unit}
                      </p>
                    </article>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
              <h2 className="mb-3 text-lg font-bold">ODCs Recientes de Corte a Almacén</h2>
              {(warehouseWipQuery.data?.recent_odcs || []).length === 0 ? (
                <p className="rounded-xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-600 dark:border-slate-700 dark:text-slate-400">
                  Aún no hay ODCs generadas desde Corte.
                </p>
              ) : (
                <div className="space-y-2">
                  {(warehouseWipQuery.data?.recent_odcs || []).map((ord) => (
                    <article key={ord.id} className="rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-950">
                      <div className="flex items-center justify-between gap-2">
                        <strong className="font-mono text-sm text-purple-700 dark:text-purple-300">{ord.order_number}</strong>
                        <span className="rounded-full bg-slate-200 px-2.5 py-0.5 text-xs font-bold text-slate-800 dark:bg-slate-800 dark:text-slate-200">
                          {ord.status}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">{ord.notes || 'Solicitud de Corte'}</p>
                      <ul className="mt-1 text-xs text-slate-700 dark:text-slate-300">
                        {ord.items.map((it) => (
                          <li key={it.id}>• {it.material_name}: <strong>{it.quantity_requested}</strong> (surtido: {it.quantity_delivered})</li>
                        ))}
                      </ul>
                    </article>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {activeTab === 'scrap' && (
        <AreaScrapControlPanel
          areaLabel="Corte"
          scrapSummary={scrapQuery.data?.scrap_summary}
          scrapLogs={scrapQuery.data?.scrap_logs || []}
          telaresObservations={scrapQuery.data?.telares_scrap_observations || []}
          onWeighScrapLog={async (id, payload) => {
            await corteApi.weighScrapLog(id, payload);
            toast.success('Peso de merma de Corte registrado.');
            queryClient.invalidateQueries({ queryKey: ['corte-scrap-summary'] });
          }}
        />
      )}
    </main>
  );
}
