/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { CatalogChannel } from './types.ts';
import { getProxiedStreamUrl, requiresProxyFallback } from './stream-proxy.ts';
import { isMixedContent } from './stream-strategy.ts';

const activePreconnects = new Set<string>();
const manifestCache = new Map<string, { text: string; timestamp: number }>();
let prefetchCountLastMinute = 0;
let prefetchMinuteTimer: any = null;

function trackPrefetchCall() {
  if (!prefetchMinuteTimer) {
    prefetchMinuteTimer = setTimeout(() => {
      prefetchCountLastMinute = 0;
      prefetchMinuteTimer = null;
    }, 60000);
  }
  prefetchCountLastMinute++;
}

export function warmUp(url?: string | null): void {
  if (typeof window === 'undefined' || !url) return;
  try {
    const parsed = new URL(url);
    const origin = parsed.origin;
    if (activePreconnects.has(origin)) return;

    if (activePreconnects.size >= 6) {
      const first = activePreconnects.values().next().value;
      if (first) {
        activePreconnects.delete(first);
        const existingEl = document.querySelector(`link[href="${first}"]`);
        if (existingEl) existingEl.remove();
      }
    }

    activePreconnects.add(origin);
    const link = document.createElement('link');
    link.rel = 'preconnect';
    link.href = origin;
    link.crossOrigin = 'anonymous';
    document.head.appendChild(link);
  } catch {}
}

export async function prefetchManifest(channel: CatalogChannel | null): Promise<void> {
  if (typeof window === 'undefined' || !channel) return;
  if (document.hidden) return;
  
  const conn = (navigator as any).connection;
  if (conn && (conn.saveData || conn.effectiveType === '2g')) return;
  if (prefetchCountLastMinute >= 2) return;

  const primaryUrl = channel.primaryStreamUrl || channel.streams?.[0]?.url;
  if (!primaryUrl) return;

  const cached = manifestCache.get(primaryUrl);
  if (cached && Date.now() - cached.timestamp < 20000) {
    return;
  }

  trackPrefetchCall();

  const needsProxy = isMixedContent(primaryUrl) || requiresProxyFallback(primaryUrl) || Boolean(channel.streams?.[0]?.referrer || channel.streams?.[0]?.user_agent);
  const targetUrl = needsProxy ? getProxiedStreamUrl(primaryUrl, channel.streams?.[0]?.referrer, channel.streams?.[0]?.user_agent) : primaryUrl;

  const doPrefetch = async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(targetUrl, {
        method: 'GET',
        headers: { Accept: '*/*' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const text = await res.text();
        if (text && text.length < 500000) {
          manifestCache.set(primaryUrl, { text, timestamp: Date.now() });
        }
      }
    } catch {}
  };

  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(() => doPrefetch(), { timeout: 2000 });
  } else {
    setTimeout(doPrefetch, 500);
  }
}

export function getCachedManifest(url: string): string | null {
  const cached = manifestCache.get(url);
  if (cached && Date.now() - cached.timestamp < 20000) {
    return cached.text;
  }
  return null;
}
