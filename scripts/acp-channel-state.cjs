// acp-channel-state.cjs — 只读：报告电脑 acp profile 里有哪些 provider id，
// 以及 .credentials.yaml 的 refs 里有哪些 key 名（**只输出名字，绝不输出值**）。
//
// 由插件通过 ssh `node -e` 内联执行（base64），一行 JSON：
//   { ok, ids: [...], refs: [...] }
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const root = process.env.DSH_SYNC_HOME || path.join(os.homedir(), '.dsh')
const out = { ok: true, ids: [], refs: [] }

const indentOf = (line) => (line.match(/^[ \t]*/) || [''])[0].length
const unquote = (s) => {
  const t = String(s).trim()
  if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) return t.slice(1, -1)
  return t
}

try {
  const text = fs.readFileSync(path.join(root, 'profiles', 'acp', 'cordis.patch.yml'), 'utf8')
  const lines = text.split(/\r?\n/)
  let entry = -1
  for (let i = 0; i < lines.length; i++) {
    if (/^-\s+id:\s*["']?llm-pi-ai["']?\s*$/.test(lines[i])) {
      entry = i
      break
    }
  }
  if (entry >= 0) {
    let p = -1
    for (let i = entry + 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue
      if (!/^\s/.test(lines[i])) break
      if (/^\s+providers:\s*$/.test(lines[i])) {
        p = i
        break
      }
    }
    if (p >= 0) {
      const indent = indentOf(lines[p])
      for (let i = p + 1; i < lines.length; i++) {
        if (!lines[i].trim()) continue
        if (indentOf(lines[i]) <= indent) break
        const m = /^(\s+)([^\s:#][^:]*?):\s*$/.exec(lines[i])
        if (m && m[1].length === indent + 2) out.ids.push(unquote(m[2]))
      }
    }
  }
} catch {}

try {
  const text = fs.readFileSync(path.join(root, '.credentials.yaml'), 'utf8')
  const lines = text.split(/\r?\n/)
  let ri = -1
  for (let i = 0; i < lines.length; i++) {
    if (/^refs:\s*$/.test(lines[i])) {
      ri = i
      break
    }
  }
  if (ri >= 0) {
    for (let i = ri + 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue
      if (!/^\s/.test(lines[i])) break
      const m = /^\s+([A-Za-z0-9_]+)\s*:/.exec(lines[i])
      if (m) out.refs.push(m[1])
    }
  }
} catch {}

console.log(JSON.stringify(out))
