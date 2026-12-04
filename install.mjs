#!/usr/bin/env node
// geogebra-dsh · 一次安装脚本
//
// 把 geogebra-dsh（画板）和 dsh-connect-workbuddy（WorkBuddy 模型）一起装进
// 一个 DSH profile：写 profile 的 package.json（依赖 + bundles 清单），
// 再跑一次包管理器安装。装完重启 DSH 即生效。
//
// 用法（在本目录下执行）：
//   node install.mjs                 # 装进默认 profile（desktop）
//   node install.mjs --profile web   # 装进指定 profile
//
// 幂等：其它项只在缺时补写；geogebra-dsh 的 file: 路径每次都重写 —— 把这个 profile
// 指向当前这份 checkout 正是本脚本的职责，留着旧路径才是错的。

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const REPO = dirname(fileURLToPath(import.meta.url))
const WORKBUDDY_VERSION = '^5.35.1'

// -- 参数 ---------------------------------------------------------------
const argv = process.argv.slice(2)
const profileFlag = argv.indexOf('--profile')
const profileName = profileFlag !== -1 && argv[profileFlag + 1]
  ? argv[profileFlag + 1]
  : (process.env.DSH_PROFILE ?? 'desktop')

const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const profileDir = join(dshHome, 'profiles', profileName)
const packageJsonPath = join(profileDir, 'package.json')

if (!existsSync(packageJsonPath)) {
  console.error(`✗ 没找到 profile：${profileDir}`)
  console.error('  用 --profile <名字> 指定，或先确认 DSH 已初始化。')
  process.exit(1)
}

// -- 1. 写 profile 的 package.json ---------------------------------------
const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
pkg.dependencies ??= {}
pkg.dependencies['geogebra-dsh'] = `file:${REPO.replace(/\\/g, '/')}`
pkg.dependencies['dsh-connect-workbuddy'] ??= WORKBUDDY_VERSION
pkg.dsh ??= {}
pkg.dsh.profile ??= {}
const bundles = (pkg.dsh.profile.bundles ??= [])
for (const name of ['geogebra-dsh', 'dsh-connect-workbuddy']) {
  if (!bundles.includes(name)) bundles.push(name)
}
writeFileSync(packageJsonPath, JSON.stringify(pkg, null, 2) + '\n')
console.log(`✓ 已写入 ${packageJsonPath}`)

// -- 2. 找包管理器并安装 ---------------------------------------------------
// DSH 自带的 pnpm 优先（与宿主同一份），其次 PATH 上的，最后退回 npm。
function locateBundledPnpm() {
  const runtimes = join(dshHome, 'dsh-runtimes')
  let entries = []
  try { entries = readdirSync(runtimes) } catch { return null }
  for (const entry of entries) {
    const candidate = join(runtimes, entry, 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
    if (existsSync(candidate)) return candidate
  }
  return null
}

const pnpmScript = locateBundledPnpm()
// `stdio: 'ignore'`: on a machine without pnpm this probe prints "not recognized"
// to stderr, which reads like the install itself failed.
const hasPathPnpm = spawnSync('pnpm --version', { shell: true, stdio: 'ignore' }).status === 0

let result
if (pnpmScript !== null) {
  console.log('· 使用 DSH 自带 pnpm')
  result = spawnSync(process.execPath, [pnpmScript, 'install', '--dir', profileDir], {
    stdio: 'inherit',
    env: { ...process.env, DSH_PREFER_BUNDLED_PNPM: '1' },
  })
} else if (hasPathPnpm) {
  console.log('· 使用 PATH 上的 pnpm')
  result = spawnSync('pnpm install --dir ' + JSON.stringify(profileDir), {
    stdio: 'inherit',
    shell: true,
    env: { ...process.env, DSH_PREFER_BUNDLED_PNPM: '1' },
  })
} else {
  console.log('· 没找到 pnpm，退回 npm（会在 profile 里生成 package-lock.json）')
  result = spawnSync('npm install --prefix ' + JSON.stringify(profileDir), {
    stdio: 'inherit',
    shell: true,
  })
}

if (result.status !== 0) {
  console.error('✗ 安装失败：请把上面的输出发给维护者。')
  process.exit(result.status ?? 1)
}

console.log('')
console.log('✓ 装好了。接下来：')
console.log('  1. 重启 DSH（退出桌面端再打开）—— bundle 集合在启动时读取。')
console.log('  2. 刷新页面后点左侧栏 GeoGebra 图标 → 右侧栏打开画板。')
console.log('  3. WorkBuddy 模型：本机登录过 WorkBuddy 桌面端就自动出现；')
console.log('     否则到「设置 → WorkBuddy」里扫码或浏览器登录一次。')
console.log('  4. 在模型选择器里选 workbuddy（国内）/ workbuddy-global（国际）的模型。')
