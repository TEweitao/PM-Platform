/**
 * @module shared/formulas
 * @description 通用工程管控核心口径纯函数（结算重算、完工判断、产值与完成率），前后端共用确保口径零偏差。
 */

import type { SettlementRates } from './types.js';

/** 保留两位小数（四舍五入） */
export function round2(val: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

/** 安全转数值，非法或空值归零 */
export function toSafeNumber(val: unknown): number {
  const num = Number(val);
  return Number.isFinite(num) ? num : 0;
}

/**
 * 判断作业单元当前是否计入“已完工”口径
 * @param stage 当前阶段名称
 * @param completedStages 项目配置中的完工阶段集合
 */
export function isUnitCompleted(stage: string | null | undefined, completedStages: string[]): boolean {
  if (!stage) return false;
  return completedStages.includes(stage);
}

/**
 * 计算标段预付款总额 = max(合同价 - 暂列金, 0) * advanceRate
 */
export function calcAdvanceTotal(
  contractAmount: number,
  provisionalSum: number,
  advanceRate: number,
): number {
  const base = Math.max(toSafeNumber(contractAmount) - toSafeNumber(provisionalSum), 0);
  return round2(base * Math.max(toSafeNumber(advanceRate), 0));
}

/** 结算计算结果 */
export interface SettlementPaymentResult {
  /** 本期工程量核定金额 */
  qtyAmount: number;
  /** 其他补贴或调增调减额 */
  allowance: number;
  /** 本期核定产值 V = qtyAmount + allowance */
  outputValue: number;
  /** 应付进度款 P = V * progressPayRate */
  payableAmount: number;
  /** 本期预付款抵扣 D = min(P * deductionRate, 预付款余额) */
  advanceDeduction: number;
  /** 当期实付 A = P - D */
  actualPay: number;
  /** 抵扣后剩余预付款余额 */
  balanceAfter: number;
}

/**
 * 服务端/前端同口径月度结算计算函数
 * @param qtyAmount 清单核验小计
 * @param allowance 调整金额（可正可负）
 * @param advanceBalance 当前剩余预付款余额
 * @param rates 项目配置的结算比例
 */
export function computeSettlementPayment(
  qtyAmount: number,
  allowance: number,
  advanceBalance: number,
  rates: SettlementRates,
): SettlementPaymentResult {
  const cleanQty = round2(toSafeNumber(qtyAmount));
  const cleanAllow = round2(toSafeNumber(allowance));
  const outputValue = round2(Math.max(cleanQty + cleanAllow, 0));
  const payRate = Math.max(toSafeNumber(rates.progressPayRate), 0);
  const dedRate = Math.max(toSafeNumber(rates.deductionRate), 0);
  const payableAmount = round2(outputValue * payRate);
  const safeBalance = Math.max(toSafeNumber(advanceBalance), 0);
  const advanceDeduction = round2(Math.min(payableAmount * dedRate, safeBalance));
  const actualPay = round2(Math.max(payableAmount - advanceDeduction, 0));
  const balanceAfter = round2(Math.max(safeBalance - advanceDeduction, 0));

  return {
    qtyAmount: cleanQty,
    allowance: cleanAllow,
    outputValue,
    payableAmount,
    advanceDeduction,
    actualPay,
    balanceAfter,
  };
}

/**
 * 计算完成百分比（分母 <= 0 时安全返回 0，避免 NaN 或阻塞）
 */
export function calcRatePercent(numerator: number, denominator: number): number {
  const den = toSafeNumber(denominator);
  if (den <= 0) return 0;
  const num = toSafeNumber(numerator);
  return round2((num / den) * 100);
}

/**
 * 将数字金额转换为规范的人民币中文大写
 * @param amount 数值金额（保留到分，自动四舍五入）
 */
export function toChineseCurrency(amount: number): string {
  const safe = toSafeNumber(amount);
  const sign = safe < 0 ? '负' : '';
  const cents = Math.round(Math.abs(safe) * 100);
  if (cents === 0) return '零元整';

  const digits = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖'];
  const radices = ['', '拾', '佰', '仟'];
  const bigRadices = ['', '万', '亿', '兆'];

  const intPart = Math.floor(cents / 100);
  const jiao = Math.floor((cents % 100) / 10);
  const fen = cents % 10;

  let intStr = '';
  if (intPart > 0) {
    const raw = String(intPart);
    let zeroCount = 0;
    for (let i = 0; i < raw.length; i++) {
      const p = raw.length - 1 - i;
      const d = Number(raw[i]);
      const q = Math.floor(p / 4);
      const r = p % 4;
      if (d === 0) {
        zeroCount += 1;
      } else {
        if (zeroCount > 0) intStr += digits[0];
        zeroCount = 0;
        intStr += digits[d] + radices[r];
      }
      if (r === 0 && zeroCount < 4) {
        intStr += bigRadices[q];
      }
    }
    intStr += '元';
  }

  let decStr = '';
  if (jiao === 0 && fen === 0) {
    decStr = '整';
  } else {
    if (jiao > 0) {
      decStr += digits[jiao] + '角';
    } else if (intPart > 0) {
      decStr += '零';
    }
    if (fen > 0) {
      decStr += digits[fen] + '分';
    }
  }

  return sign + intStr + decStr;
}

/**
 * 将 ISO/短日期字符串格式化为中文日期（如 2026年12月08日）
 */
export function formatChineseDate(isoDate?: string | null): string {
  const raw = (isoDate || '').trim();
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(raw);
  if (match) {
    return `${match[1]}年${match[2].padStart(2, '0')}月${match[3].padStart(2, '0')}日`;
  }
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}年${m}月${d}日`;
}
