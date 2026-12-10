// ffmpeg-static ships a postinstall script that downloads its binary. Some
// package managers skip lifecycle scripts, so make sure the binary exists.
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const require = createRequire(import.meta.url);

function ensure(pkg, binPath) {
  try {
    const mod = require(pkg);
    const bin = binPath(mod);
    if (bin && existsSync(bin)) {
      console.log(`[clipper] ${pkg}: ready`);
      return;
    }
    const installer = path.join(path.dirname(require.resolve(pkg + '/package.json')), 'install.js');
    if (!existsSync(installer)) {
      console.warn(`[clipper] ${pkg}: binary missing and no installer found`);
      return;
    }
    console.log(`[clipper] ${pkg}: downloading binary…`);
    const res = spawnSync(process.execPath, [installer], { stdio: 'inherit', cwd: path.dirname(installer) });
    if (res.status !== 0) console.warn(`[clipper] ${pkg}: installer exited with ${res.status}`);
  } catch (err) {
    console.warn(`[clipper] ${pkg}: ${err.message}`);
  }
}

ensure('ffmpeg-static', (m) => (typeof m === 'string' ? m : m?.default ?? m?.path));
ensure('ffprobe-static', (m) => m?.path);
