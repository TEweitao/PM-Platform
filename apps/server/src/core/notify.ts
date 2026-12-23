/**
 * @module server/core/notify
 * @description 站内待办预警聚合 + 多渠道外部通知派发（飞书机器人、钉钉机器人、企业微信、通用 HMAC Webhook）。
 */

import crypto from 'node:crypto';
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
}

/** 聚合项目内即将到期与逾期事项（保函、许可、决议待办） */
export async function collectProjectAlerts(
  db: DbClient,
  projectId: string,
  allowedSections: string[],
): Promise<AlertItem[]> {
  const today = todayDate();
  const in30Days = new Date(Date.now() + 30 * 86400 * 1000).toISOString().slice(0, 10);
  const rows = await db.query<{
    id: string;
    section_id: string | null;
    resource_type: string;
    title: string;
    status: string;
    due_date: string;
  }>(
    `SELECT id, section_id, resource_type, title, status, due_date
     FROM ledger_records
     WHERE project_id = ? AND due_date <> '' AND status NOT IN ('已完成', '已注销', '已退还', '已废止')`,
    [projectId],
  );

  const labelMap: Record<string, string> = {
    bonds: '履约保函',
    permits: '施工许可',
    actions: '决议待办',
    contracts: '合同签署',
  };

  const alerts: AlertItem[] = [];
  for (const r of rows) {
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
      });
    } else if (r.due_date <= in30Days) {
      alerts.push({
        id: r.id,
        level: r.due_date <= new Date(Date.now() + 7 * 86400 * 1000).toISOString().slice(0, 10) ? 'urgent' : 'watch',
        category: labelMap[r.resource_type] || r.resource_type,
        title: r.title,
        dueDate: r.due_date,
        sectionId: r.section_id || undefined,
      });
    }
  }
  return alerts.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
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
