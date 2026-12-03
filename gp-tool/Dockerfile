# 订单毛利汇总表自动化工具
# 应用框架 Node.js，xlsx 读写由容器内的 Python/openpyxl 完成
# （ExcelJS 无法正确读改本表：模板里有 9201 个共享公式 + 1867 个数组公式，读取即抛异常）

FROM node:20-bookworm-slim

# ---- 系统依赖：python3 + venv（用于 openpyxl 读写表格） ----
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# ---- Python 运行环境（锁定 openpyxl 版本，保证往返保真） ----
RUN python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir --upgrade pip \
 && /opt/venv/bin/pip install --no-cache-dir openpyxl==3.1.5

WORKDIR /app

# ---- Node 依赖（先拷贝清单，利用镜像层缓存） ----
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ---- 应用代码 ----
COPY src      ./src
COPY python   ./python
COPY public   ./public
COPY templates ./templates

# ---- 运行目录 ----
RUN mkdir -p /app/data && chown -R node:node /app

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    TEMPLATE_PATH=/app/templates/template.xlsx \
    PYTHON_BIN=/opt/venv/bin/python

EXPOSE 8080
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
