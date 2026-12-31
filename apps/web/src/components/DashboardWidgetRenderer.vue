<script setup lang="ts">
/**
 * @component DashboardWidgetRenderer
 * @description 正交化看板组件统一渲染器：
 * 同时支持传统 preset metricKey 与动态 WidgetQueryResult，零重型依赖渲染 9 类多元表达及细粒度样式切换。
 */
import { computed, ref } from 'vue';
import type { DashboardWidgetConfig, ScheduleCurvePayload, WidgetQueryResult } from '@pmp/shared';

export interface DashboardMetricsPayload {
  kpis: Record<string, { value: number; unit: string; sub: string }>;
  sectionMetrics: Array<{
    sectionId: string;
    code: string;
    name: string;
    contractor: string;
    unitTotal: number;
    unitDone: number;
    unitRate: number;
    contractAmount: number;
    outputValue: number;
    contractRate: number;
    prepayTotal: number;
    prepayUsed: number;
    prepayRate: number;
    plannedStartDate: string;
    plannedEndDate: string;
  }>;
  categoryShare: Array<{ label: string; value: number }>;
  stageDistribution: Array<{ label: string; value: number }>;
  regionDistribution: Array<{ label: string; value: number }>;
  monthlyTrend: Array<{ month: string; outputValue: number; actualPay: number }>;
  unitGantt: Array<{ code: string; name: string; stage: string; done: boolean; startDate: string; endDate: string }>;
  scheduleCurve?: ScheduleCurvePayload;
  milestones: Array<Record<string, unknown>>;
  alerts: Array<{ id: string; level: string; category: string; title: string; dueDate: string }>;
}

const props = defineProps<{
  widget: DashboardWidgetConfig;
  metrics: DashboardMetricsPayload | null;
  queryResult?: WidgetQueryResult | null;
}>();

const PALETTE = ['#0b57d0', '#137333', '#5f6368', '#b06000', '#1a73e8', '#c5221f'];
const TONE_COLOR: Record<string, string> = {
  brand: 'var(--brand)',
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  err: 'var(--err)',
  purple: 'var(--purple)',
};

const scalarData = computed(() => {
  if (props.queryResult?.scalar) {
    return {
      value: props.queryResult.scalar.value,
      unit: props.widget.visual?.unit || props.queryResult.scalar.unit,
      sub: props.queryResult.scalar.sub,
    };
  }
  if (props.queryResult?.series) {
    const sum = props.queryResult.series.reduce((acc, s) => acc + Number(s.value || 0), 0);
    return {
      value: Math.round(sum * 100) / 100,
      unit: props.widget.visual?.unit || '',
      sub: `共 ${props.queryResult.series.length} 组汇总`,
    };
  }
  const kpi = props.widget.metricKey ? props.metrics?.kpis?.[props.widget.metricKey] : undefined;
  return kpi ? { ...kpi, unit: props.widget.visual?.unit || kpi.unit } : undefined;
});

/** 环形仪表盘百分比与颜色计算 */
const gaugeModel = computed(() => {
  const val = Number(scalarData.value?.value ?? 0);
  const target = props.widget.visual?.targetValue;
  const pct =
    target && target > 0
      ? Math.min(100, Math.max(0, Math.round((val / target) * 100)))
      : Math.min(100, Math.max(0, Math.round(val)));
  const r = 46;
  const circ = 2 * Math.PI * r;
  const dashOffset = circ * (1 - pct / 100);
  const stroke = pct >= 80 ? '#00b42a' : pct >= 45 ? '#165dff' : '#ff7d00';
  return { val, pct, r, circ, dashOffset, stroke, target };
});

/** 通用系列数据（兼容动态 queryResult.series 与经典 metrics） */
const seriesData = computed<Array<{ label: string; value: number; secondaryValue?: number }>>(() => {
  if (props.queryResult?.series) return props.queryResult.series;
  if (props.queryResult?.scalar) {
    return [{ label: props.widget.title, value: props.queryResult.scalar.value }];
  }
  if (!props.metrics) return [];
  if (props.widget.metricKey === 'boq_category_share') return props.metrics.categoryShare;
  if (props.widget.metricKey === 'region_distribution') return props.metrics.regionDistribution;
  if (props.widget.metricKey === 'section_amount_compare') {
    return props.metrics.sectionMetrics.map((s) => ({ label: s.code, value: s.outputValue }));
  }
  if (props.widget.metricKey === 'prepay_deduction') {
    return props.metrics.sectionMetrics.map((s) => ({ label: `${s.code} ${s.name}`, value: s.prepayRate }));
  }
  if (props.widget.metricKey === 'section_progress') {
    return props.metrics.sectionMetrics.map((s) => ({ label: `${s.code} ${s.name}`, value: s.unitRate }));
  }
  if (props.widget.metricKey === 'monthly_settlement_trend') {
    return props.metrics.monthlyTrend.map((m) => ({
      label: m.month,
      value: m.outputValue,
      secondaryValue: m.actualPay,
    }));
  }
  return props.metrics.stageDistribution;
});

const maxSeriesVal = computed(() => Math.max(1, ...seriesData.value.map((d) => d.value)));

/** 进度条组渲染项 */
const progressItems = computed(() => {
  if (props.queryResult?.series) {
    const isRate = props.widget.query?.metric === 'completion_rate';
    return props.queryResult.series.map((d) => ({
      label: d.label,
      pct: isRate ? Math.min(100, d.value) : Math.round((d.value / maxSeriesVal.value) * 100),
      desc: isRate ? `${d.value}%` : d.value.toLocaleString('zh-CN'),
    }));
  }
  const secs = props.metrics?.sectionMetrics || [];
  if (props.widget.metricKey === 'prepay_deduction') {
    return secs.map((s) => ({
      label: `${s.code} ${s.name}`,
      pct: s.prepayRate,
      desc: `已抵 ¥${s.prepayUsed.toLocaleString('zh-CN')}`,
    }));
  }
  return secs.map((s) => ({ label: `${s.code} ${s.name}`, pct: s.unitRate, desc: `${s.unitDone}/${s.unitTotal}` }));
});

/** 饼/环状图渐变计算（支持 visual.donut 切换实心饼图与空心环状图） */
const isDonut = computed(() => props.widget.visual?.donut !== false);
const pieTotal = computed(() => seriesData.value.reduce((s, d) => s + Math.max(0, d.value), 0));
const pieGradient = computed(() => {
  if (!pieTotal.value) return 'conic-gradient(var(--line) 0deg 360deg)';
  let acc = 0;
  const segs = seriesData.value.map((d, idx) => {
    const start = (acc / pieTotal.value) * 360;
    acc += Math.max(0, d.value);
    const end = (acc / pieTotal.value) * 360;
    return `${PALETTE[idx % PALETTE.length]} ${start.toFixed(1)}deg ${end.toFixed(1)}deg`;
  });
  return `conic-gradient(${segs.join(', ')})`;
});

/** 折线 / 面积图 SVG 点位计算 */
const trendPoints = computed(() => {
  const list = seriesData.value;
  if (!list.length) {
    return {
      outPts: '',
      areaPts: '',
      payPts: '',
      hasSecondary: false,
      list: [] as Array<{ label: string; x: number; y1: number; y2: number; value: number }>,
    };
  }
  const hasSecondary = list.some((d) => d.secondaryValue !== undefined && props.widget.metricKey === 'monthly_settlement_trend');
  const maxV = Math.max(1, ...list.map((d) => Math.max(d.value, hasSecondary ? d.secondaryValue || 0 : 0)));
  const w = 460;
  const h = 150;
  const pts = list.map((d, i) => {
    const x = list.length === 1 ? w / 2 : 34 + (i / (list.length - 1)) * (w - 68);
    const y1 = h - 22 - (d.value / maxV) * (h - 42);
    const y2 = h - 22 - ((d.secondaryValue || 0) / maxV) * (h - 42);
    return { label: d.label, x, y1, y2, value: d.value };
  });
  const lineStr = pts.map((p) => `${p.x},${p.y1}`).join(' ');
  const areaStr = pts.length ? `${pts[0].x},${h - 22} ${lineStr} ${pts[pts.length - 1].x},${h - 22}` : '';
  return {
    outPts: lineStr,
    areaPts: areaStr,
    payPts: pts.map((p) => `${p.x},${p.y2}`).join(' '),
    hasSecondary,
    list: pts,
  };
});

/** 甘特图时间轴范围计算 */
const ganttModel = computed(() => {
  const raw = props.queryResult?.timeline
    ? props.queryResult.timeline.map((t) => ({
        label: t.label,
        start: t.startDate,
        end: t.endDate,
        pct: t.pct,
      }))
    : props.widget.metricKey === 'unit_gantt'
      ? (props.metrics?.unitGantt || []).map((u) => ({
          label: `${u.code} ${u.name}`,
          start: u.startDate,
          end: u.endDate,
          pct: u.done ? 100 : 35,
        }))
      : (props.metrics?.sectionMetrics || []).map((s) => ({
          label: `${s.code} ${s.name}`,
          start: s.plannedStartDate,
          end: s.plannedEndDate,
          pct: s.unitRate,
        }));

  const validDates = raw.flatMap((r) => [r.start, r.end]).filter(Boolean).map((d) => new Date(d).getTime());
  const minTs = validDates.length ? Math.min(...validDates) : Date.now() - 30 * 86400 * 1000;
  const maxTs = validDates.length ? Math.max(...validDates) : Date.now() + 90 * 86400 * 1000;
  const span = Math.max(maxTs - minTs, 86400 * 1000);
  const todayLeft = Math.min(100, Math.max(0, ((Date.now() - minTs) / span) * 100));

  const rows = raw.map((r) => {
    const sTs = r.start ? new Date(r.start).getTime() : minTs;
    const eTs = r.end ? new Date(r.end).getTime() : maxTs;
    const left = Math.max(0, ((sTs - minTs) / span) * 100);
    const width = Math.max(6, Math.min(100 - left, ((Math.max(eTs, sTs + 86400000) - sTs) / span) * 100));
    return { ...r, left, width };
  });

  return {
    minLabel: new Date(minTs).toISOString().slice(0, 10),
    maxLabel: new Date(maxTs).toISOString().slice(0, 10),
    todayLeft,
    rows,
  };
});

/** 第 10 类组件：序时进度警戒线（单元数 / 估算造价双口径） */
const curveMode = ref<'count' | 'amount'>('count');
const curveModel = computed(() => {
  const sc = props.metrics?.scheduleCurve;
  if (!sc || !sc.points.length) return null;
  const isAmt = curveMode.value === 'amount';
  const maxV = Math.max(1, isAmt ? sc.totalAmount : sc.totalUnits);
  const w = 640;
  const h = 190;
  const padL = 48;
  const padR = 20;
  const padT = 18;
  const padB = 30;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const n = sc.points.length;
  const mapX = (i: number) => (n === 1 ? padL + plotW / 2 : padL + (i / (n - 1)) * plotW);
  const mapY = (v: number) => padT + plotH - (Math.min(maxV, Math.max(0, v)) / maxV) * plotH;

  const plannedPts = sc.points.map((p, i) => `${mapX(i).toFixed(1)},${mapY(isAmt ? p.plannedAmount : p.plannedCount).toFixed(1)}`).join(' ');
  const actualPts = sc.points.map((p, i) => `${mapX(i).toFixed(1)},${mapY(isAmt ? p.actualAmount : p.actualCount).toFixed(1)}`).join(' ');
  const warningPts = sc.points.map((p, i) => `${mapX(i).toFixed(1)},${mapY(isAmt ? p.warningAmount : p.warningCount).toFixed(1)}`).join(' ');

  const t0 = Date.parse(`${sc.startDate}T00:00:00Z`);
  const t1 = Date.parse(`${sc.endDate}T00:00:00Z`);
  const tt = Date.parse(`${sc.today}T00:00:00Z`);
  const todayX = padL + Math.min(1, Math.max(0, (tt - t0) / Math.max(1, t1 - t0))) * plotW;

  const latestActualPoint = sc.points.filter((p) => p.date <= sc.today).slice(-1)[0] || sc.points[0];
  const actualVal = isAmt ? latestActualPoint.actualAmount : latestActualPoint.actualCount;
  const warnVal = isAmt ? latestActualPoint.warningAmount : latestActualPoint.warningCount;
  const gap = Math.round((actualVal - warnVal) * 100) / 100;

  return {
    w,
    h,
    padL,
    padB,
    plotH,
    maxV,
    plannedPts,
    actualPts,
    warningPts,
    todayX,
    sourceLabel: sc.sourceLabel,
    startDate: sc.startDate,
    endDate: sc.endDate,
    today: sc.today,
    actualVal,
    warnVal,
    gap,
    isAmt,
  };
});
</script>

<template>
  <div class="card" style="height: 100%; display: flex; flex-direction: column; position: relative; overflow: hidden">
    <div class="card-header" style="margin-bottom: 10px">
      <div style="min-width: 0; flex: 1">
        <h4 class="card-title" style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis">{{ widget.title }}</h4>
        <div v-if="widget.subtitle" style="font-size: 12px; color: var(--muted)">{{ widget.subtitle }}</div>
      </div>
      <slot name="actions" />
    </div>

    <!-- 1. KPI 数据块 -->
    <div v-if="widget.type === 'kpi_card'" style="padding: 4px 0">
      <div class="kpi-value" style="font-size: clamp(20px, 1.9vw, 26px); font-weight: 700; color: var(--text); white-space: nowrap; line-height: 1.25">
        {{ scalarData ? scalarData.value.toLocaleString('zh-CN') : '0' }}
        <span style="font-size: 14px; font-weight: 500; color: var(--muted)">{{ scalarData?.unit || '' }}</span>
      </div>
      <div style="font-size: 12px; color: var(--muted); margin-top: 6px">{{ scalarData?.sub || '暂无统计明细' }}</div>
      <div v-if="widget.visual?.targetValue" style="margin-top: 10px">
        <div style="display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); margin-bottom: 3px">
          <span>目标值：{{ widget.visual.targetValue.toLocaleString('zh-CN') }}</span>
          <span>{{ gaugeModel.pct }}%</span>
        </div>
        <div style="height: 6px; background: var(--fill); border-radius: 99px; overflow: hidden">
          <div :style="{ width: `${gaugeModel.pct}%`, height: '100%', background: TONE_COLOR[widget.tone || 'brand'] }" />
        </div>
      </div>
    </div>

    <!-- 2. 环形仪表盘 -->
    <div v-else-if="widget.type === 'gauge_ring'" style="display: flex; align-items: center; gap: 16px; padding: 4px 0">
      <svg width="112" height="112" viewBox="0 0 112 112" style="flex-shrink: 0">
        <circle cx="56" cy="56" :r="gaugeModel.r" fill="none" stroke="var(--line)" stroke-width="10" />
        <circle
          cx="56"
          cy="56"
          :r="gaugeModel.r"
          fill="none"
          :stroke="gaugeModel.stroke"
          stroke-width="10"
          stroke-linecap="round"
          :stroke-dasharray="gaugeModel.circ"
          :stroke-dashoffset="gaugeModel.dashOffset"
          transform="rotate(-90 56 56)"
        />
        <text x="56" y="61" text-anchor="middle" font-size="18" font-weight="700" fill="var(--text)">{{ gaugeModel.pct }}%</text>
      </svg>
      <div style="font-size: 12px; display: grid; gap: 4px">
        <div style="font-size: 16px; font-weight: 700" class="num">
          {{ gaugeModel.val.toLocaleString('zh-CN') }} {{ scalarData?.unit || '%' }}
        </div>
        <div style="color: var(--muted)">{{ scalarData?.sub || '仪表盘统计' }}</div>
        <div v-if="gaugeModel.target" style="color: var(--text-2)">目标基准：{{ gaugeModel.target.toLocaleString('zh-CN') }}</div>
      </div>
    </div>

    <!-- 3. 进度条组 -->
    <div v-else-if="widget.type === 'progress_bar'" style="display: grid; gap: 10px">
      <div v-if="progressItems.length === 0" style="color: var(--muted); font-size: 13px">暂无统计数据</div>
      <div v-for="it in progressItems" :key="it.label">
        <div style="display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 4px">
          <span>{{ it.label }}</span>
          <span class="num"><strong>{{ it.pct }}%</strong> ({{ it.desc }})</span>
        </div>
        <div style="height: 8px; background: var(--fill); border-radius: 99px; overflow: hidden">
          <div
            :style="{
              width: `${Math.min(100, it.pct)}%`,
              height: '100%',
              background: TONE_COLOR[widget.tone || 'brand'],
              borderRadius: '99px',
            }"
          />
        </div>
      </div>
    </div>

    <!-- 4. 柱状 / 条形图（支持横向与纵向自由切换） -->
    <div v-else-if="widget.type === 'bar_chart'">
      <div v-if="seriesData.length === 0" style="color: var(--muted); font-size: 13px">暂无统计数据</div>
      <!-- 纵向柱状图 -->
      <div
        v-else-if="widget.visual?.orientation === 'vertical'"
        style="display: flex; align-items: flex-end; gap: 12px; height: 185px; padding-top: 22px; overflow-x: auto"
      >
        <div
          v-for="(d, idx) in seriesData"
          :key="d.label"
          style="flex: 1; min-width: 48px; height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: 4px"
        >
          <span class="num" style="font-size: 11px; color: var(--text-2)">{{ d.value.toLocaleString('zh-CN') }}</span>
          <div
            :style="{
              width: '28px',
              height: `${Math.max(4, (d.value / maxSeriesVal) * 125)}px`,
              background: PALETTE[idx % PALETTE.length],
              borderRadius: '4px 4px 0 0',
            }"
          />
          <span style="font-size: 11px; color: var(--muted); text-align: center; max-width: 72px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap">
            {{ d.label }}
          </span>
        </div>
      </div>
      <!-- 横向条形图 -->
      <div v-else style="display: grid; gap: 8px">
        <div
          v-for="(d, idx) in seriesData"
          :key="d.label"
          style="display: grid; grid-template-columns: 110px 1fr 78px; gap: 8px; align-items: center; font-size: 12px"
        >
          <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{{ d.label }}</span>
          <div style="height: 12px; background: var(--fill); border-radius: 4px; overflow: hidden">
            <div :style="{ width: `${(d.value / maxSeriesVal) * 100}%`, height: '100%', background: PALETTE[idx % PALETTE.length] }" />
          </div>
          <span class="num" style="text-align: right">{{ d.value.toLocaleString('zh-CN') }}</span>
        </div>
      </div>
    </div>

    <!-- 5. 饼图 / 环状图（支持空心与实心切换） -->
    <div v-else-if="widget.type === 'pie_donut'" style="display: flex; align-items: center; gap: 20px; flex-wrap: wrap">
      <div
        :style="{
          width: '132px',
          height: '132px',
          borderRadius: '50%',
          background: pieGradient,
          display: 'grid',
          placeItems: 'center',
          flexShrink: 0,
        }"
      >
        <div
          v-if="isDonut"
          style="width: 76px; height: 76px; border-radius: 50%; background: var(--card); display: grid; place-items: center; font-size: 11px; color: var(--muted)"
        >
          共 {{ seriesData.length }} 项
        </div>
      </div>
      <div style="flex: 1; display: grid; gap: 6px; min-width: 150px">
        <div v-if="seriesData.length === 0" style="color: var(--muted); font-size: 13px">暂无分类数据</div>
        <div v-for="(d, idx) in seriesData" :key="d.label" style="display: flex; align-items: center; justify-content: space-between; font-size: 12px">
          <span style="display: flex; align-items: center; gap: 6px">
            <span :style="{ width: '8px', height: '8px', borderRadius: '2px', background: PALETTE[idx % PALETTE.length] }" />
            {{ d.label }}
          </span>
          <strong class="num">{{ d.value.toLocaleString('zh-CN') }}</strong>
        </div>
      </div>
    </div>

    <!-- 6. 折线 / 面积图 -->
    <div v-else-if="widget.type === 'trend_line'">
      <div v-if="trendPoints.list.length === 0" style="color: var(--muted); font-size: 13px">暂无趋势数据</div>
      <svg v-else viewBox="0 0 460 170" style="width: 100%; height: 170px">
        <line x1="25" y1="128" x2="435" y2="128" stroke="var(--line)" />
        <polygon v-if="widget.visual?.area && trendPoints.areaPts" :points="trendPoints.areaPts" fill="rgba(22, 93, 255, 0.14)" />
        <polyline fill="none" stroke="#165dff" stroke-width="2.5" :points="trendPoints.outPts" />
        <polyline v-if="trendPoints.hasSecondary" fill="none" stroke="#00b42a" stroke-width="2.5" :points="trendPoints.payPts" />
        <g v-for="pt in trendPoints.list" :key="pt.label">
          <circle :cx="pt.x" :cy="pt.y1" r="4" fill="#165dff" />
          <text :x="pt.x" y="148" text-anchor="middle" font-size="10" fill="var(--muted)">{{ pt.label }}</text>
        </g>
      </svg>
    </div>

    <!-- 7. 甘特图 / 时间轴 -->
    <div v-else-if="widget.type === 'gantt_timeline'" style="display: grid; gap: 8px">
      <div style="display: flex; justify-content: space-between; font-size: 11px; color: var(--muted)">
        <span>起始：{{ ganttModel.minLabel }}</span>
        <span>今日基准线（虚线）</span>
        <span>结束：{{ ganttModel.maxLabel }}</span>
      </div>
      <div v-if="ganttModel.rows.length === 0" style="color: var(--muted); font-size: 13px">暂无排期时间数据</div>
      <div v-else style="position: relative; display: grid; gap: 8px; padding: 6px 0">
        <div
          v-for="r in ganttModel.rows"
          :key="r.label"
          style="display: grid; grid-template-columns: 140px 1fr; gap: 10px; align-items: center; font-size: 12px"
        >
          <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{{ r.label }}</span>
          <div style="position: relative; height: 18px; background: var(--fill); border-radius: 4px; overflow: hidden">
            <div
              :style="{
                position: 'absolute',
                left: `${r.left}%`,
                width: `${r.width}%`,
                top: 0,
                bottom: 0,
                background: 'rgba(22, 93, 255, 0.22)',
                border: '1px solid rgba(22, 93, 255, 0.45)',
                borderRadius: '4px',
              }"
            >
              <div :style="{ width: `${r.pct}%`, height: '100%', background: 'var(--brand)' }" />
            </div>
            <div
              :style="{
                position: 'absolute',
                left: `${ganttModel.todayLeft}%`,
                top: 0,
                bottom: 0,
                borderLeft: '1.5px dashed var(--err)',
              }"
            />
          </div>
        </div>
      </div>
    </div>

    <!-- 8. 序时进度警戒线（计划基准 / 实际累计 / 时间消耗警戒线） -->
    <div v-else-if="widget.type === 'schedule_curve'" style="display: grid; gap: 8px">
      <div v-if="!curveModel" style="color: var(--muted); font-size: 13px; text-align: center; padding: 24px">暂无足够计划日期生成序时曲线</div>
      <template v-else>
        <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; font-size: 12px">
          <div style="display: flex; gap: 12px; align-items: center">
            <span style="color: var(--brand)">-- 计划基准</span>
            <span style="color: var(--ok)">— 实际累计</span>
            <span style="color: var(--warn)">·- 警戒线(线性)</span>
            <span class="tag" :class="curveModel.gap >= 0 ? 'tag-ok' : 'tag-err'">
              较警戒线 {{ curveModel.gap >= 0 ? '+' : '' }}{{ curveModel.isAmt ? `¥${curveModel.gap.toLocaleString('zh-CN')}` : `${curveModel.gap} 项` }}
            </span>
          </div>
          <div style="display: flex; gap: 6px; align-items: center">
            <span style="color: var(--muted)">口径：{{ curveModel.sourceLabel }}</span>
            <button type="button" class="btn btn-sm" :class="{ 'btn-primary': curveMode === 'count' }" @click="curveMode = 'count'">单元数</button>
            <button type="button" class="btn btn-sm" :class="{ 'btn-primary': curveMode === 'amount' }" @click="curveMode = 'amount'">估算造价</button>
          </div>
        </div>
        <svg :viewBox="`0 0 ${curveModel.w} ${curveModel.h}`" style="width: 100%; height: 195px">
          <line :x1="curveModel.padL" :y1="curveModel.h - curveModel.padB" :x2="curveModel.w - 20" :y2="curveModel.h - curveModel.padB" stroke="#cbd5e1" />
          <line :x1="curveModel.todayX" y1="16" :x2="curveModel.todayX" :y2="curveModel.h - curveModel.padB" stroke="#f53f3f" stroke-dasharray="3 3" />
          <polyline :points="curveModel.warningPts" fill="none" stroke="#ff7d00" stroke-width="1.8" stroke-dasharray="6 4" />
          <polyline :points="curveModel.plannedPts" fill="none" stroke="#165dff" stroke-width="2" stroke-dasharray="4 3" />
          <polyline :points="curveModel.actualPts" fill="none" stroke="#00b42a" stroke-width="2.6" />
          <text :x="curveModel.padL" :y="curveModel.h - 10" font-size="10" fill="#64748b">{{ curveModel.startDate }}</text>
          <text :x="curveModel.todayX" y="12" font-size="10" fill="#f53f3f" text-anchor="middle">今日</text>
          <text :x="curveModel.w - 20" :y="curveModel.h - 10" font-size="10" fill="#64748b" text-anchor="end">{{ curveModel.endDate }}</text>
          <text :x="curveModel.padL - 6" y="22" font-size="10" fill="#64748b" text-anchor="end">{{ curveModel.isAmt ? Math.round(curveModel.maxV).toLocaleString('zh-CN') : curveModel.maxV }}</text>
          <text :x="curveModel.padL - 6" :y="curveModel.h - curveModel.padB" font-size="10" fill="#64748b" text-anchor="end">0</text>
        </svg>
      </template>
    </div>

    <!-- 9. 待办与风险预警列表 -->
    <div v-else-if="widget.type === 'alert_feed'" style="display: grid; gap: 8px; max-height: 240px; overflow-y: auto">
      <div v-if="!metrics?.alerts?.length" style="color: var(--ok); font-size: 13px">✓ 当前无到期或逾期预警事项</div>
      <div
        v-for="a in metrics?.alerts || []"
        :key="a.id"
        style="display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 6px; background: var(--fill-2); font-size: 12px"
      >
        <div style="display: flex; align-items: center; gap: 8px; min-width: 0">
          <span class="tag" style="flex-shrink: 0" :class="a.level === 'overdue' ? 'tag-err' : 'tag-warn'">{{ a.category }}</span>
          <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{{ a.title }}</span>
        </div>
        <span class="num" style="color: var(--muted); white-space: nowrap; flex-shrink: 0">到期 {{ a.dueDate }}</span>
      </div>
    </div>

    <!-- 9. 动态汇总 / 明细表 -->
    <div v-else-if="widget.type === 'summary_table'" class="table-wrap" style="max-height: 250px">
      <table v-if="queryResult?.rows" class="data-table">
        <thead>
          <tr>
            <th v-for="col in queryResult.columns || []" :key="col.key">{{ col.label }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!queryResult.rows.length">
            <td :colspan="(queryResult.columns || []).length || 1" style="text-align: center; color: var(--muted)">暂无符合条件记录</td>
          </tr>
          <tr v-for="(r, idx) in queryResult.rows" :key="idx">
            <td v-for="col in queryResult.columns || []" :key="col.key">
              {{ typeof r[col.key] === 'number' ? Number(r[col.key]).toLocaleString('zh-CN') : r[col.key] ?? '—' }}
            </td>
          </tr>
        </tbody>
      </table>

      <table v-else class="data-table">
        <thead>
          <tr>
            <th>标段</th>
            <th>施工单位</th>
            <th>完工</th>
            <th>合同额(元)</th>
            <th>产值(元)</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="s in metrics?.sectionMetrics || []" :key="s.sectionId">
            <td><strong>{{ s.code }}</strong> {{ s.name }}</td>
            <td>{{ s.contractor || '—' }}</td>
            <td class="num">{{ s.unitDone }}/{{ s.unitTotal }} ({{ s.unitRate }}%)</td>
            <td class="num">{{ s.contractAmount.toLocaleString('zh-CN') }}</td>
            <td class="num">{{ s.outputValue.toLocaleString('zh-CN') }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
