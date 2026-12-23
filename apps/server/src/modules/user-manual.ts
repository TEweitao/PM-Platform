/**
 * @module server/modules/user-manual
 * @description 内置通用开源版交互式使用手册检索引擎（零特定行业/地域硬编码，结合调用者 RBAC 实时给出权限提示）。
 */

import type { FastifyInstance } from 'fastify';
import type { ManualSearchResponse, ModuleKey, ProjectAccessContext } from '@pmp/shared';
import { requireProjectModule, type AppContext } from '../core/context.js';

interface ManualChapter {
  id: string;
  title: string;
  keywords: string[];
  relatedModules: ModuleKey[];
  sections: Array<{ heading: string; content: string }>;
}

const MANUAL_CHAPTERS: ManualChapter[] = [
  {
    id: 'ch01',
    title: '1. 多项目建项与初始化',
    keywords: ['建项', '新建项目', '示例', '初始化', '向导', '多项目'],
    relatedModules: ['dashboard'],
    sections: [
      {
        heading: '快速体验与空白建项',
        content: '首次部署访问 /setup 完成管理员初始化；进入项目门户后可一键加载脱敏教学示例项目，或通过 4 步新建项目向导自由定义作业单元称呼、标段称呼、施工阶段与结算比例。',
      },
    ],
  },
  {
    id: 'ch02',
    title: '2. 动态字段与 Excel 智能导入',
    keywords: ['导入', 'excel', '模板', '字段', '映射', '清单', 'boq'],
    relatedModules: ['boq'],
    sections: [
      {
        heading: '自定义扩展字段与模板导出',
        content: '在项目设置或单元清单页面可随时新增 text/number/money/select/date/boolean 等扩展字段。系统按当前字段实时生成 .xlsx 示例模板，导入现有表格时支持自动识别列映射并将未知列一键注册为扩展字段。',
      },
    ],
  },
  {
    id: 'ch03',
    title: '3. 总览驾驶舱与 AI 编排',
    keywords: ['看板', '总览', '驾驶舱', '卡片', '图表', '手机', 'pwa'],
    relatedModules: ['dashboard'],
    sections: [
      {
        heading: '正交可编排看板与移动端驾驶舱',
        content: '总览支持 9 类可视化组件与动态查询口径组合，可通过卡片工作室所见即所得新建或使用自然语言 Agent 一键生成/重排。手机端（<=760px）自动切换专属首屏 Hero 驾驶舱并支持 PWA 添加到主屏幕。',
      },
    ],
  },
  {
    id: 'ch04',
    title: '4. 作业单元、批量筛选与图纸档案',
    keywords: ['批量筛选', '图纸', 'zip', '放大', '旋转', '一图一档', '交付档案', '导出'],
    relatedModules: ['boq'],
    sections: [
      {
        heading: '批量作业与全屏图纸查看器',
        content: '搜索框支持多编号分隔，点击“批量筛选”可粘贴 Excel 多行编码去重匹配；勾选后支持导出双工作表 Excel、CSV 与图纸 ZIP。图纸查看器支持 25 倍缩放、90° 旋转、快捷键（+/- / 0 / R / Esc）及双指捏合。详情抽屉支持导出“一图一档”JSON 电子交付档案。',
      },
    ],
  },
  {
    id: 'ch05',
    title: '5. 登记中心、附件与变更造价测算',
    keywords: ['台账', '合同', '保函', '许可', '监理', '通知书', '变更', '测算', '附件'],
    relatedModules: ['ledger'],
    sections: [
      {
        heading: '三档监理通知与变更前置测算',
        content: '登记中心覆盖合同、变更、工资账户、保函、许可、会议、待办、监理与结算资料 9 类台账，编辑抽屉支持直接上传与管理附件。监理记录支持三档自适应表单与多标段联合通知；工程变更内置按基线/清单单价自动测算增减净额及重大变更标识。',
      },
    ],
  },
  {
    id: 'ch06',
    title: '6. 施工进度与现场照片工程水印',
    keywords: ['进度', '推进', '重置', '照片', '影像', '水印', 'gps', '定位', 'logo'],
    relatedModules: ['progress'],
    sections: [
      {
        heading: '水印配置与影像自动压印',
        content: '在项目设置「照片水印配置」页签可选择 5 套通用工程牌样式、上传压缩 Logo、配置防伪短码与红章，并动态绑定作业单元自定义字段。进度页面上传现场照片时自动获取可选 GPS 坐标并压印水印后归档。',
      },
    ],
  },
  {
    id: 'ch07',
    title: '7. 月度结算逐项核验与防重入账',
    keywords: ['结算', '月结', '核验', '预付款', '抵扣', 'csv', '重复'],
    relatedModules: ['settlement'],
    sections: [
      {
        heading: '上传核验与服务端重算',
        content: '上传月结明细 Excel 后服务端自动比对清单编码、标段基线单价、名称/单位/规格、合价勾稽、标段归属与重复结算状态；存在错误或重复月份时自动拦截入账，通过后按项目可配置比例重算并回写已结算标记。',
      },
    ],
  },
  {
    id: 'ch08',
    title: '8. 文档模板与电子签章中心 2.0',
    keywords: ['文档', '模板', 'word', 'docx', 'xlsx', '盖章', '印章', '电子章', '骑缝章', 'pin', '防伪', '作废', 'pdf'],
    relatedModules: ['notice'],
    sections: [
      {
        heading: '可视化盖章工坊、骑缝章 PDF 与防伪核验',
        content: '支持导入 Word/Excel/HTML 模板并智能解析分类与标签；电子章支持去白底抠红章、在线矢量制章、标段/用户白名单及独立 PIN 口令解锁。在全屏三栏盖章工坊可自由拖拽、缩放、微旋并一键添加多页右侧骑缝章，使用 pdf-lib 离线导出真实盖章 PDF；签发自动生成 VER- 防伪核验码并支持查验与作废留痕。',
      },
    ],
  },
  {
    id: 'ch09',
    title: '9. 到期提醒、项目日报与定时调度',
    keywords: ['提醒', '预警', '日报', '速报', '卡点', '闭环', '定时任务', '调度'],
    relatedModules: ['dashboard', 'progress'],
    sections: [
      {
        heading: '五段式日报与周期自动化推送',
        content: '统一聚合合同、保函、许可、待办与里程碑 5 大类到期预警；在「日报与调度」页面可填报标段每日速报、追踪单元问题卡点闭环、一键生成五段式项目日报，并配置每日/工作日/每周/每月/单次定时任务（含经安全护栏校验的无头只读 AI 巡检指令）。',
      },
    ],
  },
  {
    id: 'ch10',
    title: '10. 开放 API、精细权限与反馈工单',
    keywords: ['api', 'key', '密钥', '监控', '权限', '角色', '自定义角色', '微调', '反馈', '工单'],
    relatedModules: ['admin'],
    sections: [
      {
        heading: '多租户 API Key 与三层权限治理',
        content: '全标段管理员可在项目后台颁发只读/读写、指定标段范围与限流的多租户 API Key，对接 /api/agent/v1/* 外部协同生态并查看调用监控。权限支持内置角色 + 自定义角色 + 单用户模块级 grant/revoke 特例覆写（非全标段用户强制禁用后台管理）。遇问题可在「手册与反馈」或 AI 助手内提交反馈工单。',
      },
    ],
  },
];

const SYNONYMS: string[][] = [
  ['印章', '电子章', '盖章', '骑缝章', 'pin', '防伪', '作废'],
  ['月结', '结算', '核验', '预付款', '抵扣'],
  ['水印', '拍照', '照片', '影像', 'gps'],
  ['权限', '角色', '看不到', '无权', '微调', '自定义角色'],
  ['api', '密钥', 'key', '对接', 'agent'],
  ['日报', '速报', '卡点', '提醒', '定时任务'],
];

function expandTerms(rawQuery: string): string[] {
  const clean = rawQuery.trim().toLowerCase();
  if (!clean) return [];
  const terms = new Set<string>(clean.split(/[\s,，。、；;：:？?！!]+/).filter(Boolean));
  for (let i = 0; i < clean.length - 1; i += 1) {
    terms.add(clean.slice(i, i + 2));
  }
  for (const grp of SYNONYMS) {
    if (grp.some((w) => clean.includes(w))) {
      grp.forEach((w) => terms.add(w));
    }
  }
  return Array.from(terms).filter((t) => t.length >= 1);
}

function buildModuleAccessHint(mods: ModuleKey[], access: ProjectAccessContext): { hasAccess: boolean; hint: string } {
  const isAll = access.sectionScopes.includes('ALL');
  const scopeText = isAll ? '全项目标段' : `受限标段(${access.sectionScopes.join(',')})`;
  if (mods.length === 0) {
    return { hasAccess: true, hint: `通用功能（当前角色：${access.roleCode}，范围：${scopeText}）` };
  }
  const missing = mods.filter((m) => !access.permissions[m]?.read);
  if (missing.length === 0) {
    const canWrite = mods.some((m) => access.permissions[m]?.write);
    return {
      hasAccess: true,
      hint: `您当前账号（${access.roleCode}，${scopeText}）已开通访问权限${canWrite ? '（支持读写操作）' : '（当前为只读）'}。`,
    };
  }
  return {
    hasAccess: false,
    hint: `权限提示：相关模块 [${missing.join(', ')}] 当前账号（${access.roleCode}，${scopeText}）未开通读权限；如需开通请联系项目管理员调整角色或单用户权限微调。`,
  };
}

/** 进程内执行手册检索（供 HTTP 路由与 AI Tool 复用） */
export function searchUserManual(
  access: ProjectAccessContext,
  opts: { q?: string; chapter?: string },
): ManualSearchResponse {
  const chaptersSummary = MANUAL_CHAPTERS.map((c) => ({
    id: c.id,
    title: c.title,
    keywords: c.keywords,
    relatedModules: c.relatedModules,
  }));
  const isAll = access.sectionScopes.includes('ALL');
  const globalHint = `当前身份：${access.roleCode} ｜ 数据范围：${isAll ? '全部标段' : '受限标段'}`;

  if (opts.chapter) {
    const ch = MANUAL_CHAPTERS.find((c) => c.id === opts.chapter);
    if (ch) {
      const ac = buildModuleAccessHint(ch.relatedModules, access);
      return {
        mode: 'chapter',
        accessHint: globalHint,
        chapters: chaptersSummary,
        sections: ch.sections.map((s) => ({
          chapterId: ch.id,
          chapterTitle: ch.title,
          heading: s.heading,
          content: s.content,
          hasAccess: ac.hasAccess,
          accessHint: ac.hint,
        })),
      };
    }
  }

  const query = String(opts.q || '').trim();
  if (!query) {
    return {
      mode: 'toc',
      accessHint: globalHint,
      chapters: chaptersSummary,
      sections: MANUAL_CHAPTERS.map((ch) => {
        const ac = buildModuleAccessHint(ch.relatedModules, access);
        return {
          chapterId: ch.id,
          chapterTitle: ch.title,
          heading: ch.sections[0].heading,
          content: ch.sections[0].content,
          hasAccess: ac.hasAccess,
          accessHint: ac.hint,
        };
      }),
    };
  }

  const terms = expandTerms(query);
  const scored = MANUAL_CHAPTERS.map((ch) => {
    const hay = `${ch.title} ${ch.keywords.join(' ')} ${ch.sections.map((s) => `${s.heading} ${s.content}`).join(' ')}`.toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (ch.keywords.some((k) => k.toLowerCase().includes(t))) score += 5;
      if (ch.title.toLowerCase().includes(t)) score += 4;
      if (hay.includes(t)) score += 1;
    }
    return { ch, score };
  })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4);

  const sections = scored.map(({ ch }) => {
    const ac = buildModuleAccessHint(ch.relatedModules, access);
    return {
      chapterId: ch.id,
      chapterTitle: ch.title,
      heading: ch.sections[0].heading,
      content: ch.sections[0].content.slice(0, 1200),
      hasAccess: ac.hasAccess,
      accessHint: ac.hint,
    };
  });

  return {
    mode: 'search',
    accessHint: globalHint,
    chapters: chaptersSummary,
    sections,
  };
}

export function registerUserManualRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/v1/projects/:projectId/manual', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;
    const q = req.query as { q?: string; chapter?: string };
    return { ok: true, data: searchUserManual(auth.access, q) };
  });
}
