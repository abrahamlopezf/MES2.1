import React, { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Scale } from 'lucide-react';
import { toast } from 'sonner';

export interface AreaScrapSummary {
  logs_count: number;
  unweighed_count: number;
  total_scrap_meters: number;
  total_scrap_weight_kg: number;
  total_good_meters: number;
  total_good_weight_kg: number;
  scrap_percentage_by_meters: number;
  telares_observations_count: number;
  telares_defect_meters: number;
  telares_defect_weight_kg: number;
}

export interface AreaScrapLogItem {
  id: number;
  roll_id?: number;
  source_qr: string;
  output_qr: string;
  output_pti_code: string;
  specification_code: string;
  processed_meters: number;
  good_meters: number;
  scrap_meters: number;
  good_weight_kg: number;
  scrap_weight_kg: number | null;
  reason?: string | null;
  notes?: string | null;
  recorded_by: string;
  created_at: string;
}

export interface TelaresScrapObservationItem {
  id: number;
  roll_id: number;
  source_qr: string;
  meter_start: number;
  meter_end: number;
  scrap_meters: number;
  estimated_weight_kg: number;
  reason: string;
  recorded_by: string;
  created_at: string;
}

interface AreaScrapControlPanelProps {
  areaLabel: string;
  scrapLogs: AreaScrapLogItem[];
  telaresObservations: TelaresScrapObservationItem[];
  scrapSummary?: AreaScrapSummary | null;
  onWeighScrapLog: (id: number, payload: { scrap_weight_kg: number; reason?: string; notes?: string }) => Promise<unknown>;
  onUpdated: () => void;
}

export const AreaScrapControlPanel: React.FC<AreaScrapControlPanelProps> = ({
  areaLabel,
  scrapLogs,
  telaresObservations,
  scrapSummary,
  onWeighScrapLog,
  onUpdated,
}) => {
  const [editingId, setEditingId] = useState<number | null>(null);
  const [weightInput, setWeightInput] = useState('');
  const [reasonInput, setReasonInput] = useState('');

  const weighMutation = useMutation({
    mutationFn: ({ id, scrap_weight_kg, reason }: { id: number; scrap_weight_kg: number; reason?: string }) =>
      onWeighScrapLog(id, { scrap_weight_kg, reason }),
    onSuccess: () => {
      toast.success('Peso de merma registrado correctamente.');
      setEditingId(null);
      setWeightInput('');
      setReasonInput('');
      onUpdated();
    },
    onError: (err: unknown) => {
      const msg =
        (err as { response?: { data?: { message?: string } }; message?: string })?.response?.data?.message ||
        'No se pudo actualizar el peso de la merma.';
      toast.error(msg);
    },
  });

  const openWeighForm = (log: AreaScrapLogItem) => {
    setEditingId(log.id);
    setWeightInput(log.scrap_weight_kg == null ? '' : String(log.scrap_weight_kg));
    setReasonInput(log.reason || '');
  };

  return (
    <div className="space-y-6">
      {/* Backend-calculated KPI summary (Golden Rules #2, #6, #10, #12) */}
      {scrapSummary && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-xl border-2 border-red-600/40 bg-card p-4">
            <p className="text-xs font-bold uppercase text-muted-foreground">Merma Propia ({areaLabel})</p>
            <p className="mt-1 text-xl font-black font-mono text-red-700 dark:text-red-400">
              {scrapSummary.total_scrap_meters} m · {scrapSummary.total_scrap_weight_kg} kg
            </p>
          </div>
          <div className="rounded-xl border border-border bg-card p-4">
            <p className="text-xs font-bold uppercase text-muted-foreground">% Merma (por metros)</p>
            <p className="mt-1 text-xl font-black font-mono text-foreground">
              {scrapSummary.scrap_percentage_by_meters}%
            </p>
          </div>
          <div className="rounded-xl border border-amber-600/40 bg-card p-4">
            <p className="text-xs font-bold uppercase text-muted-foreground">Pendientes de Pesar</p>
            <p className="mt-1 text-xl font-black font-mono text-amber-700 dark:text-amber-400">
              {scrapSummary.unweighed_count} registro(s)
            </p>
          </div>
          <div className="rounded-xl border border-amber-600/40 bg-card p-4">
            <p className="text-xs font-bold uppercase text-muted-foreground">Defectos de Telares</p>
            <p className="mt-1 text-xl font-black font-mono text-amber-700 dark:text-amber-400">
              {scrapSummary.telares_defect_meters} m · ~{scrapSummary.telares_defect_weight_kg} kg
            </p>
          </div>
        </div>
      )}

      {/* Merma propia del área */}
      <section className="space-y-3">
        <div className="flex items-center gap-2">
          <Scale className="h-5 w-5 text-red-600 dark:text-red-400" />
          <h2 className="text-lg font-bold text-foreground">
            Merma / Scrap Propio de {areaLabel} ({scrapLogs.length})
          </h2>
        </div>

        {scrapLogs.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-card p-6 text-center text-muted-foreground font-medium">
            No hay registros de merma de proceso en {areaLabel}.
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {scrapLogs.map((log) => {
              const isEditing = editingId === log.id;
              const isUnweighed = log.scrap_weight_kg == null;
              return (
                <article
                  key={log.id}
                  className="rounded-xl border-2 border-red-600/30 bg-card p-4 space-y-2.5"
                >
                  <div className="flex flex-wrap justify-between items-start gap-2">
                    <div>
                      <strong className="font-mono text-base font-black text-red-700 dark:text-red-400">
                        {log.output_pti_code}
                      </strong>
                      <p className="text-xs font-semibold text-muted-foreground">
                        Ficha {log.specification_code} · Operador: {log.recorded_by}
                      </p>
                    </div>
                    <time className="text-xs font-medium text-muted-foreground">
                      {new Date(log.created_at).toLocaleString()}
                    </time>
                  </div>

                  <div className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-muted/50 p-2.5 text-sm">
                    <div>
                      <span className="block text-xs text-muted-foreground">Merma metros</span>
                      <strong className="font-mono text-foreground">{log.scrap_meters} m</strong>
                    </div>
                    <div>
                      <span className="block text-xs text-muted-foreground">Peso merma</span>
                      <strong className={`font-mono ${isUnweighed ? 'text-amber-700 dark:text-amber-400' : 'text-red-700 dark:text-red-400'}`}>
                        {isUnweighed ? 'Sin pesar' : `${log.scrap_weight_kg} kg`}
                      </strong>
                    </div>
                    <div className="col-span-2 text-xs text-muted-foreground font-mono">
                      QR origen: {log.source_qr} → QR salida: {log.output_qr}
                    </div>
                  </div>

                  {log.reason && (
                    <p className="text-xs font-medium text-foreground">
                      <span className="text-muted-foreground">Motivo:</span> {log.reason}
                    </p>
                  )}

                  {isEditing ? (
                    <form
                      className="space-y-2 pt-2 border-t border-border"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const parsed = Number(weightInput);
                        if (!Number.isFinite(parsed) || parsed < 0) {
                          toast.error('Ingresa un peso válido mayor o igual a 0 kg.');
                          return;
                        }
                        weighMutation.mutate({
                          id: log.id,
                          scrap_weight_kg: parsed,
                          reason: reasonInput.trim() || undefined,
                        });
                      }}
                    >
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <input
                          type="number"
                          step="any"
                          min="0"
                          required
                          placeholder="Peso real en kg"
                          className="min-h-[44px] rounded-md border border-border bg-background px-3 py-2 text-sm font-semibold text-foreground"
                          value={weightInput}
                          onChange={(e) => setWeightInput(e.target.value)}
                        />
                        <input
                          type="text"
                          placeholder="Motivo (ej. Orilla, Arranque)"
                          className="min-h-[44px] rounded-md border border-border bg-background px-3 py-2 text-sm font-medium text-foreground"
                          value={reasonInput}
                          onChange={(e) => setReasonInput(e.target.value)}
                        />
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="submit"
                          disabled={weighMutation.isPending}
                          className="min-h-[44px] px-4 py-2 rounded-md bg-red-600 hover:bg-red-700 text-white text-sm font-bold disabled:opacity-50"
                        >
                          {weighMutation.isPending ? 'Guardando...' : 'Guardar Peso'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          className="min-h-[44px] px-4 py-2 rounded-md border border-border bg-background text-foreground text-sm font-semibold"
                        >
                          Cancelar
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="pt-1">
                      <button
                        type="button"
                        onClick={() => openWeighForm(log)}
                        className="min-h-[44px] px-3 py-2 rounded-md border border-border bg-background hover:bg-muted text-foreground text-sm font-bold inline-flex items-center gap-1.5"
                      >
                        {isUnweighed ? <AlertTriangle className="h-4 w-4 text-amber-600" /> : <CheckCircle2 className="h-4 w-4 text-emerald-600" />}
                        {isUnweighed ? 'Registrar Peso en Báscula (kg)' : 'Corregir Peso / Motivo'}
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Defectos detectados de Telares al desenrollar */}
      <section className="space-y-3">
        <div className="flex items-center gap-2">
          <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400" />
          <h2 className="text-lg font-bold text-foreground">
            Defectos de Telares Detectados al Desenrollar ({telaresObservations.length})
          </h2>
        </div>

        {telaresObservations.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-card p-6 text-center text-muted-foreground font-medium">
            Aún no hay defectos de Telares reportados en {areaLabel}.
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {telaresObservations.map((row) => (
              <article
                key={row.id}
                className="rounded-xl border-2 border-amber-600/35 bg-card p-4 space-y-1.5"
              >
                <div className="flex justify-between gap-2">
                  <strong className="font-mono text-base font-black text-amber-700 dark:text-amber-400">
                    Rollo #{row.roll_id}
                  </strong>
                  <time className="text-xs font-medium text-muted-foreground">
                    {new Date(row.created_at).toLocaleString()}
                  </time>
                </div>
                <p className="text-sm font-medium text-foreground">
                  QR <span className="font-mono">{row.source_qr}</span> · Tramo {row.meter_start}–{row.meter_end} m
                </p>
                <p className="text-sm font-bold font-mono text-amber-700 dark:text-amber-400">
                  {row.scrap_meters} m · ~{row.estimated_weight_kg} kg estimados
                </p>
                <p className="text-xs text-muted-foreground">
                  Causa: Telares · Detectó {row.recorded_by} · {row.reason}
                </p>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};

export default AreaScrapControlPanel;
