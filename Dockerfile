# ── devsecops-codeql Dockerfile ───────────────────────────────────────
# CodeQL precision engine (deep taint verification) + Bun HTTP 服务
# Joern 已拆为独立容器 (devsecops-joern)
#
# ⚠️ 平台限制: CodeQL CLI 仅发布 linux/amd64 二进制，不支持 arm64
# 构建必须使用 linux/amd64 平台（即使在 Mac ARM 上也通过 QEMU 交叉编译）
#
# 构建: docker build --platform linux/amd64 -t devsecops-codeql:latest .
# 需要: 网络 (拉 CodeQL bundle + bun install)
# 最终镜像: ~3.5GB (CodeQL bundle + query packs)

# ── Stage 1: 安装 Bun 依赖 ──
FROM --platform=linux/amd64 oven/bun:1.3 AS deps
WORKDIR /app
COPY package.json ./
ENV BUN_CONFIG_NO_VERIFY=1
RUN bun install

# ── Stage 2: 运行时 ──
FROM --platform=linux/amd64 oven/bun:1.3
WORKDIR /app

# 系统依赖: git (clone 用), curl, JRE (CodeQL extractor 需要)
RUN apt-get update && apt-get install -y --no-install-recommends \
    git curl ca-certificates openjdk-21-jre-headless \
    && rm -rf /var/lib/apt/lists/*

# CodeQL bundle (版本锁定,离线固化进镜像)
ARG CODEQL_VERSION=2.25.6
RUN curl -sL "https://github.com/github/codeql-action/releases/download/codeql-bundle-v${CODEQL_VERSION}/codeql-bundle-linux64.tar.gz" \
    | tar xz -C /opt \
    && /opt/codeql/codeql version

ENV CODEQL_PATH=/opt/codeql/codeql
ENV CODEQL_PACKS_PATH=/opt/codeql/qlpacks/codeql

# App code + dependencies
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src/ src/
COPY queries/ queries/

# Pre-install all 9 language query packs (avoid runtime download delay)
# Must run before USER switch since pack cache goes to ~/.codeql/packages
RUN /opt/codeql/codeql pack install queries/java \
    && /opt/codeql/codeql pack install queries/python \
    && /opt/codeql/codeql pack install queries/javascript \
    && /opt/codeql/codeql pack install queries/go \
    && /opt/codeql/codeql pack install queries/cpp \
    && /opt/codeql/codeql pack install queries/csharp \
    && /opt/codeql/codeql pack install queries/ruby \
    && /opt/codeql/codeql pack install queries/swift \
    && /opt/codeql/codeql pack install queries/rust

# Pre-download all language standard query packs (security suites)
RUN /opt/codeql/codeql pack download \
    codeql/java-all codeql/python-all codeql/javascript-all \
    codeql/go-all codeql/cpp-all codeql/csharp-all \
    codeql/ruby-all codeql/swift-all codeql/rust-all \
    codeql/java-queries codeql/python-queries codeql/javascript-queries \
    codeql/go-queries codeql/cpp-queries codeql/csharp-queries \
    codeql/ruby-queries codeql/swift-queries codeql/rust-queries

# 非 root 执行 — move pack cache to sidecar user's home
RUN useradd -m sidecar \
    && cp -r /root/.codeql /home/sidecar/.codeql 2>/dev/null || true \
    && chown -R sidecar:sidecar /home/sidecar/.codeql 2>/dev/null || true
USER sidecar

EXPOSE 8799

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -f http://localhost:8799/health || exit 1

CMD ["bun", "run", "src/server.ts"]
