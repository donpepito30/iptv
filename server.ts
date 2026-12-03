/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import {
  handleHealth,
  handleImageProxy,
  handleProbe,
  handleStreamProxy,
} from './src/server/proxy-core.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);

  // Mount unified proxy routes
  app.all(['/api/stream-proxy', '/api/proxy'], (req, res) => {
    handleStreamProxy(req, res).catch(() => {
      if (!res.headersSent) res.status(500).end();
    });
  });

  app.get('/api/image-proxy', (req, res) => {
    handleImageProxy(req, res).catch(() => {
      if (!res.headersSent) res.status(502).end();
    });
  });

  app.get('/api/probe', (req, res) => {
    handleProbe(req, res).catch(() => {
      if (!res.headersSent) res.status(504).end();
    });
  });

  app.get('/api/health', (req, res) => {
    handleHealth(req, res);
  });

  // Mount Vite middleware in development or serve static in production
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  app.listen(Number(PORT), '0.0.0.0', () => {
    console.log(`[IPTV Server] Running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
