/**
 * @module server/modules/demo
 * @description 通用教学示例项目数据集与一键生成接口（完全脱敏、无地域性、全业务链路自洽）。
 * 既支撑前端门户一键加载体验，也为 tools/generate-demo-samples.ts 提供同一份数据源以导出配套教学 Excel。
 */

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  DEFAULT_DASHBOARD_LAYOUT,
  calcAdvanceTotal,
  computeSettlementPayment,
  createDefaultPlanningConfig,
  createDefaultPlanningMethodParams,
  createDefaultProjectSettings,
  createDefaultReadinessRules,
  createDefaultRolePermissions,
  round2,
  type DashboardLayout,
  type ProjectSettings,
} from '@pmp/shared';
import { nowTimestamp } from '../db/client.js';
import { requireUser, writeAuditLog, type AppContext } from '../core/context.js';
import { syncMilestonesInternal } from './milestones.js';
import { applyPlanningDraftInternal } from './planning.js';
import { buildLocalSkillDraft, buildProjectPlanningProfile, listProjectPlanningSkills } from './planning-engine.js';

/** 1x1 有效 PNG 载荷（供教学示例电子章，保证 pdf-lib 与浏览器图片均正常解码） */
const DEMO_SEAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** 构造基于当前日期偏移的 YYYY-MM-DD 日期字符串，保证示例预警永远具有真实时效性 */
function offsetDate(daysFromToday: number): string {
  return new Date(Date.now() + (daysFromToday * 86400 + 8 * 3600) * 1000).toISOString().slice(0, 10);
}

/** 构造基于当前月份偏移的 YYYY-MM 字符串 */
function offsetMonth(monthsOffset: number): string {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  d.setUTCMonth(d.getUTCMonth() + monthsOffset);
  return d.toISOString().slice(0, 7);
}

/** 获取完全通用、无地域性信息的教学示例项目完整数据包 */
export function getDemoDataset() {
  const baseSettings = createDefaultProjectSettings();
  const settings: ProjectSettings = {
    ...baseSettings,
    unitLabel: '作业区段',
    sectionLabel: '标段',
    unitFields: [
      {
        key: 'zone_area',
        label: '施工片区',
        type: 'select',
        options: ['A区核心区', 'B区研发区', 'C区配套区'],
        showInTable: true,
        filterable: true,
        includeInTemplate: true,
      },
      {
        key: 'pipe_relocation',
        label: '涉及管线迁改',
        type: 'select',
        options: ['是', '否'],
        showInTable: true,
        includeInTemplate: true,
      },
      {
        key: 'risk_level',
        label: '作业风险等级',
        type: 'select',
        options: ['常规', '重点'],
        showInTable: false,
        includeInTemplate: true,
      },
    ],
    boqFields: [
      {
        key: 'std_material',
        label: '推荐材质/标准',
        type: 'text',
        showInTable: true,
        includeInTemplate: true,
        placeholder: '如：国标镀锌 / C35混凝土',
      },
      {
        key: 'supply_mode',
        label: '供货方式',
        type: 'select',
        options: ['甲供', '乙供'],
        showInTable: true,
        includeInTemplate: true,
      },
    ],
    watermark: {
      ...baseSettings.watermark!,
      enabled: true,
      style: 'minimal',
      extraFieldKeys: ['zone_area'],
      customFields: [{ key: '示范标识', val: '通用教学示例' }],
    },
    planning: {
      ...createDefaultPlanningConfig(),
      engineeringCategory: 'municipal_linear',
      defaultMethod: 'flow_section',
      defaultSkillId: 'skill_flow_municipal',
      methodParams: createDefaultPlanningMethodParams(),
      readinessRules: createDefaultReadinessRules(),
    },
  };

  const sections = [
    {
      code: 'S01',
      name: '一标段（综合管网与土建）',
      sectionType: '施工',
      regionScope: 'A区核心区、B区研发区',
      contractor: '某工程建设第一有限公司（示例）',
      pmName: '张工',
      pmPhone: '13800000001',
      contractAmount: 12800000,
      controlPrice: 13500000,
      floatRate: 5.19,
      provisionalSum: 800000,
      safetyFee: 320000,
      laborFee: 2100000,
      durationMonths: 12,
      durationDays: 365,
      bondAmount: 1280000,
      plannedStartDate: offsetDate(-90),
      plannedEndDate: offsetDate(180),
    },
    {
      code: 'S02',
      name: '二标段（机电安装与智能化）',
      sectionType: '施工',
      regionScope: 'B区研发区、C区配套区',
      contractor: '某机电安装工程有限公司（示例）',
      pmName: '李工',
      pmPhone: '13800000002',
      contractAmount: 9600000,
      controlPrice: 10200000,
      floatRate: 5.88,
      provisionalSum: 600000,
      safetyFee: 240000,
      laborFee: 1580000,
      durationMonths: 10,
      durationDays: 300,
      bondAmount: 960000,
      plannedStartDate: offsetDate(-60),
      plannedEndDate: offsetDate(150),
    },
    {
      code: 'J01',
      name: '全过程监理标段',
      sectionType: '监理',
      regionScope: '全园区',
      contractor: '某工程咨询监理有限公司（示例）',
      pmName: '王总监',
      pmPhone: '13800000003',
      contractAmount: 680000,
      controlPrice: 700000,
      floatRate: 2.86,
      provisionalSum: 0,
      safetyFee: 0,
      laborFee: 0,
      durationMonths: 12,
      durationDays: 365,
      bondAmount: 68000,
      plannedStartDate: offsetDate(-90),
      plannedEndDate: offsetDate(195),
    },
  ];

  const boqItems = [
    { code: 'BOQ-01', sortNo: 1, category: '土建管网', name: '综合管沟土方开挖与支护', spec: '深度<=3.5m 含降排水', unit: 'm3', unitPrice: 145, std_material: '钢板桩支护', supply_mode: '乙供' },
    { code: 'BOQ-02', sortNo: 2, category: '土建管网', name: '钢筋混凝土检查井砌筑', spec: '1500x1500 C35抗渗', unit: '座', unitPrice: 8600, std_material: 'C35防水混凝土', supply_mode: '乙供' },
    { code: 'BOQ-03', sortNo: 3, category: '土建管网', name: 'HDPE双壁波纹管铺设', spec: 'DN400 SN8', unit: 'm', unitPrice: 320, std_material: 'HDPE国标管材', supply_mode: '乙供' },
    { code: 'BOQ-04', sortNo: 4, category: '土建管网', name: '路面基层恢复及面层摊铺', spec: '级配碎石+沥青面层', unit: 'm2', unitPrice: 280, std_material: 'AC-13沥青', supply_mode: '乙供' },
    { code: 'BOQ-05', sortNo: 5, category: '强弱电敷设', name: '镀锌钢管保护套管敷设', spec: 'DN100 热镀锌', unit: 'm', unitPrice: 165, std_material: '热镀锌钢管', supply_mode: '乙供' },
    { code: 'BOQ-06', sortNo: 6, category: '强弱电敷设', name: '阻燃电力电缆敷设', spec: 'YJV-4x50+1x25', unit: 'm', unitPrice: 240, std_material: '国标铜芯阻燃', supply_mode: '甲供' },
    { code: 'BOQ-07', sortNo: 7, category: '强弱电敷设', name: '单模室外铠装光缆敷设', spec: '24芯 GYTA53', unit: 'm', unitPrice: 38, std_material: '国标单模光纤', supply_mode: '乙供' },
    { code: 'BOQ-08', sortNo: 8, category: '机电设备', name: '室外防雨配电控制柜安装', spec: 'IP55 含基础及接地', unit: '台', unitPrice: 18500, std_material: '304不锈钢柜体', supply_mode: '甲供' },
    { code: 'BOQ-09', sortNo: 9, category: '智能化系统', name: '园区智能感知终端及立杆', spec: '含高清采集与边缘网关', unit: '套', unitPrice: 14200, std_material: 'Q235热镀锌杆件', supply_mode: '甲供' },
    { code: 'BOQ-10', sortNo: 10, category: '智能化系统', name: '系统联调与平台接入测试', spec: '含单点及全链路测试', unit: '项', unitPrice: 12000, std_material: '软件联调服务', supply_mode: '乙供' },
  ];

  // 12 个通用作业区段，阶段覆盖完整生命周期以便演示总览/进度/结算/甘特图
  const units = [
    { code: 'ZN-A01', name: 'A区主干道北段管网', sectionCode: 'S01', region: 'A区', drawingNo: 'DWG-A01', stage: '已结算', start: -85, end: -20, zone_area: 'A区核心区', pipe_relocation: '是', risk_level: '重点', qty: { 'BOQ-01': 1200, 'BOQ-02': 12, 'BOQ-03': 450, 'BOQ-04': 820 } },
    { code: 'ZN-A02', name: 'A区主干道南段管网', sectionCode: 'S01', region: 'A区', drawingNo: 'DWG-A02', stage: '已结算', start: -80, end: -15, zone_area: 'A区核心区', pipe_relocation: '否', risk_level: '常规', qty: { 'BOQ-01': 980, 'BOQ-02': 10, 'BOQ-03': 380, 'BOQ-04': 640 } },
    { code: 'ZN-A03', name: 'A区中心广场管廊接口', sectionCode: 'S01', region: 'A区', drawingNo: 'DWG-A03', stage: '已结算', start: -70, end: -10, zone_area: 'A区核心区', pipe_relocation: '是', risk_level: '重点', qty: { 'BOQ-01': 860, 'BOQ-02': 8, 'BOQ-03': 320, 'BOQ-04': 520 } },
    { code: 'ZN-A04', name: 'A区西侧支线排管段', sectionCode: 'S01', region: 'A区', drawingNo: 'DWG-A04', stage: '已验收', start: -55, end: 5, zone_area: 'A区核心区', pipe_relocation: '否', risk_level: '常规', qty: { 'BOQ-01': 720, 'BOQ-02': 7, 'BOQ-03': 290, 'BOQ-04': 480 } },
    { code: 'ZN-B01', name: 'B区研发楼东侧管网', sectionCode: 'S01', region: 'B区', drawingNo: 'DWG-B01', stage: '已完工', start: -40, end: 25, zone_area: 'B区研发区', pipe_relocation: '否', risk_level: '常规', qty: { 'BOQ-01': 650, 'BOQ-02': 6, 'BOQ-03': 260, 'BOQ-04': 410 } },
    { code: 'ZN-B02', name: 'B区研发楼南侧主通道', sectionCode: 'S01', region: 'B区', drawingNo: 'DWG-B02', stage: '主体施工', start: -25, end: 55, zone_area: 'B区研发区', pipe_relocation: '是', risk_level: '重点', qty: { 'BOQ-01': 900, 'BOQ-02': 9, 'BOQ-03': 350, 'BOQ-04': 560 } },
    { code: 'ZN-B03', name: 'B区地下室出线井组', sectionCode: 'S01', region: 'B区', drawingNo: 'DWG-B03', stage: '施工准备', start: 5, end: 90, zone_area: 'B区研发区', pipe_relocation: '否', risk_level: '常规', qty: { 'BOQ-01': 540, 'BOQ-02': 5, 'BOQ-03': 210, 'BOQ-04': 320 } },

    { code: 'ZN-B04', name: 'B区智能配电与网关节点', sectionCode: 'S02', region: 'B区', drawingNo: 'DWG-M01', stage: '已验收', start: -50, end: -2, zone_area: 'B区研发区', pipe_relocation: '否', risk_level: '常规', qty: { 'BOQ-05': 620, 'BOQ-06': 780, 'BOQ-07': 1100, 'BOQ-08': 6, 'BOQ-09': 10, 'BOQ-10': 1 } },
    { code: 'ZN-B05', name: 'B区北侧环线机电安装', sectionCode: 'S02', region: 'B区', drawingNo: 'DWG-M02', stage: '已验收', start: -45, end: 3, zone_area: 'B区研发区', pipe_relocation: '否', risk_level: '常规', qty: { 'BOQ-05': 520, 'BOQ-06': 640, 'BOQ-07': 920, 'BOQ-08': 5, 'BOQ-09': 8, 'BOQ-10': 1 } },
    { code: 'ZN-C01', name: 'C区东入口智能化站点', sectionCode: 'S02', region: 'C区', drawingNo: 'DWG-M03', stage: '已完工', start: -30, end: 20, zone_area: 'C区配套区', pipe_relocation: '否', risk_level: '重点', qty: { 'BOQ-05': 460, 'BOQ-06': 520, 'BOQ-07': 850, 'BOQ-08': 4, 'BOQ-09': 7, 'BOQ-10': 1 } },
    { code: 'ZN-C02', name: 'C区能源站弱电接入段', sectionCode: 'S02', region: 'C区', drawingNo: 'DWG-M04', stage: '主体施工', start: -15, end: 60, zone_area: 'C区配套区', pipe_relocation: '是', risk_level: '常规', qty: { 'BOQ-05': 400, 'BOQ-06': 480, 'BOQ-07': 760, 'BOQ-08': 4, 'BOQ-09': 6, 'BOQ-10': 1 } },
    { code: 'ZN-C03', name: 'C区南门综合控制节点', sectionCode: 'S02', region: 'C区', drawingNo: 'DWG-M05', stage: '未开工', start: 15, end: 110, zone_area: 'C区配套区', pipe_relocation: '否', risk_level: '常规', qty: { 'BOQ-05': 350, 'BOQ-06': 410, 'BOQ-07': 680, 'BOQ-08': 3, 'BOQ-09': 5, 'BOQ-10': 1 } },
  ];

  const clauses = [
    {
      clauseNo: '14.2',
      title: '工期节点延误违约责任',
      content: '承包人未按经批准的里程碑计划节点完成阶段施工任务且无正当顺延理由的，应按合同约定承担逾期违约金并限期赶工。',
      penaltyStandard: '每逾期一日按 2,000 元/日计扣违约金',
      sortOrder: 1,
    },
    {
      clauseNo: '18.5',
      title: '现场安全文明施工与成品保护',
      content: '施工现场须严格落实围挡封闭、临电规范及地下管线探测保护措施，发现重大隐患拒不整改的，监理有权签发整改及处罚通知。',
      penaltyStandard: '一般隐患整改逾期按 1,000 元/次计扣，重大隐患 5,000 元/次',
      sortOrder: 2,
    },
    {
      clauseNo: '21.3',
      title: '进场材料与设备报验规定',
      content: '用于本工程的主要管材、线缆及机电设备进场前须向监理报验并提供出厂合格证与抽检报告，未经批准严禁擅自安装使用。',
      penaltyStandard: '未经报验擅自施工的责令返工并按 3,000 元/次计扣违约金',
      sortOrder: 3,
    },
  ];

  return {
    project: {
      code: 'DEMO-2026-01',
      name: '智慧园区基础设施与综合管网改造工程（教学示例）',
      ownerOrg: '某科技园区建设发展有限公司',
      projectType: '园区市政与智能化工程',
      description: '完全通用脱敏的教学示例工程项目，涵盖土建管网、强弱电敷设及智能化系统全过程履约演示。',
      plannedStartDate: offsetDate(-90),
      plannedEndDate: offsetDate(180),
      qualityStandard: '合格（争创优质工程）',
      warrantyPeriod: '2年',
    },
    settings,
    sections,
    boqItems,
    units,
    clauses,
    months: [offsetMonth(-2), offsetMonth(-1)],
    offsetDate,
  };
}

export function registerDemoRoutes(app: FastifyInstance, ctx: AppContext): void {
  /**
   * 一键生成通用教学示例项目（幂等：若已存在 DEMO-2026-01 默认返回已有项目，传 forceNew=true 可创建新副本）
   */
  app.post('/api/v1/projects/demo-seed', async (req, reply) => {
    const user = await requireUser(ctx, req, reply);
    if (!user) return;

    const b = (req.body || {}) as { forceNew?: boolean; refresh?: boolean };
    const ds = getDemoDataset();

    let projectCode = ds.project.code;
    if (!b.forceNew) {
      const existing = await ctx.db.queryOne<{ id: string; code: string; name: string }>(
        'SELECT id, code, name FROM projects WHERE code = ?',
        [projectCode],
      );
      if (existing) {
        let refreshedModules: string[] = [];
        if (b.refresh) {
          refreshedModules = await seedDemoEnhancedModules(ctx, existing.id, user.id, ds);
        }
        return {
          ok: true,
          data: { id: existing.id, code: existing.code, name: existing.name, alreadyExists: true, refreshedModules },
        };
      }
    } else {
      projectCode = `${ds.project.code}-${Date.now().toString(36).slice(-4).toUpperCase()}`;
    }

    const projectId = crypto.randomUUID();
    const now = nowTimestamp();

    await ctx.db.transaction(async (tx) => {
      // 1. 建项目主记录
      await tx.run(
        `INSERT INTO projects (
          id, code, name, owner_org, project_type, description,
          planned_start_date, planned_end_date, quality_standard, warranty_period,
          status, settings_json, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
        [
          projectId,
          projectCode,
          b.forceNew ? `${ds.project.name}（副本）` : ds.project.name,
          ds.project.ownerOrg,
          ds.project.projectType,
          ds.project.description,
          ds.project.plannedStartDate,
          ds.project.plannedEndDate,
          ds.project.qualityStandard,
          ds.project.warrantyPeriod,
          JSON.stringify(ds.settings),
          user.id,
          now,
          now,
        ],
      );

      // 2. 授权创建者为发包人管理员 + 默认 RBAC 矩阵
      await tx.run(
        `INSERT INTO project_members (id, project_id, user_id, role_code, section_scopes_json, status, created_at)
         VALUES (?, ?, ?, 'owner_admin', '["ALL"]', 'active', ?)`,
        [crypto.randomUUID(), projectId, user.id, now],
      );
      const rolePerms = createDefaultRolePermissions();
      for (const [roleCode, perms] of Object.entries(rolePerms)) {
        await tx.run(
          `INSERT INTO project_role_permissions (id, project_id, role_code, permissions_json, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
          [crypto.randomUUID(), projectId, roleCode, JSON.stringify(perms), now],
        );
      }

      // 3. 创建两套预设可编排总览视图
      await tx.run(
        `INSERT INTO project_dashboards (id, project_id, name, description, is_default, layout_json, created_by, updated_at)
         VALUES (?, ?, '综合管理驾驶舱', '默认综合管控视图（含KPI、标段进度条、专业环状图与甘特图）', 1, ?, ?, ?)`,
        [crypto.randomUUID(), projectId, JSON.stringify(DEFAULT_DASHBOARD_LAYOUT), user.id, now],
      );
      const costLayout: DashboardLayout = {
        version: 1,
        widgets: [
          { id: 'c_kpi_1', type: 'kpi_card', title: '累计核定产值', colSpan: 4, metricKey: 'total_output_value', tone: 'brand' },
          { id: 'c_kpi_2', type: 'kpi_card', title: '累计实付结算款', colSpan: 4, metricKey: 'total_settled_pay', tone: 'ok' },
          { id: 'c_kpi_3', type: 'kpi_card', title: '合同产值进度', colSpan: 4, metricKey: 'contract_progress', tone: 'purple' },
          { id: 'c_line', type: 'trend_line', title: '月度核定产值与实付趋势', colSpan: 6, metricKey: 'monthly_settlement_trend', groupBy: 'month', tone: 'ok' },
          { id: 'c_prepay', type: 'progress_bar', title: '各标段预付款抵扣进度', colSpan: 6, metricKey: 'prepay_deduction', groupBy: 'section', tone: 'warn' },
          { id: 'c_unit_gantt', type: 'gantt_timeline', title: '重点作业区段排期甘特图', colSpan: 12, metricKey: 'unit_gantt', groupBy: 'unit', tone: 'brand' },
        ],
      };
      await tx.run(
        `INSERT INTO project_dashboards (id, project_id, name, description, is_default, layout_json, created_by, updated_at)
         VALUES (?, ?, '造价结算与排期视图', '聚焦月度产值趋势、预付款抵扣与作业区段排期甘特图', 0, ?, ?, ?)`,
        [crypto.randomUUID(), projectId, JSON.stringify(costLayout), user.id, now],
      );

      // 4. 创建标段与里程碑骨架
      const secIdByCode = new Map<string, string>();
      for (const s of ds.sections) {
        const sid = crypto.randomUUID();
        secIdByCode.set(s.code, sid);
        const adv = calcAdvanceTotal(s.contractAmount, s.provisionalSum, ds.settings.settlementRates.advanceRate);
        await tx.run(
          `INSERT INTO sections (
            id, project_id, code, name, section_type, region_scope, contractor, pm_name, pm_phone,
            contract_amount, control_price, float_rate, provisional_sum, safety_fee, labor_fee,
            duration_months, duration_days, bond_amount, advance_amount, planned_start_date, planned_end_date, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            sid,
            projectId,
            s.code,
            s.name,
            s.sectionType,
            s.regionScope,
            s.contractor,
            s.pmName,
            s.pmPhone,
            s.contractAmount,
            s.controlPrice,
            s.floatRate,
            s.provisionalSum,
            s.safetyFee,
            s.laborFee,
            s.durationMonths,
            s.durationDays,
            s.bondAmount,
            adv,
            s.plannedStartDate,
            s.plannedEndDate,
            now,
          ],
        );
        if (s.sectionType === '施工') {
          for (const dim of ['unit', 'qty']) {
            for (const pct of ds.settings.milestonePercents) {
              await tx.run(
                `INSERT INTO milestones (id, project_id, section_id, dimension, target_percent, planned_date, status, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, '未到期', ?)`,
                [
                  crypto.randomUUID(),
                  projectId,
                  sid,
                  dim,
                  pct,
                  ds.offsetDate(Math.round(-30 + (pct / 100) * 160)),
                  now,
                ],
              );
            }
          }
        }
      }

      // 5. 创建清单字典
      const boqByCode = new Map<string, { id: string; unitPrice: number; name: string; spec: string; unit: string }>();
      for (const b of ds.boqItems) {
        const bid = crypto.randomUUID();
        boqByCode.set(b.code, { id: bid, unitPrice: b.unitPrice, name: b.name, spec: b.spec, unit: b.unit });
        await tx.run(
          `INSERT INTO boq_items (
            id, project_id, code, sort_no, category, name, spec, unit, unit_price, extra_fields_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            bid,
            projectId,
            b.code,
            b.sortNo,
            b.category,
            b.name,
            b.spec,
            b.unit,
            b.unitPrice,
            JSON.stringify({ std_material: b.std_material, supply_mode: b.supply_mode }),
            now,
          ],
        );
      }

      // 6. 创建作业区段、单元工程量明细及标段×清单基线汇总
      const baselineAcc = new Map<string, { sectionId: string; boqId: string; price: number; baseQty: number; doneQty: number }>();
      const unitIdByCode = new Map<string, string>();
      const settledStages = new Set(['已结算']);
      const activeDoneStages = new Set(['已结算', '已验收', '已完工']);

      for (const u of ds.units) {
        const uid = crypto.randomUUID();
        unitIdByCode.set(u.code, uid);
        const sid = secIdByCode.get(u.sectionCode) || null;
        let estAmount = 0;
        const unitQtyItems: Array<{ boqId: string; qty: number; price: number; amt: number }> = [];

        for (const [boqCode, qty] of Object.entries(u.qty)) {
          const item = boqByCode.get(boqCode);
          if (!item) continue;
          const amt = round2(qty * item.unitPrice);
          estAmount = round2(estAmount + amt);
          unitQtyItems.push({ boqId: item.id, qty, price: item.unitPrice, amt });

          if (sid) {
            const k = `${sid}:${item.id}`;
            const acc = baselineAcc.get(k) || { sectionId: sid, boqId: item.id, price: item.unitPrice, baseQty: 0, doneQty: 0 };
            acc.baseQty = round2(acc.baseQty + qty);
            if (activeDoneStages.has(u.stage)) acc.doneQty = round2(acc.doneQty + qty);
            else if (u.stage === '主体施工') acc.doneQty = round2(acc.doneQty + qty * 0.5);
            baselineAcc.set(k, acc);
          }
        }

        const isSettled = settledStages.has(u.stage) ? 1 : 0;
        await tx.run(
          `INSERT INTO work_units (
            id, project_id, section_id, code, name, region, drawing_no, estimated_amount,
            current_stage, stage_dates_json, is_settled, planned_start_date, planned_end_date,
            extra_fields_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            uid,
            projectId,
            sid,
            u.code,
            u.name,
            u.region,
            u.drawingNo,
            estAmount,
            u.stage,
            JSON.stringify(u.stage === '未开工' ? {} : { [u.stage]: ds.offsetDate(Math.min(u.end, 0)) }),
            isSettled,
            ds.offsetDate(u.start),
            ds.offsetDate(u.end),
            JSON.stringify({
              zone_area: u.zone_area,
              pipe_relocation: u.pipe_relocation,
              risk_level: u.risk_level,
            }),
            now,
            now,
          ],
        );

        for (const qItem of unitQtyItems) {
          await tx.run(
            `INSERT INTO unit_boq_quantities (id, project_id, work_unit_id, boq_item_id, quantity, unit_price, amount)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [crypto.randomUUID(), projectId, uid, qItem.boqId, qItem.qty, qItem.price, qItem.amt],
          );
        }
      }

      for (const acc of baselineAcc.values()) {
        await tx.run(
          `INSERT INTO boq_section_baselines (
            id, project_id, section_id, boq_item_id, unit_price, baseline_qty, baseline_amount, completed_qty, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            crypto.randomUUID(),
            projectId,
            acc.sectionId,
            acc.boqId,
            acc.price,
            acc.baseQty,
            round2(acc.baseQty * acc.price),
            acc.doneQty,
            now,
          ],
        );
      }

      // 7. 导入合同/违约条款库
      for (const c of ds.clauses) {
        await tx.run(
          `INSERT INTO project_clauses (id, project_id, clause_no, title, content, penalty_standard, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [crypto.randomUUID(), projectId, c.clauseNo, c.title, c.content, c.penaltyStandard, c.sortOrder],
        );
      }

      // 8. 创建已入账月度结算（S01 前两个月：ZN-A01 / ZN-A02 与 ZN-A03）
      const s01Id = secIdByCode.get('S01')!;
      const s01AdvTotal = calcAdvanceTotal(12800000, 800000, ds.settings.settlementRates.advanceRate);
      let s01Balance = s01AdvTotal;

      const settleBatches = [
        { month: ds.months[0], unitCodes: ['ZN-A01'] },
        { month: ds.months[1], unitCodes: ['ZN-A02', 'ZN-A03'] },
      ];

      for (const batch of settleBatches) {
        const items: Array<{ workUnitCode: string; boqCode: string; boqName: string; spec: string; unit: string; unitPrice: number; quantity: number; amount: number }> = [];
        for (const uCode of batch.unitCodes) {
          const uDef = ds.units.find((x) => x.code === uCode)!;
          for (const [bCode, qty] of Object.entries(uDef.qty)) {
            const bInfo = boqByCode.get(bCode)!;
            items.push({
              workUnitCode: uCode,
              boqCode: bCode,
              boqName: bInfo.name,
              spec: bInfo.spec,
              unit: bInfo.unit,
              unitPrice: bInfo.unitPrice,
              quantity: qty,
              amount: round2(qty * bInfo.unitPrice),
            });
          }
        }
        const qtyAmount = round2(items.reduce((s, x) => s + x.amount, 0));
        const pay = computeSettlementPayment(qtyAmount, 0, s01Balance, ds.settings.settlementRates);
        s01Balance = pay.balanceAfter;

        const mId = crypto.randomUUID();
        await tx.run(
          `INSERT INTO settlement_months (
            id, project_id, section_id, month, settle_type, status,
            qty_amount, allowance, output_value, payable_amount, advance_deduction, actual_pay,
            rates_snapshot_json, remark, created_by, created_at
          ) VALUES (?, ?, ?, ?, '实际', '已入账', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            mId,
            projectId,
            s01Id,
            batch.month,
            pay.qtyAmount,
            pay.allowance,
            pay.outputValue,
            pay.payableAmount,
            pay.advanceDeduction,
            pay.actualPay,
            JSON.stringify(ds.settings.settlementRates),
            `教学示例 ${batch.month} 期核定入账`,
            user.id,
            now,
          ],
        );
        for (const it of items) {
          await tx.run(
            `INSERT INTO settlement_items (
              id, project_id, settlement_month_id, work_unit_code, boq_code, boq_name, spec, unit, unit_price, quantity, amount
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              crypto.randomUUID(),
              projectId,
              mId,
              it.workUnitCode,
              it.boqCode,
              it.boqName,
              it.spec,
              it.unit,
              it.unitPrice,
              it.quantity,
              it.amount,
            ],
          );
        }
        for (const uCode of batch.unitCodes) {
          await tx.run('UPDATE work_units SET settled_month_id = ? WHERE id = ?', [mId, unitIdByCode.get(uCode)!]);
        }
      }

      // 9. 登记 9 类业务台账演示数据（含保函临期、待办逾期、工程变更、监理与违约通知书）
      const s02Id = secIdByCode.get('S02')!;
      const ledgerSeeds = [
        { sectionId: s01Id, type: 'contracts', no: 'HT-S01-2026', title: '一标段施工总承包合同已归档用印', status: '已生效', recordDate: ds.offsetDate(-88), dueDate: '', amount: 12800000, payload: {} },
        { sectionId: s02Id, type: 'contracts', no: 'HT-S02-2026', title: '二标段机电与智能化施工合同已归档', status: '已生效', recordDate: ds.offsetDate(-58), dueDate: '', amount: 9600000, payload: {} },
        { sectionId: s01Id, type: 'changes', no: 'BG-2026-001', title: 'A区核心区雨污管线避让改线设计变更', status: '已批准', recordDate: ds.offsetDate(-25), dueDate: '', amount: 185000, payload: { auditOpinion: '经四方会勘确认同意调整' } },
        { sectionId: s02Id, type: 'changes', no: 'BG-2026-002', title: 'C区能源站配电柜防雨等级提升变更申请', status: '待审批', recordDate: ds.offsetDate(-3), dueDate: ds.offsetDate(7), amount: 64000, payload: {} },
        { sectionId: s01Id, type: 'wage_accounts', no: 'GZ-S01', title: '一标段农民工工资专用账户托管核备', status: '正常托管', recordDate: ds.offsetDate(-80), dueDate: '', amount: 500000, payload: {} },
        { sectionId: s01Id, type: 'bonds', no: 'BH-S01-01', title: '一标段银行履约保函（临近到期提醒测试）', status: '有效', recordDate: ds.offsetDate(-85), dueDate: ds.offsetDate(5), amount: 1280000, payload: {} },
        { sectionId: s02Id, type: 'bonds', no: 'BH-S02-01', title: '二标段履约保函', status: '有效', recordDate: ds.offsetDate(-55), dueDate: ds.offsetDate(180), amount: 960000, payload: {} },
        { sectionId: s01Id, type: 'permits', no: 'XK-2026-01', title: '园区主干道占道破路及管线施工许可证', status: '有效', recordDate: ds.offsetDate(-82), dueDate: ds.offsetDate(120), amount: 0, payload: {} },
        { sectionId: null, type: 'meetings', no: 'HY-2026-06', title: '月度工程例会暨质量安全协调会', status: '已归档', recordDate: ds.offsetDate(-7), dueDate: '', amount: 0, payload: {} },
        { sectionId: s02Id, type: 'actions', no: 'DB-2026-03', title: '二标段甲供配电柜进场复检报告补交（逾期测试）', status: '办理中', recordDate: ds.offsetDate(-14), dueDate: ds.offsetDate(-2), amount: 0, payload: {} },
        {
          sectionId: s01Id,
          type: 'supervision',
          no: 'JL-TZ-2026-004',
          title: '关于 B 区南侧主通道深基坑支护规范整改的通知',
          status: '待回复',
          recordDate: ds.offsetDate(-4),
          dueDate: ds.offsetDate(3),
          amount: 0,
          payload: {
            noticeType: '监理通知书',
            clauseNo: '18.5',
            facts: '现场巡视发现 ZN-B02 区段局部基坑临边防护栏杆间距不足，夜间警示照明未全段开启。',
            requirement: '请一标段项目部于 3 日内完成防护加固与警示灯补设，并报监理复核签认。',
          },
        },
        {
          sectionId: s02Id,
          type: 'supervision',
          no: 'WY-TZ-2026-001',
          title: '关于 C 区智能化设备未报验擅自进场的违约处理通知',
          status: '已签发',
          recordDate: ds.offsetDate(-1),
          dueDate: ds.offsetDate(5),
          amount: 3000,
          payload: {
            noticeType: '违约通知书',
            clauseNo: '21.3',
            facts: '二标段在 ZN-C01 区段未经监理进场报验审核即组织设备安装，违反合同第 21.3 条约定。',
            requirement: '立即暂停该批次设备后续接线，补全出厂合格证与抽检报告报验；依约核扣违约金 3,000 元。',
          },
        },
        { sectionId: s01Id, type: 'settlement_docs', no: 'JS-ZL-01', title: '一标段前期已结算区段竣工图与签认单归档', status: '已归档', recordDate: ds.offsetDate(-10), dueDate: '', amount: 0, payload: {} },
      ];

      for (const l of ledgerSeeds) {
        await tx.run(
          `INSERT INTO ledger_records (
            id, project_id, section_id, resource_type, title, record_no, status,
            record_date, due_date, amount, payload_json, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            crypto.randomUUID(),
            projectId,
            l.sectionId,
            l.type,
            l.title,
            l.no,
            l.status,
            l.recordDate,
            l.dueDate,
            l.amount,
            JSON.stringify(l.payload),
            user.id,
            now,
            now,
          ],
        );
      }
    });

    // 同步里程碑实时达成状态
    await syncMilestonesInternal(ctx, projectId);

    // 幂等补齐 v0.2.0~v0.6.0 全模块教学示例数据
    await seedDemoEnhancedModules(ctx, projectId, user.id, ds);

    await writeAuditLog(ctx.db, {
      projectId,
      userId: user.id,
      action: 'DEMO_SEED',
      resourceType: 'project',
      resourceId: projectId,
      summary: `一键生成教学示例项目 [${projectCode}]`,
    });

    return { ok: true, data: { id: projectId, code: projectCode, name: ds.project.name, alreadyExists: false } };
  });
}

/**
 * 幂等补齐教学示例项目在 v0.2.0~v0.6.0 新增模块中的完整演示内容
 */
export async function seedDemoEnhancedModules(
  ctx: AppContext,
  projectId: string,
  userId: string,
  ds = getDemoDataset(),
): Promise<string[]> {
  const filled: string[] = [];
  const now = nowTimestamp();
  const today = new Date().toISOString().slice(0, 10);

  const sections = await ctx.db.query<{ id: string; code: string; name: string }>(
    'SELECT id, code, name FROM sections WHERE project_id = ? ORDER BY code ASC',
    [projectId],
  );
  const s01 = sections.find((s) => s.code === 'S01') || sections[0];
  const s02 = sections.find((s) => s.code === 'S02') || sections[1] || s01;

  // 1) 项目设置补齐 watermark 与 planning
  const projRow = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [projectId]);
  const curSettings = JSON.parse(projRow?.settings_json || '{}') as ProjectSettings;
  let settingsChanged = false;
  if (!curSettings.planning?.methodParams) {
    curSettings.planning = ds.settings.planning;
    settingsChanged = true;
  }
  if (!curSettings.watermark?.extraFieldKeys?.length) {
    curSettings.watermark = ds.settings.watermark;
    settingsChanged = true;
  }
  if (settingsChanged) {
    await ctx.db.run('UPDATE projects SET settings_json = ?, updated_at = ? WHERE id = ?', [
      JSON.stringify(curSettings),
      now,
      projectId,
    ]);
    filled.push('settings_v06');
  }

  // 2) 总览驾驶舱追加第 10 类「序时进度警戒线」卡片
  const dash = await ctx.db.queryOne<{ id: string; layout_json: string }>(
    'SELECT id, layout_json FROM project_dashboards WHERE project_id = ? AND is_default = 1',
    [projectId],
  );
  if (dash) {
    const layout = JSON.parse(dash.layout_json || '{"version":1,"widgets":[]}') as DashboardLayout;
    if (!layout.widgets.some((w) => w.type === 'schedule_curve')) {
      layout.widgets.push({
        id: 'w_schedule_curve',
        type: 'schedule_curve',
        title: '序时进度警戒线（计划 / 实际 / 警戒线）',
        colSpan: 12,
        metricKey: 'schedule_curve',
        tone: 'brand',
      });
      await ctx.db.run('UPDATE project_dashboards SET layout_json = ?, updated_at = ? WHERE id = ?', [
        JSON.stringify(layout),
        now,
        dash.id,
      ]);
      filled.push('dashboard_schedule_curve');
    }
  }

  // 3) 补齐作业区段阶段日期与进度流水
  const logCnt = await ctx.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM unit_progress_logs WHERE project_id = ?', [projectId]);
  if (Number(logCnt?.cnt || 0) === 0) {
    const units = await ctx.db.query<{ id: string; code: string; current_stage: string }>(
      'SELECT id, code, current_stage FROM work_units WHERE project_id = ? ORDER BY code ASC',
      [projectId],
    );
    for (const u of units) {
      const uDef = ds.units.find((x) => x.code === u.code);
      if (!uDef || u.current_stage === '未开工') continue;
      const startStr = ds.offsetDate(uDef.start);
      const endStr = ds.offsetDate(Math.min(uDef.end, 0));
      const stageDates: Record<string, string> = {
        施工准备: startStr,
        主体施工: ds.offsetDate(Math.round((uDef.start + Math.min(uDef.end, 0)) / 2)),
      };
      stageDates[u.current_stage] = endStr;
      await ctx.db.run('UPDATE work_units SET stage_dates_json = ? WHERE id = ?', [JSON.stringify(stageDates), u.id]);
      await ctx.db.run(
        `INSERT INTO unit_progress_logs (id, project_id, work_unit_id, from_stage, to_stage, is_reset, team_name, remark, operator_id, created_at)
         VALUES (?, ?, ?, '未开工', ?, 0, '示例施工队', '教学示例进度推进记录', ?, ?)`,
        [crypto.randomUUID(), projectId, u.id, u.current_stage, userId, `${endStr} 10:00:00`],
      );
    }
    filled.push('progress_logs');
  }

  // 4) 文档与签章中心 2.0：2 套通用 HTML 模板 + 2 枚示例透明 PNG 电子章 + 1 份带 VER- 核验码演示件
  const tplCnt = await ctx.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM doc_templates WHERE project_id = ?', [projectId]);
  let demoTplId = '';
  let demoSealId = '';
  if (Number(tplCnt?.cnt || 0) === 0) {
    demoTplId = crypto.randomUUID();
    const tpl2Id = crypto.randomUUID();
    const contactHtml = `<div style="font-family:SimSun,serif;padding:28px;line-height:1.8">
      <h2 style="text-align:center">工程工作联系单</h2>
      <p><strong>项目名称：</strong>{{project.name}} &nbsp;&nbsp; <strong>文号：</strong>{{doc.no}}</p>
      <p><strong>涉及标段：</strong>{{section.name}}</p>
      <div style="border:1px solid #333;padding:14px;min-height:120px">{{custom.content}}</div>
      <p style="margin-top:40px;text-align:right">发包单位盖章：{{%seal:owner}}</p>
    </div>`;
    const changeHtml = `<div style="font-family:SimSun,serif;padding:28px;line-height:1.8">
      <h2 style="text-align:center">工程变更审核签认单</h2>
      <p><strong>项目名称：</strong>{{project.name}} &nbsp;&nbsp; <strong>变更金额：</strong>{{ledger.amount}} 元</p>
      <p><strong>审核事项：</strong>{{ledger.title}}</p>
      <p style="margin-top:40px;text-align:right">审核盖章：{{%seal:owner}}</p>
    </div>`;
    await ctx.db.run(
      `INSERT INTO doc_templates (id, project_id, name, category, biz_type, format, description, html_content, fields_schema_json, seal_slots_json, tags_json, version, is_active, created_by, created_at, updated_at)
       VALUES (?, ?, '通用工程工作联系单（示例）', '工作联系', 'section', 'html', '教学示例标准 A4 联系单模板，支持盖章工坊与防伪核验', ?, ?, ?, ?, 1, 1, ?, ?, ?)`,
      [
        demoTplId,
        projectId,
        contactHtml,
        JSON.stringify([
          { placeholder: 'project.name', label: '项目名称', sourcePath: 'project.name' },
          { placeholder: 'section.name', label: '涉及标段', sourcePath: 'section.name' },
          { placeholder: 'custom.content', label: '联系内容', sourcePath: '', defaultValue: '请按最新审核图纸推进本阶段施工作业并做好隐蔽验收记录。' },
        ]),
        JSON.stringify([{ code: 'owner', label: '建设单位用章', widthMm: 40, heightMm: 40 }]),
        JSON.stringify(['联系单', 'A4', '示例']),
        userId,
        now,
        now,
      ],
    );
    await ctx.db.run(
      `INSERT INTO doc_templates (id, project_id, name, category, biz_type, format, description, html_content, fields_schema_json, seal_slots_json, tags_json, version, is_active, created_by, created_at, updated_at)
       VALUES (?, ?, '工程变更审核签认单（示例）', '变更签认', 'ledger', 'html', '用于工程变更审核签认与用章留痕', ?, ?, ?, ?, 1, 1, ?, ?, ?)`,
      [
        tpl2Id,
        projectId,
        changeHtml,
        JSON.stringify([
          { placeholder: 'project.name', label: '项目名称', sourcePath: 'project.name' },
          { placeholder: 'ledger.title', label: '变更事项', sourcePath: 'ledger.title' },
          { placeholder: 'ledger.amount', label: '变更金额', sourcePath: 'ledger.amount' },
        ]),
        JSON.stringify([{ code: 'owner', label: '审核单位用章', widthMm: 40, heightMm: 40 }]),
        JSON.stringify(['变更', '签认', '示例']),
        userId,
        now,
        now,
      ],
    );
    filled.push('doc_templates');
  }

  const sealCnt = await ctx.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM doc_seals WHERE project_id = ?', [projectId]);
  if (Number(sealCnt?.cnt || 0) === 0) {
    demoSealId = crypto.randomUUID();
    const seal2Id = crypto.randomUUID();
    const s1Put = await ctx.storage.putObject(projectId, 'doc_seal', `${demoSealId}.png`, DEMO_SEAL_PNG, 'image/png');
    const s2Put = await ctx.storage.putObject(projectId, 'doc_seal', `${seal2Id}.png`, DEMO_SEAL_PNG, 'image/png');
    await ctx.db.run(
      `INSERT INTO doc_seals (id, project_id, name, owner_org, seal_type, storage_driver, storage_key, width_mm, height_mm, allowed_roles_json, require_confirm, is_active, created_by, created_at, updated_at)
       VALUES (?, ?, '建设单位项目部示例章', '某科技园区建设发展有限公司', '项目章', ?, ?, 40, 40, ?, 1, 1, ?, ?, ?)`,
      [demoSealId, projectId, s1Put.driver, s1Put.storageKey, JSON.stringify(['owner_admin', 'owner_staff']), userId, now, now],
    );
    await ctx.db.run(
      `INSERT INTO doc_seals (id, project_id, name, owner_org, seal_type, storage_driver, storage_key, width_mm, height_mm, allowed_roles_json, require_confirm, is_active, created_by, created_at, updated_at)
       VALUES (?, ?, '监理项目部示例章', '某工程咨询监理有限公司', '监理章', ?, ?, 38, 38, ?, 1, 1, ?, ?, ?)`,
      [seal2Id, projectId, s2Put.driver, s2Put.storageKey, JSON.stringify(['owner_admin', 'supervisor']), userId, now, now],
    );
    filled.push('doc_seals');
  }

  const genCnt = await ctx.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM doc_generations WHERE project_id = ?', [projectId]);
  if (Number(genCnt?.cnt || 0) === 0 && demoTplId && demoSealId) {
    const genId = crypto.randomUUID();
    const verifyCode = `VER-${today.replace(/-/g, '')}-DEMO01`;
    const renderedHtml = `<div style="font-family:SimSun,serif;padding:28px;line-height:1.8"><h2 style="text-align:center">工程工作联系单（已签发示例）</h2><p>文号：LXD-2026-001 | 核验码：${verifyCode}</p><p>涉及标段：${s01?.name || '一标段'}</p><p>内容：请按周度滚动计划加快隐蔽工程报验并完善现场影像水印归档。</p></div>`;
    const htmlBuf = Buffer.from(renderedHtml, 'utf8');
    const docPut = await ctx.storage.putObject(projectId, 'doc_gen', `${genId}.html`, htmlBuf, 'text/html');
    const sha256 = crypto.createHash('sha256').update(htmlBuf).digest('hex');
    await ctx.db.run(
      `INSERT INTO doc_generations (id, project_id, section_id, template_id, template_name, template_version, format, doc_no, title, biz_type, biz_id, file_name, storage_driver, storage_key, seal_ids_json, verify_code, status, snapshot_json, rendered_html, file_sha256, created_by, created_at)
       VALUES (?, ?, ?, ?, '通用工程工作联系单（示例）', 1, 'html', 'LXD-2026-001', '关于加快隐蔽报验与资料归档的工作联系单', 'section', ?, 'LXD-2026-001.html', ?, ?, ?, ?, 'issued', '{}', ?, ?, ?, ?)`,
      [genId, projectId, s01?.id || null, demoTplId, s01?.id || '', docPut.driver, docPut.storageKey, JSON.stringify([demoSealId]), verifyCode, renderedHtml, sha256, userId, now],
    );
    filled.push('doc_generations');
  }

  // 5) 日报速报、单元卡点与内置定时任务示例
  const drCnt = await ctx.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM daily_reports WHERE project_id = ?', [projectId]);
  if (Number(drCnt?.cnt || 0) === 0 && s01) {
    await ctx.db.run(
      `INSERT INTO daily_reports (id, project_id, section_id, report_date, progress_summary, next_plan, issue_note, weather_note, metrics_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, '一标段今日完成 ZN-B02 区段支护检查与管沟开挖 35m，施工安全受控。', '明日组织检查井垫层浇筑与管材进场报验。', '局部支护临边防护已通知班组立即补齐。', '晴 22~28℃', '{}', ?, ?, ?)`,
      [crypto.randomUUID(), projectId, s01.id, today, userId, now, now],
    );
    filled.push('daily_reports');
  }

  const issueCnt = await ctx.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM unit_issues WHERE project_id = ?', [projectId]);
  if (Number(issueCnt?.cnt || 0) === 0) {
    const unitRows = await ctx.db.query<{ id: string; code: string; name: string; section_id: string | null }>(
      'SELECT id, code, name, section_id FROM work_units WHERE project_id = ?',
      [projectId],
    );
    const pick = (code: string) => unitRows.find((u) => u.code === code);
    const b02 = pick('ZN-B02');
    const c02 = pick('ZN-C02');
    const a04 = pick('ZN-A04');
    const issueSeeds = [
      { u: b02, sec: s01?.id || null, cat: '管线迁改', sev: '高', title: 'B区主通道地下旧管线交叉待确认改线标高', status: '待处理', party: '设计/权属单位', res: '' },
      { u: c02, sec: s02?.id || null, cat: '材料到货', sev: '中', title: 'C区能源站配电柜防雨组件复检排队', status: '跟进中', party: '机电供应方', res: '' },
      { u: a04, sec: s01?.id || null, cat: '现场协调', sev: '低', title: 'A区西侧临时围挡夜间反光条补全', status: '已闭环', party: '一标段项目部', res: '已完成加固并复核拍照归档' },
    ];
    for (const is of issueSeeds) {
      await ctx.db.run(
        `INSERT INTO unit_issues (id, project_id, section_id, work_unit_id, work_unit_code, work_unit_name, category, severity, title, description, owner_party, status, resolution, reported_by, closed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '教学示例卡点记录，用于演示就绪度联动与闭环追踪', ?, ?, ?, ?, ?, ?, ?)`,
        [
          crypto.randomUUID(),
          projectId,
          is.u?.section_id || is.sec,
          is.u?.id || null,
          is.u?.code || '',
          is.u?.name || '',
          is.cat,
          is.sev,
          is.title,
          is.party,
          is.status,
          is.res,
          userId,
          is.status === '已闭环' ? now : '',
          now,
          now,
        ],
      );
    }
    filled.push('unit_issues');
  }

  const stCnt = await ctx.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM scheduled_tasks WHERE project_id = ?', [projectId]);
  if (Number(stCnt?.cnt || 0) === 0) {
    const t1 = crypto.randomUUID();
    await ctx.db.run(
      `INSERT INTO scheduled_tasks (id, project_id, name, task_type, schedule_kind, run_time, weekdays_json, day_of_month, run_date, recipient_mode, recipient_roles_json, prompt, enabled, owner_user_id, owner_name, owner_role, owner_scopes_json, last_run_slot, last_run_at, last_status, last_summary, created_at, updated_at)
       VALUES (?, ?, '工作日日报简讯汇总（示例）', 'daily_brief', 'workdays', '18:00', '[]', 1, '', 'self', '[]', '', 0, ?, '系统管理员', 'owner_admin', '["ALL"]', '', ?, 'ok', '示例试跑完成', ?, ?)`,
      [t1, projectId, userId, now, now, now],
    );
    await ctx.db.run(
      `INSERT INTO scheduled_tasks (id, project_id, name, task_type, schedule_kind, run_time, weekdays_json, day_of_month, run_date, recipient_mode, recipient_roles_json, prompt, enabled, owner_user_id, owner_name, owner_role, owner_scopes_json, last_run_slot, last_run_at, last_status, last_summary, created_at, updated_at)
       VALUES (?, ?, '每周一到期提醒巡查（示例）', 'due_reminder', 'weekly', '08:30', '[1]', 1, '', 'self', '[]', '', 0, ?, '系统管理员', 'owner_admin', '["ALL"]', '', '', '', '', ?, ?)`,
      [crypto.randomUUID(), projectId, userId, now, now],
    );
    await ctx.db.run(
      `INSERT INTO scheduled_task_logs (id, project_id, task_id, task_name, task_type, trigger_source, ok, summary, output_preview, error_msg, duration_ms, created_at)
       VALUES (?, ?, ?, '工作日日报简讯汇总（示例）', 'daily_brief', 'manual', 1, '教学示例试跑：汇总 1 个已报标段 / 1 个未报标段', '【教学示例】S01 今日已上报速报，S02 尚未提交。', '', 42, ?)`,
      [crypto.randomUUID(), projectId, t1, now],
    );
    filled.push('scheduled_tasks');
  }

  // 6) 三层权限自定义角色示例、反馈工单与外部同步模板
  const roleCnt = await ctx.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM project_custom_roles WHERE project_id = ?', [projectId]);
  if (Number(roleCnt?.cnt || 0) === 0) {
    await ctx.db.run(
      `INSERT INTO project_custom_roles (id, project_id, role_code, role_name, description, created_at)
       VALUES (?, ?, 'cost_auditor', '造价审核员（示例）', '可查阅清单、台账与月度结算，负责核验造价与变更测算', ?)`,
      [crypto.randomUUID(), projectId, now],
    );
    await ctx.db.run(
      `INSERT INTO project_role_permissions (id, project_id, role_code, permissions_json, updated_at)
       VALUES (?, ?, 'cost_auditor', ?, ?)`,
      [
        crypto.randomUUID(),
        projectId,
        JSON.stringify({
          dashboard: { read: true, write: false },
          boq: { read: true, write: false },
          ledger: { read: true, write: false },
          milestones: { read: true, write: false },
          progress: { read: true, write: false },
          settlement: { read: true, write: true },
          notice: { read: true, write: false },
          admin: { read: false, write: false },
        }),
        now,
      ],
    );
    filled.push('custom_roles');
  }

  const fbCnt = await ctx.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM user_feedback WHERE project_id = ?', [projectId]);
  if (Number(fbCnt?.cnt || 0) === 0) {
    await ctx.db.run(
      `INSERT INTO user_feedback (id, project_id, feedback_no, category, module_name, priority, title, description, page_path, attachment_ids_json, status, reply_text, replied_by, replied_at, created_by, created_by_name, created_at, updated_at)
       VALUES (?, ?, ?, '功能建议', '施工规划', '中', '希望支持把 AI 规划师草案导出给参建各方评审', '教学示例反馈工单（待受理状态）', '/planning', '[]', '待受理', '', '', '', ?, '系统管理员', ?, ?)`,
      [crypto.randomUUID(), projectId, `FB-${today.replace(/-/g, '')}-D001`, userId, now, now],
    );
    await ctx.db.run(
      `INSERT INTO user_feedback (id, project_id, feedback_no, category, module_name, priority, title, description, page_path, attachment_ids_json, status, reply_text, replied_by, replied_at, created_by, created_by_name, created_at, updated_at)
       VALUES (?, ?, ?, '使用疑问', '文档与签章', '低', '如何在多页验收单上加盖骑缝章？', '教学示例反馈工单（已解决状态）', '/docs', '[]', '已解决', '进入可视化盖章工坊后，点击右侧印章并勾选「多页右侧骑缝章」即可自动按页切片导出 PDF。', '系统管理员', ?, ?, '系统管理员', ?, ?)`,
      [crypto.randomUUID(), projectId, `FB-${today.replace(/-/g, '')}-D002`, now, userId, now, now],
    );
    filled.push('user_feedback');
  }

  const scCnt = await ctx.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM external_sync_connectors WHERE project_id = ?', [projectId]);
  if (Number(scCnt?.cnt || 0) === 0 && s01) {
    await ctx.db.run(
      `INSERT INTO external_sync_connectors (id, project_id, section_id, name, connector_type, webhook_url, encrypted_token, sheet_name, header_map_json, sync_target, enabled, last_status, last_summary, created_by, created_at, updated_at)
       VALUES (?, ?, ?, '外部云表格进度同步（示例模板·未启用）', 'wps_airscript', 'https://example.com/webhook/demo-sheet', '', '周度进度填报', ?, 'unit_progress', 0, '', '示例配置模板，填写真实地址与 Token 后启用', ?, ?, ?)`,
      [
        crypto.randomUUID(),
        projectId,
        s01.id,
        JSON.stringify({ unitCode: '单元编码', stage: '最新阶段', progressNote: '现场说明' }),
        userId,
        now,
        now,
      ],
    );
    filled.push('external_sync');
  }

  // 7) 通用施工规划 WBS 基准计划（S01 流水施工法 + S02 关键路径法）
  const planCnt = await ctx.db.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM plan_batches WHERE project_id = ?', [projectId]);
  if (Number(planCnt?.cnt || 0) === 0) {
    const skills = await listProjectPlanningSkills(ctx, projectId);
    const flowSkill = skills.find((s) => s.id === 'skill_flow_municipal') || skills[0];
    const cpmSkill = skills.find((s) => s.id === 'skill_cpm_mep_smart') || skills[0];
    const params = ds.settings.planning!.methodParams!;

    if (s01) {
      const p1 = await buildProjectPlanningProfile(ctx, projectId, ['ALL'], s01.id);
      const { draft: d1 } = buildLocalSkillDraft(p1, flowSkill, params, { sectionId: s01.id, planLevel: 'phase' });
      await applyPlanningDraftInternal(ctx, projectId, userId, ['ALL'], { draft: d1, sectionId: s01.id, lockAsBaseline: true, methodParams: params });
    }
    if (s02 && s02.id !== s01?.id) {
      const p2 = await buildProjectPlanningProfile(ctx, projectId, ['ALL'], s02.id);
      const { draft: d2 } = buildLocalSkillDraft(p2, cpmSkill, params, { sectionId: s02.id, planLevel: 'phase' });
      await applyPlanningDraftInternal(ctx, projectId, userId, ['ALL'], { draft: d2, sectionId: s02.id, lockAsBaseline: true, methodParams: params });
    }
    filled.push('planning_wbs');
  }

  return filled;
}
