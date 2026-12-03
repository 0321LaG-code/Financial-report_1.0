#!/usr/bin/env bash
# 订单毛利汇总表工具 · Linux 一键安装（无 Docker 场景）
# 用法： sudo bash install.sh /opt/gp-tool
set -euo pipefail

APP_DIR="${1:-/opt/gp-tool}"
DATA_DIR="/var/lib/gp-tool"
SERVICE="/etc/systemd/system/gp-summary-tool.service"

[[ $EUID -eq 0 ]] || { echo "请用 sudo 运行"; exit 1; }
command -v node >/dev/null || { echo "缺少 node（需 20+）"; exit 1; }
command -v python3 >/dev/null || { echo "缺少 python3"; exit 1; }

echo "[1/4] 安装 Python 依赖 openpyxl ..."
python3 -c "import openpyxl" 2>/dev/null || python3 -m pip install --break-system-packages openpyxl==3.1.5 2>/dev/null \
  || pip3 install openpyxl==3.1.5

echo "[2/4] 准备目录 ..."
id gptool >/dev/null 2>&1 || useradd -r -s /usr/sbin/nologin gptool
mkdir -p "$DATA_DIR"
chown -R gptool:gptool "$DATA_DIR"

echo "[3/4] 安装 Node 依赖 ..."
cd "$APP_DIR"
if [ ! -d node_modules ]; then npm ci --omit=dev; fi
chown -R gptool:gptool "$APP_DIR"

echo "[4/4] 注册 systemd 服务 ..."
sed -e "s#/opt/gp-tool#${APP_DIR}#g" -e "s#/var/lib/gp-tool#${DATA_DIR}#g" \
    "$(dirname "$0")/gp-summary-tool.service" > "$SERVICE"
systemctl daemon-reload
systemctl enable --now gp-summary-tool

sleep 2
echo
echo "完成。访问： http://$(hostname -I | awk '{print $1}'):8080"
echo "日志： journalctl -u gp-summary-tool -f"
