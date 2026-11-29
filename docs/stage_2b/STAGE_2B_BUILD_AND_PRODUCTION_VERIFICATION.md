# Stage 2B — Build and Compiled Production Verification

**Workstream:** GATE 4 — Stage 2B (`@bethesda/music-core`)
**Branch:** `feat/ws-r2-5a-music-core`

---

## 1. Workspace TypeScript Verification (`npm run typecheck`)

Executed from repository root (`FINAL_TYPECHECK_EC=0`):

1. `@bethesda/music-core`: `tsc -p tsconfig.build.json` + `tsc -p tsconfig.json --noEmit` — PASS (exit code `0`)
2. `@bethesda/backend`: `tsc --noEmit` — PASS (exit code `0`)
3. `@bethesda/frontend`: `tsc --noEmit` — PASS (exit code `0`)

Toolchain harmonized at `typescript@^5.9.3` and `@types/node@^24.10.9` across root, `packages/music-core`, `backend`, and `frontend`.

## 2. Production Build Output (`npm run build`)

Executed from repository root (`FINAL_BUILD_EC=0`):

- **`@bethesda/music-core` (`packages/music-core/dist/`):**
  - Emits compiled ES modules (`index.js` + domain barrels), `.d.ts` + `.d.ts.map`, and `dist/fixtures/node/files/` copied automatically.
  - `.ts` relative specifiers rewritten cleanly to `.js` via `"rewriteRelativeImportExtensions": true`.
- **`@bethesda/backend` (`backend/dist/`):**
  - `"rootDir": "./src"` fixed output layout: emits `backend/dist/server.js` directly (old `backend/dist/backend/` double nesting eliminated).
  - Migrations copied automatically to `backend/dist/db/migrations/` (matching `backend/src/db/migrate.ts`).
  - Unused `@fastify/jwt` dependency removed cleanly.
- **`@bethesda/frontend` (`frontend/dist/`):**
  - `vite build` (Vite `v8.4.0`): `175 modules transformed` cleanly in `993ms`.
  - Emits `dist/index.html` (`1.69 kB`), `dist/assets/alphaTab.worker-BVZ_UbwE.js` (`1,254.01 kB`), `dist/assets/index-BbXRKNf7.css` (`140.31 kB`), and `dist/assets/index-Dk93FlRx.js` (`3,516.20 kB`) without bundling any Node-only imports (`./fixtures/node`).

## 3. Compiled Production `"test"`-Path Smoke Verification

To verify compiled production execution independently of `tsx` and ensure directory paths containing `"test"` cannot misclassify `NODE_ENV`:

1. Created a temporary directory link whose path segment explicitly contains `"test"` (`test-smoke-probe`).
2. Provisioned non-privileged `bethesda_app_runtime` on disposable `bethesda_worship_r2_cert_tmp` with an ephemeral runtime credential and configured `NODE_ENV=production`, `PORT=3199`, `HOST=127.0.0.1`.
3. Executed compiled `node .../test-smoke-probe/backend/dist/config/env.js`:
   - `ENV_PROBE_EC=0`
   - Output: `{"NODE_ENV":"production","PORT":3199}`
4. Started compiled `node .../test-smoke-probe/backend/dist/server.js` directly with Node.js (no `tsx` loader):
   - Passed `assertNonSuperuserRuntimeRole()` security check cleanly.
   - Resolved `@bethesda/music-core/*` compiled JS exports cleanly.
   - Passed `GET http://127.0.0.1:3199/api/v1/health` with HTTP `200`:
     `{"status":"ok","database":"connected","service":"Bethesda Worship Studio Backend","version":"1.0.0",...}`
5. Cleaned up server process, temporary link, disposable DB `bethesda_worship_r2_cert_tmp`, and disposable role `bethesda_app_runtime` cleanly (`TMP_DB_LEFT=0`, `TMP_ROLE_LEFT=0`).
