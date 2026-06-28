# devsecops-codeql

CodeQL-powered security analysis sidecar for devsecops-gateway.

## 功能

- **CodeQL build-mode none**: 吃裸 Java 源码(无需编译),产出 signature_exact 调用图 + SARIF 安全扫描结果
- **Spring 路由提取**: 识别 `@RequestMapping` 路径用于暴露面检测
- **异步 HTTP API**: POST /analyze → jobId → 轮询 GET /result/{jobId}
- **多引擎可选**: CodeQL(主力) + Joern/jar-analyzer/scip-java(admin 开关)

## 四步流水线中的角色

```
gateway 触发审计 → POST /analyze → sidecar 执行:
  Step 1: codeql database create --build-mode=none (裸源码建库)
        + codeql database analyze java-security-and-quality (SARIF 全扫)
        + calls.ql (调用图) + spring-routes.ql (路由路径)
  → 返回: { callgraph, sarif }

gateway 消费:
  Step 2: AI FP 过滤(对 SARIF 告警判真伪/降级)
  Step 3: AI 业务逻辑审计(对 scoped Controller)
  Step 4: 合并报告 → 进台账
```

## API

| 端点 | 方法 | 说明 |
|---|---|---|
| `/health` | GET | 健康探活 |
| `/analyze` | POST | 提交分析任务(Bearer auth),返回 `{jobId}` |
| `/result/:id` | GET | 轮询任务结果 |

## 部署

```bash
# 构建镜像(含 CodeQL 1.3GB bundle)
docker build --platform linux/amd64 -t devsecops-codeql:latest .

# 运行
docker run -d -p 8799:8799 \
  -e SIDECAR_TOKEN=your-token \
  -v /path/to/source:/work/repo:ro \
  devsecops-codeql:latest
```

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `SIDECAR_PORT` | 8799 | 服务端口 |
| `SIDECAR_TOKEN` | — | Bearer auth token(fail-closed） |
| `CODEQL_PATH` | /opt/codeql/codeql | CodeQL CLI 路径 |
| `CODEQL_PACKS_PATH` | /opt/codeql/qlpacks/codeql | 查询包路径 |

## 实测数据

- java-sec-code(安全靶场): 199 SARIF findings, 13+ CWE 类型, ~5min
- osl-payfi-rest(69 Java 文件): 842 调用边, 131s 建库
