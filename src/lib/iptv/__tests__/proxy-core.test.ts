/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { isIpBlocked, rewriteM3u8Content, signUrl, verifySignature } from '../../../server/proxy-core.ts';

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

console.log('Running Proxy Core & Security unit tests...');

// 1. IP Blocking (SSRF / Private IP ranges)
assert(isIpBlocked('127.0.0.1'), 'Block 127.0.0.1 loopback');
assert(isIpBlocked('10.0.0.5'), 'Block 10.x private network');
assert(isIpBlocked('172.16.0.2'), 'Block 172.16 private network');
assert(isIpBlocked('192.168.1.1'), 'Block 192.168 private network');
assert(isIpBlocked('169.254.169.254'), 'Block 169.254 cloud metadata');
assert(isIpBlocked('::1'), 'Block IPv6 loopback');
assert(isIpBlocked('::ffff:127.0.0.1'), 'Block IPv4-mapped loopback IPv6');
assert(!isIpBlocked('93.184.216.34'), 'Allow public IP example.com');

// 2. URL Signing and verification
const target = 'https://example.com/live/playlist.m3u8';
const { exp, sig } = signUrl(target, 'https://ref.com', 'Mozilla');
assert(verifySignature(target, 'https://ref.com', 'Mozilla', String(exp), sig), 'Valid signature passes verification');
assert(!verifySignature(target, 'https://ref.com', 'Mozilla', String(exp), 'deadbeef'), 'Manipulated signature fails');
assert(!verifySignature(target, 'https://ref.com', 'Mozilla', String(Date.now() - 1000), sig), 'Expired signature fails');

// 3. M3U8 Rewriting with signature and selective CORS
const m3u8Content = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-KEY:METHOD=AES-128,URI="key.key"
segment1.ts
https://external.cdn.com/segment2.ts`;

const rewrittenCors = rewriteM3u8Content(m3u8Content, 'https://origin.com/playlist.m3u8', null, null, true);
assert(rewrittenCors.includes('URI="/api/stream-proxy?url='), 'Keys must be proxied');
assert(rewrittenCors.includes('https://origin.com/segment1.ts'), 'Segments left direct when CORS allowed');
assert(rewrittenCors.includes('https://external.cdn.com/segment2.ts'), 'Absolute segments left direct when CORS allowed');

const rewrittenNoCors = rewriteM3u8Content(m3u8Content, 'https://origin.com/playlist.m3u8', null, null, false);
assert(rewrittenNoCors.includes('/api/stream-proxy?url='), 'Segments proxied when CORS not allowed');

console.log('✅ All Proxy Core & Security unit tests passed successfully!');
