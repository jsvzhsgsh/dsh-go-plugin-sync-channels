# dsh-go-plugin-sync-channels

> DSH Go 手机插件：一键把手机上的模型渠道（自定义 provider + API Key）同步到已配对的电脑。
> A DSH Go phone plugin that syncs your custom model channels (provider + API key) to a paired PC.

## 这是什么

一个给 **DSH Go** 手机 App 用的小本地插件。装好后，输入框上方会多一个「**同步渠道到电脑**」按钮，点一下，手机上的自定义渠道就复制到电脑上的 dsh 配置里（`acp` 和 `web` 两个 profile）。

- 只同步 `custom-` 开头的 provider（`llm-pi-ai.config.providers`）
- 顺带同步它们用到的 `.credentials.yaml` 里的 `refs:` 密钥
- **只加不覆盖**：电脑已有的同名 provider / key 保留原样
- 写之前先备份（`.bak-<时间>`）

## 解决什么问题

DSH Go 的渠道（自定义 provider + API Key）是**按主机存**的：手机管手机的，电脑管电脑的，各自独立。在手机上配好一条新渠道后，电脑那边还是要重新填一遍 —— 这个插件就是来省这一步的。

## 安装

把 `local-sync-channels/` 目录放到 DSH 的插件目录里，然后用 `dsh` 安装：

```sh
# 插件目录（$DSH_HOME 默认是 ~/.dsh）
cp -r local-sync-channels ~/.dsh/dsh-go/plugins/
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-sync-channels
```

> 本仓库的根目录就是插件目录（`package.json`、`lib/index.js`、`cordis.patch.yml`、`scripts/`）。

## 怎么用

1. 确认手机上已经能 SSH 连到电脑（用的是 SSH 别名 `pc` 或 `pc-ts`，或者 PATH 里的 `pc-host` 脚本自动选路）。
2. 打开 DSH Go，在**手机本机主机**的对话里，输入框上方点「**同步渠道到电脑**」。
3. 等提示：`已同步 N 个渠道` / `已补全 N 个密钥` / `渠道已是最新，无需同步`。

## 怎么工作

```
手机                                                           电脑
~/.dsh/profiles/web/cordis.patch.yml                            acp / web 两个 profile 的
  └ llm-pi-ai.config.providers 里 custom-*   ── ssh/scp ──▶     cordis.patch.yml
~/.dsh/.credentials.yaml 的 refs:                               + .credentials.yaml 的 refs:
```

1. 读手机 `~/.dsh/profiles/web/cordis.patch.yml` 里 `custom-*` 开头的 provider 文本块；
2. 读 `~/.dsh/.credentials.yaml` 里这些 provider 的 `apiKeyEnv` 对应的 `refs:` 值；
3. 把 payload 写到临时文件（`0600`），`scp` 到电脑临时目录，`ssh` 跑 `scripts/acp-channel-sync.mjs`；
4. 电脑侧脚本把它合并进 `acp` / `web` 的 `cordis.patch.yml` 的 `llm-pi-ai.config.providers`，以及 `.credentials.yaml` 的 `refs:`；**只加不覆盖**（按 provider id / key 名去重），写前留 `.bak-<时间>` 备份；
5. 结束后删掉本地和电脑上的临时文件。

电脑侧脚本也可以单独跑（手动调试用）：

```sh
node acp-channel-sync.mjs <payload.json>
```

输出一行 JSON：`{ ok, added, skipped, keysAdded, backups, profiles }`，只有 id 和 key 名，不含任何密钥值。

## 安全说明

- 密钥只在本地临时文件和 `scp` 传输过程中出现（走已有的 SSH 通道），用完即删；插件界面、日志、错误文案里都不回显密钥。
- 两端 dsh 的 `.credentials.yaml` 都是**明文**存储 —— 这是 dsh 自身的约定，请自行保护好两台机器的账号 / 磁盘访问权限。
- 建议用 `BatchMode=yes` 的免密 SSH 密钥登录（插件调用 `ssh -o BatchMode=yes`，不会弹密码）。
- 只同步你信任的电脑。

## 已知限制

- 只有**手机本机主机**的对话里才看得到这个按钮（其他主机的上下文里没有）。
- 需要手机已经能 SSH 到电脑；主机别名是 `pc`（局域网）或 `pc-ts`（Tailscale），或者有 `pc-host` 命令帮你自动选路（`PC_HOST=pc|pc-ts` 可强制）。
- 电脑侧目前是 **Windows** 假设：用 `echo %TEMP%` 找临时目录、用 `del /q` 清理，且电脑上要有 `node`。
- 只同步 `custom-*` 的 provider 和 `refs:` 里的明文 key；不会同步内置 provider、模型默认值等其他设置。
- 不是双向同步：只从手机 → 电脑，只加不覆盖。

## English summary

A small local plugin for the DSH Go phone app. After installing, a "Sync to PC" button appears above the message box in phone-local sessions. One tap reads the custom model providers (`custom-*` in `~/.dsh/profiles/web/cordis.patch.yml`) and their API-key refs (`~/.dsh/.credentials.yaml` `refs:`), ships them over SSH to the paired PC, and merges them into the PC's `acp` and `web` profiles. Add-only (deduplicated by id), with a timestamped `.bak-*` backup before writing. Keys only travel in a temporary file over SSH and are never echoed. Both machines store credentials in plain text — handle with care.

## License

[MIT](./LICENSE) © 2026 jsvzhsgsh
