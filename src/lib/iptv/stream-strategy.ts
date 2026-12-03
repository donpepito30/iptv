/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { getStreamHealthSync } from './health-checker.ts';
import { isStreamPenalized } from './stream-failures.ts';
import { getDeviceProfile } from './device-profile.ts';
import { CatalogStream } from './types.ts';

export const MAX_STREAMS_PER_CHANNEL = 3;

export type StreamEngineMethod = 'hls' | 'dash' | 'native' | 'direct' | 'mpegts';

export function getHealthRank(status?: string | null, url?: string): number {
  if (url && isStreamPenalized(url)) {
    return 10;
  }

  if (url) {
    const probeStatus = getStreamHealthSync(url);
    if (probeStatus === 'live') return 1;
    if (probeStatus === 'unstable') return 2;
    if (probeStatus === 'offline') return 8;
  }

  if (!status) return 3;
  const s = status.toLowerCase().trim();
  if (s === 'live' || s === 'online' || s === 'working') return 1;
  if (s === 'degraded' || s === 'slow') return 2;
  if (s === 'unknown') return 3;
  if (s === 'geo' || s === 'restricted') return 5;
  if (s === 'dead' || s === 'blocked' || s === 'error' || s === 'timeout') return 8;
  return 3;
}

function parseStreamQualityScore(stream: CatalogStream): number {
  const name = (stream.quality || (stream as any).name || '').toLowerCase();
  if (name.includes('4k') || name.includes('2160p')) return 4;
  if (name.includes('1080p') || name.includes('fhd')) return 3;
  if (name.includes('720p') || name.includes('hd')) return 2;
  if (name.includes('480p') || name.includes('sd') || name.includes('360p')) return 1;
  return 2; // default HD
}

/**
 * Intelligent stream ordering combining health, saved successful method,
 * device capabilities (prioritizing <=720p on mobile/slow devices), HTTPS, and quality.
 */
export function orderStreamsByHealth(streams: CatalogStream[]): CatalogStream[] {
  const copy = [...streams];
  const isHttps = typeof window !== 'undefined' && window.location.protocol === 'https:';
  const profile = getDeviceProfile();
  const isMobileOrSlow = profile.lowPowerDevice || profile.maxBufferSizeMb < 30;

  return copy.sort((a, b) => {
    // 1. Penalized streams go last
    const aPenalized = a.url ? isStreamPenalized(a.url) : false;
    const bPenalized = b.url ? isStreamPenalized(b.url) : false;
    if (aPenalized !== bPenalized) return aPenalized ? 1 : -1;

    // 2. Saved successful method preference
    const aMethod = a.url ? getSavedStreamMethod(a.url) : null;
    const bMethod = b.url ? getSavedStreamMethod(b.url) : null;
    if (aMethod && !bMethod) return -1;
    if (!aMethod && bMethod) return 1;

    // 3. Health status rank
    const rankA = getHealthRank(a.status, a.url);
    const rankB = getHealthRank(b.status, b.url);
    if (rankA !== rankB) return rankA - rankB;

    // 4. Device capacity quality matching (mobile/slow devices prefer <=720p over 1080p/4K)
    const qA = parseStreamQualityScore(a);
    const qB = parseStreamQualityScore(b);
    if (isMobileOrSlow) {
      const aIsLight = qA <= 2;
      const bIsLight = qB <= 2;
      if (aIsLight !== bIsLight) return aIsLight ? -1 : 1;
    }

    // 5. Protocol preference on HTTPS
    if (isHttps) {
      const aIsHttp = (a.url || '').toLowerCase().startsWith('http://');
      const bIsHttp = (b.url || '').toLowerCase().startsWith('http://');
      if (aIsHttp !== bIsHttp) return aIsHttp ? 1 : -1;
    }

    // 6. Descending quality
    return qB - qA;
  });
}

export function isMixedContent(url?: string | null): boolean {
  if (!url) return false;
  if (typeof window === 'undefined') return false;
  return window.location.protocol === 'https:' && url.toLowerCase().startsWith('http://');
}

export function filterAndPrepareStreams(streams: CatalogStream[]): {
  usable: CatalogStream[];
  discardedMixedContentCount: number;
} {
  const ordered = orderStreamsByHealth(streams);
  const usable: CatalogStream[] = [];

  for (const s of ordered) {
    if (!s || !s.url) continue;
    usable.push(s);
    if (usable.length >= MAX_STREAMS_PER_CHANNEL) break;
  }

  return { usable, discardedMixedContentCount: 0 };
}

export function getSavedStreamMethod(url: string): StreamEngineMethod | null {
  if (typeof window === 'undefined' || !url) return null;
  try {
    const raw = window.localStorage.getItem(`iptv:stream-method:${url}`);
    if (raw === 'hls' || raw === 'dash' || raw === 'native' || raw === 'direct' || raw === 'mpegts') {
      return raw;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveStreamMethod(url: string, method: StreamEngineMethod): void {
  if (typeof window === 'undefined' || !url) return;
  try {
    window.localStorage.setItem(`iptv:stream-method:${url}`, method);
  } catch {}
}
