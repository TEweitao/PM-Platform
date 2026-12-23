/**
 * @module server/modules/weather
 * @description 插件化天气适配器（默认关闭、零外部依赖、30 分钟内存缓存、离线自动优雅回退）。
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
}

export interface WeatherForecastResult {
  enabled: boolean;
  provider: string;
  cityLabel: string;
  rainThresholdMm: number;
  rainyDays: Array<{ date: string; precipitationMm: number; weatherCode: number }>;
  daily: WeatherForecastDay[];
  cached?: boolean;
  offlineFallback?: boolean;
  note?: string;
}

const CACHE_TTL_MS = 30 * 60 * 1000;
const weatherCache = new Map<string, { expiresAt: number; payload: WeatherForecastResult }>();

/**
 * 获取项目配置的天气预报（未启用或无坐标时零网络请求；异常/超时自动离线回退不抛错）
 */
export async function fetchProjectWeatherForecast(settings: ProjectSettings): Promise<WeatherForecastResult> {
  const cfg = settings?.weather;
  if (!cfg || !cfg.enabled) {
    return {
      enabled: false,
      provider: cfg?.provider || 'open_meteo',
      cityLabel: cfg?.cityLabel || '',
      rainThresholdMm: cfg?.rainThresholdMm ?? 10,
      rainyDays: [],
      daily: [],
      note: '天气插件未启用',
    };
  }

  const lat = Number(cfg.latitude);
  const lon = Number(cfg.longitude);
  const days = Math.min(Math.max(Math.round(Number(cfg.forecastDays) || 7), 1), 16);
  const threshold = Number.isFinite(Number(cfg.rainThresholdMm)) ? Number(cfg.rainThresholdMm) : 10;

  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return {
      enabled: true,
      provider: cfg.provider || 'open_meteo',
      cityLabel: cfg.cityLabel || '',
      rainThresholdMm: threshold,
      rainyDays: [],
      daily: [],
      offlineFallback: true,
      note: '未配置有效经纬度坐标，已跳过天气拉取',
    };
  }

  const cacheKey = `${lat.toFixed(3)},${lon.toFixed(3)},${days},${threshold}`;
  const hit = weatherCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) {
    return { ...hit.payload, cached: true };
  }

  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(String(lat))}` +
      `&longitude=${encodeURIComponent(String(lon))}` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum` +
      `&timezone=auto&forecast_days=${days}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) {
      return {
        enabled: true,
        provider: 'open_meteo',
        cityLabel: cfg.cityLabel || '',
        rainThresholdMm: threshold,
        rainyDays: [],
        daily: [],
        offlineFallback: true,
        note: `天气服务返回 HTTP ${res.status}，已离线回退`,
      };
    }

    const json = (await res.json()) as {
      daily?: {
        time?: string[];
        weather_code?: number[];
        temperature_2m_max?: number[];
        temperature_2m_min?: number[];
        precipitation_sum?: number[];
      };
    };

    const times = json.daily?.time || [];
    const daily: WeatherForecastDay[] = times.map((date, idx) => ({
      date,
      precipitationMm: Number(json.daily?.precipitation_sum?.[idx] ?? 0),
      tempMax: Number(json.daily?.temperature_2m_max?.[idx] ?? 0),
      tempMin: Number(json.daily?.temperature_2m_min?.[idx] ?? 0),
      weatherCode: Number(json.daily?.weather_code?.[idx] ?? 0),
    }));
    const rainyDays = daily
      .filter((d) => d.precipitationMm >= threshold)
      .map((d) => ({ date: d.date, precipitationMm: d.precipitationMm, weatherCode: d.weatherCode }));

    const payload: WeatherForecastResult = {
      enabled: true,
      provider: 'open_meteo',
      cityLabel: cfg.cityLabel || '',
      rainThresholdMm: threshold,
      rainyDays,
      daily,
      note: `共 ${days} 天预报，强降雨预警 ${rainyDays.length} 天`,
    };
    weatherCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, payload });
    return payload;
  } catch {
    return {
      enabled: true,
      provider: 'open_meteo',
      cityLabel: cfg.cityLabel || '',
      rainThresholdMm: threshold,
      rainyDays: [],
      daily: [],
      offlineFallback: true,
      note: '天气服务不可达，已自动离线回退',
    };
  }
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
