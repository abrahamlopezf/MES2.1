import React, { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Factory,
  Layers,
  PackageCheck,
  RefreshCw,
} from 'lucide-react';
import { plantSyncApi, type PlantSyncTab } from '../../api/plantSync.api';

const TAB_META: Record<PlantSyncTab, { label: string; shortLabel: string; description: string; icon: React.ComponentType<{ className?: string }> }> = {
  'pti-rack': {
    label: '1. Racks / Carritos PTI',
    shortLabel: 'Racks PTI',
    description: 'Registra racks o carritos con bobinas ya producidas en piso para dejarlos disponibles en planta.',
    icon: PackageCheck,
  },
  'extruder-run': {
    label: '2. Extrusoras en Curso',
    shortLabel: 'Extrusoras',
    description: 'Coloca una extrusora en estado ACTIVA con la fórmula y los kilogramos remanentes actuales en tolva.',
    icon: Cpu,
  },
  'loom-creel': {
    label: '3. Telares y Filetas',
    shortLabel: 'Telares',
    description: 'Carga las bobinas ya montadas en fileta (o piso) y opcionalmente abre la corrida EN_PROCESO.',
    icon: Factory,
  },
  'viajero-roll': {
    label: '4. Rollos ya Tejidos',
    shortLabel: 'Rollos',
    description: 'Registra rollos o bandas ya tejidos en planta con su QR virgen y etapa actual.',
    icon: Layers,
  },
};

const inputCls =
  'w-full min-h-[44px] rounded-md border border-border bg-background px-3 py-2 text-base font-medium text-foreground focus:outline-none focus:ring-2 focus:ring-primary';
const labelCls = 'block text-sm font-semibold text-foreground mb-1';

export const PlantInitialSyncPage: React.FC = () => {
  const queryClient = useQueryClient();
  const [selectedTab, setSelectedTab] = useState<PlantSyncTab | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Form states
  const [rackForm, setRackForm] = useState({
    rack_id: '',
    virgin_qr_code: '',
    container_type: 'RACK',
    pti_product_id: '',
    quantity_spools: '',
    net_weight_kg: '',
    max_capacity: '100',
    destination_subarea_id: '',
    notes: '',
  });

  const [extForm, setExtForm] = useState({
    extruder_id: '',
    formula_id: '',
    remaining_kg: '',
    output_pti_product_id: '',
    virgin_qr_code: '',
    notes: '',
  });

  const [loomForm, setLoomForm] = useState({
    loom_id: '',
    pti_product_id: '',
    quantity_spools: '',
    unit_weight_kg: '',
    location_type: 'LOOM',
    source_qr_code: '',
    open_run: false,
    bom_id: '',
    meters_planned: '1500',
    meters_produced: '0',
    shift: 'TURNO_1',
    notes: '',
  });

  const [rollForm, setRollForm] = useState({
    loom_id: '',
    bom_id: '',
    meters: '',
    weight_kg: '',
    current_stage: 'TELARES',
    virgin_qr_code: '',
    notes: '',
  });

  const catalogsQuery = useQuery({
    queryKey: ['plant-sync', 'catalogs'],
    queryFn: () => plantSyncApi.getCatalogs(),
  });

  const allowedTabs = useMemo(
    () => catalogsQuery.data?.allowed_tabs ?? [],
    [catalogsQuery.data],
  );

  const activeTab: PlantSyncTab | null = useMemo(() => {
    if (!allowedTabs.length) return null;
    if (selectedTab && allowedTabs.includes(selectedTab)) return selectedTab;
    return allowedTabs[0];
  }, [allowedTabs, selectedTab]);

  const onSuccess = (res: { message?: string }) => {
    setFeedback({ type: 'success', message: res?.message || 'Sincronización registrada correctamente.' });
    queryClient.invalidateQueries({ queryKey: ['plant-sync', 'catalogs'] });
  };

  const onError = (err: unknown) => {
    const axiosErr = err as { response?: { data?: { message?: string; error?: string } }; message?: string };
    const msg = axiosErr?.response?.data?.message || axiosErr?.response?.data?.error || axiosErr?.message || 'No se pudo completar la sincronización.';
    setFeedback({ type: 'error', message: msg });
  };

  const rackMutation = useMutation({
    mutationFn: (payload: Record<string, unknown>) => plantSyncApi.syncPtiRack(payload),
    onSuccess: (res) => {
      onSuccess(res);
      setRackForm((prev) => ({ ...prev, rack_id: '', virgin_qr_code: '', quantity_spools: '', net_weight_kg: '', notes: '' }));
    },
    onError,
  });

  const extruderMutation = useMutation({
    mutationFn: (payload: Record<string, unknown>) => plantSyncApi.syncExtruderRun(payload),
    onSuccess: (res) => {
      onSuccess(res);
      setExtForm((prev) => ({ ...prev, remaining_kg: '', virgin_qr_code: '', notes: '' }));
    },
    onError,
  });

  const loomMutation = useMutation({
    mutationFn: (payload: Record<string, unknown>) => plantSyncApi.syncLoomCreel(payload),
    onSuccess: (res) => {
      onSuccess(res);
      setLoomForm((prev) => ({ ...prev, quantity_spools: '', source_qr_code: '', open_run: false, notes: '' }));
    },
    onError,
  });

  const rollMutation = useMutation({
    mutationFn: (payload: Record<string, unknown>) => plantSyncApi.syncViajeroRoll(payload),
    onSuccess: (res) => {
      onSuccess(res);
      setRollForm((prev) => ({ ...prev, meters: '', weight_kg: '', virgin_qr_code: '', notes: '' }));
    },
    onError,
  });

  if (catalogsQuery.isLoading) {
    return (
      <div className="p-4 sm:p-6 max-w-5xl mx-auto">
        <div className="rounded-lg border border-border bg-card p-6 flex items-center gap-3 text-foreground">
          <RefreshCw className="h-5 w-5 animate-spin text-primary" />
          <span className="text-base font-semibold">Cargando catálogos de planta...</span>
        </div>
      </div>
    );
  }

  if (catalogsQuery.isError || !catalogsQuery.data) {
    const errMsg =
      (catalogsQuery.error as { response?: { data?: { message?: string } }; message?: string })?.response?.data?.message ||
      'No se pudieron cargar los catálogos de sincronización inicial.';
    return (
      <div className="p-4 sm:p-6 max-w-5xl mx-auto">
        <div className="rounded-lg border-2 border-destructive bg-card p-6 space-y-4">
          <div className="flex items-center gap-3 text-destructive">
            <AlertTriangle className="h-6 w-6 shrink-0" />
            <h1 className="text-lg font-bold">Error al cargar Sincronización Inicial</h1>
          </div>
          <p className="text-base text-foreground">{errMsg}</p>
          <button
            type="button"
            onClick={() => catalogsQuery.refetch()}
            className="min-h-[44px] px-4 py-2 rounded-md bg-primary text-primary-foreground font-bold"
          >
            Reintentar
          </button>
        </div>
      </div>
    );
  }

  const catalogs = catalogsQuery.data;

  return (
    <div className="p-4 sm:p-6 max-w-5xl mx-auto space-y-5">
      <header className="rounded-lg border border-border bg-card p-4 sm:p-5">
        <h1 className="text-xl sm:text-2xl font-bold text-foreground">
          Sincronización Inicial de Planta (Arranque en Vivo)
        </h1>
        <p className="mt-1 text-sm sm:text-base text-muted-foreground">
          Coloca las máquinas, racks, filetas y rollos del sistema a la par de la planta física. Cada registro queda auditado con trazabilidad.
        </p>
      </header>

      {feedback && (
        <div
          role="status"
          className={`rounded-lg border-2 p-4 flex items-start gap-3 ${
            feedback.type === 'success'
              ? 'border-emerald-600 bg-emerald-50 text-emerald-950 dark:bg-emerald-950 dark:text-emerald-100'
              : 'border-destructive bg-red-50 text-red-950 dark:bg-red-950 dark:text-red-100'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="h-5 w-5 shrink-0 mt-0.5" />
          ) : (
            <AlertTriangle className="h-5 w-5 shrink-0 mt-0.5" />
          )}
          <div className="text-sm sm:text-base font-semibold flex-1">{feedback.message}</div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-sm font-bold underline px-2 py-1"
          >
            Cerrar
          </button>
        </div>
      )}

      {/* Tabs driven strictly by backend allowed_tabs */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
        {allowedTabs.map((tabKey) => {
          const meta = TAB_META[tabKey];
          const Icon = meta.icon;
          const isActive = activeTab === tabKey;
          return (
            <button
              key={tabKey}
              type="button"
              onClick={() => {
                setSelectedTab(tabKey);
                setFeedback(null);
              }}
              className={`min-h-[52px] rounded-lg border-2 px-3 py-2.5 text-left flex items-center gap-2.5 font-bold transition-colors ${
                isActive
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-card text-foreground hover:bg-muted'
              }`}
            >
              <Icon className="h-5 w-5 shrink-0" />
              <span className="text-sm sm:text-base leading-tight">{meta.label}</span>
            </button>
          );
        })}
      </div>

      {/* Active Tab Panel */}
      {activeTab && (
        <section className="rounded-lg border border-border bg-card p-4 sm:p-6 space-y-5">
          <div>
            <h2 className="text-lg font-bold text-foreground">{TAB_META[activeTab].label}</h2>
            <p className="text-sm text-muted-foreground mt-0.5">{TAB_META[activeTab].description}</p>
          </div>

          {activeTab === 'pti-rack' && (
            <form
              className="grid grid-cols-1 md:grid-cols-2 gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                setFeedback(null);
                rackMutation.mutate({
                  rack_id: rackForm.rack_id ? Number(rackForm.rack_id) : null,
                  virgin_qr_code: rackForm.virgin_qr_code.trim() || null,
                  container_type: rackForm.container_type,
                  pti_product_id: Number(rackForm.pti_product_id),
                  quantity_spools: Number(rackForm.quantity_spools),
                  net_weight_kg: rackForm.net_weight_kg ? Number(rackForm.net_weight_kg) : null,
                  max_capacity: Number(rackForm.max_capacity) || 100,
                  destination_subarea_id: rackForm.destination_subarea_id ? Number(rackForm.destination_subarea_id) : null,
                  notes: rackForm.notes.trim(),
                });
              }}
            >
              <div>
                <label className={labelCls}>Rack vacío existente (opcional)</label>
                <select
                  className={inputCls}
                  value={rackForm.rack_id}
                  onChange={(e) => setRackForm({ ...rackForm, rack_id: e.target.value })}
                >
                  <option value="">-- Crear rack/carrito nuevo --</option>
                  {catalogs.empty_racks.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.rack_code} ({r.container_type}, cap. {r.max_capacity})
                    </option>
                  ))}
                </select>
              </div>

              {!rackForm.rack_id && (
                <div>
                  <label className={labelCls}>QR Virgen del Rack/Carrito (recomendado)</label>
                  <input
                    type="text"
                    className={inputCls}
                    placeholder="Escanea QR virgen o deja vacío para folio INIT-..."
                    value={rackForm.virgin_qr_code}
                    onChange={(e) => setRackForm({ ...rackForm, virgin_qr_code: e.target.value })}
                  />
                </div>
              )}

              <div>
                <label className={labelCls}>Producto PTI *</label>
                <select
                  required
                  className={inputCls}
                  value={rackForm.pti_product_id}
                  onChange={(e) => setRackForm({ ...rackForm, pti_product_id: e.target.value })}
                >
                  <option value="">Selecciona producto PTI...</option>
                  {catalogs.pti_products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.code} — {p.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={labelCls}>Cantidad de bobinas actuales *</label>
                <input
                  type="number"
                  step="any"
                  min="0.01"
                  required
                  className={inputCls}
                  placeholder="Ej. 48"
                  value={rackForm.quantity_spools}
                  onChange={(e) => setRackForm({ ...rackForm, quantity_spools: e.target.value })}
                />
              </div>

              <div>
                <label className={labelCls}>Peso neto en báscula (kg, opcional)</label>
                <input
                  type="number"
                  step="any"
                  min="0.01"
                  className={inputCls}
                  placeholder="Ej. 240.5"
                  value={rackForm.net_weight_kg}
                  onChange={(e) => setRackForm({ ...rackForm, net_weight_kg: e.target.value })}
                />
              </div>

              <div>
                <label className={labelCls}>Subárea destino en Telares (opcional)</label>
                <select
                  className={inputCls}
                  value={rackForm.destination_subarea_id}
                  onChange={(e) => setRackForm({ ...rackForm, destination_subarea_id: e.target.value })}
                >
                  <option value="">Sin subárea específica</option>
                  {catalogs.subareas.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="md:col-span-2">
                <label className={labelCls}>Observaciones de arranque</label>
                <input
                  type="text"
                  className={inputCls}
                  placeholder="Ej. Rack en pasillo Telares turno matutino"
                  value={rackForm.notes}
                  onChange={(e) => setRackForm({ ...rackForm, notes: e.target.value })}
                />
              </div>

              <div className="md:col-span-2 pt-2">
                <button
                  type="submit"
                  disabled={rackMutation.isPending}
                  className="min-h-[48px] w-full sm:w-auto px-6 py-2.5 rounded-md bg-primary text-primary-foreground font-bold text-base disabled:opacity-50"
                >
                  {rackMutation.isPending ? 'Guardando...' : 'Registrar Rack PTI en Planta'}
                </button>
              </div>
            </form>
          )}

          {activeTab === 'extruder-run' && (
            <form
              className="grid grid-cols-1 md:grid-cols-2 gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                setFeedback(null);
                extruderMutation.mutate({
                  extruder_id: Number(extForm.extruder_id),
                  formula_id: Number(extForm.formula_id),
                  remaining_kg: Number(extForm.remaining_kg),
                  output_pti_product_id: extForm.output_pti_product_id ? Number(extForm.output_pti_product_id) : null,
                  virgin_qr_code: extForm.virgin_qr_code.trim() || null,
                  notes: extForm.notes.trim(),
                });
              }}
            >
              <div>
                <label className={labelCls}>Extrusora *</label>
                <select
                  required
                  className={inputCls}
                  value={extForm.extruder_id}
                  onChange={(e) => setExtForm({ ...extForm, extruder_id: e.target.value })}
                >
                  <option value="">Selecciona extrusora...</option>
                  {catalogs.extruders.map((ex) => (
                    <option key={ex.id} value={ex.id}>
                      {ex.code} — {ex.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={labelCls}>Fórmula en proceso *</label>
                <select
                  required
                  className={inputCls}
                  value={extForm.formula_id}
                  onChange={(e) => setExtForm({ ...extForm, formula_id: e.target.value })}
                >
                  <option value="">Selecciona fórmula...</option>
                  {catalogs.formulas.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.code} — {f.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={labelCls}>Kilogramos remanentes en tolva / mezcla *</label>
                <input
                  type="number"
                  step="any"
                  min="0.01"
                  required
                  className={inputCls}
                  placeholder="Ej. 350"
                  value={extForm.remaining_kg}
                  onChange={(e) => setExtForm({ ...extForm, remaining_kg: e.target.value })}
                />
              </div>

              <div>
                <label className={labelCls}>Producto PTI de salida (opcional)</label>
                <select
                  className={inputCls}
                  value={extForm.output_pti_product_id}
                  onChange={(e) => setExtForm({ ...extForm, output_pti_product_id: e.target.value })}
                >
                  <option value="">Selecciona PTI de salida...</option>
                  {catalogs.pti_products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.code} — {p.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={labelCls}>QR Virgen de mezcla/contenedor (recomendado)</label>
                <input
                  type="text"
                  className={inputCls}
                  placeholder="Escanea QR virgen o deja vacío para folio INIT-..."
                  value={extForm.virgin_qr_code}
                  onChange={(e) => setExtForm({ ...extForm, virgin_qr_code: e.target.value })}
                />
              </div>

              <div>
                <label className={labelCls}>Notas de arranque</label>
                <input
                  type="text"
                  className={inputCls}
                  placeholder="Ej. Corrida iniciada en turno anterior"
                  value={extForm.notes}
                  onChange={(e) => setExtForm({ ...extForm, notes: e.target.value })}
                />
              </div>

              <div className="md:col-span-2 pt-2">
                <button
                  type="submit"
                  disabled={extruderMutation.isPending}
                  className="min-h-[48px] w-full sm:w-auto px-6 py-2.5 rounded-md bg-primary text-primary-foreground font-bold text-base disabled:opacity-50"
                >
                  {extruderMutation.isPending ? 'Activando...' : 'Activar Corrida Inicial en Extrusora'}
                </button>
              </div>
            </form>
          )}

          {activeTab === 'loom-creel' && (
            <form
              className="grid grid-cols-1 md:grid-cols-2 gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                setFeedback(null);
                loomMutation.mutate({
                  loom_id: Number(loomForm.loom_id),
                  pti_product_id: Number(loomForm.pti_product_id),
                  quantity_spools: Number(loomForm.quantity_spools),
                  unit_weight_kg: loomForm.unit_weight_kg ? Number(loomForm.unit_weight_kg) : null,
                  location_type: loomForm.location_type,
                  source_qr_code: loomForm.source_qr_code.trim() || null,
                  open_run: loomForm.open_run,
                  bom_id: loomForm.open_run && loomForm.bom_id ? Number(loomForm.bom_id) : null,
                  meters_planned: Number(loomForm.meters_planned) || 1500,
                  meters_produced: Number(loomForm.meters_produced) || 0,
                  shift: loomForm.shift,
                  notes: loomForm.notes.trim(),
                });
              }}
            >
              <div>
                <label className={labelCls}>Telar *</label>
                <select
                  required
                  className={inputCls}
                  value={loomForm.loom_id}
                  onChange={(e) => setLoomForm({ ...loomForm, loom_id: e.target.value })}
                >
                  <option value="">Selecciona telar...</option>
                  {catalogs.looms.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.code} — {l.name} ({l.status})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={labelCls}>Producto PTI en fileta *</label>
                <select
                  required
                  className={inputCls}
                  value={loomForm.pti_product_id}
                  onChange={(e) => setLoomForm({ ...loomForm, pti_product_id: e.target.value })}
                >
                  <option value="">Selecciona PTI...</option>
                  {catalogs.pti_products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.code} — {p.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={labelCls}>Bobinas cargadas *</label>
                <input
                  type="number"
                  step="any"
                  min="0.01"
                  required
                  className={inputCls}
                  placeholder="Ej. 120"
                  value={loomForm.quantity_spools}
                  onChange={(e) => setLoomForm({ ...loomForm, quantity_spools: e.target.value })}
                />
              </div>

              <div>
                <label className={labelCls}>Peso promedio por bobina (kg, opcional)</label>
                <input
                  type="number"
                  step="any"
                  min="0.01"
                  className={inputCls}
                  placeholder="Opcional si aún no tienen peso estándar"
                  value={loomForm.unit_weight_kg}
                  onChange={(e) => setLoomForm({ ...loomForm, unit_weight_kg: e.target.value })}
                />
              </div>

              <div>
                <label className={labelCls}>Ubicación</label>
                <select
                  className={inputCls}
                  value={loomForm.location_type}
                  onChange={(e) => setLoomForm({ ...loomForm, location_type: e.target.value })}
                >
                  <option value="LOOM">Montado en fileta del telar</option>
                  <option value="FLOOR">En piso de Telares (disponible)</option>
                </select>
              </div>

              <div>
                <label className={labelCls}>QR origen / referencia (opcional)</label>
                <input
                  type="text"
                  className={inputCls}
                  placeholder="QR del rack o folio INIT-..."
                  value={loomForm.source_qr_code}
                  onChange={(e) => setLoomForm({ ...loomForm, source_qr_code: e.target.value })}
                />
              </div>

              <div className="md:col-span-2 rounded-md border border-border bg-muted/40 p-3 space-y-3">
                <label className="flex items-center gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    className="h-5 w-5 accent-primary"
                    checked={loomForm.open_run}
                    onChange={(e) => setLoomForm({ ...loomForm, open_run: e.target.checked })}
                  />
                  <span className="text-sm sm:text-base font-bold text-foreground">
                    Este telar ya está tejiendo una corrida EN_PROCESO
                  </span>
                </label>

                {loomForm.open_run && (
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1">
                    <div className="md:col-span-3">
                      <label className={labelCls}>Ficha / BOM en curso *</label>
                      <select
                        required={loomForm.open_run}
                        className={inputCls}
                        value={loomForm.bom_id}
                        onChange={(e) => setLoomForm({ ...loomForm, bom_id: e.target.value })}
                      >
                        <option value="">Selecciona ficha/BOM...</option>
                        {catalogs.boms.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.code} — {b.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className={labelCls}>Metros planeados</label>
                      <input
                        type="number"
                        step="any"
                        min="1"
                        className={inputCls}
                        value={loomForm.meters_planned}
                        onChange={(e) => setLoomForm({ ...loomForm, meters_planned: e.target.value })}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Metros ya tejidos</label>
                      <input
                        type="number"
                        step="any"
                        min="0"
                        className={inputCls}
                        value={loomForm.meters_produced}
                        onChange={(e) => setLoomForm({ ...loomForm, meters_produced: e.target.value })}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Turno actual</label>
                      <select
                        className={inputCls}
                        value={loomForm.shift}
                        onChange={(e) => setLoomForm({ ...loomForm, shift: e.target.value })}
                      >
                        <option value="TURNO_1">Turno 1</option>
                        <option value="TURNO_2">Turno 2</option>
                        <option value="TURNO_3">Turno 3</option>
                      </select>
                    </div>
                  </div>
                )}
              </div>

              <div className="md:col-span-2 pt-2">
                <button
                  type="submit"
                  disabled={loomMutation.isPending}
                  className="min-h-[48px] w-full sm:w-auto px-6 py-2.5 rounded-md bg-primary text-primary-foreground font-bold text-base disabled:opacity-50"
                >
                  {loomMutation.isPending ? 'Guardando...' : 'Sincronizar Fileta / Telar'}
                </button>
              </div>
            </form>
          )}

          {activeTab === 'viajero-roll' && (
            <form
              className="grid grid-cols-1 md:grid-cols-2 gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                setFeedback(null);
                rollMutation.mutate({
                  loom_id: Number(rollForm.loom_id),
                  bom_id: Number(rollForm.bom_id),
                  meters: Number(rollForm.meters),
                  weight_kg: rollForm.weight_kg ? Number(rollForm.weight_kg) : null,
                  current_stage: rollForm.current_stage,
                  virgin_qr_code: rollForm.virgin_qr_code.trim() || null,
                  notes: rollForm.notes.trim(),
                });
              }}
            >
              <div>
                <label className={labelCls}>Telar de origen *</label>
                <select
                  required
                  className={inputCls}
                  value={rollForm.loom_id}
                  onChange={(e) => setRollForm({ ...rollForm, loom_id: e.target.value })}
                >
                  <option value="">Selecciona telar...</option>
                  {catalogs.looms.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.code} — {l.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={labelCls}>Ficha / BOM del rollo o banda *</label>
                <select
                  required
                  className={inputCls}
                  value={rollForm.bom_id}
                  onChange={(e) => setRollForm({ ...rollForm, bom_id: e.target.value })}
                >
                  <option value="">Selecciona ficha/BOM...</option>
                  {catalogs.boms.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.code} — {b.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={labelCls}>Metros del rollo/banda *</label>
                <input
                  type="number"
                  step="any"
                  min="0.01"
                  required
                  className={inputCls}
                  placeholder="Ej. 1500"
                  value={rollForm.meters}
                  onChange={(e) => setRollForm({ ...rollForm, meters: e.target.value })}
                />
              </div>

              <div>
                <label className={labelCls}>Peso real (kg, opcional si la ficha tiene onzas)</label>
                <input
                  type="number"
                  step="any"
                  min="0.01"
                  className={inputCls}
                  placeholder="Ej. 185.4"
                  value={rollForm.weight_kg}
                  onChange={(e) => setRollForm({ ...rollForm, weight_kg: e.target.value })}
                />
              </div>

              <div>
                <label className={labelCls}>Área / Etapa donde está físicamente *</label>
                <select
                  className={inputCls}
                  value={rollForm.current_stage}
                  onChange={(e) => setRollForm({ ...rollForm, current_stage: e.target.value })}
                >
                  <option value="TELARES">TELARES (listo para siguiente proceso)</option>
                  <option value="LAMINADO">LAMINADO</option>
                  <option value="GLOBO">GLOBO / LINER</option>
                  <option value="CORTE">CORTE</option>
                </select>
              </div>

              <div>
                <label className={labelCls}>QR Virgen del Rollo (recomendado)</label>
                <input
                  type="text"
                  className={inputCls}
                  placeholder="Escanea QR virgen o deja vacío para folio INIT-..."
                  value={rollForm.virgin_qr_code}
                  onChange={(e) => setRollForm({ ...rollForm, virgin_qr_code: e.target.value })}
                />
              </div>

              <div className="md:col-span-2">
                <label className={labelCls}>Notas</label>
                <input
                  type="text"
                  className={inputCls}
                  placeholder="Ej. Rollo en tránsito hacia Laminado"
                  value={rollForm.notes}
                  onChange={(e) => setRollForm({ ...rollForm, notes: e.target.value })}
                />
              </div>

              <div className="md:col-span-2 pt-2">
                <button
                  type="submit"
                  disabled={rollMutation.isPending}
                  className="min-h-[48px] w-full sm:w-auto px-6 py-2.5 rounded-md bg-primary text-primary-foreground font-bold text-base disabled:opacity-50"
                >
                  {rollMutation.isPending ? 'Registrando...' : 'Registrar Rollo / Banda Existente'}
                </button>
              </div>
            </form>
          )}
        </section>
      )}
    </div>
  );
};

export default PlantInitialSyncPage;
