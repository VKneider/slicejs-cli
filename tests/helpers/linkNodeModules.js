import fs from 'fs-extra';
import path from 'node:path';

/**
 * Links `cliRoot/node_modules` into `projectDir/node_modules` using a Windows
 * junction (or POSIX dir symlink). In restricted Windows environments where
 * reparse-point creation returns EPERM/EACCES, falls back cleanly to copying
 * only the requested package(s) into `projectDir/node_modules`.
 *
 * @param {string} cliRoot
 * @param {string} projectDir
 * @param {string[]} [packages=[]]
 */
export async function linkNodeModules(cliRoot, projectDir, packages = []) {
  const src = path.join(cliRoot, 'node_modules');
  const dst = path.join(projectDir, 'node_modules');
  try {
    await fs.symlink(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
    await fs.ensureDir(dst);
    for (const pkg of packages) {
      const pkgSrc = path.join(src, pkg);
      if (await fs.pathExists(pkgSrc)) {
        const realSrc = await fs.realpath(pkgSrc);
        await fs.copy(realSrc, path.join(dst, pkg), { dereference: true });
      }
    }
  }
}
