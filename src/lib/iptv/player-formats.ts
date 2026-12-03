/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HlsConfig } from 'hls.js';
import { DeviceProfile, getDeviceProfile } from './device-profile.ts';

export type StreamFormat = 'hls' | 'dash' | 'mpegts' | 'direct-video' | 'audio' | 'unknown';

const formatCache = new Map<string, StreamFormat>();

/**
 * Robust format detection inspecting URL extensions, query strings, and paths.
 * Adds 'mpegts' category and removes 'ts' from direct-video.
 */
export function detectStreamFormat(url: string): StreamFormat {
  if (!url) return 'unknown';
  if (formatCache.has(url)) {
    return formatCache.get(url)!;
  }

  const cleanUrl = url.split('?')[0].toLowerCase();
  const lowerUrl = url.toLowerCase();

  // DASH Manifests
  if (cleanUrl.endsWith('.mpd') || lowerUrl.includes('.mpd?')) {
    formatCache.set(url, 'dash');
    return 'dash';
  }

  // HLS Playlists
  if (cleanUrl.endsWith('.m3u8') || lowerUrl.includes('.m3u8?') || lowerUrl.includes('/hls/')) {
    formatCache.set(url, 'hls');
    return 'hls';
  }

  // MPEG-TS streams (.ts, .m2ts, paths with /live/, /stream/, ?type=ts, or extensionless with non-standard port)
  if (
    cleanUrl.endsWith('.ts') ||
    cleanUrl.endsWith('.m2ts') ||
    lowerUrl.includes('type=ts') ||
    lowerUrl.includes('/live/') ||
    lowerUrl.includes('/stream/') ||
    lowerUrl.includes('/playlist.ts')
  ) {
    formatCache.set(url, 'mpegts');
    return 'mpegts';
  }

  // Check if extensionless URL with non-standard port
  try {
    const parsed = new URL(url);
    const hasExt = /\.[0-9a-z]{2,4}$/i.test(parsed.pathname);
    const nonStandardPort = parsed.port && parsed.port !== '80' && parsed.port !== '443';
    if (!hasExt && nonStandardPort) {
      formatCache.set(url, 'mpegts');
      return 'mpegts';
    }
  } catch {}

  // Direct HTML5 Video Containers (excluding raw .ts)
  if (
    cleanUrl.endsWith('.mp4') ||
    cleanUrl.endsWith('.m4v') ||
    cleanUrl.endsWith('.webm') ||
    cleanUrl.endsWith('.mov') ||
    cleanUrl.endsWith('.mkv')
  ) {
    formatCache.set(url, 'direct-video');
    return 'direct-video';
  }

  // Direct Audio Streams
  if (
    cleanUrl.endsWith('.mp3') ||
    cleanUrl.endsWith('.aac') ||
    cleanUrl.endsWith('.m4a') ||
    cleanUrl.endsWith('.ogg') ||
    cleanUrl.endsWith('.flac') ||
    cleanUrl.endsWith('.wav')
  ) {
    formatCache.set(url, 'audio');
    return 'audio';
  }

  // Default to HLS for IPTV streams
  formatCache.set(url, 'hls');
  return 'hls';
}

/**
 * Sniffs first bytes of ambiguous streams if needed:
 * #EXTM3U -> HLS; 0x47 every 188 bytes -> MPEG-TS; <MPD -> DASH
 */
export async function sniffStreamFormat(url: string, customHeaders?: Record<string, string>): Promise<StreamFormat> {
  const initial = detectStreamFormat(url);
  if (initial !== 'hls') return initial;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-2048', Accept: '*/*', ...(customHeaders || {}) },
      signal: controller.signal,
    });
    clearTimeout(timer);

    const buf = await res.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes.length === 0) return initial;

    const text = new TextDecoder().decode(bytes.slice(0, 512)).trim();
    if (text.startsWith('#EXTM3U') || text.includes('#EXT-X-STREAM-INF')) {
      formatCache.set(url, 'hls');
      return 'hls';
    }
    if (text.startsWith('<MPD') || text.includes('xmlns="urn:mpeg:dash')) {
      formatCache.set(url, 'dash');
      return 'dash';
    }

    // Check for MPEG-TS sync byte 0x47
    let syncCount = 0;
    for (let i = 0; i < bytes.length - 376; i += 188) {
      if (bytes[i] === 0x47) syncCount++;
    }
    if (syncCount >= 2) {
      formatCache.set(url, 'mpegts');
      return 'mpegts';
    }
  } catch {}

  return initial;
}

/**
 * Returns optimized HLS config tuned for low latency, startLevel, and network bandwidth estimates.
 */
export function getOptimizedHlsConfig(
  lowLatency: boolean,
  fastFail = false,
  customProfile?: DeviceProfile,
  manifestText?: string
): Partial<HlsConfig> {
  const profile = customProfile || getDeviceProfile();
  const maxBufferSize = profile.maxBufferSizeMb * 1024 * 1024;

  const hasPartInf = manifestText ? manifestText.includes('#EXT-X-PART-INF') : false;
  const useLowLatency = lowLatency && hasPartInf;

  // EffectiveType bandwidth estimate
  let defaultEst = 5000000; // 4g default
  const conn = typeof navigator !== 'undefined' ? (navigator as any).connection : null;
  if (conn) {
    if (conn.effectiveType === '2g') defaultEst = 200000;
    else if (conn.effectiveType === '3g') defaultEst = 800000;
    else if (conn.effectiveType === '4g') defaultEst = 5000000;
  }

  return {
    enableWorker: true,
    lowLatencyMode: useLowLatency,
    backBufferLength: profile.backBufferLengthSec,
    maxBufferLength: profile.maxBufferLengthSec,
    maxMaxBufferLength: profile.maxMaxBufferLengthSec,
    maxBufferSize,
    manifestLoadingTimeOut: fastFail ? 4000 : 10000,
    manifestLoadingMaxRetry: fastFail ? 0 : 3,
    manifestLoadingRetryDelay: 1000,
    manifestLoadingMaxRetryTimeout: 16000,
    levelLoadingTimeOut: fastFail ? 4000 : 10000,
    levelLoadingMaxRetry: fastFail ? 0 : 3,
    fragLoadingTimeOut: fastFail ? 8000 : 15000,
    fragLoadingMaxRetry: fastFail ? 1 : 4,
    fragLoadingRetryDelay: 1000,
    startFragPrefetch: true,
    capLevelToPlayerSize: profile.capLevelToPlayerSize,
    maxStarvationDelay: 4,
    maxLoadingDelay: 4,
    testBandwidth: true,
    progressive: true,
    abrEwmaDefaultEstimate: defaultEst,
    liveSyncDurationCount: profile.lowPowerDevice ? 2 : 3,
    liveMaxLatencyDurationCount: profile.lowPowerDevice ? 5 : 6,
  };
}

export function isAppleWebKit(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const isSafari = /Safari/i.test(ua) && !/Chrome|CriOS|Android|FxiOS/i.test(ua);
  const isIOS = /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return isSafari || isIOS;
}

export function canPlayNativeHls(video: HTMLVideoElement | null): boolean {
  if (!video) return false;
  const canPlay = video.canPlayType('application/vnd.apple.mpegurl');
  return canPlay === 'probably' || canPlay === 'maybe';
}
