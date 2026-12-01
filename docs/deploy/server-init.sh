#!/usr/bin/env bash
# 服务器一次性初始化（root/sudo 执行）：账户/Node/pnpm/git/目录骨架。
# 前提：ECS 与 SelectDB 同地域同 VPC（内网直连）或已配好公网白名单。
# 执行：sudo bash docs/deploy/server-init.sh
set -euo pipefail

# ① 时区：系统时区保持原样不动（避免影响服务器上其他服务的 cron/日志时间基准）。
#    北京时间语义由两处保证：crontab 顶部 CRON_TZ=Asia/Shanghai（仅本 crontab 生效）
#    与 run-pipeline.sh 内 date -u 显式 UTC+8 计算（不依赖系统时区）。

# ② 专用非 root 运行账户
useradd -m -s /bin/bash ads-pipeline 2>/dev/null || echo "账户已存在，跳过"

# ③ Node 22 LTS + git + pnpm（Ubuntu/Debian 示例；CentOS 7 改用 nodesource el7 + yum）
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs git
npm i -g pnpm

# ④ 目录骨架：env 文件 600 权限（凭据唯一落点，不入 Git）
mkdir -p /opt/ads-pipeline /etc/ads-pipeline /var/log/ads-pipeline
touch /etc/ads-pipeline/env
chmod 600 /etc/ads-pipeline/env
chown -R ads-pipeline:ads-pipeline /opt/ads-pipeline /etc/ads-pipeline /var/log/ads-pipeline

cat <<'EOF'
[server-init] 完成。下一步：
1. 编辑 /etc/ads-pipeline/env 填入（示例，替换尖括号内容）：
     DB_URL=mysql://AI_ads_dashboard:<密码>@<SelectDB endpoint>:9030/data_warehouse_prod
     PIPELINE_MODE=monthly
     PIPELINE_MERGE=true
     GITHUB_PAT=<repo 内容写权限 PAT>
     WEBHOOK=<钉钉/企业微信机器人地址，可选>
2. su - ads-pipeline，clone 仓库并配置 PAT 凭证（见 docs/deploy/README.md §3）
3. 首次 dry 验证 + 对账，再安装 crontab（docs/deploy/crontab.ads-pipeline）
EOF
