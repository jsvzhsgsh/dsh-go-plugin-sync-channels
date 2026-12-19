// acp-channel-sync.mjs — 在 Windows 电脑上运行：把手机发来的模型渠道合并进 dsh 的
// acp / web 两个 profile 的 llm-pi-ai.config.providers，并把缺的 apiKeyEnv 写进
// .credentials.yaml 的 refs:。
//
//   node acp-channel-sync.mjs <payload.json>
//
// 只加不覆盖（按 provider id 去重），写文件前留 .bak-<时间> 备份。
// 输出单行 JSON：只含 id / key 名，绝不回显任何密钥值。payload 读完即删。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const payloadFile = process.argv[2]
let payload = null
try {
  payload = JSON.parse(fs.readFileSync(payloadFile, 'utf8'))
} catch {
  console.log(JSON.stringify({ ok: false, code: 'payload' }))
  process.exit(0)
}
try {
  fs.unlinkSync(payloadFile)
} catch {}

const root = process.env.DSH_SYNC_HOME || path.join(os.homedir(), '.dsh')
const providerList = (Array.isArray(payload.providers) ? payload.providers : []).filter(
  (p) =>
    p &&
    typeof p.id === 'string' &&
    /^custom-[A-Za-z0-9._-]+$/.test(p.id) &&
    typeof p.yaml === 'string' &&
    p.yaml.trim() !== '',
)

// ── 文本工具 ──────────────────────────────────────────────────────────────

const indentOf = (line) => (line.match(/^[ \t]*/) || [''])[0].length
const unquote = (s) => {
  const t = String(s).trim()
  if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) return t.slice(1, -1)
  return t
}

/** 找 `- id: llm-pi-ai` 条目里的 providers: 区域。 */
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

function providerIdsIn(lines, r) {
  const ids = []
  for (let i = r.start; i < r.end; i++) {
    const m = /^(\s+)([^\s:#][^:]*?):\s*$/.exec(lines[i])
    if (m && m[1].length === r.indent + 2) ids.push(unquote(m[2]))
  }
  return ids
}

/** 把手机上的 provider 文本块重新缩进到目标层级。 */
function reindent(block, targetIndent) {
  const ls = block.replace(/\r\n/g, '\n').split('\n')
  let base = null
  for (const l of ls) {
    if (l.trim() !== '') {
      base = indentOf(l)
      break
    }
  }
  if (base === null) return []
  const pad = ' '.repeat(targetIndent)
  return ls.map((l) => (l.trim() === '' ? '' : pad + l.slice(base)))
}

function mergeProviders(text, providers) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const r = locateProviders(lines)
  if (!r) return { ok: false, code: 'no-providers' }
  const have = new Set(providerIdsIn(lines, r))
  const skipped = [...have]
  const missing = providers.filter((p) => !have.has(p.id))
  if (missing.length === 0) return { ok: true, text, added: [], skipped }

  let insertAt = r.end - 1
  while (insertAt > r.start && lines[insertAt].trim() === '') insertAt--
  const blockLines = []
  for (const p of missing) {
    const ind = reindent(p.yaml, r.indent + 2)
    while (ind.length && ind[ind.length - 1] === '') ind.pop()
    blockLines.push(...ind)
  }
  const out = [...lines.slice(0, insertAt + 1), ...blockLines, ...lines.slice(insertAt + 1)]
  return { ok: true, text: out.join(eol), added: missing.map((p) => p.id), skipped }
}

function yamlScalar(v) {
  const s = String(v)
  return /^[A-Za-z0-9_./+-]+$/.test(s) ? s : JSON.stringify(s)
}

function mergeRefs(text, refs) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const keys = Object.keys(refs || {}).filter(
    (k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof refs[k] === 'string' && refs[k] !== '',
  )
  if (keys.length === 0) return { ok: true, text, added: [] }
  let ri = -1
  for (let i = 0; i < lines.length; i++) {
    if (/^refs:\s*$/.test(lines[i])) {
      ri = i
      break
    }
  }
  if (ri < 0) {
    const add = ['refs:', ...keys.map((k) => `  ${k}: ${yamlScalar(refs[k])}`)]
    const base = text.endsWith('\n') ? text : text + eol
    return { ok: true, text: base + add.join(eol) + eol, added: keys }
  }
  let end = lines.length
  for (let i = ri + 1; i < lines.length; i++) {
    if (lines[i].trim() === '') continue
    if (!/^\s/.test(lines[i])) {
      end = i
      break
    }
  }
  const existing = new Set()
  for (let i = ri + 1; i < end; i++) {
    const m = /^\s+([A-Za-z0-9_]+)\s*:/.exec(lines[i])
    if (m) existing.add(m[1])
  }
  const add = keys.filter((k) => !existing.has(k))
  if (add.length === 0) return { ok: true, text, added: [] }
  let insertAt = end - 1
  while (insertAt > ri && lines[insertAt].trim() === '') insertAt--
  const newLines = add.map((k) => `  ${k}: ${yamlScalar(refs[k])}`)
  const out = [...lines.slice(0, insertAt + 1), ...newLines, ...lines.slice(insertAt + 1)]
  return { ok: true, text: out.join(eol), added: add }
}

// ── 备份与写回 ────────────────────────────────────────────────────────────

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

function backupOf(file) {
  let b = `${file}.bak-${stamp()}`
  if (fs.existsSync(b)) b = `${file}.bak-${stamp()}-${String(Date.now() % 1000).padStart(3, '0')}`
  fs.copyFileSync(file, b)
  return b
}

// ── 主流程 ────────────────────────────────────────────────────────────────

const result = { ok: true, added: [], skipped: [], keysAdded: [], backups: [], profiles: {} }

for (const prof of ['acp', 'web']) {
  const file = path.join(root, 'profiles', prof, 'cordis.patch.yml')
  try {
    if (!fs.existsSync(file)) {
      result.profiles[prof] = { missing: true }
      continue
    }
    const text = fs.readFileSync(file, 'utf8')
    const r = mergeProviders(text, providerList)
    result.profiles[prof] = { added: r.added || [], skipped: r.skipped || [], code: r.code }
    if (!r.ok) continue
    if (r.added.length > 0) {
      result.backups.push(backupOf(file))
      fs.writeFileSync(file, r.text, 'utf8')
    }
    for (const id of r.added) if (!result.added.includes(id)) result.added.push(id)
    for (const id of r.skipped) if (!result.skipped.includes(id)) result.skipped.push(id)
  } catch {
    result.profiles[prof] = { error: true }
    result.ok = false
  }
}

try {
  const cfile = path.join(root, '.credentials.yaml')
  if (fs.existsSync(cfile)) {
    const r = mergeRefs(fs.readFileSync(cfile, 'utf8'), payload.refs)
    if (r.ok && r.added.length > 0) {
      result.backups.push(backupOf(cfile))
      fs.writeFileSync(cfile, r.text, 'utf8')
      result.keysAdded = r.added
    }
  }
} catch {
  result.ok = false
}

result.skipped = result.skipped.filter((id) => !result.added.includes(id))

console.log(JSON.stringify(result))
