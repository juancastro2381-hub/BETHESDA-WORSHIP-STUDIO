# Guía de Validación Manual en Navegador — GATE 8

**Worktree / Rama:** `C:\dev\bws-wt\gate8-experience` (`feat/gate-8-intuitive-conversion-experience`)  
**Objetivo:** Confirmar en uso real que músicos, revisores y superadministradores viven exactamente la experiencia intuitiva diseñada.

---

## 1. Arranque Local

1. Confirmar PostgreSQL activo en `127.0.0.1:5432` y ejecutar en dos consolas PowerShell:
   ```powershell
   cd C:\dev\bws-wt\gate8-experience
   npm run dev:backend
   ```
   ```powershell
   cd C:\dev\bws-wt\gate8-experience
   npm run dev:frontend
   ```
2. Abrir **http://localhost:5173** en el navegador.

---

## 2. Escenarios de Validación

1. **Experiencia de Músico (`MUSICIAN`) — Subida de MP3 y Progreso Amigable:**
   - Iniciar sesión como usuario con rol `MUSICIAN`.
   - Entrar a **"Convierte tu canción en material musical"** y comprobar que **no** aparecen las pestañas *"✏️ Revisar música"* ni *"🛠️ Diagnósticos técnicos"*, ni siglas como `WS-AUDIO`, `DSP`, `DEMUCS` o `NOT_GENERATABLE`.
   - Elegir **`El Dios de Lo Imposible.mp3`** o **`El Señor Esta en Este Lugar.mp3`**. Confirmar ficha con nombre, tamaño, duración estimada y botones **"Cambiar archivo"**, **"Quitar"** y **"Convertir canción"**.
   - Iniciar conversión, recargar con `F5` a mitad del proceso y verificar restauración automática del progreso en 6 etapas en español.
   - Al terminar, confirmar descarga disponible solo para formatos válidos y pulsar **"📖 Abrir en Atril Digital"**, comprobando cambio de instrumento y Autoscroll confinado al atril.

2. **Ingesta Conforme de Enlace de YouTube y Enlace Directo:**
   - Seleccionar **"🔗 Utilizar un enlace de canción"** y pegar una URL de YouTube. Confirmar que muestra título, reproductor embebido `youtube-nocookie` y explicación clara de que no se extrae MP3, ofreciendo botón directo para subir el archivo de audio propio vinculado a esa misma canción.
   - Probar un enlace inseguro (por ejemplo `http://127.0.0.1/test.mp3` o `https://www.youtube.com/watch?v=aqz-KE-bpKQ` como descarga) y confirmar bloqueo claro en español.

3. **Experiencia de Revisor (`WORSHIP_LEADER` o `ADMIN`):**
   - Iniciar sesión como `WORSHIP_LEADER` o `ADMIN`.
   - Confirmar acceso a *"✏️ Revisar música"*, editar un acorde o tonalidad, guardar cambios y aprobar versión; comprobar en Atril Digital que se carga de inmediato la versión actualizada. Confirmar que **no** ve la pestaña *"🛠️ Diagnósticos técnicos"*.

4. **Experiencia de Super Administrador (`SUPER_ADMIN`):**
   - Iniciar sesión como `SUPER_ADMIN` y comprobar visibilidad de la pestaña *"🛠️ Diagnósticos técnicos"* con métricas del worker Python, cola FIFO, modelos locales y trabajos recientes.
