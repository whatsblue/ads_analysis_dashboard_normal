#!/usr/bin/env bash
# 每日拉数脚本（cron 调用，ads-pipeline 用户）：
#   拉数(monthly 近 2 自然月) → validate → 写盘 → 无变化空操作 / 有变化 commit+push 触发 Pages。
# 用法：run-pipeline.sh [--full]   （--full=周日全量收敛，REORC_START=2025-01-01）
# 凭据：全部来自 /etc/ads-pipeline/env（600），本脚本不含任何敏感值。
set -euo pipefail

REPO=/opt/ads_analysis_dashboard_normal
ENVF=/etc/ads-pipeline/env

set -a; source "$ENVF"; set +a   # 导出 DB_URL/PIPELINE_MODE/PIPELINE_MERGE/GITHUB_PAT/WEBHOOK
cd "$REPO"

# 主批次窗口 = 近 2 自然月（如 11-30 跑 → 2026-10-01 起）；--full 覆盖为全历史纯覆盖语义
if [ "${1:-}" = "--full" ]; then
  export REORC_START=2025-01-01
  export PIPELINE_MERGE=false   # 对齐 CI 周日全量语义：纯覆盖（口径变更时的重置），不合并旧基线
else
  # 北京时区无关化：显式 UTC+8 计算北京当前月首再退一月，不依赖系统时区（UTC 系统月初边缘态也正确）
  bj_month_first=$(date -u -d "+8 hours" +%Y-%m-01)
  export REORC_START=$(date -u -d "$bj_month_first -1 month" +%Y-%m-01)
fi
echo "[run-pipeline] 窗口起点 REORC_START=$REORC_START 通道=DB_URL 直连"

# ① 拉数（DB_URL 已配置 → cli monthly 自动走数仓直连）；失败推 webhook 告警
if ! pnpm --filter pipeline start; then
  if [ -n "${WEBHOOK:-}" ]; then
    curl -s -X POST "$WEBHOOK" -H 'Content-Type: application/json' \
      -d "{\"msgtype\":\"text\",\"text\":{\"content\":\"[看板]拉数失败 $(hostname) $(date '+%F %T')，请查 /var/log/ads-pipeline/\"}}" || true
  fi
  exit 1
fi

# ② 数据有变化才 commit+push（幂等：兜底批次重复跑无副作用；push main 触发 deploy.yml 部署 Pages）
git add frontend/public/data
if git diff --cached --quiet; then
  echo "[run-pipeline] 数据无变化，跳过 push"
else
  git -c user.name=ads-pipeline -c user.email="ads-pipeline@$(hostname)" \
    commit -m "chore(data): auto update via cron"
  # push 前收敛远端（与 CI 双写 main 竞态防护）：产物 commit rebase 到最新 main，
  # 同文件冲突时以本地产物为准（rebase 语境 theirs=被重放的本地 commit）
  git pull --rebase -X theirs origin main
  git push origin main
  echo "[run-pipeline] 已 push，Pages 部署中"
fi
