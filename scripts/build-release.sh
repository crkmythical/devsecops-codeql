#!/bin/bash
set -euo pipefail

# ═══════════════════════════════════════════════════════════════
# devsecops-codeql — 独立构建打包脚本（与 gateway 解耦）
# 用法: ./scripts/build-release.sh [version] [platform]
# 示例: ./scripts/build-release.sh v1.0.0
#       ./scripts/build-release.sh v1.0.0 linux/amd64
#
# 为什么独立打包：
#   - sidecar 镜像巨大（~3.5GB，含 CodeQL bundle）且几乎不变
#   - gateway 高频迭代（小包），不应被 sidecar 拖累
#   - 生产服务器 sidecar 镜像加载一次后长期复用
# ═══════════════════════════════════════════════════════════════

VERSION="${1:-v1.0.0-sidecar}"
# Production target is linux/amd64 (EC2). Default to amd64 regardless of build host.
PLATFORM="${2:-linux/amd64}"
if [ "$PLATFORM" != "linux/amd64" ]; then
  echo "⚠️  WARNING: building for ${PLATFORM} (NOT linux/amd64)."
  echo "   Production EC2 is amd64 — this image may fail with 'exec format error' there."
  echo "   Press Ctrl-C to abort, or wait 5s to continue (local testing only)..."
  sleep 5
fi
IMAGE_NAME="devsecops-codeql:${VERSION}"
TARBALL="devsecops-codeql-${VERSION}-image.tar.gz"
OUTPUT_DIR="release/${VERSION}"

echo "═══════════════════════════════════════════════════════════"
echo "  devsecops-codeql 构建打包"
echo "  版本: ${VERSION}"
echo "  平台: ${PLATFORM}"
echo "  镜像: ${IMAGE_NAME}"
echo "═══════════════════════════════════════════════════════════"
echo ""

# ── Step 1: 构建镜像（含 CodeQL 1.3GB bundle，首次较慢）──
echo "[1/3] 构建 Docker 镜像（目标平台 ${PLATFORM}）..."
BUILDKIT_PROGRESS=plain docker build --no-cache --progress=plain --platform "${PLATFORM}" -t "${IMAGE_NAME}" . 2>&1
# Also tag as :latest so the gateway compose default (${SIDECAR_VERSION:-latest}) works
# without requiring the operator to export SIDECAR_VERSION (version-alignment fix).
docker tag "${IMAGE_NAME}" "devsecops-codeql:latest"
echo "  ✅ 镜像构建完成: ${IMAGE_NAME} (+ devsecops-codeql:latest)"
echo ""

# ── Step 2: 导出镜像（同时含版本 tag 与 latest tag）──
echo "[2/3] 导出镜像..."
mkdir -p "${OUTPUT_DIR}"
docker save "${IMAGE_NAME}" "devsecops-codeql:latest" | gzip > "${OUTPUT_DIR}/${TARBALL}"
IMAGE_SIZE=$(du -h "${OUTPUT_DIR}/${TARBALL}" | cut -f1)
echo "  ✅ 镜像: ${TARBALL} (${IMAGE_SIZE})"
echo ""

# ── Step 3: 生成部署说明 ──
echo "[3/3] 生成部署说明..."
cat > "${OUTPUT_DIR}/README.md" << EOF
# devsecops-codeql 部署包（${VERSION}）

CodeQL 精度分析 sidecar，为 devsecops-gateway 的 agentic-audit 提供 CodeQL
build-mode=none 调用图 + SARIF 安全扫描 + 自定义查询执行。

## 交付物
- \`${TARBALL}\` — Docker 镜像 (${PLATFORM}, ~3.5GB)

## 部署步骤

\`\`\`bash
# 1. 上传到服务器
scp ${TARBALL} user@server:/opt/devsecops/

# 2. 加载镜像
cd /opt/devsecops && gunzip -c ${TARBALL} | docker load

# 3. sidecar 由 gateway 的 docker-compose.yml 统一编排启动
#    （compose 中 image: ${IMAGE_NAME}），无需单独 docker run。
\`\`\`

## 资源要求
- 内存: ≥8GB（CodeQL DB 构建内存密集，大仓可能更高）
- 磁盘: ≥20GB（/tmp/sidecar-jobs codeql-db 临时存储，含 60min TTL 自动清理）

## 升级
sidecar 几乎不变（仅 CodeQL 版本升级或 codeql.ts 逻辑改动时才需重新打包）。
gateway 频繁迭代时，sidecar 镜像保持不变即可。

## 环境变量（由 compose 注入）
| 变量 | 默认 | 说明 |
|---|---|---|
| \`SIDECAR_PORT\` | 8799 | 服务端口 |
| \`CODEQL_TOKEN\` | — | Bearer auth（与 gateway 一致，fail-closed） |
| \`CODEQL_PATH\` | /opt/codeql/codeql | CodeQL CLI 路径 |
| \`CODEQL_PACKS_PATH\` | /opt/codeql/qlpacks/codeql | 查询包路径 |
EOF
echo "  ✅ README.md 已生成"
echo ""

echo "═══════════════════════════════════════════════════════════"
echo "  ✅ sidecar 构建完成！"
echo ""
echo "  交付物: ${OUTPUT_DIR}/${TARBALL} (${IMAGE_SIZE})"
echo ""
echo "  部署到服务器:"
echo "    scp ${OUTPUT_DIR}/${TARBALL} user@server:/opt/devsecops/"
echo "    ssh user@server 'cd /opt/devsecops && gunzip -c ${TARBALL} | docker load'"
echo "═══════════════════════════════════════════════════════════"
