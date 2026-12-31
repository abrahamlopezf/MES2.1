import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { Layers, Package, Plus, RefreshCw, Scissors, ClipboardList, Trash2 } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import axiosClient from '../../../api/axiosClient';
import { corteApi, type BigBagModel, type CutPartOptionalMaterial, type CutPartSpec } from '../../../api/corte.api';

const PART_CATEGORIES = [
  { value: 'CUERPO', label: 'Cuerpo' },
  { value: 'FONDO', label: 'Fondo / Base' },
  { value: 'TAPA', label: 'Tapa' },
  { value: 'VALVULA_CARGA', label: 'Válvula de Carga' },
  { value: 'VALVULA_DESCARGA', label: 'Válvula de Descarga' },
  { value: 'ASA_ESLINGA', label: 'Asa / Eslinga' },
  { value: 'LINER', label: 'Liner (Globo)' },
  { value: 'OTRO', label: 'Otro' },
];

const MATERIAL_ROUTES = [
  { value: 'CUALQUIERA', label: 'Cualquier ruta (Flexible)' },
  { value: 'TELARES_DIRECTO', label: 'Tejido directo (sin Laminado/Liner)' },
  { value: 'LAMINADO', label: 'Tela Laminada' },
  { value: 'GLOBO', label: 'Liner / Globo' },
];

export default function CorteCatalogsPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<'parts' | 'models'>('parts');

  // Part form state
  const [editingPartId, setEditingPartId] = useState<number | null>(null);
  const [partForm, setPartForm] = useState({
    code: '',
    name: '',
    part_category: 'CUERPO',
    is_universal: false,
    required_material_route: 'CUALQUIERA',
    destination_area_code: 'CONFECCION',
    width_cm: '',
    length_cm: '',
    tolerance_cm: '1',
    default_bundle_size: '50',
    notes: '',
    optional_materials: [] as CutPartOptionalMaterial[],
  });

  // BigBag Model BOM form state
  const [editingModelId, setEditingModelId] = useState<number | null>(null);
  const [modelForm, setModelForm] = useState({
    code: '',
    name: '',
    capacity_kg: '1000',
    dimensions_label: '',
    customer_name: '',
    notes: '',
    parts: [] as Array<{ cut_part_spec_id: number; quantity_per_bag: number }>,
  });

  const partsQuery = useQuery({
    queryKey: ['corte-cut-parts'],
    queryFn: () => corteApi.listCutParts(true),
  });
  const modelsQuery = useQuery({
    queryKey: ['corte-bigbag-models'],
    queryFn: () => corteApi.listBigBagModels(true),
  });
  const areasQuery = useQuery({
    queryKey: ['corte-active-areas'],
    queryFn: async () => (await axiosClient.get('/areas')).data?.data ?? [],
  });
  const warehouseMaterialsQuery = useQuery({
    queryKey: ['corte-warehouse-materials-catalog'],
    queryFn: async () => (await axiosClient.get('/materials', { params: { page: 1, pageSize: 250, status: 'ACTIVE' } })).data?.data ?? [],
  });

  const activeAreas: Array<{ id: number; code: string; name: string }> = Array.isArray(areasQuery.data) ? areasQuery.data : [];
  const warehouseMaterials: Array<{ id: number; internal_code: string; name: string; base_unit?: { code?: string; name?: string } }> = Array.isArray(warehouseMaterialsQuery.data) ? warehouseMaterialsQuery.data : [];

  const savePartMutation = useMutation({
    mutationFn: async () => {
      const payload = {
        code: partForm.code,
        name: partForm.name,
        part_category: partForm.part_category,
        is_universal: partForm.is_universal,
        required_material_route: partForm.required_material_route,
        destination_area_code: partForm.destination_area_code || 'CONFECCION',
        optional_materials: partForm.optional_materials.map((m) => ({
          material_id: Number(m.material_id),
          material_name: m.material_name || warehouseMaterials.find((wm) => wm.id === Number(m.material_id))?.name || null,
          quantity_per_bundle: Number(m.quantity_per_bundle),
          unit: m.unit || 'KG',
          notes: m.notes || null,
        })),
        width_cm: partForm.width_cm ? Number(partForm.width_cm) : null,
        length_cm: partForm.length_cm ? Number(partForm.length_cm) : null,
        tolerance_cm: partForm.tolerance_cm ? Number(partForm.tolerance_cm) : null,
        default_bundle_size: Number(partForm.default_bundle_size || 50),
        notes: partForm.notes || null,
      };
      return editingPartId ? corteApi.updateCutPart(editingPartId, payload) : corteApi.createCutPart(payload);
    },
    onSuccess: () => {
      toast.success(editingPartId ? 'Pieza de corte actualizada.' : 'Pieza de corte creada.');
      setEditingPartId(null);
      setPartForm({
        code: '', name: '', part_category: 'CUERPO', is_universal: false,
        required_material_route: 'CUALQUIERA', destination_area_code: 'CONFECCION',
        width_cm: '', length_cm: '', tolerance_cm: '1', default_bundle_size: '50',
        notes: '', optional_materials: [],
      });
      queryClient.invalidateQueries({ queryKey: ['corte-cut-parts'] });
    },
    onError: (err: any) => toast.error(err?.response?.data?.message || err?.message || 'Error al guardar pieza.'),
  });

  const togglePartMutation = useMutation({
    mutationFn: (id: number) => corteApi.toggleCutPart(id),
    onSuccess: () => {
      toast.success('Estado de pieza actualizado.');
      queryClient.invalidateQueries({ queryKey: ['corte-cut-parts'] });
    },
    onError: (err: any) => toast.error(err?.response?.data?.message || err?.message || 'No se pudo cambiar estado.'),
  });

  const toggleModelMutation = useMutation({
    mutationFn: (id: number) => corteApi.toggleBigBagModel(id),
    onSuccess: () => {
      toast.success('Estado del modelo BigBag actualizado.');
      queryClient.invalidateQueries({ queryKey: ['corte-bigbag-models'] });
    },
    onError: (err: any) => toast.error(err?.response?.data?.message || err?.message || 'No se pudo cambiar estado.'),
  });

  const saveModelMutation = useMutation({
    mutationFn: async () => {
      const payload = {
        code: modelForm.code,
        name: modelForm.name,
        capacity_kg: modelForm.capacity_kg ? Number(modelForm.capacity_kg) : null,
        dimensions_label: modelForm.dimensions_label || null,
        customer_name: modelForm.customer_name || null,
        notes: modelForm.notes || null,
        parts: modelForm.parts,
      };
      return editingModelId ? corteApi.updateBigBagModel(editingModelId, payload) : corteApi.createBigBagModel(payload);
    },
    onSuccess: () => {
      toast.success(editingModelId ? 'Modelo BigBag actualizado.' : 'Modelo BigBag guardado.');
      setEditingModelId(null);
      setModelForm({ code: '', name: '', capacity_kg: '1000', dimensions_label: '', customer_name: '', notes: '', parts: [] });
      queryClient.invalidateQueries({ queryKey: ['corte-bigbag-models'] });
    },
    onError: (err: any) => toast.error(err?.response?.data?.message || err?.message || 'Error al guardar modelo BigBag.'),
  });

  const parts = partsQuery.data || [];
  const models = modelsQuery.data || [];

  const startEditPart = (p: CutPartSpec) => {
    setEditingPartId(p.id);
    setPartForm({
      code: p.code,
      name: p.name,
      part_category: p.part_category,
      is_universal: p.is_universal,
      required_material_route: p.required_material_route,
      destination_area_code: p.destination_area_code || 'CONFECCION',
      width_cm: p.width_cm != null ? String(p.width_cm) : '',
      length_cm: p.length_cm != null ? String(p.length_cm) : '',
      tolerance_cm: p.tolerance_cm != null ? String(p.tolerance_cm) : '',
      default_bundle_size: String(p.default_bundle_size || 50),
      notes: p.notes || '',
      optional_materials: Array.isArray(p.optional_materials) ? p.optional_materials : [],
    });
  };

  const addOptionalMaterialRow = () => {
    const first = warehouseMaterials.find((wm) => !partForm.optional_materials.some((row) => row.material_id === wm.id));
    if (!first) {
      toast.error('No hay más materiales activos disponibles en Almacén.');
      return;
    }
    setPartForm((prev) => ({
      ...prev,
      optional_materials: [
        ...prev.optional_materials,
        { material_id: first.id, material_name: first.name, quantity_per_bundle: 1, unit: first.base_unit?.code || 'KG', notes: '' },
      ],
    }));
  };

  const startEditModel = (m: BigBagModel) => {
    setEditingModelId(m.id);
    setModelForm({
      code: m.code,
      name: m.name,
      capacity_kg: m.capacity_kg != null ? String(m.capacity_kg) : '',
      dimensions_label: m.dimensions_label || '',
      customer_name: m.customer_name || '',
      notes: m.notes || '',
      parts: (m.parts || []).map((p) => ({
        cut_part_spec_id: p.cut_part_spec_id,
        quantity_per_bag: p.quantity_per_bag,
      })),
    });
  };

  const addBomPartRow = () => {
    const firstAvailable = parts.find((p) => !modelForm.parts.some((row) => row.cut_part_spec_id === p.id));
    if (!firstAvailable) {
      toast.error('Crea primero piezas en el Catálogo de Piezas de Corte.');
      return;
    }
    setModelForm((prev) => ({
      ...prev,
      parts: [...prev.parts, { cut_part_spec_id: firstAvailable.id, quantity_per_bag: 1 }],
    }));
  };

  return (
    <main className="min-h-screen bg-slate-50 p-4 text-slate-900 dark:bg-slate-950 dark:text-slate-100 sm:p-6">
      <header className="mb-6 flex flex-col justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Catálogos de Corte y Modelos BigBag</h1>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
            Administra piezas reutilizables/universales de Corte y arma las recetas (BOM) de modelos BigBag de Confección.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" className="min-h-11" onClick={() => navigate('/corte/estacion')}>
            <Scissors className="mr-2 h-4 w-4" />Estación de Corte
          </Button>
          <Button variant="outline" className="min-h-11" onClick={() => navigate('/corte/laminado-orders')}>
            <ClipboardList className="mr-2 h-4 w-4" />Órdenes a Laminado / Liner
          </Button>
          <Button
            variant="outline"
            className="min-h-11"
            onClick={() => { partsQuery.refetch(); modelsQuery.refetch(); }}
          >
            <RefreshCw className="mr-2 h-4 w-4" />Actualizar
          </Button>
        </div>
      </header>

      <div className="mb-6 flex flex-wrap gap-2" role="tablist" aria-label="Catálogos de Corte">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'parts'}
          onClick={() => setActiveTab('parts')}
          className={`flex min-h-11 items-center gap-2 rounded-xl border px-4 py-2 text-sm font-bold transition-colors ${
            activeTab === 'parts'
              ? 'border-blue-600 bg-blue-600 text-white'
              : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
          }`}
        >
          <Layers className="h-4 w-4" />
          1. Piezas de Corte ({parts.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'models'}
          onClick={() => setActiveTab('models')}
          className={`flex min-h-11 items-center gap-2 rounded-xl border px-4 py-2 text-sm font-bold transition-colors ${
            activeTab === 'models'
              ? 'border-blue-600 bg-blue-600 text-white'
              : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
          }`}
        >
          <Package className="h-4 w-4" />
          2. Modelos BigBag — BOM ({models.length})
        </button>
      </div>

      {activeTab === 'parts' && (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,420px)_minmax(0,1fr)]">
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <h2 className="mb-4 text-lg font-bold">
              {editingPartId ? 'Editar Pieza de Corte' : 'Nueva Pieza de Corte'}
            </h2>
            <form
              className="space-y-3"
              onSubmit={(e) => { e.preventDefault(); savePartMutation.mutate(); }}
            >
              <label className="block text-sm font-semibold">
                Código único
                <Input
                  required
                  value={partForm.code}
                  onChange={(e) => setPartForm({ ...partForm, code: e.target.value })}
                  placeholder="Ej. VALV-CARGA-35X50"
                  className="mt-1 min-h-11 font-mono"
                />
              </label>
              <label className="block text-sm font-semibold">
                Nombre descriptivo
                <Input
                  required
                  value={partForm.name}
                  onChange={(e) => setPartForm({ ...partForm, name: e.target.value })}
                  placeholder="Ej. Válvula de carga estándar 35x50 cm"
                  className="mt-1 min-h-11"
                />
              </label>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-sm font-semibold">
                  Categoría
                  <select
                    value={partForm.part_category}
                    onChange={(e) => setPartForm({ ...partForm, part_category: e.target.value })}
                    className="mt-1 min-h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  >
                    {PART_CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                  </select>
                </label>
                <label className="block text-sm font-semibold">
                  Ruta de material
                  <select
                    value={partForm.required_material_route}
                    onChange={(e) => setPartForm({ ...partForm, required_material_route: e.target.value })}
                    className="mt-1 min-h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  >
                    {MATERIAL_ROUTES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                  </select>
                </label>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <label className="block text-xs font-semibold">
                  Ancho (cm)
                  <Input type="number" step="0.1" min="0" value={partForm.width_cm} onChange={(e) => setPartForm({ ...partForm, width_cm: e.target.value })} className="mt-1 min-h-11" />
                </label>
                <label className="block text-xs font-semibold">
                  Largo (cm)
                  <Input type="number" step="0.1" min="0" value={partForm.length_cm} onChange={(e) => setPartForm({ ...partForm, length_cm: e.target.value })} className="mt-1 min-h-11" />
                </label>
                <label className="block text-xs font-semibold">
                  Pzas / Atado
                  <Input type="number" min="1" value={partForm.default_bundle_size} onChange={(e) => setPartForm({ ...partForm, default_bundle_size: e.target.value })} className="mt-1 min-h-11" />
                </label>
              </div>
              <label className="block text-sm font-semibold">
                Área destino siguiente (Editable)
                <select
                  value={partForm.destination_area_code}
                  onChange={(e) => setPartForm({ ...partForm, destination_area_code: e.target.value })}
                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                >
                  <option value="CONFECCION">Confección (Estándar)</option>
                  <option value="VENTA">Venta Directa</option>
                  {activeAreas
                    .filter((a) => !['CONFECCION', 'VENTA'].includes(String(a.code || '').toUpperCase()))
                    .map((a) => (
                      <option key={a.id} value={String(a.code || '').toUpperCase()}>
                        {a.name} ({a.code})
                      </option>
                    ))}
                </select>
              </label>
              <label className="flex min-h-11 items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-semibold dark:border-slate-700 dark:bg-slate-950">
                <input
                  type="checkbox"
                  checked={partForm.is_universal}
                  onChange={(e) => setPartForm({ ...partForm, is_universal: e.target.checked })}
                />
                Pieza Universal / Reutilizable (se puede cortar para stock libre)
              </label>
              <div className="rounded-xl border border-purple-200 bg-purple-50/50 p-3 dark:border-purple-900/60 dark:bg-purple-950/20">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-xs font-bold uppercase text-purple-700 dark:text-purple-300">
                    Insumos de Almacén (Opcional · solo si esta pieza los requiere)
                  </span>
                  <Button type="button" size="sm" variant="outline" className="min-h-9" onClick={addOptionalMaterialRow}>
                    <Plus className="mr-1 h-3.5 w-3.5" />Insumo
                  </Button>
                </div>
                {partForm.optional_materials.length === 0 ? (
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Sin insumos adicionales de Almacén (usa únicamente rollo de tela/liner).
                  </p>
                ) : (
                  <div className="space-y-2">
                    {partForm.optional_materials.map((row, idx) => (
                      <div key={idx} className="grid grid-cols-[minmax(0,1fr)_82px_40px] items-center gap-2">
                        <select
                          value={row.material_id}
                          onChange={(e) => {
                            const mat = warehouseMaterials.find((wm) => wm.id === Number(e.target.value));
                            const next = [...partForm.optional_materials];
                            next[idx] = {
                              ...next[idx],
                              material_id: Number(e.target.value),
                              material_name: mat?.name || null,
                              unit: mat?.base_unit?.code || next[idx].unit || 'KG',
                            };
                            setPartForm({ ...partForm, optional_materials: next });
                          }}
                          className="min-h-10 rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                        >
                          {warehouseMaterials.map((wm) => (
                            <option key={wm.id} value={wm.id}>
                              {wm.internal_code} · {wm.name}
                            </option>
                          ))}
                        </select>
                        <Input
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={row.quantity_per_bundle}
                          onChange={(e) => {
                            const next = [...partForm.optional_materials];
                            next[idx] = { ...next[idx], quantity_per_bundle: Number(e.target.value) };
                            setPartForm({ ...partForm, optional_materials: next });
                          }}
                          className="min-h-10 text-xs font-mono"
                          title="Cantidad por atado"
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-10 px-2 text-rose-600"
                          onClick={() => setPartForm({ ...partForm, optional_materials: partForm.optional_materials.filter((_, i) => i !== idx) })}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex gap-2 pt-2">
                <Button type="submit" className="min-h-11 flex-1" disabled={savePartMutation.isPending}>
                  {savePartMutation.isPending ? 'Guardando…' : editingPartId ? 'Actualizar Pieza' : 'Guardar Pieza'}
                </Button>
                {editingPartId && (
                  <Button type="button" variant="outline" className="min-h-11" onClick={() => setEditingPartId(null)}>
                    Cancelar
                  </Button>
                )}
              </div>
            </form>
          </section>

          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <h2 className="mb-4 text-lg font-bold">Piezas Registradas</h2>
            {parts.length === 0 ? (
              <p className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-600 dark:border-slate-700 dark:text-slate-400">
                Aún no hay piezas de corte registradas. Crea la primera en el formulario.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] text-left text-sm">
                  <thead className="border-b border-slate-200 bg-slate-100 text-xs uppercase text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                    <tr>
                      <th className="p-3">Código / Nombre</th>
                      <th className="p-3">Tipo</th>
                      <th className="p-3">Medidas</th>
                      <th className="p-3">Atado</th>
                      <th className="p-3">Acción</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {parts.map((p) => (
                      <tr key={p.id}>
                        <td className="p-3">
                          <div className="flex items-center gap-2">
                            <strong className="font-mono">{p.code}</strong>
                            {p.is_universal && (
                              <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-bold text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200">
                                Universal
                              </span>
                            )}
                          </div>
                          <span className="text-xs text-slate-600 dark:text-slate-400">{p.name}</span>
                        </td>
                        <td className="p-3 text-xs">
                          <div>{p.part_category} · {p.required_material_route}</div>
                          <div className="text-slate-500">
                            Destino: <strong>{p.destination_area_code || 'CONFECCION'}</strong>
                            {(p.optional_materials?.length || 0) > 0 ? ` · ${p.optional_materials?.length} insumo(s) Alm.` : ''}
                          </div>
                        </td>
                        <td className="p-3 font-mono text-xs">{p.width_cm ?? '—'} × {p.length_cm ?? '—'} cm</td>
                        <td className="p-3 font-mono text-xs">{p.default_bundle_size} pzas</td>
                        <td className="p-3">
                          <div className="flex flex-wrap gap-1.5">
                            <Button type="button" size="sm" variant="outline" className="min-h-10" onClick={() => startEditPart(p)}>
                              Editar
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-10"
                              disabled={togglePartMutation.isPending}
                              onClick={() => togglePartMutation.mutate(p.id)}
                            >
                              {p.is_active ? 'Desactivar' : 'Activar'}
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {activeTab === 'models' && (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,460px)_minmax(0,1fr)]">
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <h2 className="mb-4 text-lg font-bold">
              {editingModelId ? 'Editar Modelo BigBag' : 'Nuevo Modelo BigBag (Receta / BOM)'}
            </h2>
            <form
              className="space-y-3"
              onSubmit={(e) => { e.preventDefault(); saveModelMutation.mutate(); }}
            >
              <label className="block text-sm font-semibold">
                Código del Modelo BigBag
                <Input
                  required
                  value={modelForm.code}
                  onChange={(e) => setModelForm({ ...modelForm, code: e.target.value })}
                  placeholder="Ej. BB-1000KG-ESTANDAR"
                  className="mt-1 min-h-11 font-mono"
                />
              </label>
              <label className="block text-sm font-semibold">
                Nombre del Modelo
                <Input
                  required
                  value={modelForm.name}
                  onChange={(e) => setModelForm({ ...modelForm, name: e.target.value })}
                  placeholder="Ej. BigBag 1000 kg 90x90x120 con válvula"
                  className="mt-1 min-h-11"
                />
              </label>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-sm font-semibold">
                  Capacidad (kg)
                  <Input type="number" min="0" value={modelForm.capacity_kg} onChange={(e) => setModelForm({ ...modelForm, capacity_kg: e.target.value })} className="mt-1 min-h-11" />
                </label>
                <label className="block text-sm font-semibold">
                  Dimensiones
                  <Input value={modelForm.dimensions_label} onChange={(e) => setModelForm({ ...modelForm, dimensions_label: e.target.value })} placeholder="90×90×120 cm" className="mt-1 min-h-11" />
                </label>
              </div>

              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-950">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-sm font-bold">Piezas requeridas por bolsa</span>
                  <Button type="button" size="sm" variant="outline" className="min-h-10" onClick={addBomPartRow}>
                    <Plus className="mr-1 h-4 w-4" />Agregar pieza
                  </Button>
                </div>
                {modelForm.parts.length === 0 ? (
                  <p className="py-3 text-xs text-slate-600 dark:text-slate-400">
                    Agrega las piezas del Catálogo de Corte que componen este modelo BigBag.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {modelForm.parts.map((row, idx) => (
                      <div key={idx} className="grid grid-cols-[minmax(0,1fr)_84px_44px] items-center gap-2">
                        <select
                          value={row.cut_part_spec_id}
                          onChange={(e) => {
                            const next = [...modelForm.parts];
                            next[idx] = { ...next[idx], cut_part_spec_id: Number(e.target.value) };
                            setModelForm({ ...modelForm, parts: next });
                          }}
                          className="min-h-11 rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                        >
                          {parts.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.code} · {p.name}
                            </option>
                          ))}
                        </select>
                        <Input
                          type="number"
                          min="1"
                          max="500"
                          aria-label="Cantidad por bolsa"
                          value={row.quantity_per_bag}
                          onChange={(e) => {
                            const next = [...modelForm.parts];
                            next[idx] = { ...next[idx], quantity_per_bag: Number(e.target.value) || 1 };
                            setModelForm({ ...modelForm, parts: next });
                          }}
                          className="min-h-11 text-center font-mono"
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 px-0 text-rose-600 dark:text-rose-400"
                          onClick={() => setModelForm({ ...modelForm, parts: modelForm.parts.filter((_, i) => i !== idx) })}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex gap-2 pt-2">
                <Button type="submit" className="min-h-11 flex-1" disabled={saveModelMutation.isPending}>
                  {saveModelMutation.isPending ? 'Guardando…' : editingModelId ? 'Actualizar Modelo' : 'Guardar Modelo BigBag'}
                </Button>
                {editingModelId && (
                  <Button type="button" variant="outline" className="min-h-11" onClick={() => setEditingModelId(null)}>
                    Cancelar
                  </Button>
                )}
              </div>
            </form>
          </section>

          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <h2 className="mb-4 text-lg font-bold">Modelos BigBag Registrados</h2>
            {models.length === 0 ? (
              <p className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-600 dark:border-slate-700 dark:text-slate-400">
                Aún no hay modelos BigBag registrados.
              </p>
            ) : (
              <div className="space-y-3">
                {models.map((m) => (
                  <article key={m.id} className="rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <strong className="font-mono text-base text-blue-700 dark:text-blue-300">{m.code}</strong>
                        <p className="text-sm font-semibold">{m.name}</p>
                        <p className="text-xs text-slate-600 dark:text-slate-400">
                          {m.capacity_kg ? `${m.capacity_kg} kg` : 'Sin cap.'} · {m.dimensions_label || 'Sin medidas'}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        <Button type="button" size="sm" variant="outline" className="min-h-10" onClick={() => startEditModel(m)}>
                          Editar BOM
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-10"
                          disabled={toggleModelMutation.isPending}
                          onClick={() => toggleModelMutation.mutate(m.id)}
                        >
                          {m.is_active ? 'Desactivar' : 'Activar'}
                        </Button>
                      </div>
                    </div>
                    {m.parts.length > 0 && (
                      <ul className="mt-3 flex flex-wrap gap-2">
                        {m.parts.map((p, idx) => (
                          <li key={idx} className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold dark:border-slate-700 dark:bg-slate-900">
                            {p.quantity_per_bag}× {p.part_spec?.code || `Pieza #${p.cut_part_spec_id}`}
                          </li>
                        ))}
                      </ul>
                    )}
                  </article>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </main>
  );
}
