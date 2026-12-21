// 渠道同步：把手机上的自定义模型渠道（llm-pi-ai.config.providers 里 custom- 开头的）
// 一键同步到 Windows 电脑的 dsh 配置（acp / web 两个 profile）。
//
// 点按才执行：读手机配置 → 写临时 payload → scp → ssh 跑电脑侧脚本 → 清理。
// 密钥只落在临时文件里，用完即删；视图、日志、错误文案里都不出现任何密钥。
import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'local-sync-channels'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(HERE, '..', 'scripts', 'acp-channel-sync.mjs')

const dshHome = () => process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const webPatchFile = () => path.join(dshHome(), 'profiles', 'web', 'cordis.patch.yml')
const credsFile = () => path.join(dshHome(), '.credentials.yaml')

// ── 小工具 ────────────────────────────────────────────────────────────────

function indentOf(line) {
  return (line.match(/^[ \t]*/) || [''])[0].length
}

function unquote(s) {
  const t = String(s).trim()
  if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) {
    return t.slice(1, -1)
  }
  return t
}

/** 找一个条目（- id: llm-pi-ai）里的 providers: 区域。返回行号区间。 */
function locateProviders(lines) {
  let entry = -1
  for (let i = 0; i < lines.length; i++) {
    if (/^-\s+id:\s*["']?llm-pi-ai["']?\s*$/.test(lines[i])) {
      entry = i
      break
    }
  }
  if (entry < 0) return null
  let p = -1
  for (let i = entry + 1; i < lines.length; i++) {
    if (lines[i].trim() === '') continue
    if (!/^\s/.test(lines[i])) break
    if (/^\s+providers:\s*$/.test(lines[i])) {
      p = i
      break
    }
  }
  if (p < 0) return null
  const indent = indentOf(lines[p])
  let end = lines.length
  for (let i = p + 1; i < lines.length; i++) {
    if (lines[i].trim() === '') continue
    if (indentOf(lines[i]) <= indent) {
      end = i
      break
    }
  }
  return { indent, start: p + 1, end }
}

/** 从原始 YAML 文本里按缩进切出每个 provider 的 YAML 文本片段（保留 reasoningEfforts/input 等字段）。 */
function readProviderBlocks(text) {
  const lines = text.split(/\r?\n/)
  const r = locateProviders(lines)
  if (!r) return []
  const out = []
  let i = r.start
  while (i < r.end) {
    if (lines[i].trim() === '') {
      i++
      continue
    }
    const m = /^(\s+)([^\s:#][^:]*?):\s*$/.exec(lines[i])
    if (!m || m[1].length !== r.indent + 2) {
      i++
      continue
    }
    const id = unquote(m[2])
    let j = i + 1
    while (j < r.end) {
      if (lines[j].trim() === '') {
        j++
        continue
      }
      if (indentOf(lines[j]) <= r.indent + 2) break
      j++
    }
    let k = j
    while (k > i + 1 && lines[k - 1].trim() === '') k--
    out.push({ id, yaml: lines.slice(i, k).join('\n') })
    i = j
  }
  return out
}

/** 读 .credentials.yaml 的 refs: 段（只用文本扫描，不解析整份大文件）。 */
function readRefs(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const i = lines.findIndex((l) => /^refs:\s*$/.test(l))
  if (i < 0) return {}
  const out = {}
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j]
    if (l.trim() === '') continue
    if (!/^\s/.test(l)) break
    const m = /^\s+([A-Za-z0-9_]+):\s*(.*)$/.exec(l)
    if (m) out[m[1]] = unquote(m[2])
  }
  return out
}

/** 引擎自带的 yaml 库（先试裸名，再试手机引擎安装目录的绝对路径）。 */
async function loadYaml() {
  for (const c of ['yaml', '/opt/dsh/node_modules/yaml/dist/index.js']) {
    try {
      const m = await import(c)
      if (m && typeof m.parse === 'function') return m
    } catch {}
  }
  return null
}

function tryParse(yaml, text) {
  try {
    return yaml.parse(text)
  } catch {
    return null
  }
}

/**
 * 跑一条外部命令；永不 reject。
 * 超时/中止时杀掉整个进程组并主动返回（不等 stdout 关闭）：
 * 2026-12-21 修复：ssh 超时后留下孤儿进程占着管道，导致 Promise 永不 resolve、App 一直显示工具调用中。
 */
function run(cmd, args, timeoutMs, signal) {
  return new Promise((resolve) => {
    let settled = false
    let timer = null
    let child = null
    let abortHandler = null
    const done = (v) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal && abortHandler) signal.removeEventListener('abort', abortHandler)
      resolve(v)
    }
    const killTree = () => {
      if (!child) return
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {}
      try {
        child.kill('SIGKILL')
      } catch {}
      try {
        child.stdout?.destroy()
        child.stderr?.destroy()
      } catch {}
    }
    try {
      child = spawn(cmd, args, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let out = ''
      let err = ''
      child.stdout?.on('data', (chunk) => {
        if (out.length < 8 * 1024 * 1024) out += String(chunk)
      })
      child.stderr?.on('data', (chunk) => {
        if (err.length < 64 * 1024) err += String(chunk)
      })
      child.on('error', () => done({ ok: false, out, err }))
      child.on('close', (code) =>
        done({
          ok: code === 0,
          out,
          err: code === 0 ? err : err || `exit code ${code}`,
        }),
      )
      timer = setTimeout(() => {
        killTree()
        done({ ok: false, out: '', err: 'timeout' })
      }, Math.max(1, timeoutMs))
      timer.unref?.()
      if (signal && typeof signal.addEventListener === 'function') {
        abortHandler = () => {
          killTree()
          done({ ok: false, out: '', err: 'aborted' })
        }
        if (signal.aborted) abortHandler()
        else signal.addEventListener('abort', abortHandler, { once: true })
      }
    } catch {
      done({ ok: false, out: '', err: '' })
    }
  })
}

async function pcHost() {
  let r = await run('pc-host', [], 4000)
  if (!r.ok) r = await run('/usr/local/bin/pc-host', [], 4000)
  if (!r.ok) return ''
  const h = (r.out.trim().split(/\s+/)[0] ?? '').trim()
  return /^[A-Za-z0-9._-]+$/.test(h) ? h : ''
}

function parseJsonBlock(text) {
  const s = String(text ?? '')
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  try {
    return JSON.parse(s.slice(a, b + 1))
  } catch {
    return null
  }
}

// ── 渠道缺口状态（只读，供状态条用） ───────────────────────────────────────

const STATE_SCRIPT = path.join(HERE, '..', 'scripts', 'acp-channel-state.cjs')
const STATE_TTL = 300_000 // 2026-12-19 perf2：原 60s 且定时器=TTL 每次都 miss，60s 一次 ssh 探测

let stateCache = { at: 0, value: null } // value: { kind, total?, missing? } | null
let stateInflight = null
let stateGen = 0
const stripSinks = new Set() // { emit, en }

/** 手机 web profile 里的 custom-* provider（id + 它引用的 apiKeyEnv 名，不含 key 值）。 */
async function phoneCustomProviders() {
  let text
  try {
    text = await fs.readFile(webPatchFile(), 'utf8')
  } catch {
    return null
  }
  return readProviderBlocks(text)
    .filter((b) => b.id.startsWith('custom-'))
    .map((b) => ({
      id: b.id,
      key: (/apiKeyEnv:\s*([A-Za-z0-9_]+)/.exec(b.yaml) || [])[1] ?? '',
    }))
}

/** 读电脑 acp profile 的 provider id 和 refs key 名（只读、只有名字）。 */
async function readPcChannelState(signal) {
  const host = await pcHost()
  if (!host) return null
  let script
  try {
    script = await fs.readFile(STATE_SCRIPT, 'utf8')
  } catch {
    return null
  }
  const b64 = Buffer.from(script, 'utf8').toString('base64')
  const r = await run(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, `node -e "eval(Buffer.from('${b64}','base64').toString())"`],
    12000,
    signal,
  )
  if (!r.ok) return null
  const data = parseJsonBlock(r.out)
  if (!data || data.ok === false) return null
  return { ids: Array.isArray(data.ids) ? data.ids : [], refs: Array.isArray(data.refs) ? data.refs : [] }
}

async function computeChannelGap() {
  const providers = await phoneCustomProviders()
  if (providers === null) return { kind: 'no-config' }
  if (providers.length === 0) return { kind: 'none' }
  const st = await readPcChannelState()
  if (!st) return { kind: 'unknown', total: providers.length }
  const ids = new Set(st.ids)
  const refs = new Set(st.refs)
  const missing = providers.filter((p) => !ids.has(p.id) || (p.key && !refs.has(p.key))).length
  return { kind: 'ok', total: providers.length, missing }
}

function gapState(force) {
  const now = Date.now()
  if (!force && stateCache.value && now - stateCache.at < STATE_TTL) return Promise.resolve(stateCache.value)
  if (stateInflight) return stateInflight
  const gen = stateGen
  stateInflight = computeChannelGap()
    .catch(() => ({ kind: 'unknown' }))
    .then((v) => {
      if (gen === stateGen) stateCache = { at: Date.now(), value: v }
      return v
    })
    .finally(() => {
      if (gen === stateGen) stateInflight = null
    })
  return stateInflight
}

function invalidateGap() {
  stateGen++
  stateCache = { at: 0, value: null }
  stateInflight = null
}

/** 状态条文案（≤24 字）。全部来自统计数字，不含任何密钥。 */
function stripPayload(v, en) {
  const kind = v && v.kind
  if (kind === 'ok') {
    if (v.missing > 0) return { text: en ? `Missing ${v.missing} on PC` : `电脑缺 ${v.missing} 个渠道`, tone: 'warn' }
    return { text: en ? 'Channels in sync' : '渠道已同步', tone: 'good' }
  }
  if (kind === 'none') return { text: en ? 'No custom channels' : '手机上还没有自定义渠道', tone: 'muted' }
  if (kind === 'no-config') return { text: en ? 'No channel config' : '找不到渠道配置', tone: 'muted' }
  return { text: en ? 'Cannot reach PC' : '连不上电脑', tone: 'warn' }
}

/** 同步成功后让所有正在显示的状态条重新算一次。 */
function refreshStrips() {
  invalidateGap()
  for (const sink of stripSinks) {
    gapState(false).then((v) => {
      try {
        sink.emit(stripPayload(v, sink.en))
      } catch {}
    })
  }
}

// ── 同步主流程 ────────────────────────────────────────────────────────────

async function doSync(signal, zh) {
  const msg = (z, e) => (zh ? z : e)
  const yaml = await loadYaml()
  if (!yaml) return { toast: msg('缺少 YAML 解析库，先更新 App', 'YAML library missing') }

  let patchText
  try {
    patchText = await fs.readFile(webPatchFile(), 'utf8')
  } catch {
    return { toast: msg('找不到手机上的渠道配置', 'Phone channel config not found') }
  }

  const blocks = readProviderBlocks(patchText).filter((b) => b.id.startsWith('custom-'))
  if (blocks.length === 0) return { toast: msg('手机上还没有自定义渠道', 'No custom channels on the phone') }

  const doc = tryParse(yaml, patchText)
  const entry = Array.isArray(doc) ? doc.find((e) => e && e.id === 'llm-pi-ai') : null
  const parsedMap = (entry && entry.config && entry.config.providers) || null

  let credsText = ''
  try {
    credsText = await fs.readFile(credsFile(), 'utf8')
  } catch {}
  const refs = readRefs(credsText)

  const providers = blocks.map((b) => {
    let obj = parsedMap && parsedMap[b.id] ? parsedMap[b.id] : null
    if (!obj) {
      const one = tryParse(yaml, b.yaml)
      obj = one && one[b.id] ? one[b.id] : null
    }
    const out = { id: b.id, yaml: b.yaml }
    if (obj) out.obj = obj
    return out
  })

  const sendRefs = {}
  for (const p of providers) {
    const key =
      (p.obj && typeof p.obj.apiKeyEnv === 'string' && p.obj.apiKeyEnv) ||
      ((/apiKeyEnv:\s*([A-Za-z0-9_]+)/.exec(p.yaml) || [])[1] ?? '')
    if (key && typeof refs[key] === 'string' && refs[key] !== '') sendRefs[key] = refs[key]
  }

  const host = await pcHost()
  if (!host) return { toast: msg('找不到电脑通道，检查网络后再试', 'PC channel unavailable') }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-sync-'))
  const payloadName = `sync-payload-${Math.random().toString(36).slice(2, 8)}.json`
  const localPayload = path.join(tmpDir, payloadName)
  await fs.writeFile(localPayload, JSON.stringify({ v: 1, providers, refs: sendRefs }), { mode: 0o600 })

  let remoteScript = ''
  let remotePayload = ''
  let remoteScriptWin = ''
  let remotePayloadWin = ''
  try {
    const t = await run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, 'echo %TEMP%'], 8000, signal)
    if (!t.ok) return { toast: msg('连不上电脑，稍后再试', 'Cannot reach the PC') }
    const lines = t.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    const tempDirRaw = lines.at(-1) ?? ''
    const tempDir = tempDirRaw.replace(/\\/g, '/')
    if (!tempDir || !/^[A-Za-z]:\//.test(tempDir)) {
      return { toast: msg('电脑上没有可用的临时目录', 'No temp folder on the PC') }
    }
    remoteScript = `${tempDir}/acp-channel-sync.mjs`
    remotePayload = `${tempDir}/${payloadName}`
    remoteScriptWin = `${tempDirRaw}\\acp-channel-sync.mjs`
    remotePayloadWin = `${tempDirRaw}\\${payloadName}`

    const scp = await run(
      'scp',
      ['-q', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', SCRIPT, localPayload, `${host}:${tempDir}/`],
      15000,
      signal,
    )
    if (!scp.ok) return { toast: msg('连不上电脑，稍后再试', 'Cannot reach the PC') }

    const r = await run(
      'ssh',
      ['-o', 'BatchMode=yes', host, `node "${remoteScript}" "${remotePayload}"`],
      32000,
      signal,
    )
    const data = parseJsonBlock(r.out)
    if (!r.ok || !data) return { toast: msg('同步失败，电脑没有响应', 'Sync failed: no reply from the PC') }
    if (data.ok === false) return { toast: msg('同步失败，电脑上的配置没写成功', 'Sync failed on the PC') }

    const added = Array.isArray(data.added) ? data.added : []
    const keys = Array.isArray(data.keysAdded) ? data.keysAdded : []
    if (added.length > 0) return { toast: msg(`已同步 ${added.length} 个渠道`, `Synced ${added.length} channel(s)`) }
    if (keys.length > 0) return { toast: msg(`已补全 ${keys.length} 个密钥`, `Added ${keys.length} key(s)`) }
    return { toast: msg('渠道已是最新，无需同步', 'Channels already up to date') }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    if (remotePayload) {
      await run(
        'ssh',
        ['-o', 'BatchMode=yes', host, `del /q "${remotePayloadWin}" "${remoteScriptWin}"`],
        6000,
      ).catch(() => {})
    }
  }
}

// ── 插件入口 ──────────────────────────────────────────────────────────────

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    const runSync = (scope, event) => {
      const zh = !String((event && event.locale) || '').startsWith('en')
      return {
        pending: { label: zh ? '正在同步渠道' : 'Syncing channels', timeoutMs: 60_000 },
        result: async (signal) => {
          try {
            const out = await doSync(signal, zh)
            refreshStrips() // 同步完让状态条立即重算
            return out
          } catch {
            return { toast: zh ? '同步失败，稍后再试' : 'Sync failed, try again later' }
          }
        },
      }
    }

    // 状态条：点一下（无 panel 时调 on(id)）走和按钮同一套同步
    ctx.dshGo.on('sync-channels', runSync)
    ctx.dshGo.on('channel-status', runSync)

    // 状态条：进入时算一次，之后每 60 秒重算（内部还有 60 秒缓存，不会每次 SSH）
    ctx.dshGo.strip('channel-status', (scope, emit, caps) => {
      const en = String((caps && caps.locale) || '').startsWith('en')
      const sink = { emit, en }
      stripSinks.add(sink)
      let stopped = false
      const tick = () => {
        gapState(false).then((v) => {
          if (!stopped) {
            try {
              emit(stripPayload(v, en))
            } catch {}
          }
        })
      }
      tick()
      const timer = setInterval(tick, STATE_TTL + 30_000) // 比缓存略长，避免每次 tick 都过期重算
      return () => {
        stopped = true
        clearInterval(timer)
        stripSinks.delete(sink)
      }
    })
  })
}

// 测试用：只读的小工具（不参与插件运行）。
export const __test = { readProviderBlocks, readRefs, locateProviders }
