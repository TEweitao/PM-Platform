<script setup lang="ts">
/**
 * @component DashboardWidgetRenderer
 * @description 声明式总览组件统一渲染器：零第三方重型图表库依赖，使用原生响应式 HTML + SVG
 * 精确呈现 8 类工程视图（KPI 数据块、进度条组、柱状图、环状图、折线图、甘特图、预警列表、汇总表）。
 */
import { computed } from 'vue';
import type { DashboardWidgetConfig } from '@pmp/shared';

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
  milestones: Array<Record<string, unknown>>;
  alerts: Array<{ id: string; level: string; category: string; title: string; dueDate: string }>;
}

const props = defineProps<{
  widget: DashboardWidgetConfig;
  metrics: DashboardMetricsPayload | null;
}>();

const PALETTE = ['#165dff', '#00b42a', '#722ed1', '#ff7d00', '#0fc6c2', '#f53f3f'];
const TONE_COLOR: Record<string, string> = {
  brand: 'var(--brand)',
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  err: 'var(--err)',
  purple: 'var(--purple)',
};

const kpiData = computed(() => props.metrics?.kpis?.[props.widget.metricKey]);

const progressItems = computed(() => {
  const secs = props.metrics?.sectionMetrics || [];
  if (props.widget.metricKey === 'prepay_deduction') {
    return secs.map((s) => ({ label: `${s.code} ${s.name}`, pct: s.prepayRate, desc: `已抵 ¥${s.prepayUsed.toLocaleString('zh-CN')}` }));
  }
  return secs.map((s) => ({ label: `${s.code} ${s.name}`, pct: s.unitRate, desc: `${s.unitDone}/${s.unitTotal}` }));
});

const seriesData = computed(() => {
  if (!props.metrics) return [];
  if (props.widget.metricKey === 'boq_category_share') return props.metrics.categoryShare;
  if (props.widget.metricKey === 'region_distribution') return props.metrics.regionDistribution;
  if (props.widget.metricKey === 'section_amount_compare') {
    return props.metrics.sectionMetrics.map((s) => ({ label: s.code, value: s.outputValue }));
  }
  return props.metrics.stageDistribution;
});

const maxSeriesVal = computed(() => Math.max(1, ...seriesData.value.map((d) => d.value)));

/** 计算环状图 SVG conic-gradient 样式与总值 */
const donutTotal = computed(() => seriesData.value.reduce((s, d) => s + d.value, 0));
const donutGradient = computed(() => {
  if (!donutTotal.value) return 'conic-gradient(#e5eaf2 0deg 360deg)';
  let acc = 0;
  const segs = seriesData.value.map((d, idx) => {
    const start = (acc / donutTotal.value) * 360;
    acc += d.value;
    const end = (acc / donutTotal.value) * 360;
    return `${PALETTE[idx % PALETTE.length]} ${start.toFixed(1)}deg ${end.toFixed(1)}deg`;
  });
  return `conic-gradient(${segs.join(', ')})`;
});

/** 折线图 SVG 点位计算 */
const trendPoints = computed(() => {
  const list = props.metrics?.monthlyTrend || [];
  if (!list.length) return { outPts: '', payPts: '', list: [] as Array<{ month: string; x: number; yOut: number; yPay: number; outputValue: number; actualPay: number }> };
  const maxV = Math.max(1, ...list.map((d) => Math.max(d.outputValue, d.actualPay)));
  const w = 460;
  const h = 150;
  const pts = list.map((d, i) => {
    const x = list.length === 1 ? w / 2 : 30 + (i / (list.length - 1)) * (w - 60);
    const yOut = h - 20 - (d.outputValue / maxV) * (h - 40);
    const yPay = h - 20 - (d.actualPay / maxV) * (h - 40);
    return { month: d.month, x, yOut, yPay, outputValue: d.outputValue, actualPay: d.actualPay };
  });
  return {
    outPts: pts.map((p) => `${p.x},${p.yOut}`).join(' '),
    payPts: pts.map((p) => `${p.x},${p.yPay}`).join(' '),
    list: pts,
  };
});

/** 甘特图时间轴范围计算 */
const ganttModel = computed(() => {
  const raw =
    props.widget.metricKey === 'unit_gantt'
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
</script>

<template>
  <div class="card" style="height: 100%; display: flex; flex-direction: column; position: relative; overflow: hidden">
    <div
      v-if="widget.type === 'kpi_card'"
      :style="{ position: 'absolute', top: 0, left: 0, right: 0, height: '3px', background: TONE_COLOR[widget.tone || 'brand'] }"
    />

    <div class="card-header" style="margin-bottom: 10px">
      <div>
        <h4 class="card-title">{{ widget.title }}</h4>
        <div v-if="widget.subtitle" style="font-size: 12px; color: var(--muted)">{{ widget.subtitle }}</div>
      </div>
      <slot name="actions" />
    </div>

    <!-- 1. KPI 数据块 -->
    <div v-if="widget.type === 'kpi_card'" style="padding: 4px 0">
      <div class="kpi-value" style="font-size: 28px; font-weight: 700; color: var(--text)">
        {{ kpiData ? kpiData.value.toLocaleString('zh-CN') : '0' }}
        <span style="font-size: 14px; font-weight: 500; color: var(--muted)">{{ kpiData?.unit || '' }}</span>
      </div>
      <div style="font-size: 12px; color: var(--muted); margin-top: 6px">{{ kpiData?.sub || '暂无统计明细' }}</div>
    </div>

    <!-- 2. 进度条组 -->
    <div v-else-if="widget.type === 'progress_bar'" style="display: grid; gap: 10px">
      <div v-if="progressItems.length === 0" style="color: var(--muted); font-size: 13px">暂无标段数据</div>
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

    <!-- 3. 柱状图 -->
    <div v-else-if="widget.type === 'bar_chart'" style="display: grid; gap: 8px">
      <div v-if="seriesData.length === 0" style="color: var(--muted); font-size: 13px">暂无统计数据</div>
      <div v-for="(d, idx) in seriesData" :key="d.label" style="display: grid; grid-template-columns: 110px 1fr 70px; gap: 8px; align-items: center; font-size: 12px">
        <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{{ d.label }}</span>
        <div style="height: 12px; background: var(--fill); border-radius: 4px; overflow: hidden">
          <div :style="{ width: `${(d.value / maxSeriesVal) * 100}%`, height: '100%', background: PALETTE[idx % PALETTE.length] }" />
        </div>
        <span class="num" style="text-align: right">{{ d.value.toLocaleString('zh-CN') }}</span>
      </div>
    </div>

    <!-- 4. 饼图/环状图 -->
    <div v-else-if="widget.type === 'pie_donut'" style="display: flex; align-items: center; gap: 20px; flex-wrap: wrap">
      <div
        :style="{
          width: '132px',
          height: '132px',
          borderRadius: '50%',
          background: donutGradient,
          display: 'grid',
          placeItems: 'center',
          flexShrink: 0,
        }"
      >
        <div style="width: 78px; height: 78px; border-radius: 50%; background: #fff; display: grid; place-items: center; font-size: 11px; color: var(--muted)">
          共 {{ seriesData.length }} 类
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

    <!-- 5. 折线趋势图 -->
    <div v-else-if="widget.type === 'trend_line'">
      <div v-if="trendPoints.list.length === 0" style="color: var(--muted); font-size: 13px">暂无月度趋势数据</div>
      <svg v-else viewBox="0 0 460 170" style="width: 100%; height: 170px">
        <line x1="25" y1="130" x2="435" y2="130" stroke="#e5eaf2" />
        <polyline fill="none" stroke="#165dff" stroke-width="2.5" :points="trendPoints.outPts" />
        <polyline fill="none" stroke="#00b42a" stroke-width="2.5" :points="trendPoints.payPts" />
        <g v-for="pt in trendPoints.list" :key="pt.month">
          <circle :cx="pt.x" :cy="pt.yOut" r="4" fill="#165dff" />
          <circle :cx="pt.x" :cy="pt.yPay" r="4" fill="#00b42a" />
          <text :x="pt.x" y="150" text-anchor="middle" font-size="10" fill="#86909c">{{ pt.month }}</text>
        </g>
      </svg>
    </div>

    <!-- 6. 甘特图 / 时间轴 -->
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

    <!-- 7. 待办与风险预警列表 -->
    <div v-else-if="widget.type === 'alert_feed'" style="display: grid; gap: 8px; max-height: 240px; overflow-y: auto">
      <div v-if="!metrics?.alerts?.length" style="color: var(--ok); font-size: 13px">✓ 当前无到期或逾期预警事项</div>
      <div
        v-for="a in metrics?.alerts || []"
        :key="a.id"
        style="display: flex; justify-content: space-between; align-items: center; padding: 8px; border-radius: 6px; background: var(--fill-2); font-size: 12px"
      >
        <div>
          <span class="tag" :class="a.level === 'overdue' ? 'tag-err' : 'tag-warn'">{{ a.category }}</span>
          <span style="margin-left: 8px">{{ a.title }}</span>
        </div>
        <span class="num" style="color: var(--muted)">到期 {{ a.dueDate }}</span>
      </div>
    </div>

    <!-- 8. 汇总矩阵表 -->
    <div v-else-if="widget.type === 'summary_table'" class="table-wrap" style="max-height: 240px">
      <table class="data-table">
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
