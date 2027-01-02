/**
 * @file apps/server/test/agent-api.test.ts
 * @description 外部 Agent API v0.8.0（六大能力域 / SSOT 注册表 / 单轨版本 / 避坑清单）全量自动化验收测试套件。
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cleanIssueText,
  isPlaceholderIssue,
  unwrapRecordFields,
  type ProjectSettings,
} from '@pmp/shared';
import { buildApp } from '../src/app.js';
import { PLATFORM_VERSION } from '../src/core/version.js';
import { AGENT_DOMAINS, AGENT_ENDPOINT_REGISTRY } from '../src/modules/agent-docs.js';
import { registerAgentApiRoutes } from '../src/modules/agent-api.js';
import {
  fetchProjectWeatherForecast,
  resetWeatherStateForTest,
  seedWeatherCacheForTest,
  setWeatherFetchForTest,
} from '../src/modules/weather.js';

describe('PM-Platform 开放 Agent API v0.8.0 全量契约验收', () => {
  let tmpDir = '';
  let appCtx: Awaited<ReturnType<typeof buildApp>>;
  let adminToken = '';
  let projectId = '';
  let sec1Id = '';
  let sec2Id = '';
  let unit1Code = '';
  let unit2Code = '';
  let roAllKey = '';
  let rwAllKey = '';
  let roSec1Key = '';
  let rwSec1Key = '';
  let uploadedToken = '';

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pmp-agent-api-test-'));
    appCtx = await buildApp({
      dialect: 'sqlite',
      sqlitePath: path.join(tmpDir, 'test.db'),
      dataDir: tmpDir,
      disableScheduler: true,
    });

    // 初始化管理员
    const setupRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/v1/setup/initialize',
      payload: { siteTitle: '契约测试平台', username: 'admin', password: 'Password123!', displayName: '系统管理员' },
    });
    expect(setupRes.statusCode).toBe(200);
    adminToken = setupRes.json().data.token as string;

    // 构造隔离测试项目
    const now = new Date().toISOString();
    projectId = 'proj_agent_v080';
    sec1Id = 'sec_agent_1';
    sec2Id = 'sec_agent_2';
    const settings: Partial<ProjectSettings> = {
      unitLabel: '作业单元',
      sectionLabel: '标段',
      stageConfig: {
        stages: ['未开工', '施工中', '已完工', '已验收', '已竣工', '已结算'],
        completedStages: ['已完工', '已验收', '已竣工', '已结算'],
      },
      settlementRates: { advanceRate: 0.3, progressPayRate: 0.7, deductionRate: 0.5 },
      unitFields: [{ key: 'ext_link', label: '关联文档', type: 'text', showInTable: false, includeInTemplate: false }],
    };

    await appCtx.ctx.db.run(
      `INSERT INTO projects (id, code, name, settings_json, created_by, created_at, updated_at) VALUES (?, 'AGT-080', 'Agent契约验收项目', ?, 'admin', ?, ?)`,
      [projectId, JSON.stringify(settings), now, now],
    );
    await appCtx.ctx.db.run(
      `INSERT INTO sections (id, project_id, code, name, section_type, contract_amount, created_at) VALUES
        (?, ?, 'S01', '一标段', '施工', 500000, ?),
        (?, ?, 'S02', '二标段', '施工', 400000, ?)`,
      [sec1Id, projectId, now, sec2Id, projectId, now],
    );

    // 清单字典（故意区分 name 与 spec 验证默认仅匹配 name）
    await appCtx.ctx.db.run(
      `INSERT INTO boq_items (id, project_id, code, category, name, spec, unit, unit_price, sort_no, created_at) VALUES
        ('boq_a', ?, 'B-01', '主设备', '核心控制器', '标准型', '套', 1000, 1, ?),
        ('boq_b', ?, 'B-02', '辅材', '接线端子', '配核心控制器使用', '个', 50, 2, ?),
        ('boq_c', ?, 'B-03', '土建', '基础浇筑', 'C30', 'm3', 600, 3, ?)`,
      [projectId, now, projectId, now, projectId, now],
    );
    await appCtx.ctx.db.run(
      `INSERT INTO boq_section_baselines (id, project_id, section_id, boq_item_id, unit_price, baseline_qty, completed_qty, updated_at) VALUES
        ('bl_1', ?, ?, 'boq_a', 1000, 10, 12, ?)`,
      [projectId, sec1Id, now],
    );

    // 作业单元（包含富文本数组扩展字段与混合大小写 ID）
    unit1Code = 'U-101';
    unit2Code = 'U-201';
    const richExtra = JSON.stringify({
      note: [{ text: '富文本', type: 'text' }, { text: '已解包', type: 'text' }],
      docUrl: { text: '图纸链接', link: 'https://example.com/drawing.pdf' },
    });
    await appCtx.ctx.db.run(
      `INSERT INTO work_units (id, project_id, section_id, code, name, region, current_stage, estimated_amount, is_settled, extra_fields_json, created_at, updated_at) VALUES
        ('rec_A', ?, ?, ?, '单元A', '东区', '已完工', 1000, 0, ?, ?, ''),
        ('rec_a', ?, ?, 'U-102', '单元a', '东区', '已完工', 1050, 0, '{}', ?, ''),
        ('rec_B', ?, ?, 'U-103', '单元B', '东区', '施工中', 1200, 0, '{}', ?, ''),
        ('rec_1', ?, ?, ?, '单元1', '西区', '已完工', 2000, 0, '{}', ?, ?)`,
      [projectId, sec1Id, unit1Code, richExtra, now, projectId, sec1Id, now, projectId, sec1Id, now, projectId, sec2Id, unit2Code, now, now],
    );

    await appCtx.ctx.db.run(
      `INSERT INTO unit_boq_quantities (id, project_id, work_unit_id, boq_item_id, quantity, unit_price, amount) VALUES
        ('uq1', ?, 'rec_A', 'boq_a', 2, 1000, 2000),
        ('uq2', ?, 'rec_a', 'boq_a', 1, 1000, 1000),
        ('uq3', ?, 'rec_a', 'boq_b', 5, 50, 250),
        ('uq4', ?, 'rec_1', 'boq_a', 3, 1000, 3000),
        ('uq5', ?, 'rec_1', 'boq_c', 1, 600, 600)`,
      [projectId, projectId, projectId, projectId, projectId],
    );

    // 计划批次：archived 旧批次 + active 生效批次
    await appCtx.ctx.db.run(
      `INSERT INTO plan_batches (id, project_id, section_id, name, plan_type, status, unit_count, start_date, end_date, created_by, created_at, updated_at) VALUES
        ('pb_old', ?, ?, '旧废弃批次', 'rolling', 'archived', 1, '2026-01-01', '2026-01-10', 'admin', '2026-01-01T00:00:00+08:00', '2026-01-02T00:00:00+08:00'),
        ('pb_act', ?, ?, '最新生效批次', 'rolling', 'active', 1, '2027-01-05', '2027-01-20', 'admin', '2027-01-01T00:00:00+08:00', '2027-01-01T08:00:00+08:00')`,
      [projectId, sec1Id, projectId, sec1Id],
    );
    await appCtx.ctx.db.run(
      `INSERT INTO plan_items (id, project_id, batch_id, section_id, work_unit_id, work_unit_code, work_unit_name, planned_start_date, planned_end_date, planned_days) VALUES
        ('pi_old', ?, 'pb_old', ?, 'rec_A', ?, '单元A', '2026-01-01', '2026-01-10', 10),
        ('pi_act', ?, 'pb_act', ?, 'rec_A', ?, '单元A', '2027-01-05', '2027-01-20', 16)`,
      [projectId, sec1Id, unit1Code, projectId, sec1Id, unit1Code],
    );

    // 脏占位问题 + 真实问题
    await appCtx.ctx.db.run(
      `INSERT INTO unit_issues (id, project_id, section_id, work_unit_id, work_unit_code, work_unit_name, category, severity, title, description, status, reported_by, created_at, updated_at) VALUES
        ('iss_dirty', ?, ?, 'rec_A', ?, '单元A', '现场', '低', '\\', '暂无', '待处理', 'admin', ?, ?),
        ('iss_real', ?, ?, 'rec_A', ?, '单元A', '现场', '高', '管线协调待确认', '需确认路由', '待处理', 'admin', ?, ?)`,
      [projectId, sec1Id, unit1Code, now, now, projectId, sec1Id, unit1Code, now, now],
    );

    // 颁发 4 类密钥：只读全标段、读写全标段、只读一标段、读写一标段
    const issue = async (name: string, mode: 'read' | 'write', scopes: string[]) => {
      const res = await appCtx.app.inject({
        method: 'POST',
        url: `/api/v1/projects/${projectId}/api-keys`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { name, permissionMode: mode, sectionScopes: scopes, rateLimitPerMin: 300 },
      });
      expect(res.statusCode).toBe(200);
      return res.json().data.plainKey as string;
    };
    roAllKey = await issue('ro-all', 'read', ['ALL']);
    rwAllKey = await issue('rw-all', 'write', ['ALL']);
    roSec1Key = await issue('ro-s01', 'read', [sec1Id]);
    rwSec1Key = await issue('rw-s01', 'write', [sec1Id]);
  });

  afterAll(async () => {
    setWeatherFetchForTest(null);
    resetWeatherStateForTest();
    if (appCtx) {
      await appCtx.app.close();
      await appCtx.db.close();
    }
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('1. 双向路由防漂移：静态注册的 /api/agent/v1/* 与 SSOT 注册表 100% 一一对应', () => {
    const collector = Fastify({ logger: false });
    const captured = new Set<string>();
    collector.addHook('onRoute', (route) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      for (const m of methods) {
        if (m === 'HEAD' || m === 'OPTIONS') continue;
        if (route.url.startsWith('/api/agent/v1/')) {
          captured.add(`${m.toUpperCase()} ${route.url}`);
        }
      }
    });
    registerAgentApiRoutes(collector, appCtx.ctx);

    const registered = new Set(AGENT_ENDPOINT_REGISTRY.map((ep) => `${ep.method} ${ep.path}`));
    const validDomains = new Set(AGENT_DOMAINS.map((d) => d.id));

    const missingInRegistry = [...captured].filter((r) => !registered.has(r));
    const missingInRoutes = [...registered].filter((r) => !captured.has(r));

    expect(missingInRegistry).toEqual([]);
    expect(missingInRoutes).toEqual([]);

    for (const ep of AGENT_ENDPOINT_REGISTRY) {
      expect(validDomains.has(ep.domain)).toBe(true);
      expect(['core', 'legacy']).toContain(ep.tier);
      expect(ep.sinceVersion).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });

  it('2. 单轨版本与 4 响应头：/api/version、/manifest、401、二进制、CSV 与低版本升级提示', async () => {
    const verRes = await appCtx.app.inject({ method: 'GET', url: '/api/version' });
    expect(verRes.statusCode).toBe(200);
    expect(verRes.json().data.platformVersion).toBe(PLATFORM_VERSION);
    expect(verRes.json().data.agentApiVersion).toBe(PLATFORM_VERSION);
    expect(verRes.headers['x-platform-version']).toBe(PLATFORM_VERSION);
    expect(verRes.headers['x-agent-api-version']).toBe(PLATFORM_VERSION);
    expect(verRes.headers['x-agent-api-major']).toBe('1');
    expect(verRes.headers['x-agent-schema-hash']).toMatch(/^[a-f0-9]{12}$/);

    // 401 路径也必须带齐 4 个版本头
    const unauth = await appCtx.app.inject({ method: 'GET', url: '/api/agent/v1/overview' });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.headers['x-platform-version']).toBe(PLATFORM_VERSION);
    expect(unauth.headers['x-agent-api-version']).toBe(PLATFORM_VERSION);
    expect(unauth.headers['x-agent-api-major']).toBe('1');
    expect(unauth.headers['x-agent-schema-hash']).toMatch(/^[a-f0-9]{12}$/);
    expect(unauth.json().msg).toBeTruthy();
    expect(unauth.json().message).toBeTruthy();

    // 低版本客户端请求头返回非阻断 X-Agent-Upgrade-Available
    const manifestRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/agent/v1/manifest',
      headers: { 'x-api-key': roAllKey, 'x-agent-client-version': '0.7.0', 'x-agent-id': 'test-old-agent' },
    });
    expect(manifestRes.statusCode).toBe(200);
    expect(manifestRes.headers['x-agent-upgrade-available']).toBe(PLATFORM_VERSION);
    expect(manifestRes.json().data.apiVersion).toBe(PLATFORM_VERSION);
    expect(manifestRes.json().data.platformVersion).toBe(PLATFORM_VERSION);
    expect(String(manifestRes.headers['access-control-expose-headers'])).toContain('X-Agent-Upgrade-Available');

    // Legacy 端点携带 Deprecation 与 X-Agent-Replaced-By
    const legacyRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/agent/v1/units?limit=1',
      headers: { 'x-api-key': roAllKey },
    });
    expect(legacyRes.statusCode).toBe(200);
    expect(legacyRes.headers['deprecation']).toBe('true');
    expect(legacyRes.headers['x-agent-replaced-by']).toBe('/api/agent/v1/analytics/units');

    // 上传再二进制下载带齐 4 头
    const upRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/assets/upload',
      headers: { 'x-api-key': rwAllKey },
      payload: {
        fileName: 'hello.txt',
        mimeType: 'text/plain',
        contentBase64: Buffer.from('hello-agent', 'utf8').toString('base64'),
        sectionCode: 'S01',
      },
    });
    expect(upRes.statusCode).toBe(200);
    uploadedToken = upRes.json().data.file_token as string;
    const dlRes = await appCtx.app.inject({
      method: 'GET',
      url: `/api/agent/v1/assets/${uploadedToken}`,
      headers: { 'x-api-key': roAllKey },
    });
    expect(dlRes.statusCode).toBe(200);
    expect(dlRes.body).toBe('hello-agent');
    expect(dlRes.headers['x-agent-schema-hash']).toMatch(/^[a-f0-9]{12}$/);

    // CSV 导出带齐 4 头
    const csvRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/analytics/export',
      headers: { 'x-api-key': roAllKey },
      payload: { target: 'units', format: 'csv', filename: 'custom_name.csv', params: { stageGroup: 'completed' } },
    });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.headers['x-platform-version']).toBe(PLATFORM_VERSION);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(String(csvRes.headers['content-disposition'])).toContain('custom_name.csv');
    expect(csvRes.body.startsWith('\uFEFF')).toBe(true);

    // 管理后台 api-stats 记录了 outdatedCalls 与 deprecatedCalls
    const statsRes = await appCtx.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/api-stats`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(statsRes.statusCode).toBe(200);
    expect(statsRes.json().data.outdatedCalls).toBeGreaterThanOrEqual(1);
    expect(statsRes.json().data.deprecatedCalls).toBeGreaterThanOrEqual(1);
  });

  it('3. 权限裁剪、物理熔断、ro/rw schemaHash 差异与后台 SSOT 预览', async () => {
    const roManifest = await appCtx.app.inject({ method: 'GET', url: '/api/agent/v1/manifest', headers: { 'x-api-key': roAllKey } });
    const rwManifest = await appCtx.app.inject({ method: 'GET', url: '/api/agent/v1/manifest', headers: { 'x-api-key': rwAllKey } });
    expect(roManifest.json().data.schemaHash).not.toBe(rwManifest.json().data.schemaHash);

    // ro 调写接口物理熔断 403
    const writeBlocked = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/jobs/run',
      headers: { 'x-api-key': roAllKey },
      payload: { jobType: 'milestones.sync' },
    });
    expect(writeBlocked.statusCode).toBe(403);

    // ro 调白名单只读 POST 全部放行
    const roPostLedger = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/analytics/ledger',
      headers: { 'x-api-key': roAllKey },
      payload: { resource: 'milestones' },
    });
    expect(roPostLedger.statusCode).toBe(200);

    // 单标段密钥越权返 403 FORBIDDEN_SCOPE
    const scopeBlocked = await appCtx.app.inject({
      method: 'GET',
      url: '/api/agent/v1/analytics/units?sectionCodes=S02',
      headers: { 'x-api-key': roSec1Key },
    });
    expect(scopeBlocked.statusCode).toBe(403);
    expect(scopeBlocked.json().code).toBe('FORBIDDEN_SCOPE');

    // 单标段调 /insights/alerts?types=health 优雅降级 skipped: true
    const alertsRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/agent/v1/insights/alerts?types=reminders,health,qty_change',
      headers: { 'x-api-key': roSec1Key },
    });
    expect(alertsRes.statusCode).toBe(200);
    expect(alertsRes.json().data.health.skipped).toBe(true);

    // brief/submit 禁止全局天气覆写
    const weatherOverride = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/insights/brief/submit',
      headers: { 'x-api-key': rwSec1Key },
      payload: { sectionCode: 'S01', progressSummary: '测试', weatherOnly: true },
    });
    expect(weatherOverride.statusCode).toBe(403);

    // ro 版 /docs 严格裁剪：导言无「写入」，全文无 POST /api/agent/v1/jobs/run
    const roDocsRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/agent/v1/docs?format=md',
      headers: { 'x-api-key': roAllKey },
    });
    expect(roDocsRes.statusCode).toBe(200);
    const intro = roDocsRes.body.split('## 1.')[0];
    expect(intro).not.toContain('写入');
    expect(roDocsRes.body).toContain('工程执行与台账查询');
    expect(roDocsRes.body).not.toContain('POST /api/agent/v1/jobs/run');
    expect(roDocsRes.body).not.toContain('/api/agent/v1/jobs/run');
    expect(roDocsRes.body).toContain('within_categories');

    // 后台预览端点与 /docs 同源且不含明文密钥
    const previewRes = await appCtx.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/agent-docs/preview`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { permissionMode: 'read', sectionScopes: ['ALL'] },
    });
    expect(previewRes.statusCode).toBe(200);
    expect(previewRes.json().data.schemaHash).toBe(roManifest.json().data.schemaHash);
    expect(previewRes.json().data.markdown).toContain('<YOUR_API_KEY>');
    expect(previewRes.json().data.markdown).not.toContain(roAllKey);
  });

  it('4. 严校验与业务口径：非法 fieldFilters、export 误传 source/query、JSON 导出、boq-catalog 名称优先与 onlyMode 别名', async () => {
    // 非法 fieldFilters 返 400 VALIDATION_FAILED
    const badFilter = await appCtx.app.inject({
      method: 'GET',
      url: '/api/agent/v1/analytics/units?fieldFilters=%7Bbroken',
      headers: { 'x-api-key': roAllKey },
    });
    expect(badFilter.statusCode).toBe(400);
    expect(badFilter.json().code).toBe('VALIDATION_FAILED');
    expect(badFilter.json().msg).toBeTruthy();
    expect(badFilter.json().message).toBeTruthy();

    // export 误传 source/query 顶层键返 400 VALIDATION_FAILED
    const badExport = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/analytics/export',
      headers: { 'x-api-key': roAllKey },
      payload: { target: 'units', format: 'csv', source: 'illegal', query: {} },
    });
    expect(badExport.statusCode).toBe(400);
    expect(badExport.json().code).toBe('VALIDATION_FAILED');

    // format="json" 返 format:"json"、*.json 与完整 rows
    const jsonExp = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/analytics/export',
      headers: { 'x-api-key': roAllKey },
      payload: { target: 'units', format: 'json', filename: 'report.csv', params: { stageGroup: 'completed' } },
    });
    expect(jsonExp.statusCode).toBe(200);
    const jd = jsonExp.json().data;
    expect(jd.format).toBe('json');
    expect(jd.filename.endsWith('.json')).toBe(true);
    expect(Array.isArray(jd.rows)).toBe(true);
    expect(jd.rows.length).toBe(3);

    // boq-catalog 默认仅匹配 name（不误混入 spec 中含“核心控制器”的接线端子）
    const catNameOnly = await appCtx.app.inject({
      method: 'GET',
      url: '/api/agent/v1/analytics/boq-catalog?keyword=' + encodeURIComponent('核心控制器') + '&includeBySection=true',
      headers: { 'x-api-key': roAllKey },
    });
    expect(catNameOnly.statusCode).toBe(200);
    const nameItems = catNameOnly.json().data.items as Array<{
      code: string; unitCount: number; bySection: Record<string, number>; bySectionQty: Record<string, number>;
    }>;
    expect(nameItems.length).toBe(1);
    expect(nameItems[0].code).toBe('B-01');
    const secSum = Object.values(nameItems[0].bySection).reduce((s, n) => s + n, 0);
    expect(secSum).toBe(nameItems[0].unitCount);
    expect(nameItems[0].bySectionQty['S01']).toBe(3);
    expect(nameItems[0].bySectionQty['S02']).toBe(3);

    // includeSpec=true 时纳入 spec
    const catWithSpec = await appCtx.app.inject({
      method: 'GET',
      url: '/api/agent/v1/analytics/boq-catalog?keyword=' + encodeURIComponent('核心控制器') + '&includeSpec=true',
      headers: { 'x-api-key': roAllKey },
    });
    expect(catWithSpec.json().data.items.length).toBe(2);

    // onlyMode 双向别名（ignore_aux 与 ignore_auxiliary 一致）
    const aliasRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/analytics/units',
      headers: { 'x-api-key': roAllKey },
      payload: { stageGroup: 'completed', only: ['核心控制器'], onlyMode: 'ignore_aux' },
    });
    expect(aliasRes.statusCode).toBe(200);
    expect(aliasRes.json().data.matchedUnitCount).toBe(2);
    expect(aliasRes.json().data.diagnostics.ignoreAuxiliaryCount).toBe(2);
    expect(aliasRes.json().data.diagnostics.strictCount).toBe(1);
  });

  it('5. 富文本解包、仅取最新生效计划与脏占位问题清洗', async () => {
    // 单元测试 unwrapRecordFields
    const unwrapped = unwrapRecordFields({
      plain: [{ text: '段1', type: 'text' }, { text: '段2', type: 'text' }],
      linkObj: { text: '官网', link: 'https://example.com' },
    });
    expect(unwrapped.plain).toBe('段1段2');
    expect(unwrapped.linkObj).toEqual({ text: '官网', link: 'https://example.com' });

    // 单元测试占位问题清洗
    expect(isPlaceholderIssue('\\')).toBe(true);
    expect(isPlaceholderIssue('---')).toBe(true);
    expect(isPlaceholderIssue('暂无')).toBe(true);
    expect(cleanIssueText('\\')).toBe('');
    expect(cleanIssueText(' 需处理 ')).toBe('需处理');

    // dossier：仅取 active 批次，解包 extraFields 且保留 link 对象，过滤脏占位问题
    const dosRes = await appCtx.app.inject({
      method: 'GET',
      url: `/api/agent/v1/export/unit-dossier/${unit1Code}`,
      headers: { 'x-api-key': roAllKey },
    });
    expect(dosRes.statusCode).toBe(200);
    const dos = dosRes.json().data;
    expect(dos.planBaseline.batchId).toBe('pb_act');
    expect(dos.planBaseline.plannedStartDate).toBe('2027-01-05');
    expect(dos.unit.extraFields.note).toBe('富文本已解包');
    expect(dos.unit.extraFields.docUrl).toEqual({ text: '图纸链接', link: 'https://example.com/drawing.pdf' });
    expect(dos.issues.length).toBe(1);
    expect(dos.issues[0].title).toBe('管线协调待确认');
  });

  it('6. 混合大小写 ID 游标码点排序 0 重复、全量覆盖与冷计算性能', async () => {
    const seenIds: string[] = [];
    let cursor = '';
    for (let i = 0; i < 10; i += 1) {
      const res = await appCtx.app.inject({
        method: 'GET',
        url: `/api/agent/v1/units?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        headers: { 'x-api-key': roAllKey },
      });
      expect(res.statusCode).toBe(200);
      const d = res.json().data;
      for (const item of d.items as Array<{ id: string }>) {
        seenIds.push(item.id);
      }
      if (!d.hasMore) break;
      cursor = d.nextCursor;
    }
    expect(seenIds.length).toBe(4);
    expect(new Set(seenIds).size).toBe(4);
    // 缺少 updated_at 的 rec_A, rec_B, rec_a（ts=0）按严格 ASCII 码点排列应为 rec_A -> rec_B -> rec_a，随后 rec_1（有时间戳）
    expect(seenIds).toEqual(['rec_A', 'rec_B', 'rec_a', 'rec_1']);

    const t0 = Date.now();
    const perfRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/analytics/units',
      headers: { 'x-api-key': roAllKey },
      payload: { includeRows: true, groupBy: ['sectionCode'] },
    });
    expect(perfRes.statusCode).toBe(200);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('7. CDC 审计 ISO 时间戳、空审计表兜底（跳过 updatedAt=0）与 60s 去重', async () => {
    // 触发一次写操作验证 audit_logs 写入 ISO 时间戳与规范枚举
    const patchRes = await appCtx.app.inject({
      method: 'PATCH',
      url: `/api/agent/v1/progress/units/${unit2Code}`,
      headers: { 'x-api-key': rwAllKey },
      payload: { targetStage: '已验收', remark: 'CDC验证' },
    });
    expect(patchRes.statusCode).toBe(200);

    const auditRows = await appCtx.ctx.db.query<{ created_at: string; action: string }>(
      'SELECT created_at, action FROM audit_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT 1',
      [projectId],
    );
    expect(auditRows.length).toBe(1);
    expect(auditRows[0].created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/);
    expect(['新增', '修改', '删除', '登录', '导出']).toContain(auditRows[0].action);

    // 同一对象在 60s 内已有审计，不应在 table_snapshot 中重复出现
    const syncWithAudit = await appCtx.app.inject({
      method: 'GET',
      url: '/api/agent/v1/sync/changes?sinceUpdatedAt=0',
      headers: { 'x-api-key': roAllKey },
    });
    expect(syncWithAudit.statusCode).toBe(200);
    const sd1 = syncWithAudit.json().data;
    expect(sd1.auditMatchedCount).toBeGreaterThanOrEqual(1);
    const dupDerived = (sd1.events as Array<{ source: string; objectType: string; recordId: string }>).filter(
      (e) => e.source === 'table_snapshot' && e.recordId === 'rec_1',
    );
    expect(dupDerived.length).toBe(0);

    // 清空审计表后，兜底源返回窗口内真实变更并严格跳过 updatedAt='' (0) 的历史点位
    await appCtx.ctx.db.run('DELETE FROM audit_logs WHERE project_id = ?', [projectId]);
    const syncFallback = await appCtx.app.inject({
      method: 'GET',
      url: '/api/agent/v1/sync/changes?sinceUpdatedAt=0',
      headers: { 'x-api-key': roAllKey },
    });
    const sd2 = syncFallback.json().data;
    expect(sd2.auditMatchedCount).toBe(0);
    expect(sd2.derivedMatchedCount).toBeGreaterThanOrEqual(1);
    expect(sd2.sources).toContain('table_snapshot');
    const zeroTsIncluded = (sd2.events as Array<{ updatedAt: number; recordId: string }>).some(
      (e) => e.updatedAt <= 0 || e.recordId === 'rec_A',
    );
    expect(zeroTsIncluded).toBe(false);
  });

  it('8. 天气三态高可用状态机：全失败无缓存 / 主源失败备源成功 / 陈旧缓存兜底', async () => {
    const baseSettings = {
      weather: {
        enabled: true,
        provider: 'open_meteo',
        latitude: 31.23,
        longitude: 121.47,
        cityLabel: '测试城市',
        rainThresholdMm: 10,
        forecastDays: 3,
      },
    } as unknown as ProjectSettings;

    // 态 1：主备全部失败且无缓存
    resetWeatherStateForTest();
    setWeatherFetchForTest(async () => {
      throw new Error('network down');
    });
    const s1 = await fetchProjectWeatherForecast(baseSettings);
    expect(s1.available).toBe(false);
    expect(s1.degraded).toBe(true);
    expect(s1.stale).toBe(false);
    expect(s1.days).toEqual([]);
    expect(s1.today).toBeNull();
    expect(s1.degradedReason).toBeTruthy();

    // 态 2：主源失败、备源 wttr.in 成功
    resetWeatherStateForTest();
    setWeatherFetchForTest(async (url) => {
      if (url.includes('open-meteo.com')) {
        return new Response('err', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          weather: [
            {
              date: '2027-01-01',
              maxtempC: '15',
              mintempC: '8',
              hourly: [{ precipMM: '2.5', chanceofrain: '40', weatherCode: '116', weatherDesc: [{ value: 'Partly cloudy' }] }],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const s2 = await fetchProjectWeatherForecast(baseSettings);
    expect(s2.available).toBe(true);
    expect(s2.degraded).toBe(false);
    expect(s2.source).toBe('wttr.in');
    expect(s2.days.length).toBe(1);
    expect(s2.today?.date).toBe('2027-01-01');

    // 态 3：命中 72h 内历史成功缓存且上游全失败 -> available:true, degraded:true, stale:true, cachedAt
    resetWeatherStateForTest();
    const oldMs = Date.now() - 2 * 3600 * 1000;
    seedWeatherCacheForTest(31.23, 121.47, 3, 10, s2, oldMs);
    setWeatherFetchForTest(async () => {
      throw new Error('upstream timeout');
    });
    const s3 = await fetchProjectWeatherForecast(baseSettings);
    expect(s3.available).toBe(true);
    expect(s3.degraded).toBe(true);
    expect(s3.stale).toBe(true);
    expect(s3.cachedAt).toBe(new Date(oldMs).toISOString());
    expect(s3.days.length).toBe(1);
  });

  it('9. 空 body 携带 Content-Type: application/json 的 DELETE/POST 与非法 JSON 错误信封兼容（第三方客户端回归）', async () => {
    // 无效 Key + 空 body DELETE + application/json 不应被 Fastify 拦成 400 FST_ERR_CTP_EMPTY_JSON_BODY
    const emptyDel = await appCtx.app.inject({
      method: 'DELETE',
      url: '/api/agent/v1/progress/units/ANY/media/ANY',
      headers: { 'x-api-key': 'invalid_key', 'content-type': 'application/json' },
    });
    expect(emptyDel.statusCode).toBe(401);
    expect(emptyDel.json().ok).toBe(false);
    expect(emptyDel.json().msg).toBeTruthy();
    expect(emptyDel.json().message).toBeTruthy();

    // 非法 JSON 请求体统一返回 400 VALIDATION_FAILED 且含 msg + message
    const badJson = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/analytics/units',
      headers: { 'x-api-key': roAllKey, 'content-type': 'application/json' },
      payload: '{broken-json',
    });
    expect(badJson.statusCode).toBe(400);
    expect(badJson.json().ok).toBe(false);
    expect(badJson.json().code).toBe('VALIDATION_FAILED');
    expect(badJson.json().msg).toBeTruthy();
    expect(badJson.json().message).toBeTruthy();
  });

  it('10. analytics/units 与 analytics/export 同步支持 uncompletedOnly 过滤 (v0.8.14)', async () => {
    const allRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/agent/v1/analytics/units?includeRows=true',
      headers: { 'x-api-key': roAllKey },
    });
    const doneRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/agent/v1/analytics/units?includeRows=true&completedOnly=true',
      headers: { 'x-api-key': roAllKey },
    });
    const undoneRes = await appCtx.app.inject({
      method: 'GET',
      url: '/api/agent/v1/analytics/units?includeRows=true&uncompletedOnly=true',
      headers: { 'x-api-key': roAllKey },
    });
    expect(allRes.statusCode).toBe(200);
    expect(undoneRes.statusCode).toBe(200);
    const total = allRes.json().data.matchedUnitCount as number;
    const done = doneRes.json().data.matchedUnitCount as number;
    const undone = undoneRes.json().data.matchedUnitCount as number;
    expect(done + undone).toBe(total);

    // 平铺参数传 uncompletedOnly
    const expFlat = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/analytics/export',
      headers: { 'x-api-key': roAllKey },
      payload: { target: 'units', format: 'json', uncompletedOnly: true },
    });
    expect(expFlat.statusCode).toBe(200);
    expect(expFlat.json().data.rowCount).toBe(undone);

    // params 嵌套传 uncompletedOnly
    const expNested = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/analytics/export',
      headers: { 'x-api-key': roAllKey },
      payload: { target: 'units', format: 'json', params: { uncompletedOnly: true } },
    });
    expect(expNested.statusCode).toBe(200);
    expect(expNested.json().data.rowCount).toBe(undone);
  });

  it('11. 开放 API 进度更新默认禁止阶段回退，显式 allowRollback=true 才放行并留痕 (v0.8.15)', async () => {
    const unitRow = await appCtx.ctx.db.queryOne<{ id: string; current_stage: string }>(
      'SELECT id, current_stage FROM work_units WHERE project_id = ? AND code = ?',
      [projectId, unit1Code],
    );
    const origStage = unitRow?.current_stage || '未开工';

    // 先确保推进到已验收
    const advRes = await appCtx.app.inject({
      method: 'PATCH',
      url: `/api/agent/v1/progress/units/${unit1Code}`,
      headers: { 'x-api-key': rwAllKey },
      payload: { targetStage: '已验收' },
    });
    expect(advRes.statusCode).toBe(200);

    // 未传 allowRollback 试图回退到未开工应被拦截
    const blockRes = await appCtx.app.inject({
      method: 'PATCH',
      url: `/api/agent/v1/progress/units/${unit1Code}`,
      headers: { 'x-api-key': rwAllKey },
      payload: { targetStage: '未开工' },
    });
    expect(blockRes.statusCode).toBe(400);
    expect(blockRes.json().code).toBe('INVALID_TRANSITION');

    // 确认阶段未被修改
    const afterBlock = await appCtx.ctx.db.queryOne<{ current_stage: string }>(
      'SELECT current_stage FROM work_units WHERE project_id = ? AND code = ?',
      [projectId, unit1Code],
    );
    expect(afterBlock?.current_stage).toBe('已验收');

    // 显式 allowRollback=true 允许回退并记录 is_reset=1
    const allowRes = await appCtx.app.inject({
      method: 'PATCH',
      url: `/api/agent/v1/progress/units/${unit1Code}`,
      headers: { 'x-api-key': rwAllKey },
      payload: { targetStage: origStage, allowRollback: true, remark: '测试显式回退' },
    });
    expect(allowRes.statusCode).toBe(200);
    expect(allowRes.json().data.isRollback).toBe(origStage !== '已验收');

    const logRow = await appCtx.ctx.db.queryOne<{ is_reset: number }>(
      'SELECT is_reset FROM unit_progress_logs WHERE work_unit_id = ? AND from_stage = ? AND to_stage = ? AND is_reset = 1 LIMIT 1',
      [unitRow?.id, '已验收', origStage],
    );
    if (origStage !== '已验收') {
      expect(Number(logRow?.is_reset)).toBe(1);
    }
  });

  it('12. 安全修复：单标段 API Key 禁止省略标段写公共台账，统一支持 sectionCode (v0.8.16)', async () => {
    // 单标段 Key 省略 sectionId/sectionCode 写单条台账应被 403 拦截
    const singleNoSec = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/ledgers/supervision',
      headers: { 'x-api-key': rwSec1Key },
      payload: { title: '单标段越权写公共台账测试', status: '待整改' },
    });
    expect(singleNoSec.statusCode).toBe(403);
    expect(singleNoSec.json().code).toBe('FORBIDDEN_SCOPE');

    // 单标段 Key 省略标段批量写台账同样应被 403 拦截
    const batchNoSec = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/ledgers/actions/batch',
      headers: { 'x-api-key': rwSec1Key },
      payload: { items: [{ title: '批量越权公共台账探针' }] },
    });
    expect(batchNoSec.statusCode).toBe(403);
    expect(batchNoSec.json().code).toBe('FORBIDDEN_SCOPE');

    // 单标段 Key 传 sectionCode='S01' 应 200 并准确落到 sec1Id
    const withSecCode = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/ledgers/supervision',
      headers: { 'x-api-key': rwSec1Key },
      payload: { title: '一标段合规监理记录', sectionCode: 'S01', status: '待整改' },
    });
    expect(withSecCode.statusCode).toBe(200);
    const createdId = withSecCode.json().data.id as string;
    const saved = await appCtx.ctx.db.queryOne<{ section_id: string | null }>(
      'SELECT section_id FROM ledger_records WHERE id = ?',
      [createdId],
    );
    expect(saved?.section_id).toBe(sec1Id);

    // 全标段 Key 创建一个公共台账（section_id=NULL），单标段 Key 尝试 PATCH 修改应 403
    const pubRes = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/ledgers/supervision',
      headers: { 'x-api-key': rwAllKey },
      payload: { title: '全项目公共监理记录', status: '待整改' },
    });
    expect(pubRes.statusCode).toBe(200);
    const pubId = pubRes.json().data.id as string;
    const patchPubBySec1 = await appCtx.app.inject({
      method: 'PATCH',
      url: `/api/agent/v1/ledgers/supervision/${pubId}`,
      headers: { 'x-api-key': rwSec1Key },
      payload: { title: '越权篡改公共台账' },
    });
    expect(patchPubBySec1.statusCode).toBe(403);
    expect(patchPubBySec1.json().code).toBe('FORBIDDEN_SCOPE');
  });

  it('13. 写接口支持 Idempotency-Key 24h 幂等去重与冲突检测 (v0.8.17)', async () => {
    const batchRow = await appCtx.ctx.db.queryOne<{ id: string }>(
      'SELECT id FROM plan_batches WHERE project_id = ? LIMIT 1',
      [projectId],
    );
    expect(batchRow?.id).toBeTruthy();

    const idemKey = `idem-test-${Date.now()}`;
    const payloadA = {
      batchId: batchRow!.id,
      workUnitCode: unit1Code,
      workUnitName: '幂等测试任务',
      plannedDays: 5,
    };
    const r1 = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/plan/items',
      headers: { 'x-api-key': rwAllKey, 'idempotency-key': idemKey },
      payload: payloadA,
    });
    const r2 = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/plan/items',
      headers: { 'x-api-key': rwAllKey, 'idempotency-key': idemKey },
      payload: payloadA,
    });
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(r2.json().data.id).toBe(r1.json().data.id);
    expect(r2.headers['x-idempotent-replayed']).toBe('true');

    const countRow = await appCtx.ctx.db.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM plan_items WHERE id = ?',
      [r1.json().data.id],
    );
    expect(Number(countRow?.cnt)).toBe(1);

    // 相同 Idempotency-Key 更换不同请求体应返回 409 IDEMPOTENCY_CONFLICT
    const rConflict = await appCtx.app.inject({
      method: 'POST',
      url: '/api/agent/v1/plan/items',
      headers: { 'x-api-key': rwAllKey, 'idempotency-key': idemKey },
      payload: { ...payloadA, plannedDays: 99 },
    });
    expect(rConflict.statusCode).toBe(409);
    expect(rConflict.json().code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('14. api-stats 使用 SQL 全量聚合突破 LIMIT 200 截断并排除已过期密钥 (v0.8.18)', async () => {
    const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const ts = `${today}T08:00:00+08:00`;

    // 先创建一个已过期但 enabled=1 的 Key
    const expKeyRes = await appCtx.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/api-keys`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { name: '过期统计测试Key', permissionMode: 'read', sectionScopes: ['ALL'], expiresAt: '2026-01-01' },
    });
    expect(expKeyRes.statusCode).toBe(200);

    const beforeStats = await appCtx.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/api-stats`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    const activeBefore = Number(beforeStats.json().data.activeKeys);

    // 批量写入 205 条当日访问日志
    await appCtx.ctx.db.transaction(async (tx) => {
      for (let i = 0; i < 205; i += 1) {
        await tx.run(
          `INSERT INTO api_access_logs (id, project_id, api_key_id, agent_label, method, path, module, status_code, duration_ms, trace_id, client_version, version_status, is_deprecated, created_at)
           VALUES (?, ?, 'bulk_key', 'bulk-agent', 'GET', '/api/agent/v1/meta/context', 'meta', 200, 12, ?, '0.8.18', 'current', 0, ?)`,
          [`bulk_log_${Date.now()}_${i}`, projectId, `tr_${i}`, ts],
        );
      }
    });

    const statsRes = await appCtx.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/api-stats`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(statsRes.statusCode).toBe(200);
    const data = statsRes.json().data as {
      todayCalls: number;
      total7dCalls: number;
      activeKeys: number;
      logs: unknown[];
    };
    expect(data.todayCalls).toBeGreaterThanOrEqual(205);
    expect(data.total7dCalls).toBeGreaterThanOrEqual(205);
    expect(data.logs).toHaveLength(200);
    // 已过期 Key 不应增加 activeKeys
    expect(data.activeKeys).toBe(activeBefore);
  });
});
