/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import Hls from 'hls.js';
import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react';
import { getDeviceProfile } from './device-profile.ts';
import { classifyError, classifyErrorDetailed, detectErrorKind, ErrorKind, nextFallback, watchdogMs } from './player-fallback.ts';
import { canPlayNativeHls, detectStreamFormat, getOptimizedHlsConfig } from './player-formats.ts';
import { setupHlsEventListeners } from './player-hls-events.ts';
import { getReconnectDelayMs, isBrowserOnline } from './player-reconnect.ts';
import { INITIAL_PLAYER_STATE, playerEngineReducer, PlayerEngineState, PlayerAction, PlayerState } from './player-reducer.ts';
import { getBufferAhead, getDroppedFrames } from './player-telemetry.ts';
import { loadShakaDash } from './shaka-loader.ts';
import { loadMpegtsPlayer } from './mpegts-loader.ts';
import { recordStreamFailure, recordStreamSuccess } from './stream-failures.ts';
import { getLastWorkingStreamIndex, saveLastWorkingStreamIndex } from './stream-preference.ts';
import { getProxiedStreamUrl, requiresProxyFallback, saveStreamRequiresProxy } from './stream-proxy.ts';
import { filterAndPrepareStreams, isMixedContent, MAX_STREAMS_PER_CHANNEL, saveStreamMethod, getSavedStreamMethod } from './stream-strategy.ts';
import { CatalogChannel } from './types.ts';

export type { PlayerState };

export function usePlayerEngine(channel: CatalogChannel | null, isPlaying = true) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const secondaryVideoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const shakaRef = useRef<any>(null);
  const mpegtsRef = useRef<any>(null);
  const secondaryEngineRef = useRef<any>(null);

  const watchdogTimerRef = useRef<number | null>(null);
  const telemetryTimerRef = useRef<number | null>(null);
  const networkRetryTimerRef = useRef<number | null>(null);
  const stallTimerRef = useRef<number | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const happyEyeballsTimerRef = useRef<number | null>(null);
  const zappingAbortControllerRef = useRef<AbortController | null>(null);

  const reconnectAttemptRef = useRef<number>(0);
  const mediaRecoveryCountRef = useRef<number>(0);
  const networkRecoveryCountRef = useRef<number>(0);

  const handleFailureRef = useRef<(kind: ErrorKind, msg: string, fromIdx: number, wasProxy: boolean) => void>(() => {});
  const loadStreamAtIndexRef = useRef<(index: number, forceProxy?: boolean) => Promise<void>>(async () => {});

  const stateRef = useRef<PlayerEngineState>(INITIAL_PLAYER_STATE);

  const { usable: usableStreams, discardedMixedContentCount } = useMemo(() => {
    const list = channel?.streams?.length
      ? channel.streams
      : channel?.primaryStreamUrl
      ? [{ url: channel.primaryStreamUrl, status: 'online' as const }]
      : [];
    return filterAndPrepareStreams(list);
  }, [channel?.id]);

  const [state, dispatch] = useReducer<React.Reducer<PlayerEngineState, PlayerAction>>(
    playerEngineReducer,
    INITIAL_PLAYER_STATE
  );

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const clearTimers = () => {
    if (watchdogTimerRef.current) clearTimeout(watchdogTimerRef.current);
    if (telemetryTimerRef.current) clearInterval(telemetryTimerRef.current);
    if (networkRetryTimerRef.current) clearTimeout(networkRetryTimerRef.current);
    if (stallTimerRef.current) clearTimeout(stallTimerRef.current);
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    if (happyEyeballsTimerRef.current) clearTimeout(happyEyeballsTimerRef.current);
    watchdogTimerRef.current = null;
    telemetryTimerRef.current = null;
    networkRetryTimerRef.current = null;
    stallTimerRef.current = null;
    reconnectTimerRef.current = null;
    happyEyeballsTimerRef.current = null;
  };

  const destroyEngines = () => {
    clearTimers();
    mediaRecoveryCountRef.current = 0;
    networkRecoveryCountRef.current = 0;
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    if (shakaRef.current) {
      shakaRef.current.destroy();
      shakaRef.current = null;
    }
    if (mpegtsRef.current) {
      try {
        mpegtsRef.current.destroy();
      } catch {}
      mpegtsRef.current = null;
    }
    if (secondaryEngineRef.current) {
      try {
        if (typeof secondaryEngineRef.current.destroy === 'function') secondaryEngineRef.current.destroy();
      } catch {}
      secondaryEngineRef.current = null;
    }
    if (secondaryVideoRef.current) {
      secondaryVideoRef.current.src = '';
      secondaryVideoRef.current.load();
    }
  };

  const loadStreamAtIndex = useCallback(
    async (index: number, forceProxy = false, isSecondary = false) => {
      if (!isSecondary) {
        destroyEngines();
      }
      const video = isSecondary ? secondaryVideoRef.current : videoRef.current;

      if (!isBrowserOnline()) {
        if (!isSecondary) dispatch({ type: 'SET_ERROR', kind: 'offline', message: 'Sin conexión a internet' });
        return;
      }

      if (!channel || usableStreams.length === 0) {
        if (!isSecondary) {
          const kind = discardedMixedContentCount > 0 ? 'mixed_content' : 'dead';
          dispatch({ type: 'SET_ERROR', kind, message: classifyError(kind) });
        }
        return;
      }

      const stream = usableStreams[index] || usableStreams[0];
      const hasCustomHeaders = Boolean(stream.referrer || stream.user_agent);
      const needsProxy = forceProxy || isMixedContent(stream.url) || requiresProxyFallback(stream.url) || hasCustomHeaders;
      const effectiveUrl = needsProxy ? getProxiedStreamUrl(stream.url, stream.referrer, stream.user_agent) : stream.url;

      if (!isSecondary) {
        dispatch({ type: 'START_LOADING', streamIndex: index, usingProxy: needsProxy });
        watchdogTimerRef.current = window.setTimeout(() => {
          handleFailureRef.current('timeout', classifyError('timeout'), index, needsProxy);
        }, watchdogMs(needsProxy, true));
      }

      if (!video) return;

      // 1. Detect format using original stream.url
      const format = detectStreamFormat(stream.url);
      const savedMethod = getSavedStreamMethod(stream.url);

      if (format === 'mpegts' || savedMethod === 'mpegts') {
        const player = await loadMpegtsPlayer(video, effectiveUrl, (kind, msg) => {
          if (!isSecondary) handleFailureRef.current(kind as ErrorKind, msg, index, needsProxy);
        });
        if (player) {
          if (isSecondary) {
            secondaryEngineRef.current = player;
          } else {
            mpegtsRef.current = player;
            saveStreamMethod(stream.url, 'mpegts');
            dispatch({ type: 'UPDATE_TELEMETRY', telemetry: { engineName: 'mpegts.js', isProxy: needsProxy } });
          }
          return;
        }
      }

      if (format === 'direct-video' || format === 'audio') {
        video.src = effectiveUrl;
        video.load();
        if (isPlaying) video.play().catch(() => {});
        if (!isSecondary) {
          saveStreamMethod(stream.url, 'direct');
          dispatch({ type: 'UPDATE_TELEMETRY', telemetry: { engineName: 'HTML5 Direct', isProxy: needsProxy } });
        }
        return;
      }

      if (format === 'dash' || savedMethod === 'dash') {
        const player = await loadShakaDash(video, effectiveUrl, (kind, msg) => {
          if (!isSecondary) handleFailureRef.current(kind, msg, index, needsProxy);
        });
        if (player) {
          if (isSecondary) {
            secondaryEngineRef.current = player;
          } else {
            shakaRef.current = player;
            saveStreamMethod(stream.url, 'dash');
            dispatch({ type: 'UPDATE_TELEMETRY', telemetry: { engineName: 'Shaka DASH', isProxy: needsProxy } });
          }
          return;
        }
      }

      if (Hls.isSupported()) {
        const deviceProfile = getDeviceProfile();
        const hls = new Hls(getOptimizedHlsConfig(true, !needsProxy, deviceProfile));
        if (isSecondary) {
          secondaryEngineRef.current = hls;
        } else {
          hlsRef.current = hls;
        }

        hls.loadSource(effectiveUrl);
        hls.attachMedia(video);

        if (!isSecondary) {
          setupHlsEventListeners({
            hls,
            video,
            effectiveUrl,
            needsProxy,
            stream,
            streamIndex: index,
            isPlaying,
            dispatch,
            watchdogTimerRef,
            networkRetryTimerRef,
            networkRecoveryCountRef,
            mediaRecoveryCountRef,
            onFailure: (k, m, i, p) => handleFailureRef.current(k, m, i, p),
          });
          saveStreamMethod(stream.url, 'hls');
        } else {
          hls.on(Hls.Events.FRAG_LOADED, () => {
            if (secondaryVideoRef.current && videoRef.current) {
              destroyEngines();
              loadStreamAtIndexRef.current(index, needsProxy);
            }
          });
        }
      } else if (canPlayNativeHls(video)) {
        video.src = effectiveUrl;
        video.load();
        if (isPlaying) video.play().catch(() => {});
        if (!isSecondary) saveStreamMethod(stream.url, 'native');
      } else {
        if (!isSecondary) handleFailureRef.current('format', classifyError('format'), index, needsProxy);
      }
    },
    [channel?.id, usableStreams, isPlaying, discardedMixedContentCount]
  );

  const reconnectCurrentStream = useCallback(() => {
    if (!isBrowserOnline() || document.hidden) return;
    if (reconnectAttemptRef.current < 3) {
      const attempt = ++reconnectAttemptRef.current;
      const delay = getReconnectDelayMs(attempt);
      dispatch({ type: 'START_RECONNECTING', attempt, maxAttempts: 3 });
      reconnectTimerRef.current = window.setTimeout(() => {
        loadStreamAtIndexRef.current(stateRef.current.streamIndex, stateRef.current.usingProxy);
      }, delay);
    } else {
      reconnectAttemptRef.current = 0;
      const s = usableStreams[stateRef.current.streamIndex];
      if (s?.url) recordStreamFailure(s.url);
      handleFailureRef.current('timeout', classifyError('timeout'), stateRef.current.streamIndex, stateRef.current.usingProxy);
    }
  }, [usableStreams]);

  const handleFailure = useCallback((kind: ErrorKind, message: string, fromIndex: number, wasProxy: boolean) => {
    destroyEngines();
    const stream = usableStreams[fromIndex];
    if (stream?.url) recordStreamFailure(stream.url);

    const classification = classifyErrorDetailed(kind, message);

    if (!wasProxy && stream?.url && classification.shouldRetryProxy) {
      saveStreamRequiresProxy(stream.url, true);
      loadStreamAtIndexRef.current(fromIndex, true);
      return;
    }

    if (nextFallback(fromIndex, usableStreams.length, MAX_STREAMS_PER_CHANNEL) === 'next_stream') {
      reconnectAttemptRef.current = 0;
      loadStreamAtIndexRef.current(fromIndex + 1, false);
    } else {
      dispatch({ type: 'SET_ERROR', kind, message: classification.message });
    }
  }, [usableStreams]);

  handleFailureRef.current = handleFailure;
  loadStreamAtIndexRef.current = loadStreamAtIndex;

  // Video element events, freeze watchdog & Happy Eyeballs secondary starter
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const onPlaying = () => {
      if (watchdogTimerRef.current) clearTimeout(watchdogTimerRef.current);
      if (stallTimerRef.current) clearTimeout(stallTimerRef.current);
      if (happyEyeballsTimerRef.current) clearTimeout(happyEyeballsTimerRef.current);
      reconnectAttemptRef.current = 0;
      const s = usableStreams[stateRef.current.streamIndex];
      if (s?.url) recordStreamSuccess(s.url);
      if (channel?.id) saveLastWorkingStreamIndex(channel.id, stateRef.current.streamIndex);
      dispatch({ type: 'SET_PLAYING' });
    };

    const onFragLoadedOrPlayingFirst = () => {
      if (happyEyeballsTimerRef.current) {
        clearTimeout(happyEyeballsTimerRef.current);
        happyEyeballsTimerRef.current = null;
      }
    };

    const onStallOrWait = () => {
      if (document.hidden) return;
      if (!stallTimerRef.current && !video.paused && isPlaying) {
        stallTimerRef.current = window.setTimeout(() => {
          if (video && !video.paused && getBufferAhead(video) <= 0.2) {
            reconnectCurrentStream();
          }
          stallTimerRef.current = null;
        }, 5000);
      }
    };

    const onError = () => {
      if (document.hidden) return;
      const kind = detectErrorKind(video.error, usableStreams[stateRef.current.streamIndex]?.url, stateRef.current.usingProxy);
      handleFailureRef.current(kind, classifyError(kind), stateRef.current.streamIndex, stateRef.current.usingProxy);
    };

    video.addEventListener('playing', onPlaying);
    video.addEventListener('timeupdate', onFragLoadedOrPlayingFirst, { once: true });
    video.addEventListener('waiting', onStallOrWait);
    video.addEventListener('stalled', onStallOrWait);
    video.addEventListener('error', onError);

    telemetryTimerRef.current = window.setInterval(() => {
      if (video && !video.paused && !document.hidden) {
        const prof = getDeviceProfile();
        const dropped = getDroppedFrames(video);
        dispatch({
          type: 'UPDATE_TELEMETRY',
          telemetry: {
            bufferSec: getBufferAhead(video),
            droppedFrames: dropped,
            resolution: video.videoWidth ? `${video.videoWidth}x${video.videoHeight}` : '--',
            isAudioOnly: video.videoWidth === 0 && video.currentTime > 2,
            deviceTier: prof.label,
            bufferCapMb: prof.maxBufferSizeMb,
          },
        });
      }
    }, 1500);

    return () => {
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('timeupdate', onFragLoadedOrPlayingFirst);
      video.removeEventListener('waiting', onStallOrWait);
      video.removeEventListener('stalled', onStallOrWait);
      video.removeEventListener('error', onError);
      if (telemetryTimerRef.current) clearInterval(telemetryTimerRef.current);
      if (stallTimerRef.current) clearInterval(stallTimerRef.current);
    };
  }, [state.streamIndex, state.usingProxy, usableStreams, channel?.id, isPlaying, reconnectCurrentStream]);

  // Online / Visibility automatic recovery & liveEdge seek
  useEffect(() => {
    const handleOnline = () => {
      if (state.status === 'error' || state.status === 'reconnecting') {
        reconnectAttemptRef.current = 0;
        loadStreamAtIndexRef.current(state.streamIndex, false);
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (state.status === 'error' || state.status === 'reconnecting') {
          loadStreamAtIndexRef.current(state.streamIndex, state.usingProxy);
        } else if (hlsRef.current && (hlsRef.current as any).liveSyncPosition) {
          const livePos = (hlsRef.current as any).liveSyncPosition;
          if (videoRef.current && Math.abs(videoRef.current.currentTime - livePos) > 30) {
            videoRef.current.currentTime = livePos;
          }
        }
      }
    };

    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [state.status, state.streamIndex, state.usingProxy]);

  // Initial playback: Happy Eyeballs stepped startup
  useEffect(() => {
    let cancelled = false;
    if (!channel || usableStreams.length === 0) {
      destroyEngines();
      return;
    }

    if (zappingAbortControllerRef.current) {
      zappingAbortControllerRef.current.abort();
    }
    zappingAbortControllerRef.current = new AbortController();

    dispatch({ type: 'START_CHECKING' });
    const preferred = getLastWorkingStreamIndex(channel.id, usableStreams.length);

    loadStreamAtIndex(preferred, false, false);

    if (usableStreams.length > 1) {
      happyEyeballsTimerRef.current = window.setTimeout(() => {
        if (!cancelled && stateRef.current.status === 'checking') {
          const secondIdx = preferred === 0 ? 1 : 0;
          loadStreamAtIndex(secondIdx, false, true);
        }
      }, 1500);
    }

    return () => {
      cancelled = true;
      if (happyEyeballsTimerRef.current) clearTimeout(happyEyeballsTimerRef.current);
      destroyEngines();
    };
  }, [channel?.id, usableStreams, loadStreamAtIndex]);

  return {
    videoRef,
    secondaryVideoRef,
    status: state.status,
    currentStreamIndex: state.streamIndex,
    usableStreams,
    usingProxy: state.usingProxy,
    currentStream: usableStreams[state.streamIndex] || null,
    errorKind: state.errorKind,
    errorMessage: state.errorMessage,
    qualityLevels: state.qualityLevels,
    currentLevelIndex: state.currentLevelIndex,
    reconnectAttempt: state.reconnectAttempt,
    maxAttempts: state.maxAttempts,
    telemetry: state.telemetry,
    setQualityLevel: useCallback((idx: number) => {
      if (hlsRef.current) {
        hlsRef.current.currentLevel = idx;
        dispatch({ type: 'SET_CURRENT_LEVEL', levelIndex: idx });
      }
    }, []),
    retry: useCallback(() => loadStreamAtIndexRef.current(stateRef.current.streamIndex, false), []),
    retryWithProxy: useCallback(() => {
      const s = usableStreams[stateRef.current.streamIndex];
      if (s?.url) saveStreamRequiresProxy(s.url, true);
      loadStreamAtIndexRef.current(stateRef.current.streamIndex, true);
    }, [usableStreams]),
    switchStreamIndex: useCallback((idx: number) => {
      if (zappingAbortControllerRef.current) zappingAbortControllerRef.current.abort();
      loadStreamAtIndexRef.current(idx, false);
    }, []),
    discardedMixedContentCount,
  };
}
