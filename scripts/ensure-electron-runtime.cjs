#!/usr/bin/env node
// ensure-electron-runtime: 保证 node_modules/electron/dist 与当前包版本一致。
// 层级短路：dist 就绪 → 直接跳过（0 网络请求）；
// 本地 @electron/get 缓存有对应版本 zip（校验 SHA-256）→ 离线解压，不联网；
// 都没有 → 才调用 electron 包自带 install.js 下载（镜像由 .npmrc 的 electron_mirror 提供）。
// 为什么不用裸 install.js：postinstall 失败后 dist 缺失会让每次 dev 都撞网络重下 150MB。

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const pkgDir = path.join(__dirname, '..', 'node_modules', 'electron');

function platformPath() {
  switch (process.platform) {
    case 'darwin':
      return 'Electron.app/Contents/MacOS/Electron';
    case 'win32':
      return 'electron.exe';
    case 'freebsd':
    case 'openbsd':
    case 'linux':
      return 'electron';
    default:
      throw new Error('Unsupported platform: ' + process.platform);
  }
}

// 与 @electron/get Cache.js env-paths('electron') 的默认缓存根一致，尊重 electron_config_cache
function electronCacheRoot() {
  if (process.env.electron_config_cache) return process.env.electron_config_cache;
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'electron', 'Cache');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Caches', 'electron');
  }
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'electron');
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// dist/version 与包版本一致且可执行文件存在，即视为就绪（与 electron/index.js 的判定语义相同）
function isReady() {
  try {
    const distVersion = fs.readFileSync(path.join(pkgDir, 'dist', 'version'), 'utf8').replace(/^v/, '').trim();
    return distVersion === require(path.join(pkgDir, 'package.json')).version
      && fs.existsSync(path.join(pkgDir, 'dist', platformPath()));
  } catch {
    return false;
  }
}

// 遍历 @electron/get 缓存目录，找到与当前版本匹配且 SHA-256 与官方 checksums.json 一致的 zip。
// 不硬编码缓存键（sha256(URL)），任何来源（GitHub/镜像）写入的缓存都能命中。
function findCachedZip(version) {
  const cacheRoot = electronCacheRoot();
  const artifact = `electron-v${version}-${process.platform}-${process.arch}.zip`;
  let expected = null;
  try {
    expected = require(path.join(pkgDir, 'checksums.json'))[artifact] || null;
  } catch {
    expected = null;
  }
  const hits = [];
  let entries = [];
  try {
    entries = fs.readdirSync(cacheRoot, { withFileTypes: true });
  } catch {
    return hits;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(cacheRoot, entry.name, artifact);
    if (!fs.existsSync(candidate)) continue;
    if (expected) {
      try {
        if (sha256(candidate) !== expected) continue; // 坏包不使用，交给 install.js 重下
      } catch {
        continue;
      }
    }
    hits.push(candidate);
  }
  // 多个命中时取最新写入的（通常即最近成功下载源）
  return hits.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || null;
}

async function extractZip(zipPath, dir) {
  // 优先复用 electron 包依赖链里的 @electron-internal/extract-zip（与 install.js 同一实现）
  try {
    const resolved = require.resolve('@electron-internal/extract-zip', { paths: [pkgDir] });
    const { extract } = require(resolved);
    await extract(zipPath, { dir });
    return;
  } catch {
    // 回退：bsdtar（Windows 10+/macOS 自带）支持 zip；GNU tar 不支持则抛错走 install.js
    const r = spawnSync('tar', ['-xf', zipPath, '-C', dir], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error('tar extract failed, status=' + r.status);
  }
}

async function main() {
  const { version } = require(path.join(pkgDir, 'package.json'));

  if (isReady()) {
    console.log(`[ensure-electron] Electron ${version} dist 已就绪，跳过（无网络请求）`);
    return;
  }

  const zip = findCachedZip(version);
  if (zip) {
    const distDir = path.join(pkgDir, 'dist');
    fs.rmSync(distDir, { recursive: true, force: true });
    fs.mkdirSync(distDir, { recursive: true });
    await extractZip(zip, distDir);
    // 与 install.js extractFile 相同的收尾：electron.d.ts 上移、写 path.txt
    const srcTsd = path.join(distDir, 'electron.d.ts');
    if (fs.existsSync(srcTsd)) {
      fs.renameSync(srcTsd, path.join(pkgDir, 'electron.d.ts'));
    }
    fs.writeFileSync(path.join(pkgDir, 'path.txt'), platformPath());
    if (!isReady()) {
      throw new Error(`[ensure-electron] 缓存 zip 解压后 dist 校验失败: ${zip}`);
    }
    console.log(`[ensure-electron] 已从本地缓存离线恢复 Electron ${version}（0 网络请求）: ${zip}`);
    return;
  }

  console.log(`[ensure-electron] 本地无 ${version} 缓存，调用 install.js 下载（镜像见 .npmrc）...`);
  const r = spawnSync(process.execPath, [path.join(pkgDir, 'install.js')], { stdio: 'inherit' });
  if (r.status !== 0) {
    throw new Error(`[ensure-electron] Electron 运行时下载失败（exit ${r.status}）`);
  }
  if (!isReady()) {
    throw new Error('[ensure-electron] install.js 完成但 dist 校验失败');
  }
  console.log(`[ensure-electron] Electron ${version} 安装完成`);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
