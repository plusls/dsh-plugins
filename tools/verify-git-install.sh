#!/usr/bin/env bash
# 按 DSH 的 git 安装方式验证插件：临时 pnpm 项目用 allowBuilds 授权后安装提交中的插件，
# pnpm 必须运行 prepare 构建出 lib/，安装后的包必须能被 Node 解析并导出 apply。
# 不带参数时验证全部插件，带参数时只验证指定的插件目录名。
set -euo pipefail

root="$(git -C "$(dirname "$0")/.." rev-parse --show-toplevel)"
sha="$(git -C "$root" rev-parse HEAD)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

if [ "$#" -gt 0 ]; then
  manifests=()
  for name in "$@"; do
    manifests+=("$root/packages/plugins/$name/package.json")
  done
else
  manifests=("$root"/packages/plugins/*/package.json)
fi

for manifest in "${manifests[@]}"; do
  if [ ! -f "$manifest" ]; then
    echo "verify-git-install: 找不到插件 $manifest" >&2
    exit 1
  fi
  plugin_dir="$(dirname "$manifest")"
  rel="${plugin_dir#"$root"/}"
  name="$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).name" "$manifest")"
  spec="git+file://${root}#${sha}&path:/${rel}"
  work="$tmp/$(basename "$plugin_dir")"
  mkdir -p "$work"
  printf '{"private":true}\n' > "$work/package.json"
  # 插件的仓库内依赖也要按同一提交安装，才能验证带 peer 依赖的插件。
  specs=("$spec")
  allow_lines=("  '$name@$spec': true")
  # 先取出结果，避免进程替换里的 Node 失败被 bash 忽略。
  peer_rels="$(node -e '
    const fs = require("node:fs")
    const path = require("node:path")
    const root = process.argv[1]
    const manifest = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
    const pluginRoot = path.join(root, "packages", "plugins")
    const dirs = new Map()
    for (const entry of fs.readdirSync(pluginRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const manifestPath = path.join(pluginRoot, entry.name, "package.json")
      if (!fs.existsSync(manifestPath)) continue
      const pkg = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
      dirs.set(pkg.name, path.relative(root, path.join(pluginRoot, entry.name)))
    }
    for (const dep of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) {
      const rel = dirs.get(dep)
      if (rel) console.log(rel)
    }
  ' "$root" "$manifest")"
  if [ -n "$peer_rels" ]; then
    while IFS= read -r peer_rel; do
      peer_manifest="$root/$peer_rel/package.json"
      peer_name="$(node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).name" "$peer_manifest")"
      peer_spec="git+file://${root}#${sha}&path:/${peer_rel}"
      specs+=("$peer_spec")
      allow_lines+=("  '$peer_name@$peer_spec': true")
    done <<< "$peer_rels"
  fi
  {
    printf 'allowBuilds:\n'
    printf '%s\n' "${allow_lines[@]}"
  } > "$work/pnpm-workspace.yaml"
  echo "verify-git-install: $name"
  (
    cd "$work"
    pnpm add "${specs[@]}"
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
