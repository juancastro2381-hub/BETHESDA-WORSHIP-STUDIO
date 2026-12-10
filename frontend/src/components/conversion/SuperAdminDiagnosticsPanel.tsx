/**
 * @file SuperAdminDiagnosticsPanel.tsx
 * @description Panel exclusivo de diagnósticos técnicos para el rol SUPER_ADMIN.
 * Protegido en el servidor por GET /api/v1/audio/diagnostics (403 para roles no autorizados).
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  BethesdaApiClient,
  type SuperAdminAudioDiagnosticsDTO,
} from '../../core/api/api-client.ts';

export interface SuperAdminDiagnosticsPanelProps {
  readonly client: BethesdaApiClient;
  readonly children?: React.ReactNode;
}

export const SuperAdminDiagnosticsPanel: React.FC<SuperAdminDiagnosticsPanelProps> = ({
  client,
  children,
}) => {
  const [serverDiag, setServerDiag] = useState<SuperAdminAudioDiagnosticsDTO | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadDiagnostics = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const data = await client.getSuperAdminAudioDiagnostics();
      setServerDiag(data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void loadDiagnostics();
  }, [loadDiagnostics]);

  return (
    <section className="superadmin-diagnostics-panel" aria-label="Diagnósticos técnicos de Super Administrador">
      <div className="diagnostics-top-bar">
        <div>
          <h3>Diagnósticos técnicos del sistema (Solo SUPER_ADMIN)</h3>
          <p>Estado interno del servicio local de audio, cola de trabajos y disponibilidad de modelos.</p>
        </div>
        <button
          type="button"
          className="btn-secondary-action"
          onClick={() => void loadDiagnostics()}
          disabled={loading}
        >
          {loading ? 'Actualizando...' : 'Actualizar métricas'}
        </button>
      </div>

      {errorMsg && (
        <div className="friendly-error-banner" role="alert">
          <p>{errorMsg}</p>
        </div>
      )}

      {serverDiag && (
        <div className="diagnostics-metrics-grid">
          <div className="diag-card">
            <h4>Worker de Audio Python</h4>
            <ul>
              <li>Script presente: {serverDiag.worker.workerScriptExists ? 'Sí' : 'No'}</li>
              <li>Listo: {serverDiag.worker.ready ? 'Sí' : 'No'}</li>
              <li>Daemon activo: {serverDiag.worker.daemonAlive ? 'Sí' : 'No'}</li>
              <li>Ocupado: {serverDiag.worker.daemonBusy ? 'Sí' : 'No'}</li>
            </ul>
          </div>

          <div className="diag-card">
            <h4>Cola de Procesamiento</h4>
            <ul>
              <li>Trabajos activos: {serverDiag.queue.activeJobs}</li>
              <li>En espera (FIFO): {serverDiag.queue.pendingJobs}</li>
              <li>Concurrencia máxima: {serverDiag.queue.maxConcurrentJobs}</li>
            </ul>
          </div>

          <div className="diag-card">
            <h4>Modelos Locales</h4>
            <ul>
              <li>Basic Pitch ONNX: {serverDiag.localModels.basicPitchOnnxAvailable ? 'Disponible' : 'Ausente'}</li>
              <li>Caché Demucs: {serverDiag.localModels.demucsCacheAvailable ? 'Disponible' : 'Ausente'}</li>
            </ul>
          </div>
        </div>
      )}

      {serverDiag && serverDiag.recentJobs.length > 0 && (
        <div className="diag-recent-jobs">
          <h4>Últimos trabajos en cola persistente</h4>
          <div className="diag-jobs-list">
            {serverDiag.recentJobs.map((j) => (
              <div key={j.jobId} className="diag-job-row">
                <code>{j.jobId.slice(0, 8)}</code>
                <span>{j.status}</span>
                <span>{j.progress}%</span>
                <span>{j.errorCode ?? '—'}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {children && <div className="diag-workspace-wrapper">{children}</div>}
    </section>
  );
};

export default SuperAdminDiagnosticsPanel;
