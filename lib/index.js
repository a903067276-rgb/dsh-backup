/**
 * dsh-backup — 自动备份插件（host 半）
 *
 * 定时 + 手动备份 DSH 重要数据到备份目录：
 *   默认备份 ~/.dsh/sessions（会话记录）、~/.dsh/profiles（配置，排除 node_modules）、
 *   ~/.dsh/AGENTS.md（全局约定），外加配置里的自定义目录列表。
 *   打包为 .zip（纯 node 实现 zip，见 lib/zip.js——不用 shell 跑 zip，
 *   避免会话沙箱拦截工作区外的写入），保留最近 keepCount 份，旧的自动删除（轮转）。
 *
 * 只备份、不恢复：恢复 = 用户手动解压覆盖（文档写明步骤），插件不做危险的一键恢复。
 *
 * HTTP API（设置页调用）：
 *   GET  /api/dsh-backup/status  当前生效配置 + 备份列表 + 上次/下次备份时间
 *   POST /api/dsh-backup/backup  立即备份
 *   POST /api/dsh-backup/delete  删除某份备份 { name }
 *   POST /api/dsh-backup/open    系统打开 { dir 配置目录 | file 备份文件名 }（Finder/资源管理器）
 *   POST /api/dsh-backup/config  保存配置（写 profile 条目 config；0.1.7 起 volatile 字段即时生效）
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { execFile } from 'node:child_process'

import z from '@deepseek-ai/schemastery'
import { createZip } from './zip.js'

export const name = 'dsh-backup'
// 硬依赖：webServer（HTTP 路由）/ timer（定时）。备份用纯 node API（lib/zip.js），不依赖 shell：
// DSH 的 shell 服务会把命令包进会话沙箱，备份目录在会话工作区外时无法写入。
export const inject = ['std:timer']
// 注：不静态依赖 'webServer'（headless 宿主没有它）——路由改为动态注入，见下方注册块。

/** 设置命名空间（= profile 条目 id；0.1.7 起写配置按条目 id 定位，拿不到时回落它） */
const NS = 'backup'

const DEFAULT_BACKUP_DIR = join(homedir(), 'Documents', 'DSH', 'backup')
const BACKUP_PREFIX = 'dsh-backup-'
const MIN_INTERVAL_MS = 10 * 60 * 1000 // 定时最小间隔 10 分钟（防误配成疯狂备份）

/** 当前 profile 名：--profile argv 优先（dsh --profile test 时插件进程 env 里没有 DSH_PROFILE），
 *  DSH_PROFILE env 次之，默认 web。 */
function detectProfile() {
  const argv = process.argv || []
  const i = argv.indexOf('--profile')
  if (i >= 0 && argv[i + 1] !== undefined && typeof argv[i + 1] === 'string' && argv[i + 1] !== '') return argv[i + 1]
  const eq = argv.find((a) => typeof a === 'string' && a.startsWith('--profile='))
  if (eq !== undefined) return eq.slice('--profile='.length)
  if (typeof process.env.DSH_PROFILE === 'string' && process.env.DSH_PROFILE !== '') return process.env.DSH_PROFILE
  return 'web'
}

// ── 配置（0.2.0 起：随 profile 条目 id 走）──
// 0.1.7 起宿主移除了 settings 命名空间的老 API（register/get 全没了；老写法直接调
// settings.register() 会抛错 → 插件加载失败/设置项静默消失），配置改为「插件导出
// Config schema + profile patch 里按条目 id 存 config」。字段加 .volatile() = 设置页
// 保存后宿主就地更新引用、插件不重挂不重启（宿主 schemastery 需 ≥3.18.3）。
// 字段全部可选；缺失时仍由代码里的默认值兜底（默认值口径与 0.1.x 完全一致）。
export const Config = z.object({
  backupDir: z.string().volatile(),
  customDirs: z.array(z.string()).volatile(),
  intervalHours: z.number().volatile(),
  keepCount: z.number().volatile(),
  enabled: z.boolean().default(true).volatile(),
  // 2026-10-01 新增（用户拍板）：上传附件（~/.dsh/attachments，实测 ~700MB）默认进备份。
  // 它是不可再生的原件（读过的 PDF/图片都在这），此前完全没备份；体积大所以给个开关。
  includeAttachments: z.boolean().default(true).volatile(),
  // 2026-10-01 新增：凭据（.credentials.yaml / llm-deepseek）默认进备份——解压即可完整恢复、
  // 不用重填 key。⚠️ 备份 zip 不加密：关掉它 = 包里不含明文凭据，恢复后需重新登录/填 key。
  includeCredentials: z.boolean().default(true).volatile(),
})

export function apply(ctx, rawConfig) {
  const cfgIn = rawConfig ?? {}

  // 读 volatile 引用：新宿主给的是 { get() }，普通值/缺失时原样返回
  const refValue = (ref) => {
    try {
      if (ref !== null && typeof ref === 'object' && typeof ref.get === 'function') return ref.get()
      return ref
    } catch (e) {
      return undefined
    }
  }

  const timer = ctx.std.timer
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  // 当前 profile 名：--profile argv 优先（副本 test 验证时写回 test 的 patch，不误写正本 web）
  const profileName = detectProfile()
  const PATCH_PATH = join(dshHome, 'profiles', profileName, 'cordis.patch.yml')

  // 本插件在 profile 里的条目 id（设置写入按条目 id 定位；拿不到时回落 NS）
  const entryId = () => {
    try {
      const id = ctx.fiber && ctx.fiber.entry && ctx.fiber.entry.options ? ctx.fiber.entry.options.id : undefined
      return typeof id === 'string' && id !== '' ? id : NS
    } catch (e) {
      return NS
    }
  }

  // ── 生效配置（实时视图）──
  // 0.1.7 起不再是"拍平成快照的 state"：每次属性访问都从 volatile 引用现读
  // → 设置页保存即生效，不需要重启、也不需要重挂插件。读点写法（state.xxx）保持不变。
  // 字段缺失/类型不对 → 回退默认值（与老代码同一套判断，行为不变）。
  const state = {
    get backupDir() {
      const v = refValue(cfgIn.backupDir)
      return typeof v === 'string' && v !== '' ? v : DEFAULT_BACKUP_DIR
    },
    get customDirs() {
      const v = refValue(cfgIn.customDirs)
      return Array.isArray(v) ? v.filter((s) => typeof s === 'string' && s !== '') : []
    },
    get intervalHours() {
      const v = refValue(cfgIn.intervalHours)
      return typeof v === 'number' && v > 0 ? v : 6
    },
    get keepCount() {
      const v = refValue(cfgIn.keepCount)
      return typeof v === 'number' && v > 0 ? v : 2
    },
    get enabled() {
      const v = refValue(cfgIn.enabled)
      return v !== false
    },
    get includeAttachments() {
      const v = refValue(cfgIn.includeAttachments)
      return v !== false
    },
    get includeCredentials() {
      const v = refValue(cfgIn.includeCredentials)
      return v !== false
    },
  }

  /** 当前生效配置快照（HTTP 响应用：写完配置后回的就是"真读到的值"，不是请求体回显）。 */
  const liveConfig = () => ({
    backupDir: state.backupDir,
    customDirs: state.customDirs,
    intervalHours: state.intervalHours,
    keepCount: state.keepCount,
    enabled: state.enabled,
    includeAttachments: state.includeAttachments,
    includeCredentials: state.includeCredentials,
  })

  // ── 运行时状态（不落盘）──
  const runtime = { lastBackupAt: null, lastBackupName: null, lastError: null, nextAt: null, inFlight: false }

  /** 备份文件名时间戳：YYYYMMDD-HHmmss（字典序 = 时间序，轮转/排序直接用） */
  function stamp() {
    const d = new Date()
    const p = (n) => String(n).padStart(2, '0')
    return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
  }

  /** 备份源清单 [{root, base}]：存在的才打包。profiles 排除 node_modules（安装包重装即可）。
   *  2026-10-01 扩充（用户拍板）：此前只备 sessions + profiles + AGENTS.md，
   *  `cordis.patch.yml`（全局补丁）、`storages`（定时任务/工作区）、`bin`（自建脚本）、
   *  根层小配置（perm-guard.json 这类）、`attachments`（上传原件）全在裸奔。 */
  const ROOT_SMALL_FILES = /\.(json|ya?ml|txt)$/i // dshHome 根层小配置文件
  const CREDENTIAL_FILES = ['.credentials.yaml'] // 明文凭据（includeCredentials=false 时跳过）
  const SMALL_FILE_MAX = 1024 * 1024 // 1MB 上限：挡掉 session-index.sqlite 这类大家伙

  function sourcePairs() {
    const pairs = []
    for (const child of ['sessions', 'profiles', 'AGENTS.md']) {
      if (existsSync(join(dshHome, child))) pairs.push({ root: dshHome, base: child })
    }
    // 小体积高价值内容（合计约 10MB，不含附件）
    for (const child of ['cordis.patch.yml', 'storages', 'bin']) {
      if (existsSync(join(dshHome, child))) pairs.push({ root: dshHome, base: child })
    }
    // 凭据（可关：关掉后备份不含明文 key，恢复需重新登录/填 key）
    if (state.includeCredentials && existsSync(join(dshHome, 'llm-deepseek'))) {
      pairs.push({ root: dshHome, base: 'llm-deepseek' })
    }
    // 上传附件（默认开，可在设置页关掉）
    if (state.includeAttachments && existsSync(join(dshHome, 'attachments'))) {
      pairs.push({ root: dshHome, base: 'attachments' })
    }
    // 根层小文件（*.json / *.yml / *.yaml / *.txt，< 1MB）：插件状态、旧设置备份等
    try {
      for (const entry of readdirSync(dshHome)) {
        if (!ROOT_SMALL_FILES.test(entry)) continue
        if (!state.includeCredentials && CREDENTIAL_FILES.includes(entry)) continue
        try {
          const st = statSync(join(dshHome, entry))
          if (st.isFile() && st.size <= SMALL_FILE_MAX) pairs.push({ root: dshHome, base: entry })
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    for (const dir of state.customDirs) {
      if (typeof dir === 'string' && dir !== '' && existsSync(dir)) pairs.push({ root: dirname(dir), base: basename(dir) })
    }
    return pairs
  }

  /** profiles 下 node_modules 排除前缀（zip 打包器按路径前缀匹配）：顶层 + 各 profile 内。 */
  function excludePatterns() {
    const patterns = ['profiles/node_modules'] // profiles 顶层安装包目录（重装即可，不备份）
    // 2026-10-01：噪音与可重建缓存（zip.js 支持 `*.后缀`=文件名后缀、`*后缀`=路径后缀）
    patterns.push('*.DS_Store', '*.lock', '*.bak-fix', '*-shm', '*-wal')
    patterns.push('storages/session_projcache', 'storages/session_projcache.json') // 9MB 投影缓存，重开自动重建
    try {
      const profilesDir = join(dshHome, 'profiles')
      for (const p of readdirSync(profilesDir)) {
        patterns.push('profiles/' + p + '/node_modules')
      }
    } catch { /* profiles 目录不可读则只给顶层模式 */ }
    return patterns
  }

  /** 备份目录下的备份列表（新的在前），目录不存在/不可读返回 []。 */
  function listBackups() {
    try {
      return readdirSync(state.backupDir)
        .filter((n) => n.startsWith(BACKUP_PREFIX) && n.endsWith('.zip'))
        .sort()
        .map((n) => {
          const st = statSync(join(state.backupDir, n))
          return { name: n, size: st.size, mtime: st.mtimeMs }
        })
        .reverse()
    } catch {
      return []
    }
  }

  /** 轮转：只保留最近 keepCount 份，旧的删除。 */
  function pruneBackups() {
    let names = []
    try {
      names = readdirSync(state.backupDir).filter((n) => n.startsWith(BACKUP_PREFIX) && n.endsWith('.zip')).sort()
    } catch {
      return
    }
    while (names.length > state.keepCount) {
      const old = names.shift()
      try { rmSync(join(state.backupDir, old), { force: true }) } catch { /* ignore */ }
    }
  }

  /** 执行一次备份：tar 打包全部源 → 返回结果（并发时拒绝第二次）。 */
  async function runBackup() {
    if (runtime.inFlight) return { ok: false, error: '备份进行中，请稍候' }
    runtime.inFlight = true
    try {
      try {
        mkdirSync(state.backupDir, { recursive: true })
      } catch (error) {
        throw new Error('备份目录不可写：' + state.backupDir)
      }
      const pairs = sourcePairs()
      if (pairs.length === 0) throw new Error('没有可备份的内容（检查自定义目录路径）')
      const out = join(state.backupDir, BACKUP_PREFIX + stamp() + '.zip')
      const warnings = await createZip(out, pairs, excludePatterns())
      if (!existsSync(out)) throw new Error('打包未产出备份文件')
      const size = statSync(out).size
      runtime.lastBackupAt = Date.now()
      runtime.lastBackupName = basename(out)
      runtime.lastError = warnings.length > 0 ? '备份完成（' + warnings.length + ' 项跳过：' + warnings[0] + '）' : null
      pruneBackups()
      return { ok: true, name: basename(out), size }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      runtime.lastError = message
      return { ok: false, error: message }
    } finally {
      runtime.inFlight = false
    }
  }

  /**
   * 定时调度：一条"链式 timeout"守望（每轮跑完再挂下一轮），返回 disposer（卸载时清理）。
   * 0.1.7 起配置可热改 → 不用固定 interval（固定周期下改了间隔也得等下一拍才换）：
   * 每轮重新挂之前**现读** enabled / intervalHours，设置页改完下一轮即按新值走。
   * 安全行为不变：enabled=false 时**一个定时都不挂**（nextAt=null），即"关着就什么都不排"；
   * 已挂的那一轮到点也会再确认一次开关，等待期间被关掉就不跑（手动"立即备份"不受影响）。
   * 关掉后链子自然停；设置页再打开 enabled 时由 rearmIfIdle() 重新点火（免重启）。
   */
  const scheduler = (() => {
    const pending = []
    let stopped = false
    let armed = false
    const arm = () => {
      if (stopped || timer === undefined) return
      if (!state.enabled) {
        armed = false
        runtime.nextAt = null
        return
      }
      const ms = Math.max(MIN_INTERVAL_MS, Math.round(state.intervalHours * 3600000))
      armed = true
      runtime.nextAt = Date.now() + ms
      pending.push(timer.timeout(() => {
        armed = false
        if (state.enabled) runBackup().catch(() => { /* 错误已进 runtime.lastError */ })
        arm()
      }, ms))
    }
    return {
      start: arm,
      get armed() { return armed },
      dispose() {
        stopped = true
        armed = false
        for (const dispose of pending) {
          try { dispose() } catch (e) { /* 已触发过的 disposer 重复调用无副作用 */ }
        }
      },
    }
  })()
  ctx.effect(() => {
    scheduler.start()
    return () => scheduler.dispose()
  }, 'dsh-backup: schedule timer')

  /** enabled 从关改到开时链子已经停了 → 重新点火（不然要重启才恢复定时）。 */
  function rearmIfIdle() {
    if (state.enabled && !scheduler.armed) scheduler.start()
  }

  function readPatchText() {
    try { return readFileSync(PATCH_PATH, 'utf8') } catch { return undefined }
  }

  /** 在 patch 里找 dsh-backup 条目块（`- id: backup` 到下一个列首 `- id:` 或结尾）。 */
  function findBackupBlock(text) {
    const lines = text.split('\n')
    let start = -1
    for (let i = 0; i < lines.length; i++) {
      if (/^- id:\s*backup\s*$/.test(lines[i])) { start = i; break }
    }
    if (start === -1) return { start: -1, end: -1, block: '' }
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
      if (/^- id:/.test(lines[i])) { end = i; break }
    }
    return { start, end, block: lines.slice(start, end).join('\n') }
  }

  /** 配置的 YAML 行（缩进由调用方给，值 JSON.stringify 转义为合法 YAML 标量）。 */
  function configLines(next, indent) {
    return [
      indent + 'backupDir: ' + JSON.stringify(next.backupDir),
      indent + 'customDirs: ' + JSON.stringify(next.customDirs),
      indent + 'intervalHours: ' + next.intervalHours,
      indent + 'keepCount: ' + next.keepCount,
      indent + 'enabled: ' + (next.enabled ? 'true' : 'false'),
      indent + 'includeAttachments: ' + (next.includeAttachments ? 'true' : 'false'),
      indent + 'includeCredentials: ' + (next.includeCredentials ? 'true' : 'false'),
    ].join('\n') + '\n'
  }

  /** 写回 patch：有条目则行级替换/补齐 config 键，无条目则追加。零依赖，不引 yaml 库。 */
  function updatePatchConfig(next) {
    let text = readPatchText()
    if (text === undefined) text = '# dsh-backup: 自动备份配置（设置页可改，重启生效）\n'
    const { start, end, block } = findBackupBlock(text)
    const lines = text.split('\n')
    if (start === -1) {
      const trimmed = text.trimEnd()
      const entry = '\n- id: backup\n  name: \'dsh-backup\'\n  config:\n' + configLines(next, '    ')
      if (trimmed === '[]' || trimmed === '') return text.replace(trimmed, '[]\n' + entry)
      return text + entry
    }
    const blockLines = block.split('\n')
    const cfgIdx = blockLines.findIndex((l) => /^\s+config:/.test(l))
    const cfgIndent = cfgIdx >= 0 ? blockLines[cfgIdx].match(/^\s*/)[0] : '  '
    const wanted = configLines(next, cfgIndent + '  ').split('\n').filter((l) => l.trim() !== '')
    if (cfgIdx === -1) {
      const nameIdx = blockLines.findIndex((l) => /^\s+name:/.test(l))
      blockLines.splice(nameIdx >= 0 ? nameIdx + 1 : 0, 0, cfgIndent + 'config:', ...wanted)
    } else {
      const wantedKeys = new Set(wanted.map((l) => l.match(/^\s*([\w-]+):/)[1]))
      const existingKeys = new Set(
        blockLines
          .filter((l) => /^\s+[\w-]+:/.test(l) && !/^\s+config:/.test(l))
          .map((l) => l.match(/^\s+([\w-]+):/)[1])
      )
      // 已有键：行级替换（保留原行缩进，值整体换掉）
      for (let i = 0; i < blockLines.length; i++) {
        const m = blockLines[i].match(/^(\s+)([\w-]+):/)
        if (m !== null && wantedKeys.has(m[2])) {
          const line = wanted.find((l) => l.trim().startsWith(m[2] + ':'))
          if (line !== undefined) blockLines[i] = m[1] + line.trim()
        }
      }
      // 缺键：按 wanted 顺序插入 config: 行之后
      const missing = wanted.filter((l) => !existingKeys.has(l.match(/^\s*([\w-]+):/)[1]))
      if (missing.length > 0) blockLines.splice(cfgIdx + 1, 0, ...missing)
    }
    return [...lines.slice(0, start), ...blockLines, ...lines.slice(end)].join('\n')
  }

  /**
   * 保存配置（设置页提交 → 落地）：
   *   0.1.7 起走 settings.update(profile 条目 id, patch)——volatile 字段由宿主就地更新，
   *   保存完立即生效（不重挂插件、不重启），所以不再需要"写文件 + 等重启"。
   *   只有老宿主没有 settings.update 时才回落"手写 patch 文件"的老路径（那条路径确实要重启）。
   */
  async function saveConfig(next) {
    const settings = ctx.get('settings')
    if (settings && typeof settings.update === 'function') {
      try {
        await settings.update(entryId(), next)
      } catch (error) {
        // 条目 id 与预期不符（用户自定义挂载）时回落默认 id 再试一次
        if (entryId() === NS) throw error
        await settings.update(NS, next)
      }
      rearmIfIdle()
      return
    }
    writeFileSync(PATCH_PATH, updatePatchConfig(next))
    rearmIfIdle()
  }

  /** 校验并归一化设置页提交的配置；不合法返回 null。 */
  function sanitizeConfig(body) {
    if (typeof body !== 'object' || body === null) return null
    const backupDir = typeof body.backupDir === 'string' ? body.backupDir.trim() : ''
    const isAbs = (p) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)
    if (backupDir === '' || !isAbs(backupDir)) return null
    const intervalHours = Number(body.intervalHours)
    if (!Number.isFinite(intervalHours) || intervalHours < 0.1) return null
    const keepCount = Number(body.keepCount)
    if (!Number.isInteger(keepCount) || keepCount < 1 || keepCount > 100) return null
    const customDirs = Array.isArray(body.customDirs)
      ? body.customDirs.map((s) => String(s).trim()).filter((s) => s !== '')
      : []
    for (const d of customDirs) {
      if (!isAbs(d)) return null
    }
    return { backupDir, customDirs, intervalHours, keepCount, enabled: body.enabled !== false, includeAttachments: body.includeAttachments !== false, includeCredentials: body.includeCredentials !== false }
  }

  async function readBody(req) {
    let text = ''
    for await (const chunk of req) text += chunk
    try { return JSON.parse(text || '{}') } catch { return {} }
  }

  function writeJson(res, status, body) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(body))
  }

  /** 同源校验（防本地 CSRF）：Origin 或 Host 必须为本机（fm/perm-guard 同款先例）。 */
  function isSameOrigin(req) {
    const origin = (req.headers.origin || '').replace(/\/+$/, '')
    if (origin !== '') return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)
    const host = req.headers.host || ''
    return /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)
  }

  /** realpath 规范化（目录不存在时回退 resolve 绝对路径），用于配置目录精确比对。 */
  function normalizeDir(p) {
    try { return realpathSync(p) } catch { return resolve(p) }
  }

  /**
   * 系统打开路径（execFile 直接传参，不经 shell，路径安全；样板：dsh-file-mentions）：
   *   reveal=false：macOS open（打开目录窗口）/ Windows explorer / Linux xdg-open
   *   reveal=true：macOS open -R（Finder 定位选中）/ Windows explorer /select, / Linux xdg-open
   * 成功返回 true，失败返回 false。
   */
  function systemOpen(abs, isDir, reveal) {
    const platform = process.platform
    const native = platform === 'win32' ? abs.replace(/\//g, '\\') : abs
    const args = []
    if (platform === 'darwin') args.push(!reveal || isDir ? '' : '-R', native)
    else if (platform === 'win32') args.push(!reveal || isDir ? '' : '/select,', native)
    else args.push(native)
    const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'explorer' : 'xdg-open'
    const cleanArgs = args.filter((a) => a !== '')
    return new Promise((resolveOpen) => {
      execFile(command, cleanArgs, { timeout: 10000 }, (error) => {
        // explorer.exe 成功打开后常以退出码 1 返回（复用已有窗口），按启动成功处理；
        // spawn 失败（ENOENT 等字符串 code）仍视为失败。
        const ok = error === null || error === undefined
          || (platform === 'win32' && typeof error.code === 'number')
        resolveOpen(ok)
      })
    })
  }

  // 路由注册：webServer 只有 Web/桌面宿主提供（headless 宿主没有它）。动态注入 =
  // 有则在它可用时挂上路由，没有则整块跳过——插件其余功能照常工作、启动不被拖住。
  ctx.inject(['webServer'], (serverCtx) => {
    const webServer = serverCtx.webServer ?? (typeof serverCtx.get === 'function' ? serverCtx.get('webServer') : undefined)
    if (webServer === undefined || typeof webServer.register !== 'function') return

    ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: '/api/dsh-backup',
      handler: async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://dsh.local')
          const pathname = url.pathname.replace(/\/+$/, '')

          if (pathname === '/api/dsh-backup/status') {
            writeJson(res, 200, {
              ok: true,
              // homeDir：client 用它在显示层把绝对路径缩写为 ~（不暴露用户名）
              homeDir: homedir(),
              config: liveConfig(),
              backups: listBackups(),
              lastBackupAt: runtime.lastBackupAt,
              lastBackupName: runtime.lastBackupName,
              lastError: runtime.lastError,
              // 关掉 enabled 时不再报"下次备份时间"（已挂的那一轮到点也会跳过），避免显示骗人
              nextAt: state.enabled ? runtime.nextAt : null,
            })
            return
          }

          if (pathname === '/api/dsh-backup/backup' && req.method === 'POST') {
            const result = await runBackup()
            writeJson(res, result.ok ? 200 : 500, { ...result, backups: listBackups() })
            return
          }

          if (pathname === '/api/dsh-backup/delete' && req.method === 'POST') {
            const body = await readBody(req)
            const name = body && typeof body.name === 'string' ? body.name : ''
            // 防目录穿越：只允许删本插件命名规则的文件（dsh-backup-YYYYMMDD-HHmmss.zip）
            if (!/^dsh-backup-\d{8}-\d{6}\.zip$/.test(name)) {
              writeJson(res, 400, { ok: false, error: '非法文件名' })
              return
            }
            try {
              rmSync(join(state.backupDir, name), { force: true })
            } catch (error) {
              writeJson(res, 500, { ok: false, error: '删除失败：' + (error instanceof Error ? error.message : String(error)) })
              return
            }
            writeJson(res, 200, { ok: true, backups: listBackups() })
            return
          }

          if (pathname === '/api/dsh-backup/open' && req.method === 'POST') {
            // 系统打开：只接受"配置里声明过的目录"（realpath 精确匹配）或备份列表里的 zip 文件名，
            // 不接受任意路径——配置目录 = 用户授权（同 perm-guard trustedDirs 哲学）。
            if (!isSameOrigin(req)) {
              writeJson(res, 403, { ok: false, error: 'forbidden: cross-origin request' })
              return
            }
            const body = await readBody(req)
            const file = body && typeof body.file === 'string' ? body.file : null
            const dir = body && typeof body.dir === 'string' && body.dir !== '' ? body.dir : null
            let target = null
            if (file !== null) {
              // 备份列表行：Finder 定位该 zip（命名规则校验，防目录穿越）
              if (!/^dsh-backup-\d{8}-\d{6}\.zip$/.test(file)) {
                writeJson(res, 400, { ok: false, error: '非法文件名' })
                return
              }
              const abs = join(state.backupDir, file)
              if (!existsSync(abs)) {
                writeJson(res, 404, { ok: false, error: '备份文件不存在' })
                return
              }
              target = { abs, isDir: false, reveal: true }
            } else if (dir !== null) {
              const allowed = [state.backupDir, ...state.customDirs]
              const want = normalizeDir(dir)
              if (!allowed.some((a) => normalizeDir(a) === want)) {
                writeJson(res, 403, { ok: false, error: '只允许打开配置中声明的目录' })
                return
              }
              target = { abs: dir, isDir: true, reveal: false }
            } else {
              writeJson(res, 400, { ok: false, error: '缺少 dir 或 file' })
              return
            }
            const opened = await systemOpen(target.abs, target.isDir, target.reveal)
            writeJson(res, opened ? 200 : 500, opened
              ? { ok: true }
              : { ok: false, error: '系统打开失败（平台: ' + process.platform + '）' })
            return
          }

          if (pathname === '/api/dsh-backup/config' && req.method === 'POST') {
            const body = await readBody(req)
            const next = sanitizeConfig(body)
            if (next === null) {
              writeJson(res, 400, { ok: false, error: '配置不合法：备份目录/自定义目录必须是绝对路径，间隔 ≥ 0.1 小时，保留份数 1~100' })
              return
            }
            try {
              await saveConfig(next)
              // 回"写完后真读到的值"（不是请求体回显）：条目 id 对不上/没落上时一眼能看出
              writeJson(res, 200, { ok: true, message: '已生效（无需重启）', config: liveConfig() })
            } catch (error) {
              writeJson(res, 500, { ok: false, error: '写入配置失败：' + (error instanceof Error ? error.message : String(error)) })
            }
            return
          }

          writeJson(res, 404, { ok: false, error: 'not found' })
        } catch (error) {
          writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      },
    }), 'dsh-backup: routes')
    console.error('[dsh-backup] host loaded（backupDir=' + state.backupDir + '）')
  })
}
