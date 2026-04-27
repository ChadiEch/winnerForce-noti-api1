const express = require('express');
const webhookHandler = require('./webhooks-shopify-orders-create');

const app = express();
const PORT = process.env.PORT || 3000;

// Parse JSON bodies (Shopify sends JSON)
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));

// Health check
app.get('/', (req, res) => {
  res.send('Shopify Webhook Server Running');
});

// Webhook endpoint
app.all('/webhooks/shopify', async (req, res) => {
  // pass rawBody for HMAC verification
  req.rawBody = req.rawBody || Buffer.alloc(0);
  return webhookHandler(req, res);
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
