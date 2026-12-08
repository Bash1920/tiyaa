const express = require('express');
const http = require('http');
const cors = require('cors');
const { WebSocketServer } = require('ws');

const analysisRoutes = require('./routes/analysis');
const signalRoutes = require('./routes/signals');
const marketDataRoutes = require('./routes/marketData');
const insightRoutes = require('./routes/insight');
const fnoRoutes = require('./routes/fno');
const signalBoardRoutes = require('./routes/signalBoard');
const quoteRoutes = require('./routes/quote');
const analysisService = require('./services/analysisService');

const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.use('/api/v1/analysis', analysisRoutes);
app.use('/api/v1/signals', signalRoutes);
app.use('/api/v1/market-data', marketDataRoutes);
app.use('/api/v1/insight', insightRoutes);
app.use('/api/v1/fno', fnoRoutes);
app.use('/api/v1/quote', quoteRoutes);
app.use('/api/v1/signal-board', signalBoardRoutes);

app.get('/health', (_req, res) =>
  res.json({ status: 'OK', timestamp: new Date().toISOString() })
);

app.use((err, _req, res, _next) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Something went wrong' });
});

// ---- WebSocket: subscribe to {symbol, timeframe}, get pushed signals ----
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

const subscriptions = new Map(); // "SYM:tf" -> Set<ws>
const REFRESH_MS = +(process.env.SIGNAL_REFRESH_MS || 60_000);

wss.on('connection', (ws) => {
  ws.subs = new Set();
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const key = `${(msg.symbol || '').toUpperCase()}:${msg.timeframe || '5m'}`;

    if (msg.action === 'subscribe' && msg.symbol) {
      if (!subscriptions.has(key)) subscriptions.set(key, new Set());
      subscriptions.get(key).add(ws);
      ws.subs.add(key);
      ws.send(JSON.stringify({ type: 'subscribed', key }));
      pushAnalysis(key); // immediate first result
    } else if (msg.action === 'unsubscribe' && msg.symbol) {
      subscriptions.get(key)?.delete(ws);
      ws.subs.delete(key);
    } else if (msg.action === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }));
    }
  });
  ws.on('close', () => {
    for (const key of ws.subs) subscriptions.get(key)?.delete(ws);
  });
});

const inFlight = new Set();
async function pushAnalysis(key) {
  const clients = [...(subscriptions.get(key) || [])].filter((w) => w.readyState === 1);
  if (!clients.length || inFlight.has(key)) return;
  inFlight.add(key);
  const [symbol, timeframe] = key.split(':');
  try {
    const result = await analysisService.analyzeSymbol(symbol, timeframe);
    const payload = JSON.stringify({ type: 'signal', key, data: result });
    for (const ws of clients) if (ws.readyState === 1) ws.send(payload);
  } catch (e) {
    const payload = JSON.stringify({ type: 'error', key, error: e.message });
    for (const ws of clients) if (ws.readyState === 1) ws.send(payload);
  } finally {
    inFlight.delete(key);
  }
}

setInterval(() => {
  for (const [key, set] of subscriptions) {
    if (set.size) pushAnalysis(key);
    else subscriptions.delete(key);
  }
}, REFRESH_MS);

// Score signals whose window has closed, on a timer rather than only when
// someone happens to open that symbol. Without it, outcomes for instruments you
// don't view age out of the candle window and become unjudgeable for ever.

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Tiyaa.ai backend on http://localhost:${PORT}`));

module.exports = { app, server };
