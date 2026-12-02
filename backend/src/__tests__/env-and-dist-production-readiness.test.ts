/**
 * @file env-and-dist-production-readiness.test.ts
 * @description Verificaciones Stage 2B de arranque compilado en producción, detección segura de pruebas,
 * resolución dinámica de raíz del repositorio, matriz de preferencias derivada y cero imports hacia el código fuente del frontend.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { InstrumentRegistry } from '@bethesda/music-core/projection';
import { detectTestExecution, findDotenvPath } from '../config/env.ts';
import { resolveRepoRoot } from '../infrastructure/python-worker/python-audio-worker-bridge.ts';
import { INSTRUMENT_SUPPORTED_VIEWS } from '../interfaces/http/schemas/user-preferences.schemas.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_SRC_ROOT = path.resolve(__dirname, '..');

function walkTsFiles(dir: string): string[] {
  let out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out = out.concat(walkTsFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('Stage 2B — Env, RepoRoot & Backend Boundary Readiness', () => {
  it('1. detectTestExecution() ignores "test" substrings inside directory/file paths in production mode', () => {
    assert.equal(
      detectTestExecution(
        { NODE_ENV: 'production' },
        ['/usr/bin/node', 'C:\\deployments\\test-cluster\\backend\\dist\\server.js'],
        []
      ),
      false
    );

    assert.equal(
      detectTestExecution(
        { NODE_ENV: 'production' },
        ['/usr/bin/node', '/srv/contested-host/app/dist/server.js'],
        []
      ),
      false
    );

    assert.equal(
      detectTestExecution({ NODE_ENV: 'production' }, ['/usr/bin/node', '--test', 'foo.js'], []),
      true
    );

    assert.equal(
      detectTestExecution(
        { NODE_ENV: 'production' },
        ['/usr/bin/node', 'src/__tests__/api-routes.test.ts'],
        []
      ),
      true
    );

    assert.equal(
      detectTestExecution({ NODE_ENV: 'development', NODE_TEST_CONTEXT: 'child-v8' }, [], []),
      true
    );
  });

  it('2. findDotenvPath() locates .env in a mock backend root from both src/config and dist/config', () => {
    const tmpRoot = fs.mkdtempSync(path.join(osTempDir(), 'bws-env-probe-'));
    try {
      const envFile = path.join(tmpRoot, 'backend', '.env');
      const srcConfig = path.join(tmpRoot, 'backend', 'src', 'config');
      const distConfig = path.join(tmpRoot, 'backend', 'dist', 'config');
      fs.mkdirSync(srcConfig, { recursive: true });
      fs.mkdirSync(distConfig, { recursive: true });
      fs.writeFileSync(envFile, 'PORT=3001\n', 'utf8');

      assert.equal(findDotenvPath(srcConfig), envFile);
      assert.equal(findDotenvPath(distConfig), envFile);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('3. resolveRepoRoot() locates the repository root containing workers/audio_worker/main.py from nested depths', () => {
    const repoRootFromSrc = resolveRepoRoot(path.resolve(BACKEND_SRC_ROOT, 'infrastructure/python-worker'));
    assert.equal(
      fs.existsSync(path.join(repoRootFromSrc, 'workers', 'audio_worker', 'main.py')),
      true
    );

    const repoRootFromDistDepth = resolveRepoRoot(
      path.resolve(BACKEND_SRC_ROOT, '..', 'dist', 'infrastructure', 'python-worker')
    );
    assert.equal(repoRootFromDistDepth, repoRootFromSrc);
  });

  it('4. INSTRUMENT_SUPPORTED_VIEWS matches @bethesda/music-core InstrumentRegistry with zero drift', () => {
    const profiles = new InstrumentRegistry().getAll();
    assert.equal(Object.keys(INSTRUMENT_SUPPORTED_VIEWS).length, profiles.length);

    for (const profile of profiles) {
      assert.deepEqual(
        INSTRUMENT_SUPPORTED_VIEWS[profile.id],
        Array.from(profile.supportedRepresentations)
      );
    }
  });

  it('5. backend/src contains zero legacy cross-app source references', () => {
    const forbiddenPrefix = 'frontend/' + 'src';
    const files = walkTsFiles(BACKEND_SRC_ROOT);
    const hits: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (content.includes(forbiddenPrefix)) {
        hits.push(path.relative(BACKEND_SRC_ROOT, file));
      }
    }
    assert.deepEqual(hits, []);
  });
});

function osTempDir(): string {
  return process.env.TEMP || process.env.TMP || '/tmp';
}
