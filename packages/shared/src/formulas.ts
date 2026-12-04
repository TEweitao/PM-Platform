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
