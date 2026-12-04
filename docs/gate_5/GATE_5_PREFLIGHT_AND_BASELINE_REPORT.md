# GATE 5 — Preflight and Baseline Report

**Project:** Bethesda Worship Studio  
**Branch Target:** `main`  
**Verified Baseline Commit:** `6b4cfec90086cff7f20d1796e03d862791575139` (`Merge pull request #11: feat/ws-r2-5a-music-core -> main`)  
**Prior Stage 2A Baseline:** `1575a13e2ec95ffcd9998c6e08191e95ae988241`  
**Preserved Recovery Backup:** `backup/local-main-400a82d-2026-11-28` (`400a82d07448b18cded87f1860e43fc2971c4d28`)

---

## 1. Git & Workspace Baseline Verification

| Item | Verified State |
| :--- | :--- |
| Local `main` vs `origin/main` | Synchronized at `6b4cfec90086cff7f20d1796e03d862791575139` |
| Open Pull Requests (`GET /pulls?state=open`) | `0` open PRs |
| Tracked working tree diff on `main` | `0` modified tracked files |
| Workspace lockfile topology | Sole root `package-lock.json` (`workspaces: ["packages/*", "backend", "frontend"]`); no nested `package-lock.json` |
| Historical migrations (`backend/src/db/migrations/`) | `0000`–`0021` unmodified since Stage 2A (`1575a13e`) |
| Primary DB snapshots pre-GATE 5 | `bethesda_worship_dev`: `24\|656\|426\|0\|8\|1754\|15`; `bethesda_worship_test`: `22\|1705\|1239\|0\|2681\|3169\|1566` |

## 2. Baseline `npm audit --json` Security Inventory

Total advisories prior to Track A remediation: **10** (`0` critical, `3` high, `7` moderate):

| Package | Severity | Direct | Advisory / Range | Planned Track A Upgrade |
| :--- | :--- | :---: | :--- | :--- |
| `drizzle-orm` | **HIGH** | Yes | `GHSA-gpj5-g38j-94v9` (`<0.45.2`) | Upgrade to `^0.45.4` |
| `zod` | **HIGH** | Yes | `GHSA-mrhx-c7xc-m3w5` (`<4.6.6`) | Upgrade to `^4.6.7` + migrate Zod v3 call sites |
| `@fastify/static` | **HIGH** | No (via `@fastify/swagger-ui`) | `GHSA-83w8-p2f5-377r` (`<=10.1.1`) | Upgrade `@fastify/swagger-ui` to `^6.1.5` |
| `@fastify/swagger-ui` | **MODERATE** | Yes | `<=6.1.0` | Upgrade to `^6.1.5` |
| `drizzle-kit` | **MODERATE** | Yes | `<=0.30.x` (`@esbuild-kit/*`, `esbuild`) | Upgrade to `^0.31.11` |
| `esbuild` / `@esbuild-kit/*` | **MODERATE** | No (via `drizzle-kit`) | `esbuild <=0.24.2` | Resolved with `drizzle-kit@^0.31.11` |
| `glob` / `minimatch` | **MODERATE** | No | Dev/build transitive ranges | Inspect post-upgrade `npm audit --json` |

## 3. Baseline Certification Reference (Stage 2B on `6b4cfec9`)

- `@bethesda/music-core`: `4/4` PASS (`0` failed, `0` skipped)
- Backend Sequential Integration: `52/52` suites, `810/810` PASS (`0` failed, `0` skipped)
- Frontend Regression: `633/633` PASS across `89` suites (`0` failed, `0` skipped)
- Python Audio Worker: `18/18` PASS (`pytest`)
- TypeScript Check & Production Build (`vite build` + `tsc -p tsconfig.build.json`): PASS

## 4. Isolation Worktrees Created

- **Track A (`feat/gate-5a-security-hardening`):** Isolated clean worktree instantiated at `6b4cfec90086cff7f20d1796e03d862791575139` with verified `npm ci` (`TRACK_A_NPM_CI_EC=0`).
- **Track B (`feat/gate-5b-musical-pipeline-fidelity`):** Isolated clean worktree instantiated at `6b4cfec90086cff7f20d1796e03d862791575139` with verified `npm ci` (`TRACK_B_NPM_CI_EC=0`).
