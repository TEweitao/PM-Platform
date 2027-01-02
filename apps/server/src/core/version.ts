/**
 * @module server/core/version
 * @description 平台与外部 Agent API 单轨版本单一事实源（SSOT）。
 * 开源版不设立独立 Agent API 版本号，全量版本标识均读取仓库根 package.json 主版本号。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function readRootPackageVersion(): string {
  const candidates = [
    path.resolve(__dirname, '../../../../package.json'),
    path.resolve(process.cwd(), 'package.json'),
    path.resolve(process.cwd(), '../../package.json'),
  ];
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const pkg = JSON.parse(fs.readFileSync(p, 'utf8')) as { name?: string; version?: string };
      if (pkg.version && (!pkg.name || pkg.name === 'pm-platform')) {
        return String(pkg.version).trim();
      }
    } catch {
      // 忽略单个候选路径读取异常
    }
  }
  return '0.8.19';
}

/** 平台主版本（单一事实源，同时作为 X-Platform-Version 与 X-Agent-API-Version） */
export const PLATFORM_VERSION = readRootPackageVersion();

/** URL 前缀主版本号（对应 /api/agent/v1） */
export const AGENT_API_MAJOR = 1;

/** 当前版本发布日期 */
export const RELEASE_DATE = '2027-01-02';

/** 最近 3 个版本变更摘要（供 /api/agent/v1/manifest 返回） */
export const RECENT_CHANGES: Array<{ version: string; date: string; summary: string }> = [
  {
    version: '0.8.19',
    date: '2027-01-02',
    summary: '项目设置「开放 API 与监控」及成员列表将标段 UUID 映射为可读编码/名称，并为已过期 API Key 增加橙色「已过期」徽标，同步全站文档。',
  },
  {
    version: '0.8.18',
    date: '2027-01-02',
    summary: 'api-stats 改用双驱动兼容 SQL 全量聚合统计，突破 LIMIT 200 截断并在 activeKeys 中排除已过期密钥。',
  },
  {
    version: '0.8.17',
    date: '2027-01-02',
    summary: '开放 Agent API 7 大高频写接口支持可选 Idempotency-Key 24h 幂等去重与 409 IDEMPOTENCY_CONFLICT 冲突检测，响应头返回 X-Idempotent-Replayed。',
  },
  {
    version: '0.8.16',
    date: '2027-01-02',
    summary: '安全修复：禁止单标段 API Key 省略标段写入或修改全项目公共台账（section_id=NULL），ledgers 新增/批量接口统一支持 sectionCode 并先校验后事务写库。',
  },
  {
    version: '0.8.15',
    date: '2027-01-02',
    summary: '开放 Agent API 进度更新新增默认阶段防回退护栏（400 INVALID_TRANSITION），仅显式传 allowRollback=true 时允许回退并记强审计。',
  },
  {
    version: '0.8.14',
    date: '2027-01-02',
    summary: '开放 Agent API 的 analytics/units、analytics/export（平铺/嵌套）与 legacy export/units.csv 同步支持 uncompletedOnly 未完工筛选。',
  },
  {
    version: '0.8.13',
    date: '2027-01-02',
    summary: 'applyPlanningDraftInternal 未传 sectionId 时优先选择关联单元唯一标段或首个施工类标段（避开编码靠前的监理标段 J01），PlanningView 放宽跨标段批次自动展示条件。',
  },
  {
    version: '0.8.12',
    date: '2027-01-02',
    summary: 'AI 规划师首次生成 max_tokens 由 2400 提升至 4096，补充精简输出硬约束并在长度截断时以 max_tokens=6144 自动精简重试一次。',
  },
  {
    version: '0.8.11',
    date: '2027-01-02',
    summary: '优化 query_boq 与 list_doc_templates 工具指引（减少循环调用并明确仅检索已发布 is_active=1 模板），同步全站文档与知识库至 v0.8.11。',
  },
  {
    version: '0.8.10',
    date: '2027-01-02',
    summary: '工程规划页首次进入若默认标段无排期但存在项目级总控批次，自动切换至全部授权标段并在空态提供一键跳转引导。',
  },
  {
    version: '0.8.9',
    date: '2027-01-02',
    summary: 'draft_dashboard_widget 支持显式 widgetType / orientation 参数，修复「柱状图表」误匹配为 summary_table。',
  },
  {
    version: '0.8.8',
    date: '2027-01-02',
    summary: 'analyze_units_by_boq、export_dataset_csv 与离线助手新增 uncompletedOnly 未完工筛选，并补齐 source="units" 过滤一致性。',
  },
  {
    version: '0.8.7',
    date: '2027-01-02',
    summary: 'AI 规划师 agent-plan 调用全量写入 ai_call_logs（scene="planning"），纳入 /api/v1/system/ai-stats 监控与回退率统计。',
  },
  {
    version: '0.8.6',
    date: '2027-01-02',
    summary: '修复 AI 规划师首次生成因提示词缺少 method/planLevel 枚举导致的 Zod 校验失败与静默回退问题，新增 normalizeLlmPlanningDraft 归一化兜底与回退原因透传。',
  },
  {
    version: '0.8.5',
    date: '2027-01-02',
    summary: '补充内置矢量 favicon.svg 与 32x32 favicon.ico 静态图标声明及 manifest icons，消除浏览器首屏 404 控制台告警。',
  },
  {
    version: '0.8.4',
    date: '2027-01-02',
    summary: '修复 AI 助手离线 local_fallback 清单检索回复读取蛇形字段 unit_price 导致单价渲染为 ¥undefined 的缺陷。',
  },
  {
    version: '0.8.3',
    date: '2027-01-02',
    summary: 'AI 助手离线 local_fallback 新增跨表统计与旁路 CSV 导出卡片（exports）支持，并修复查询/导出语句误触进度草稿问题。',
  },
  {
    version: '0.8.2',
    date: '2027-01-02',
    summary: '修复作业单元 Excel 导入未校验不存在 sectionCode 导致的脏数据静默入库问题，补充逐行错误明细回显及非全标段留空标段 RBAC 拦截。',
  },
  {
    version: '0.8.1',
    date: '2027-01-01',
    summary: '第三方外部 Agent 真实 HTTP 黑盒联调修复：兼容空请求体携带 Content-Type: application/json 的 DELETE/POST 请求，并将非法 JSON 解析错误统一收敛为 400 VALIDATION_FAILED 信封。',
  },
  {
    version: '0.8.0',
    date: '2027-01-01',
    summary: '开放 Agent API 六大能力域 SSOT 注册表、版本头与 schemaHash 探测、严格参数校验、双源 CDC 增量同步、严格码点游标、天气三态高可用状态机与管理后台预览/版本观测升级。',
  },
  {
    version: '0.7.0',
    date: '2026-12-31',
    summary: '新增跨表集合聚合引擎（三口径与共现诊断）、只读分析/导出 POST 白名单、GET /api/agent/v1/docs 动态文档与全站深色主题。',
  },
];

export type VersionStatus = 'current' | 'outdated' | 'unknown' | 'major_mismatch';

/** 解析 SemVer 字符串（忽略前导 v/V 与预发布后缀） */
export function parseSemver(raw: string | null | undefined): [number, number, number] | null {
  if (!raw) return null;
  const cleaned = String(raw).trim().replace(/^v/i, '').split('-')[0];
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(cleaned);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** 比较两个 SemVer 版本：a < b 返回 -1，a > b 返回 1，相等返回 0；非法返回 null */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}

/** 评估客户端声明版本（X-Agent-Client-Version）状态 */
export function classifyClientVersion(
  clientVersion: string | null | undefined,
  serverVersion: string = PLATFORM_VERSION,
): VersionStatus {
  const raw = String(clientVersion || '').trim();
  if (!raw) return 'unknown';
  const pc = parseSemver(raw);
  const ps = parseSemver(serverVersion);
  if (!pc || !ps) return 'unknown';
  if (pc[0] !== ps[0]) return 'major_mismatch';
  const cmp = compareSemver(raw, serverVersion);
  if (cmp === null) return 'unknown';
  return cmp < 0 ? 'outdated' : 'current';
}

/** 获取公开版本信息负载（供 GET /api/version 返回） */
export function getPublicVersionInfo() {
  return {
    platformVersion: PLATFORM_VERSION,
    agentApiVersion: PLATFORM_VERSION,
    agentApiMajor: AGENT_API_MAJOR,
    releaseDate: RELEASE_DATE,
    versionPolicy: 'single-track-follows-platform',
    subVersions: {
      schemaRegistry: '6-domain',
    },
    companionSystems: {},
  };
}
