// 渠道同步：把手机上的自定义模型渠道（llm-pi-ai.config.providers 里 custom- 开头的）
// 一键同步到 Windows 电脑的 dsh 配置（acp / web 两个 profile）。
//
// 点按才执行：读手机配置 → 写临时 payload → scp → ssh 跑电脑侧脚本 → 清理。
// 密钥只落在临时文件里，用完即删；视图、日志、错误文案里都不出现任何密钥。
import { execFile } from 'node:child_process'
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

/** 跑一条外部命令；永不 reject。 */
function run(cmd, args, timeoutMs, signal) {
  return new Promise((resolve) => {
    let settled = false
    const done = (v) => {
      if (!settled) {
        settled = true
        resolve(v)
      }
    }
    try {
      const child = execFile(
        cmd,
        args,
        { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          done({ ok: !err, out: String(stdout ?? ''), err: String(stderr ?? '') })
        },
      )
      child.on('error', () => done({ ok: false, out: '', err: '' }))
      if (signal && typeof signal.addEventListener === 'function') {
        if (signal.aborted) {
          try {
            child.kill('SIGKILL')
          } catch {}
        } else {
          signal.addEventListener('abort', () => {
            try {
              child.kill('SIGKILL')
            } catch {}
          }, { once: true })
        }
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
    ctx.dshGo.on('sync-channels', (scope, event) => {
      const zh = !String((event && event.locale) || '').startsWith('en')
      return {
        pending: { label: zh ? '正在同步渠道' : 'Syncing channels', timeoutMs: 60_000 },
        result: async (signal) => {
          try {
            return await doSync(signal, zh)
          } catch {
            return { toast: zh ? '同步失败，稍后再试' : 'Sync failed, try again later' }
          }
        },
      }
    })
  })
}

// 测试用：只读的小工具（不参与插件运行）。
export const __test = { readProviderBlocks, readRefs, locateProviders }
