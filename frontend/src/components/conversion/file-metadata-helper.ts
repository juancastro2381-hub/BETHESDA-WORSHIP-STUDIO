/**
 * @file file-metadata-helper.ts
 * @description Sonda no invasiva en navegador para estimar duración de archivos de audio seleccionados
 * antes de subirlos, manteniendo componentes JSX libres de etiquetas multimedia directas.
 */

export async function probeAudioFileDurationSeconds(file: File): Promise<number | null> {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) {
    return null;
  }

  return await new Promise<number | null>((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const element = document.createElement('audio');
    element.preload = 'metadata';

    let settled = false;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      element.removeAttribute('src');
      try {
        element.load();
      } catch {
        // ignorar limpieza
      }
      URL.revokeObjectURL(objectUrl);
      resolve(value);
    };

    const timer = setTimeout(() => finish(null), 2500);
    element.onloadedmetadata = () => {
      const dur = element.duration;
      finish(Number.isFinite(dur) && dur > 0 ? Math.round(dur) : null);
    };
    element.onerror = () => finish(null);
    element.src = objectUrl;
  });
}
