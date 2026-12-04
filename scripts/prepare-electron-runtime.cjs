const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const runtimeNames = [
  'msvcp140.dll',
  'msvcp140_1.dll',
  'vcruntime140.dll',
  'vcruntime140_1.dll',
];

function ensureMediumIntegrity(projectRoot, electronExePath) {
  if (!fs.existsSync(electronExePath)) {
    return;
  }
  try {
    const aclText = execFileSync('icacls', [electronExePath, '/L'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!/Low Mandatory Level|S-1-16-4096/i.test(aclText)) {
      return;
    }
    execFileSync('icacls', [projectRoot, '/setintegritylevel', '(OI)(CI)Medium'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    console.log(`[prepare-electron-runtime] cleared Low Mandatory Level on ${projectRoot}`);
  } catch (err) {
    console.warn(
      `[prepare-electron-runtime] warning: electron.exe has Low Mandatory Level and could not be raised to Medium (${err && err.message ? err.message : err}). Run from a normal (Medium) terminal: icacls "${projectRoot}" /setintegritylevel "(OI)(CI)Medium"`
    );
  }
}

function copyIfDifferent(sourcePath, targetPath) {
  const source = fs.statSync(sourcePath);
  const targetExists = fs.existsSync(targetPath);

  if (targetExists) {
    const target = fs.statSync(targetPath);
    if (target.size === source.size && target.mtimeMs >= source.mtimeMs) {
      return false;
    }
  }

  fs.copyFileSync(sourcePath, targetPath);
  return true;
}

function main() {
  if (process.platform !== 'win32') {
    return;
  }

  const projectRoot = path.resolve(__dirname, '..');
  const sourceDir = path.join(projectRoot, 'resources', 'runtime', 'win32');
  const targetDir = path.join(projectRoot, 'node_modules', 'electron', 'dist');

  if (!fs.existsSync(targetDir)) {
    return;
  }

  ensureMediumIntegrity(projectRoot, path.join(targetDir, 'electron.exe'));

  if (!fs.existsSync(sourceDir)) {
    return;
  }

  let copiedCount = 0;

  for (const name of runtimeNames) {
    const sourcePath = path.join(sourceDir, name);
    const targetPath = path.join(targetDir, name);
    if (!fs.existsSync(sourcePath)) {
      continue;
    }
    if (copyIfDifferent(sourcePath, targetPath)) {
      copiedCount += 1;
    }
  }

  if (copiedCount > 0) {
    console.log(`[prepare-electron-runtime] synced ${copiedCount} runtime DLL(s) to ${targetDir}`);
  }
}

main();
