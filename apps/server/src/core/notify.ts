/**
 * @module server/core/notify
 * @description 站内待办预警聚合 + 多渠道外部通知派发（飞书机器人、钉钉机器人、企业微信、通用 HMAC Webhook）。
 */

import crypto from 'node:crypto';
import type { ReminderSummary } from '@pmp/shared';
import type { DbClient } from '../db/client.js';
import { todayDate } from '../db/client.js';
import type { ConfigCenterService } from './config-center.js';
import { checkExternalUrlSafety } from './ai-guard.js';

export interface AlertItem {
  id: string;
  level: 'overdue' | 'urgent' | 'watch';
  category: string;
  title: string;
  dueDate: string;
  sectionId?: string;
  sectionCode?: string;
}

/** 聚合项目内即将到期与逾期事项（合同、保函、许可、决议待办、里程碑 5 大类） */
export async function collectProjectAlerts(
  db: DbClient,
  projectId: string,
  allowedSections: string[],
): Promise<AlertItem[]> {
  const today = todayDate();
  const in30Days = new Date(Date.now() + 30 * 86400 * 1000).toISOString().slice(0, 10);
  const in7Days = new Date(Date.now() + 7 * 86400 * 1000).toISOString().slice(0, 10);

  const [ledgerRows, milestoneRows] = await Promise.all([
    db.query<{
      id: string;
      section_id: string | null;
      section_code: string | null;
      resource_type: string;
      title: string;
      status: string;
      due_date: string;
    }>(
      `SELECT l.id, l.section_id, s.code AS section_code, l.resource_type, l.title, l.status, l.due_date
       FROM ledger_records l
       LEFT JOIN sections s ON s.id = l.section_id
       WHERE l.project_id = ? AND l.due_date <> '' AND l.status NOT IN ('已完成', '已注销', '已退还', '已废止')`,
      [projectId],
    ),
    db.query<{
      id: string;
      section_id: string;
      section_code: string | null;
      dimension: string;
      target_percent: number;
      planned_date: string;
      status: string;
    }>(
      `SELECT m.id, m.section_id, s.code AS section_code, m.dimension, m.target_percent, m.planned_date, m.status
       FROM milestones m
       LEFT JOIN sections s ON s.id = m.section_id
       WHERE m.project_id = ? AND m.planned_date <> '' AND m.status NOT IN ('已达成', '已完成')`,
      [projectId],
    ),
  ]);

  const labelMap: Record<string, string> = {
    contracts: '合同签署',
    changes: '工程变更',
    wage_accounts: '工资专户',
    bonds: '履约保函',
    permits: '施工许可',
    meetings: '例会纪要',
    actions: '决议待办',
    supervision: '监理通知',
    settlement_docs: '结算资料',
  };

  const alerts: AlertItem[] = [];
  for (const r of ledgerRows) {
    if (!allowedSections.includes('ALL') && (!r.section_id || !allowedSections.includes(r.section_id))) {
      continue;
    }
    if (r.due_date < today) {
      alerts.push({
        id: r.id,
        level: 'overdue',
        category: labelMap[r.resource_type] || r.resource_type,
        title: r.title,
        dueDate: r.due_date,
        sectionId: r.section_id || undefined,
        sectionCode: r.section_code || undefined,
      });
    } else if (r.due_date <= in30Days) {
      alerts.push({
        id: r.id,
        level: r.due_date <= in7Days ? 'urgent' : 'watch',
        category: labelMap[r.resource_type] || r.resource_type,
        title: r.title,
        dueDate: r.due_date,
        sectionId: r.section_id || undefined,
        sectionCode: r.section_code || undefined,
      });
    }
  }

  for (const m of milestoneRows) {
    if (!allowedSections.includes('ALL') && !allowedSections.includes(m.section_id)) continue;
    const dimLabel = m.dimension === 'qty' ? '工程量' : m.dimension === 'amount' ? '产值' : '单元';
    const title = `${m.section_code || ''} ${dimLabel}里程碑 ${m.target_percent}%`.trim();
    if (m.planned_date < today) {
      alerts.push({
        id: m.id,
        level: 'overdue',
        category: '里程碑',
        title,
        dueDate: m.planned_date,
        sectionId: m.section_id,
        sectionCode: m.section_code || undefined,
      });
    } else if (m.planned_date <= in30Days) {
      alerts.push({
        id: m.id,
        level: m.planned_date <= in7Days ? 'urgent' : 'watch',
        category: '里程碑',
        title,
        dueDate: m.planned_date,
        sectionId: m.section_id,
        sectionCode: m.section_code || undefined,
      });
    }
  }

  return alerts.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
}

/** 生成结构化到期预警统计摘要 */
export async function summarizeProjectAlerts(
  db: DbClient,
  projectId: string,
  allowedSections: string[],
): Promise<ReminderSummary> {
  const items = await collectProjectAlerts(db, projectId, allowedSections);
  return {
    total: items.length,
    overdue: items.filter((x) => x.level === 'overdue').length,
    urgent: items.filter((x) => x.level === 'urgent').length,
    watch: items.filter((x) => x.level === 'watch').length,
    items,
  };
}

/** 将预警摘要格式化为通用 Markdown 通知正文 */
export function formatAlertsMarkdown(projectName: string, summary: ReminderSummary): string {
  const lines: string[] = [
    `【${projectName}】到期与逾期提醒（共 ${summary.total} 项）`,
    `逾期：${summary.overdue} 项 ｜ 紧急(7天内)：${summary.urgent} 项 ｜ 关注(30天内)：${summary.watch} 项`,
    '',
  ];
  if (summary.items.length === 0) {
    lines.push('当前无临期或逾期事项。');
  } else {
    const levelLabel: Record<string, string> = { overdue: '逾期', urgent: '紧急', watch: '关注' };
    for (const it of summary.items.slice(0, 20)) {
      lines.push(`- [${levelLabel[it.level] || it.level}][${it.category}] ${it.title}（期限：${it.dueDate}）`);
    }
    if (summary.items.length > 20) {
      lines.push(`- ... 另有 ${summary.items.length - 20} 项请在平台查看`);
    }
  }
  return lines.join('\n');
}

/** 推送消息至已启用的全部外部通知渠道 */
export async function dispatchExternalNotify(
  configCenter: ConfigCenterService,
  title: string,
  content: string,
  payload: Record<string, unknown> = {},
): Promise<Array<{ channel: string; ok: boolean; detail: string }>> {
  const cfg = await configCenter.getConfig('notify');
  const results: Array<{ channel: string; ok: boolean; detail: string }> = [];

  if (cfg.feishuWebhook.enabled && cfg.feishuWebhook.url) {
    const safe = checkExternalUrlSafety(cfg.feishuWebhook.url);
    if (!safe.ok) {
      results.push({ channel: 'feishu', ok: false, detail: `URL 安全校验未通过: ${safe.reason}` });
    } else try {
      const body: Record<string, unknown> = {
        msg_type: 'post',
        content: {
          post: {
            zh_cn: { title, content: [[{ tag: 'text', text: content }]] },
          },
        },
      };
      if (cfg.feishuWebhook.secret) {
        const ts = String(Math.floor(Date.now() / 1000));
        body.timestamp = ts;
        body.sign = crypto.createHmac('sha256', `${ts}\n${cfg.feishuWebhook.secret}`).digest('base64');
      }
      const res = await fetch(cfg.feishuWebhook.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      results.push({ channel: 'feishu', ok: res.ok, detail: `HTTP ${res.status}` });
    } catch (e) {
      results.push({ channel: 'feishu', ok: false, detail: e instanceof Error ? e.message : '发送失败' });
    }
  }

  if (cfg.dingtalkWebhook.enabled && cfg.dingtalkWebhook.url) {
    const safe = checkExternalUrlSafety(cfg.dingtalkWebhook.url);
    if (!safe.ok) {
      results.push({ channel: 'dingtalk', ok: false, detail: `URL 安全校验未通过: ${safe.reason}` });
    } else try {
      let targetUrl = cfg.dingtalkWebhook.url;
      if (cfg.dingtalkWebhook.secret) {
        const ts = Date.now();
        const sign = encodeURIComponent(
          crypto.createHmac('sha256', cfg.dingtalkWebhook.secret).update(`${ts}\n${cfg.dingtalkWebhook.secret}`).digest('base64'),
        );
        targetUrl += `${targetUrl.includes('?') ? '&' : '?'}timestamp=${ts}&sign=${sign}`;
      }
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text: `### ${title}\n\n${content}` } }),
      });
      results.push({ channel: 'dingtalk', ok: res.ok, detail: `HTTP ${res.status}` });
    } catch (e) {
      results.push({ channel: 'dingtalk', ok: false, detail: e instanceof Error ? e.message : '发送失败' });
    }
  }

  if (cfg.wecomWebhook.enabled && cfg.wecomWebhook.url) {
    const safe = checkExternalUrlSafety(cfg.wecomWebhook.url);
    if (!safe.ok) {
      results.push({ channel: 'wecom', ok: false, detail: `URL 安全校验未通过: ${safe.reason}` });
    } else try {
      const res = await fetch(cfg.wecomWebhook.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msgtype: 'markdown', markdown: { content: `### ${title}\n${content}` } }),
      });
      results.push({ channel: 'wecom', ok: res.ok, detail: `HTTP ${res.status}` });
    } catch (e) {
      results.push({ channel: 'wecom', ok: false, detail: e instanceof Error ? e.message : '发送失败' });
    }
  }

  if (cfg.customWebhook.enabled && cfg.customWebhook.url) {
    const safe = checkExternalUrlSafety(cfg.customWebhook.url);
    if (!safe.ok) {
      results.push({ channel: 'custom_webhook', ok: false, detail: `URL 安全校验未通过: ${safe.reason}` });
    } else try {
      const raw = JSON.stringify({ title, content, timestamp: Date.now(), payload });
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (cfg.customWebhook.hmacSecret) {
        headers['x-pmp-signature'] = crypto
          .createHmac('sha256', cfg.customWebhook.hmacSecret)
          .update(raw)
          .digest('hex');
      }
      const res = await fetch(cfg.customWebhook.url, { method: 'POST', headers, body: raw });
      results.push({ channel: 'custom_webhook', ok: res.ok, detail: `HTTP ${res.status}` });
    } catch (e) {
      results.push({ channel: 'custom_webhook', ok: false, detail: e instanceof Error ? e.message : '发送失败' });
    }
  }

  return results;
}
