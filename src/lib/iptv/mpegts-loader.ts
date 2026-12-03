/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import mpegts from 'mpegts.js';

export function isMpegtsSupported(): boolean {
  try {
    return Boolean(mpegts.getFeatureList().mseLivePlayback);
  } catch {
    return false;
  }
}

export async function loadMpegtsPlayer(
  video: HTMLVideoElement,
  url: string,
  onError: (kind: string, msg: string) => void
): Promise<any | null> {
  if (!isMpegtsSupported()) {
    onError('format', 'MPEG-TS MSE live playback not supported in this browser');
    return null;
  }

  try {
    const player = mpegts.createPlayer(
      {
        type: 'mse',
        isLive: true,
        url,
      },
      {
        enableWorker: true,
        lazyLoadMaxDuration: 3 * 60,
        seekType: 'range',
        liveBufferLatencyChasing: true,
        autoCleanupSourceBuffer: true,
        stashInitialSize: 128 * 1024,
      }
    );

    player.attachMediaElement(video);
    player.load();
    Promise.resolve(player.play()).catch(() => {});

    player.on(mpegts.Events.ERROR, (errorType: string, errorDetail: string) => {
      onError('timeout', `MPEG-TS error: ${errorType} - ${errorDetail}`);
    });

    return player;
  } catch (err: any) {
    onError('format', err?.message || 'Failed to initialize MPEG-TS player');
    return null;
  }
}
