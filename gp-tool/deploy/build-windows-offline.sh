#!/usr/bin/env bash
# 构建「Windows 离线安装包」
#
#   用法： bash deploy/build-windows-offline.sh
#   产物： dist/gp-tool-<版本>-windows-offline.zip
#
# 依赖： curl、unzip、python3（macOS / Linux 均可运行，不需要 Windows）
# 说明： Node 与 Python 都是官方便携版，解压到包内，服务器端无需联网、无需安装。

set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"

NODE_VER="${NODE_VER:-20.18.1}"
PY_VER="${PY_VER:-3.12.8}"
OPENPYXL_VER="${OPENPYXL_VER:-3.1.5}"
VER="$(node -p "require('./package.json').version" 2>/dev/null || python3 -c "import json;print(json.load(open('package.json'))['version'])")"

BUILD="$ROOT/build"
DL="$BUILD/dl"
PKG="$BUILD/pkg"
DIST="$ROOT/dist"

echo "== 版本 $VER =="
rm -rf "$PKG"
mkdir -p "$DL" "$DIST" "$PKG/runtime" "$PKG/app"

# ---------- 1. 下载运行时（有缓存就跳过） ----------
[ -f "$DL/node.zip" ] || curl -fL -o "$DL/node.zip" \
  "https://nodejs.org/dist/v${NODE_VER}/node-v${NODE_VER}-win-x64.zip"
[ -f "$DL/py.zip" ] || curl -fL -o "$DL/py.zip" \
  "https://www.python.org/ftp/python/${PY_VER}/python-${PY_VER}-embed-amd64.zip"
mkdir -p "$BUILD/wheels"
if ! ls "$BUILD"/wheels/openpyxl-*.whl >/dev/null 2>&1; then
  python3 -m pip download "openpyxl==${OPENPYXL_VER}" -d "$BUILD/wheels" --no-cache-dir
fi

# ---------- 2. 展开运行时 ----------
echo "== 展开 Node / Python =="
( cd "$PKG/runtime" && unzip -q "$DL/node.zip" && mv "node-v${NODE_VER}-win-x64" node )
rm -rf "$PKG/runtime/node/node_modules" "$PKG/runtime/node"/npm* "$PKG/runtime/node"/npx* \
       "$PKG/runtime/node"/corepack* "$PKG/runtime/node/CHANGELOG.md" \
       "$PKG/runtime/node/LICENSE" "$PKG/runtime/node/README.md"

mkdir -p "$PKG/runtime/python/Lib/site-packages"
( cd "$PKG/runtime/python" && unzip -q "$DL/py.zip" )

# 让嵌入版 Python 认识 Lib/site-packages
PY_MAJOR_MINOR="$(echo "$PY_VER" | cut -d. -f1,2 | tr -d '.')"
printf 'python%s.zip\n.\nLib\\site-packages\nimport site\n' "$PY_MAJOR_MINOR" \
  > "$PKG/runtime/python/python${PY_MAJOR_MINOR}._pth"

python3 - <<PY
import zipfile, pathlib
site = pathlib.Path("$PKG/runtime/python/Lib/site-packages")
for whl in pathlib.Path("$BUILD/wheels").glob("*.whl"):
    with zipfile.ZipFile(whl) as z:
        z.extractall(site)
    print("  +", whl.name)
PY

# ---------- 3. 放应用 ----------
echo "== 拷贝应用 =="
cp -R src python public templates package.json package-lock.json README.md 说明书.MD "$PKG/app/"
if [ -d node_modules ]; then
  cp -R node_modules "$PKG/app/"           # 带上依赖，服务器端不必 npm install
else
  ( cd "$PKG/app" && npm ci --omit=dev )
fi
rm -rf "$PKG/app/python/__pycache__" "$PKG/app"/**/.DS_Store 2>/dev/null || true

# ---------- 4. 生成 Windows 脚本 ----------
python3 deploy/windows/gen_scripts.py "$PKG"

# ---------- 5. 打包（用 Python 保证中文文件名带 UTF-8 标记） ----------
echo "== 打包 =="
OUT="$DIST/gp-tool-${VER}-windows-offline.zip"
rm -f "$OUT"
python3 - <<PY
import zipfile, pathlib
root = pathlib.Path("$PKG")
out = pathlib.Path("$OUT")
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    for p in sorted(root.rglob('*')):
        if p.is_file():
            z.write(p, p.relative_to(root).as_posix())
print('  文件数:', sum(1 for _ in root.rglob('*') if _.is_file()))
PY

echo
echo "✓ 完成： $OUT"
ls -lh "$OUT"
