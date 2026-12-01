# 直连数仓 + 阿里云服务器部署手册

> 前置状态：`feat/direct-db` 已实现 db 通道适配器（`pipeline/src/sources/db.ts`）；SelectDB 与阿里云 ECS 均为自购，白名单/账号自助配置。目标 SLA：T+1 09:00 前看板数据与观远 BI 一致。

## 1. SelectDB 侧（阿里云控制台）

1. **Endpoint**：实例详情 → 网络信息 → 取 MySQL 协议地址（公网 endpoint 或与 ECS 同 VPC 的**内网 endpoint**，内网优先：免白名单、免流量费）；端口通常 `9030`。
2. **只读账号**（已有 `AI_ads_dashboard` 可跳过；建议专用账号仅 SELECT）：

   ```sql
   CREATE USER 'ads_ro'@'%' IDENTIFIED BY '<强密码>';
   GRANT SELECT_PRIV ON data_warehouse_prod.ads_marketing_channel_daily        TO 'ads_ro'@'%';
   GRANT SELECT_PRIV ON data_warehouse_prod.ads_marketing_campaign_daily       TO 'ads_ro'@'%';
   GRANT SELECT_PRIV ON data_warehouse_prod.ads_marketing_country_daily        TO 'ads_ro'@'%';
   GRANT SELECT_PRIV ON data_warehouse_prod.ads_marketing_age_daily            TO 'ads_ro'@'%';
   GRANT SELECT_PRIV ON data_warehouse_prod.ads_marketing_spu_daily            TO 'ads_ro'@'%';
   GRANT SELECT_PRIV ON data_warehouse_prod.ads_marketing_creative_by_ad_daily TO 'ads_ro'@'%';
   GRANT SELECT_PRIV ON data_warehouse_prod.ads_google_deep_dive_daily         TO 'ads_ro'@'%';
   GRANT SELECT_PRIV ON data_warehouse_prod.ods_eccang_order                   TO 'ads_ro'@'%';
   GRANT SELECT_PRIV ON data_warehouse_prod.ods_edm_ads_shopify_marketing_attribution_daily TO 'ads_ro'@'%';
   GRANT SELECT_PRIV ON belle_oversea.dim_facebook_ad_info_mapping_current     TO 'ads_ro'@'%';
   FLUSH PRIVILEGES;
   ```

3. **白名单**（走公网 endpoint 时）：网络与安全 → 白名单 → 加 ECS **固定公网 IP**（内网 endpoint 免此步）。

## 2. 服务器初始化

```bash
sudo bash docs/deploy/server-init.sh        # 账户/Node22/pnpm/git/目录骨架（系统时区不动，北京时间语义见 §5）
```

## 3. 凭据与代码（ads-pipeline 用户）

1. `/etc/ads-pipeline/env`（600，凭据唯一落点）：

   ```
   DB_URL=mysql://AI_ads_dashboard:<密码>@<endpoint>:9030/data_warehouse_prod
   PIPELINE_MODE=monthly
   PIPELINE_MERGE=true
   GITHUB_PAT=<repo 内容写权限 PAT>
   WEBHOOK=<机器人地址，可选>
   ```

   > 密码含特殊字符时需 URL 编码（如 `@` → `%40`）。**PIPELINE_MERGE=true 不可缺**：日常近 2 月批次合并窗口外历史月分片与全局 dims，缺失会纯覆盖丢掉历史月份；`--full` 全量批次由 run-pipeline.sh 内置置回 false（对齐 CI 周日全量的纯覆盖语义）。
2. clone 并持久化 PAT（push 数据文件用）：

   ```bash
   su - ads-pipeline
   git clone https://github.com/whatsblue/ads_analysis_dashboard_normal.git /opt/ads_analysis_dashboard_normal
   cd /opt/ads_analysis_dashboard_normal
   git config credential.helper store   # 首次 push 输入一次用户名+PAT，此后自动
   pnpm install
   sudo cp docs/deploy/run-pipeline.sh /opt/ads-pipeline/ && chmod +x /opt/ads-pipeline/run-pipeline.sh
   ```

## 4. 首次验证与对账（上线门禁）

```bash
# ① dry：连通 + 20 主题行数 + validate
/opt/ads-pipeline/run-pipeline.sh 前先手动跑：
set -a; source /etc/ads-pipeline/env; set +a
bj_month_first=$(date -u -d "+8 hours" +%Y-%m-01)   # 时区无关：显式 UTC+8 计算北京当前月首
REORC_START=$(date -u -d "$bj_month_first -1 month" +%Y-%m-01) pnpm --filter pipeline start -- --dry

# ② 对齐窗口等价性验证（两段式对账第一段）：恢复干净 data → 用与线上基线相同的窗口写盘 → 对账
#    窗口以线上 manifest.range 为准（如基线 genAt=2026-11-27 对应 REORC_START=2026-10-01 / REORC_END=2026-11-26）
git checkout -- frontend/public/data
set -a; source /etc/ads-pipeline/env; set +a   # PIPELINE_MERGE=true 必须已导出（缺则 manifest.months 不并集丢历史月）
REORC_START=2026-10-01 REORC_END=2026-11-26 pnpm --filter pipeline start
mkdir -p /tmp/ads-baseline && git fetch origin main && \
git archive origin/main frontend/public/data | tar -x -C /tmp/ads-baseline
node tools/reconcile-diff.mjs /tmp/ads-baseline/frontend/public/data frontend/public/data
#    预期：全部月份分片/_dims/adList 一致（容差内）；残余差异=数仓迟到修正（周日全量收敛语义），逐条定性
# ③ 真实窗口产物（两段式第二段，上线候选）：日常窗口 REORC_START=当前月首退一月（时区无关计算）
REORC_START=$(date -u -d "$bj_month_first -1 month" +%Y-%m-01) pnpm --filter pipeline start
#    预期：manifest.months=历史月份∪新窗口（merge 并集）；新增当月分片属预期
# ④ PASS 后 feat/direct-db 合 main，服务器切回 main
```

## 5. 上调度

```bash
crontab docs/deploy/crontab.ads-pipeline    # 07:00 主批次 / 08:10 兜底 / 周日 15:00 全量
# 注：系统时区保持原样不动；crontab 顶部 CRON_TZ=Asia/Shanghai 仅对本 crontab 生效为北京时间
crontab -l                                  # 核对
```

## 6. 验收标准

- 连续 3 日：主批次 `genAt ≤ 08:00`、最新数据日 = T-1、与观远 BI 锚点一致（<1 USD 残差属 BI 06:01 快照时点差，预期内）
- 告警通路：手动改错 DB_URL 跑一次 → webhook 收到告警 → 恢复正确值

## 7. 故障速查

| 现象 | 排查 |
|---|---|
| `DB_URL 连接失败` | 白名单是否含 ECS 出口 IP（`curl ifconfig.me` 核对）；endpoint/端口是否正确；内网路线需同 VPC |
| `缺少 DB_URL` | env 文件未配置或 run-pipeline.sh 未 source 成功 |
| 某主题行数为 0 | 该表授权是否遗漏（§1 第 2 步逐表核对）；数据是否尚未落库 |
| push 403 | GITHUB_PAT 权限（需 repo 内容写）或 credential.helper 未配置 |
