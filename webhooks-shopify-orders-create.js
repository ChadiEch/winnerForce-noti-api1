// api/webhooks-shopify.js
// Multi-topic Shopify webhook receiver for Vercel
// - verifies HMAC
// - maps topics to OneSignal messages
// - fallback: fetch order from Shopify Admin API if customer id missing
// - quick in-memory dedupe (NOT persistent across instances)

const crypto = require('crypto');
const https = require('https');
const { URL } = require('url');

const ONESIGNAL_API = 'https://onesignal.com/api/v1/notifications';

// ---------- Helpers ----------
function getRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (err) => reject(err));
  });
}

function verifyShopifyWebhook(rawBodyBuffer, hmacHeader, secret) {
  if (!hmacHeader || !secret) return false;
  const hmac = crypto.createHmac('sha256', secret).update(rawBodyBuffer).digest('base64');
  try {
    return crypto.timingSafeEqual(Buffer.from(hmac), Buffer.from(hmacHeader));
  } catch (e) {
    return false;
  }
}

function postToOneSignal(message, restKey) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(message);
    const url = new URL(ONESIGNAL_API);
    const opts = {
      hostname: url.hostname,
      path: url.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        'Authorization': `Basic ${restKey}`,
      }
    };

    const req = https.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        if (res.statusCode >= 200 && res.statusCode < 300) resolve({status: res.statusCode, body});
        else reject({status: res.statusCode, body});
      });
    });

    req.on('error', (err) => reject(err));
    req.write(data);
    req.end();
  });
}

function extractShopifyId(gidOrId) {
  if (!gidOrId) return null;
  if (typeof gidOrId !== 'string') return String(gidOrId);
  if (gidOrId.includes('/')) return gidOrId.split('/').pop();
  return gidOrId;
}

// Simple in-memory dedupe (per cold start). NOT reliable across instances.
const RECENT_EVENTS = new Set();
function isDuplicate(eventKey) {
  if (RECENT_EVENTS.has(eventKey)) return true;
  RECENT_EVENTS.add(eventKey);
  // auto-clear after 10 minutes to avoid memory growth
  setTimeout(() => RECENT_EVENTS.delete(eventKey), 10 * 60 * 1000);
  return false;
}

// ---------- Templates ----------
const templates = {
  'orders/create': (payload) => {
    const id = payload.id || payload.order_id;
    const orderNumber = payload.name || payload.order_number || id;
    return {
      headings: { en: 'Order Received' },
      contents: { en: `Thanks! We received order ${orderNumber}.` },
      data: { type: 'order_created', orderId: id }
    };
  },
  'orders/paid': (payload) => {
    const id = payload.id || payload.order_id;
    const orderNumber = payload.name || payload.order_number || id;
    return {
      headings: { en: 'Payment Received' },
      contents: { en: `Payment confirmed for order ${orderNumber}. Thank you!` },
      data: { type: 'order_paid', orderId: id }
    };
  },
  'fulfillments/create': (payload) => {
    const id = payload.id || payload.order_id;
    const orderNumber = payload.name || payload.order_number || id;
    return {
      headings: { en: 'Order Shipped' },
      contents: { en: `Your order ${orderNumber} has been shipped.` },
      data: { type: 'order_fulfilled', orderId:id }
    };
  },
  'fulfillments/update': (payload) => {
    const orderId = payload.order_id || (payload.fulfillment && payload.fulfillment.order_id) || payload.id;
    const orderNumber = payload.order_number || payload.name || orderId;
    return {
      headings: { en: 'Order Fulfillment Updated' },
      contents: { en: `Your order ${orderNumber} fulfillment status changed.` },
      data: { type: 'order_fulfillment_updated', orderId }
    };
  },
  'orders/fulfilled': (payload) => {
    const id = payload.id || payload.order_id;
    const orderNumber = payload.name || payload.order_number || id;
    return {
      headings: { en: 'Order Fulfilled' },
      contents: { en: `Your order ${orderNumber} has been fulfilled.` },
      data: { type: 'order_fulfilled', orderId: id }
    };
  },
  'orders/updated': (payload) => {
    const id = payload.id || payload.order_id;
    const orderNumber = payload.name || payload.order_number || id;
    return {
      headings: { en: 'Order Updated' },
      contents: { en: `Your order ${orderNumber} has been updated.` },
      data: { type: 'order_updated', orderId: id }
    };
  },
  'orders/cancelled': (payload) => {
    const id = payload.name || payload.order_number || payload.order_id || payload.id;
    return {
      headings: { en: 'Order Cancelled' },
      contents: { en: `Order #${id} has been cancelled. Contact support for info.` },
      data: { type: 'order_cancelled', orderId: id }
    };
  },
  'customers/create': (payload) => {
    const cid = (payload.id || (payload.customer && payload.customer.id)) || null;
    return {
      headings: { en: 'Welcome!' },
      contents: { en: `Thanks for creating an account. Welcome aboard!` },
      data: { type: 'customer_created', customerId: cid }
    };
  },
  'checkouts/create': (payload) => {
    return {
      headings: { en: 'Checkout started' },
      contents: { en: `You started a checkout — complete it now for faster delivery.` },
      data: { type: 'checkout_started', checkout: payload }
    };
  }
};

// ---------- Fallback: fetch order from Shopify Admin API ----------
async function fetchShopifyOrder(orderId) {
  const SHOP = process.env.SHOP_NAME; // e.g. "my-shop" (without .myshopify.com)
  const TOKEN = process.env.SHOPIFY_ACCESS_TOKEN; // Admin API access token
  if (!SHOP || !TOKEN) {
    console.warn('SHOP_NAME or SHOPIFY_ACCESS_TOKEN not configured; cannot fetch order.');
    return null;
  }

  // ensure orderId is numeric / trimmed
  const oid = extractShopifyId(orderId);
  const url = `https://${SHOP}.myshopify.com/admin/api/2024-10/orders/${encodeURIComponent(oid)}.json`;

  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'GET',
      headers: {
        'X-Shopify-Access-Token': TOKEN,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const body = Buffer.concat(chunks).toString();
          if (res.statusCode >= 200 && res.statusCode < 300) {
            const parsed = JSON.parse(body);
            resolve(parsed && parsed.order ? parsed.order : null);
          } else {
            console.warn('Failed to fetch order', res.statusCode, body);
            resolve(null);
          }
        } catch (err) {
          reject(err);
        }
      });
    });

    req.on('error', (err) => reject(err));
    req.end();
  });
}

// ---------- Main handler ----------
module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(200).send('OK - webhook endpoint');
    return;
  }

  try {
    const raw = req.rawBody || await getRawBody(req);
    const hmacHeader = req.headers['x-shopify-hmac-sha256'] || '';
    const topic = req.headers['x-shopify-topic'] || req.headers['x-shopify-event'] || '';
    const webhookId = req.headers['x-shopify-webhook-id'] || ''; // may not always be present

    const SHOPIFY_WEBHOOK_SECRET = process.env.SHOPIFY_WEBHOOK_SECRET || '';
    const ONESIGNAL_APP_ID = process.env.ONESIGNAL_APP_ID || '';
    const ONESIGNAL_REST_API_KEY = process.env.ONESIGNAL_REST_API_KEY || '';

    if (!verifyShopifyWebhook(raw, hmacHeader, SHOPIFY_WEBHOOK_SECRET)) {
      console.warn('Invalid Shopify webhook HMAC');
      res.status(401).send('Invalid HMAC');
      return;
    }

    let payload;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch (e) {
      console.error('Invalid JSON payload', e);
      res.status(400).send('Bad JSON');
      return;
    }

    const eventId = webhookId || payload.id || payload.order_id || (payload && payload.checkout && payload.checkout.token) || JSON.stringify([topic, payload.id || '']);
    const dedupeKey = `${topic}::${eventId}`;
    if (isDuplicate(dedupeKey)) {
      console.log('Duplicate webhook received, ignoring:', dedupeKey);
      res.status(200).send('Duplicate ignored');
      return;
    }

    const templateFn = templates[topic];
    if (!templateFn) {
      console.log('No template for topic:', topic);
      res.status(200).send('Ignored - no template');
      return;
    }

    const messageParts = templateFn(payload);

    // Determine the external_user_id to target (robust)
    let shopifyCustomerId = null;
    if (payload.customer && payload.customer.id) shopifyCustomerId = extractShopifyId(payload.customer.id);
    else if (payload.order && payload.order.customer && payload.order.customer.id) shopifyCustomerId = extractShopifyId(payload.order.customer.id);
    else if (payload.checkout && payload.checkout.customer && payload.checkout.customer.id) shopifyCustomerId = extractShopifyId(payload.checkout.customer.id);

    // Fallback: attempt to fetch order from Shopify Admin API to retrieve customer id
    if (!shopifyCustomerId) {
      // try get order id from common places
      const maybeOrderId = payload.order_id || payload.id || (payload.fulfillment && payload.fulfillment.order_id) || (payload.order && payload.order.id);
      if (maybeOrderId) {
        const orderId = extractShopifyId(maybeOrderId);
        try {
          const order = await fetchShopifyOrder(orderId);
          if (order && order.customer && order.customer.id) {
            shopifyCustomerId = extractShopifyId(order.customer.id);
            console.log('Fetched customer id from Shopify order:', shopifyCustomerId);
          } else {
            console.log('Fetched order but no customer info available.');
          }
        } catch (err) {
          console.error('Error fetching order for fallback:', err);
        }
      }
    }

    if (!shopifyCustomerId) {
      console.log('No shopify customer id found for event; skipping push. topic=', topic);
      res.status(200).send('OK - no customer id');
      return;
    }

    const onesignalPayload = {
      app_id: ONESIGNAL_APP_ID,
      include_external_user_ids: [String(shopifyCustomerId)],
      headings: messageParts.headings,
      contents: messageParts.contents,
      data: messageParts.data || {}
    };

    try {
      const resp = await postToOneSignal(onesignalPayload, ONESIGNAL_REST_API_KEY);
      console.log('OneSignal response:', resp);
      res.status(200).send('OK');
    } catch (err) {
      console.error('OneSignal error', err);
      res.status(500).send('OneSignal error');
    }

  } catch (e) {
    console.error('Webhook handler error', e);
    res.status(500).send('Server error');
  }
};
