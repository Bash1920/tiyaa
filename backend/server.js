const express = require('express');
const http = require('http');
const cors = require('cors');

const marketDataRoutes = require('./routes/marketData');
const insightRoutes = require('./routes/insight');
const fnoRoutes = require('./routes/fno');
const quoteRoutes = require('./routes/quote');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

app.use('/api/v1/market-data', marketDataRoutes);
app.use('/api/v1/insight', insightRoutes);
app.use('/api/v1/fno', fnoRoutes);
app.use('/api/v1/quote', quoteRoutes);

app.get('/health', (_req, res) =>
  res.json({ status: 'OK', timestamp: new Date().toISOString() })
);

app.use((err, _req, res, _next) => {
  console.error(err.stack);
  res.status(500).json({ error: 'Something went wrong' });
});

const server = http.createServer(app);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Tiyaa.ai backend on http://localhost:${PORT}`));

module.exports = { app, server };
