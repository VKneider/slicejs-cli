import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import path from 'path';
import { createTestProject, cleanupTestProject } from './helpers/setup.js';

// `slice build` must hard-fail (exit 1) on a config that would ship a broken
// bundle: ContextManager reactivity is delivered through EventManager, and
// EventManager is only bundled when events.enabled is true — so context on +
// events off would produce a bundle where every context.watch/bind is dead.

test('slice build exits 1 when context.enabled and events disabled', async () => {
  const dir = await createTestProject();
  const prevInitCwd = process.env.INIT_CWD;
  const prevExitCode = process.exitCode;
  try {
    await fs.writeJson(path.join(dir, 'src', 'sliceConfig.json'), {
      server: { port: 3001 },
      context: { enabled: true },
      events: { enabled: false },
    });
    process.env.INIT_CWD = dir;
    process.exitCode = 0;

    const build = (await import('../commands/build/build.js')).default;
    // The guard runs before buildProduction and returns false with exitCode = 1.
    const ok = await build({ minify: false, obfuscate: false });
    assert.equal(ok, false);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = prevExitCode;
    if (prevInitCwd === undefined) delete process.env.INIT_CWD; else process.env.INIT_CWD = prevInitCwd;
    await cleanupTestProject(dir);
  }
});
