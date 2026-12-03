#!/bin/bash
# ============================================================
#  订单毛利汇总表 · 自动录入工具 —— 双击启动
#  用法：双击本文件；或在终端执行  ./启动.command
#  停止：关闭这个终端窗口，或按 Control + C
# ============================================================

cd "$(dirname "$0")" || exit 1

BOLD=$'\033[1m'; DIM=$'\033[2m'; RED=$'\033[31m'; GRN=$'\033[32m'; YEL=$'\033[33m'; RST=$'\033[0m'

echo ""
echo "${BOLD}订单毛利汇总表 · 自动录入工具${RST}"
echo "${DIM}------------------------------------------------------------${RST}"

# ---------- 1. 检查 Node ----------
NODE_BIN="$(command -v node)"
if [ -z "$NODE_BIN" ]; then
  for cand in /usr/local/bin/node /opt/homebrew/bin/node "$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node"; do
    [ -x "$cand" ] && NODE_BIN="$cand" && break
  done
fi
if [ -z "$NODE_BIN" ]; then
  echo "${RED}✗ 没有找到 Node.js${RST}"
  echo "  请先安装 Node.js 20 以上版本：https://nodejs.org/zh-cn"
  echo ""
  read -r -p "按回车关闭窗口..." _
  exit 1
fi

# ---------- 2. 检查 Python + openpyxl ----------
PY_BIN=""
pick_python() {
  for cand in "$@"; do
    if [ -n "$cand" ] && [ -x "$cand" ] && "$cand" -c "import openpyxl" >/dev/null 2>&1; then
      echo "$cand"; return 0
    fi
  done
  return 1
}
PY_BIN="$(pick_python "$(command -v python3)" /usr/local/bin/python3 /opt/homebrew/bin/python3 \
  "$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/bin/python3")"

if [ -z "$PY_BIN" ]; then
  echo "${RED}✗ 没有找到带 openpyxl 的 Python3${RST}"
  echo "  在终端执行一次即可：  python3 -m pip install openpyxl==3.1.5"
  echo ""
  read -r -p "按回车关闭窗口..." _
  exit 1
fi

echo "${GRN}✓${RST} Node      $($NODE_BIN -v)  ${DIM}($NODE_BIN)${RST}"
echo "${GRN}✓${RST} Python    $($PY_BIN -c 'import sys;print(sys.version.split()[0])')  ${DIM}($PY_BIN)${RST}"

# ---------- 3. 首次运行装依赖 ----------
if [ ! -d "node_modules/express" ]; then
  echo ""
  echo "${YEL}首次运行，正在安装依赖（只需一次，约 1 分钟）...${RST}"
  if ! "$NODE_BIN" "$(command -v npm)" install --no-audit --no-fund >/tmp/gp-install.log 2>&1; then
    echo "${RED}✗ 依赖安装失败，日志：/tmp/gp-install.log${RST}"
    tail -20 /tmp/gp-install.log
    read -r -p "按回车关闭窗口..." _
    exit 1
  fi
  echo "${GRN}✓${RST} 依赖安装完成"
fi

# ---------- 4. 找一个空闲端口 ----------
PORT=""
for p in $(seq 8080 8095); do
  if ! lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then PORT="$p"; break; fi
done
[ -z "$PORT" ] && PORT=8080

# ---------- 5. 启动服务 ----------
echo ""
echo "${DIM}正在启动，请稍候...${RST}"

PORT="$PORT" PYTHON_BIN="$PY_BIN" NODE_ENV=production "$NODE_BIN" src/server.js >/tmp/gp-summary-tool.log 2>&1 &
SERVER_PID=$!

cleanup() {
  echo ""
  echo "${DIM}正在停止服务...${RST}"
  kill "$SERVER_PID" >/dev/null 2>&1
  wait "$SERVER_PID" 2>/dev/null
  echo "${GRN}已停止。${RST}"
  exit 0
}
trap cleanup INT TERM

URL="http://127.0.0.1:$PORT"
READY=0
for _ in $(seq 1 40); do
  if curl -fsS "$URL/api/health" >/dev/null 2>&1; then READY=1; break; fi
  if ! kill -0 "$SERVER_PID" >/dev/null 2>&1; then break; fi
  sleep 0.5
done

if [ "$READY" != "1" ]; then
  echo "${RED}✗ 启动失败${RST}，日志如下："
  echo "------------------------------------------------------------"
  tail -30 /tmp/gp-summary-tool.log
  echo "------------------------------------------------------------"
  read -r -p "按回车关闭窗口..." _
  exit 1
fi

echo "${GRN}✓${RST} 服务已启动：${BOLD}$URL${RST}"
echo ""
[ "${NO_OPEN:-0}" != "1" ] && open "$URL" 2>/dev/null
echo "${DIM}浏览器没自动打开的话，手动复制上面的地址粘贴到浏览器。${RST}"
echo "${DIM}使用期间请勿关闭本窗口；用完直接关窗口即可停止服务。${RST}"
echo "${DIM}------------------------------------------------------------${RST}"
echo ""

wait "$SERVER_PID"
