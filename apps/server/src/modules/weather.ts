/**
 * @module server/modules/weather
 * @description 插件化天气适配器（默认关闭零外发；启用时走高可用三态状态机）：
 * 主源 Open-Meteo（3.5s + 重试 1 次）→ 备源 wttr.in（3.0s）→ 72h 历史成功缓存回退（stale=true, degraded=true）
 * → 无缓存全失败返回 available=false, degraded=true, days=[], today=null（30s 负向冷却，绝不覆盖历史成功缓存）。
 * 并发请求经 SingleFlight 去重。
 */

import type { FastifyInstance } from 'fastify';
import type { ProjectSettings } from '@pmp/shared';
import { requireProjectModule, type AppContext } from '../core/context.js';

export interface WeatherForecastDay {
  date: string;
  precipitationMm: number;
  tempMax: number;
  tempMin: number;
  weatherCode: number;
  weatherText?: string;
  precip?: number;
  prob?: number;
  rain?: boolean;
}

export interface WeatherForecastResult {
  enabled: boolean;
  provider: string;
  source: string;
  cityLabel: string;
  city: string;
  rainThresholdMm: number;
  rainMm: number;
  rainProb: number;
  available: boolean;
  degraded: boolean;
  stale: boolean;
  cachedAt: string | null;
  degradedReason: string | null;
  thresholds: {
    rainMmThreshold: number;
    rainProbThreshold: number;
    description: string;
  };
  today: WeatherForecastDay | null;
  days: WeatherForecastDay[];
  rainyDays: Array<{ date: string; precipitationMm: number; weatherCode: number }>;
  daily: WeatherForecastDay[];
  cached?: boolean;
  offlineFallback?: boolean;
  note?: string;
}

const FRESH_CACHE_TTL_MS = 30 * 60 * 1000;
const STALE_CACHE_MAX_AGE_MS = 72 * 60 * 60 * 1000;
const NEGATIVE_COOLDOWN_MS = 30 * 1000;
const DEFAULT_RAIN_PROB_THRESHOLD = 60;

interface SuccessCacheEntry {
  cachedAtMs: number;
  cachedAtIso: string;
  payload: WeatherForecastResult;
}

const successCache = new Map<string, SuccessCacheEntry>();
const negativeCooldown = new Map<string, { expiresAt: number; reason: string }>();
const inflightRequests = new Map<string, Promise<WeatherForecastResult>>();

type WeatherFetchFn = (url: string, init?: RequestInit) => Promise<Response>;
let customFetchFn: WeatherFetchFn | null = null;

/** 测试注入自定义 fetch（传 null 恢复全局 fetch） */
export function setWeatherFetchForTest(fn: WeatherFetchFn | null): void {
  customFetchFn = fn;
}

/** 测试重置全部天气缓存、负向冷却与 in-flight 表 */
export function resetWeatherStateForTest(): void {
  successCache.clear();
  negativeCooldown.clear();
  inflightRequests.clear();
}

/** 测试预置历史成功缓存（用于验证 72h 陈旧回退逻辑） */
export function seedWeatherCacheForTest(
  lat: number,
  lon: number,
  days: number,
  threshold: number,
  payload: WeatherForecastResult,
  cachedAtMs: number,
): void {
  const key = buildCacheKey(lat, lon, days, threshold);
  successCache.set(key, {
    cachedAtMs,
    cachedAtIso: new Date(cachedAtMs).toISOString(),
    payload,
  });
}

function buildCacheKey(lat: number, lon: number, days: number, threshold: number): string {
  return `${lat.toFixed(3)},${lon.toFixed(3)},${days},${threshold}`;
}

function buildThresholds(rainMmThreshold: number, rainProbThreshold = DEFAULT_RAIN_PROB_THRESHOLD) {
  return {
    rainMmThreshold,
    rainProbThreshold,
    description: '雨天顺延判定阈值（非当日预报值；当日实际降水预报请查看 today 或 days[0]）',
  };
}

function weatherCodeToText(code: number): string {
  if (code === 0) return '晴';
  if (code <= 3) return '多云';
  if (code <= 48) return '雾';
  if (code <= 57) return '毛毛雨';
  if (code <= 67) return '雨';
  if (code <= 77) return '雪';
  if (code <= 82) return '阵雨';
  if (code <= 86) return '阵雪';
  return '雷阵雨';
}

function getFetch(): WeatherFetchFn {
  return customFetchFn || globalThis.fetch;
}

async function fetchOpenMeteo(
  lat: number,
  lon: number,
  days: number,
  threshold: number,
  rainProbThreshold: number,
  cityLabel: string,
): Promise<WeatherForecastResult> {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(String(lat))}` +
    `&longitude=${encodeURIComponent(String(lon))}` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max` +
    `&timezone=auto&forecast_days=${days}`;

  let lastErr: Error | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await getFetch()(url, { signal: AbortSignal.timeout(3500) });
      if (!res.ok) {
        lastErr = new Error(`open-meteo HTTP ${res.status}`);
        continue;
      }
      const json = (await res.json()) as {
        daily?: {
          time?: string[];
          weather_code?: number[];
          temperature_2m_max?: number[];
          temperature_2m_min?: number[];
          precipitation_sum?: number[];
          precipitation_probability_max?: number[];
        };
      };
      const times = json.daily?.time || [];
      if (!times.length) {
        lastErr = new Error('open-meteo 返回空预报序列');
        continue;
      }
      const daily: WeatherForecastDay[] = times.map((date, idx) => {
        const precip = Number(json.daily?.precipitation_sum?.[idx] ?? 0);
        const prob = Number(json.daily?.precipitation_probability_max?.[idx] ?? 0);
        const code = Number(json.daily?.weather_code?.[idx] ?? 0);
        return {
          date,
          precipitationMm: precip,
          precip,
          prob,
          tempMax: Number(json.daily?.temperature_2m_max?.[idx] ?? 0),
          tempMin: Number(json.daily?.temperature_2m_min?.[idx] ?? 0),
          weatherCode: code,
          weatherText: weatherCodeToText(code),
          rain: precip >= threshold || prob >= rainProbThreshold,
        };
      });
      const rainyDays = daily
        .filter((d) => d.precipitationMm >= threshold || (d.prob ?? 0) >= rainProbThreshold)
        .map((d) => ({ date: d.date, precipitationMm: d.precipitationMm, weatherCode: d.weatherCode }));
      const cachedAt = new Date().toISOString();
      return {
        enabled: true,
        provider: 'open_meteo',
        source: 'open-meteo',
        cityLabel,
        city: cityLabel,
        rainThresholdMm: threshold,
        rainMm: threshold,
        rainProb: rainProbThreshold,
        available: true,
        degraded: false,
        stale: false,
        cachedAt,
        degradedReason: null,
        thresholds: buildThresholds(threshold, rainProbThreshold),
        today: daily[0] || null,
        days: daily,
        rainyDays,
        daily,
        note: `共 ${daily.length} 天预报，强降雨预警 ${rainyDays.length} 天`,
      };
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastErr || new Error('open-meteo 请求失败');
}

async function fetchWttrIn(
  lat: number,
  lon: number,
  threshold: number,
  rainProbThreshold: number,
  cityLabel: string,
): Promise<WeatherForecastResult> {
  const url = `https://wttr.in/${encodeURIComponent(`${lat},${lon}`)}?format=j1`;
  const res = await getFetch()(url, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) {
    throw new Error(`wttr.in HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    weather?: Array<{
      date?: string;
      maxtempC?: string;
      mintempC?: string;
      hourly?: Array<{
        precipMM?: string;
        chanceofrain?: string;
        weatherDesc?: Array<{ value?: string }>;
        weatherCode?: string;
      }>;
    }>;
  };
  const rows = json.weather || [];
  if (!rows.length) {
    throw new Error('wttr.in 返回空预报序列');
  }
  const daily: WeatherForecastDay[] = rows.map((row) => {
    const hourly = row.hourly || [];
    const precip = Number(hourly.reduce((sum, h) => sum + (Number(h.precipMM) || 0), 0).toFixed(1));
    const prob = hourly.reduce((mx, h) => Math.max(mx, Number(h.chanceofrain) || 0), 0);
    const mid = hourly[Math.floor(hourly.length / 2)] || hourly[0];
    const code = Number(mid?.weatherCode || 0);
    const text = String(mid?.weatherDesc?.[0]?.value || '').trim() || weatherCodeToText(code);
    return {
      date: String(row.date || ''),
      precipitationMm: precip,
      precip,
      prob,
      tempMax: Number(row.maxtempC || 0),
      tempMin: Number(row.mintempC || 0),
      weatherCode: code,
      weatherText: text,
      rain: precip >= threshold || prob >= rainProbThreshold,
    };
  });
  const rainyDays = daily
    .filter((d) => d.precipitationMm >= threshold || (d.prob ?? 0) >= rainProbThreshold)
    .map((d) => ({ date: d.date, precipitationMm: d.precipitationMm, weatherCode: d.weatherCode }));
  const cachedAt = new Date().toISOString();
  return {
    enabled: true,
    provider: 'wttr.in',
    source: 'wttr.in',
    cityLabel,
    city: cityLabel,
    rainThresholdMm: threshold,
    rainMm: threshold,
    rainProb: rainProbThreshold,
    available: true,
    degraded: false,
    stale: false,
    cachedAt,
    degradedReason: null,
    thresholds: buildThresholds(threshold, rainProbThreshold),
    today: daily[0] || null,
    days: daily,
    rainyDays,
    daily,
    note: `备源 wttr.in 共 ${daily.length} 天预报，降雨预警 ${rainyDays.length} 天`,
  };
}

/**
 * 获取项目配置的天气预报（未启用时零网络请求；异常/超时按三态状态机优雅降级）
 */
export async function fetchProjectWeatherForecast(settings: ProjectSettings): Promise<WeatherForecastResult> {
  const cfg = settings?.weather;
  const threshold = Number.isFinite(Number(cfg?.rainThresholdMm)) ? Number(cfg!.rainThresholdMm) : 10;
  const rainProbThreshold = DEFAULT_RAIN_PROB_THRESHOLD;
  const cityLabel = cfg?.cityLabel || '';

  if (!cfg || !cfg.enabled) {
    return {
      enabled: false,
      provider: cfg?.provider || 'open_meteo',
      source: cfg?.provider || 'open-meteo',
      cityLabel,
      city: cityLabel,
      rainThresholdMm: threshold,
      rainMm: threshold,
      rainProb: rainProbThreshold,
      available: false,
      degraded: false,
      stale: false,
      cachedAt: null,
      degradedReason: null,
      thresholds: buildThresholds(threshold, rainProbThreshold),
      today: null,
      days: [],
      rainyDays: [],
      daily: [],
      note: '天气插件未启用',
    };
  }

  const lat = Number(cfg.latitude);
  const lon = Number(cfg.longitude);
  const days = Math.min(Math.max(Math.round(Number(cfg.forecastDays) || 7), 1), 16);

  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return {
      enabled: true,
      provider: cfg.provider || 'open_meteo',
      source: cfg.provider || 'open-meteo',
      cityLabel,
      city: cityLabel,
      rainThresholdMm: threshold,
      rainMm: threshold,
      rainProb: rainProbThreshold,
      available: false,
      degraded: true,
      stale: false,
      cachedAt: null,
      degradedReason: '未配置有效经纬度坐标，已跳过天气拉取',
      thresholds: buildThresholds(threshold, rainProbThreshold),
      today: null,
      days: [],
      rainyDays: [],
      daily: [],
      offlineFallback: true,
      note: '未配置有效经纬度坐标，已跳过天气拉取',
    };
  }

  const cacheKey = buildCacheKey(lat, lon, days, threshold);
  const now = Date.now();
  const hit = successCache.get(cacheKey);
  if (hit && now - hit.cachedAtMs < FRESH_CACHE_TTL_MS) {
    return { ...hit.payload, cached: true };
  }

  const neg = negativeCooldown.get(cacheKey);
  if (neg && neg.expiresAt > now) {
    if (hit && now - hit.cachedAtMs <= STALE_CACHE_MAX_AGE_MS) {
      return {
        ...hit.payload,
        available: true,
        degraded: true,
        stale: true,
        cachedAt: hit.cachedAtIso,
        degradedReason: neg.reason,
        offlineFallback: true,
        note: `天气服务暂不可用，已回退历史缓存（${hit.cachedAtIso}）`,
      };
    }
    return {
      enabled: true,
      provider: 'open_meteo',
      source: 'open-meteo',
      cityLabel,
      city: cityLabel,
      rainThresholdMm: threshold,
      rainMm: threshold,
      rainProb: rainProbThreshold,
      available: false,
      degraded: true,
      stale: false,
      cachedAt: null,
      degradedReason: neg.reason,
      thresholds: buildThresholds(threshold, rainProbThreshold),
      today: null,
      days: [],
      rainyDays: [],
      daily: [],
      offlineFallback: true,
      note: `天气服务暂不可用（冷却中）：${neg.reason}`,
    };
  }

  const existingInflight = inflightRequests.get(cacheKey);
  if (existingInflight) return existingInflight;

  const task = (async (): Promise<WeatherForecastResult> => {
    const errors: string[] = [];
    try {
      const fresh = await fetchOpenMeteo(lat, lon, days, threshold, rainProbThreshold, cityLabel);
      const t = Date.now();
      successCache.set(cacheKey, { cachedAtMs: t, cachedAtIso: fresh.cachedAt || new Date(t).toISOString(), payload: fresh });
      negativeCooldown.delete(cacheKey);
      return fresh;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    try {
      const backup = await fetchWttrIn(lat, lon, threshold, rainProbThreshold, cityLabel);
      const t = Date.now();
      successCache.set(cacheKey, { cachedAtMs: t, cachedAtIso: backup.cachedAt || new Date(t).toISOString(), payload: backup });
      negativeCooldown.delete(cacheKey);
      return backup;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    const reason = errors.join('；') || '主备天气源均不可达';
    negativeCooldown.set(cacheKey, { expiresAt: Date.now() + NEGATIVE_COOLDOWN_MS, reason });

    const staleHit = successCache.get(cacheKey);
    if (staleHit && Date.now() - staleHit.cachedAtMs <= STALE_CACHE_MAX_AGE_MS) {
      return {
        ...staleHit.payload,
        available: true,
        degraded: true,
        stale: true,
        cachedAt: staleHit.cachedAtIso,
        degradedReason: reason,
        offlineFallback: true,
        note: `主备天气源均失败，已回退历史缓存（${staleHit.cachedAtIso}）`,
      };
    }

    return {
      enabled: true,
      provider: 'open_meteo',
      source: 'open-meteo',
      cityLabel,
      city: cityLabel,
      rainThresholdMm: threshold,
      rainMm: threshold,
      rainProb: rainProbThreshold,
      available: false,
      degraded: true,
      stale: false,
      cachedAt: null,
      degradedReason: reason,
      thresholds: buildThresholds(threshold, rainProbThreshold),
      today: null,
      days: [],
      rainyDays: [],
      daily: [],
      offlineFallback: true,
      note: `天气服务不可达，已自动离线回退：${reason}`,
    };
  })().finally(() => {
    inflightRequests.delete(cacheKey);
  });

  inflightRequests.set(cacheKey, task);
  return task;
}

export function registerWeatherRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 获取项目天气预报（默认关闭时零网络请求） */
  app.get('/api/v1/projects/:projectId/weather/forecast', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const auth = await requireProjectModule(ctx, req, reply, projectId, 'dashboard', 'read');
    if (!auth) return;

    const proj = await ctx.db.queryOne<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id = ?', [
      projectId,
    ]);
    const settings = JSON.parse(proj?.settings_json || '{}') as ProjectSettings;
    const data = await fetchProjectWeatherForecast(settings);
    return { ok: true, data };
  });
}
