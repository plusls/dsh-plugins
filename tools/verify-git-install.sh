#!/usr/bin/env bash
# 按 DSH 的 git 安装方式验证每个插件：临时 pnpm 项目用 allowBuilds 授权后安装提交中的插件，
# pnpm 必须运行 prepare 构建出 lib/，安装后的包必须能被 Node 解析并导出 apply。
set -euo pipefail

root="$(git -C "$(dirname "$0")/.." rev-parse --show-toplevel)"
sha="$(git -C "$root" rev-parse HEAD)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

for manifest in "$root"/packages/plugins/*/package.json; do
  plugin_dir="$(dirname "$manifest")"
  rel="${plugin_dir#"$root"/}"
  name="$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).name" "$manifest")"
  spec="git+file://${root}#${sha}&path:/${rel}"
  work="$tmp/$(basename "$plugin_dir")"
  mkdir -p "$work"
  printf '{"private":true}\n' > "$work/package.json"
  printf "allowBuilds:\n  '%s@%s': true\n" "$name" "$spec" > "$work/pnpm-workspace.yaml"
  echo "verify-git-install: $name"
  (
    cd "$work"
    pnpm add "$spec"
    node -e '
      const fs = require("node:fs")
      const path = require("node:path")
      const dir = process.argv[1]
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
      if (manifest.engines?.dsh === undefined) throw new Error("missing engines.dsh")
      const patch = manifest.dsh?.bundle?.patch
      if (typeof patch !== "string" || !fs.existsSync(path.join(dir, patch))) throw new Error("missing bundle patch")
      if (!fs.existsSync(path.join(dir, "lib/index.js"))) throw new Error("missing prepared lib/index.js")
      if (manifest.dsh?.client !== undefined) {
        const client = path.join(dir, "lib/client.js")
        if (!fs.existsSync(client)) throw new Error("missing prepared lib/client.js")
        if (!fs.readFileSync(client, "utf8").includes("__ModuleLoader__.load")) throw new Error("client bundle does not register through __ModuleLoader__")
      }
    ' "node_modules/$name"
    node --input-type=module -e '
      const plugin = await import(process.argv[1])
      if (typeof plugin.apply !== "function") throw new Error("plugin entry does not export apply")
    ' "$name"
  )
done
