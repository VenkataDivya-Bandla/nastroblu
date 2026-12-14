const crypto = require("crypto");
const express = require("express");
const Order = require("../models/Order");
const { requireCustomer } = require("../middleware/customerAuth");
const config = require("../config");

const router = express.Router();

// This router is mounted BEFORE express.json() in index.js (the webhook needs the
// raw body), so every JSON route below parses its own body.
const jsonBody = express.json({ limit: "100kb" });

const RZP_API = "https://api.razorpay.com/v1";

function enabled() {
  return !!(config.razorpayKeyId && config.razorpayKeySecret);
}

function basicAuth() {
  return (
    "Basic " +
    Buffer.from(`${config.razorpayKeyId}:${config.razorpayKeySecret}`).toString("base64")
  );
}

async function rzpRequest(method, path, body) {
  const resp = await fetch(RZP_API + path, {
    method,
    headers: {
      Authorization: basicAuth(),
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = (data && data.error && data.error.description) || `Razorpay error ${resp.status}`;
    const err = new Error(msg);
    err.status = resp.status;
    throw err;
  }
  return data;
}

function hmacHex(secret, payload) {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

function safeEqualHex(a, b) {
  const x = Buffer.from(String(a || ""), "utf8");
  const y = Buffer.from(String(b || ""), "utf8");
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

/** Find one of this customer's orders by order number or Mongo id. */
async function findCustomerOrder(customerId, ref) {
  const key = String(ref || "").trim();
  if (!key) return null;
  return (
    (await Order.findOne({ customer: customerId, orderNumber: key })) ||
    (await Order.findOne({ customer: customerId, _id: key }).catch(() => null))
  );
}

/** Mark an order paid. Safe to call twice (verify + webhook both arrive). */
async function markPaid(order, rzpPayment) {
  if (order.paymentStatus === "paid") return order; // replay: leave the first record alone
  const acquirer = (rzpPayment && rzpPayment.acquirer_data) || {};
  order.paymentStatus = "paid";
  if (order.status === "pending") order.status = "confirmed";
  order.payment = order.payment || {};
  order.payment.gateway = "razorpay";
  order.payment.paymentId = rzpPayment.id;
  order.payment.utr = acquirer.rrn || acquirer.upi_transaction_id || "";
  order.payment.amountPaise = rzpPayment.amount;
  order.payment.paidAt = new Date();
  await order.save();
  return order;
}

/** Public: tells the browser whether online payment is switched on. */
router.get("/config", (_req, res) => {
  res.json({ enabled: enabled(), keyId: enabled() ? config.razorpayKeyId : "" });
});

/** Create (or reuse) a Razorpay order for one of the customer's unpaid orders. */
router.post("/create-order", jsonBody, requireCustomer, async (req, res) => {
  try {
    if (!enabled()) return res.status(400).json({ error: "Online payment is not available right now" });

    const order = await findCustomerOrder(
      req.customer.id,
      req.body.orderId || req.body.orderNumber
    );
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.paymentMethod !== "online_razorpay") {
      return res.status(400).json({ error: "This order is not an online-payment order" });
    }
    if (order.paymentStatus === "paid") {
      return res.status(400).json({ error: "This order is already paid" });
    }
    if (order.status === "cancelled") {
      return res.status(400).json({ error: "This order was cancelled" });
    }

    // Amount always comes from the stored order, never from the browser.
    const amountPaise = Math.round(Number(order.total) * 100);
    if (!(amountPaise >= 100)) return res.status(400).json({ error: "Invalid order amount" });

    order.payment = order.payment || {};
    let razorpayOrderId = order.payment.razorpayOrderId;

    if (!razorpayOrderId || order.payment.amountPaise !== amountPaise) {
      const created = await rzpRequest("POST", "/orders", {
        amount: amountPaise,
        currency: "INR",
        receipt: String(order.orderNumber).slice(0, 40),
        notes: { orderNumber: order.orderNumber },
      });
      razorpayOrderId = created.id;
      order.payment.gateway = "razorpay";
      order.payment.razorpayOrderId = created.id;
      order.payment.amountPaise = amountPaise;
      await order.save();
    }

    res.json({
      keyId: config.razorpayKeyId,
      razorpayOrderId,
      amount: amountPaise,
      currency: "INR",
      orderNumber: order.orderNumber,
      name: "Nastro Blu",
      description: `Order ${order.orderNumber}`,
      prefill: {
        name: (order.customerSnapshot && order.customerSnapshot.name) || "",
        email: (order.customerSnapshot && order.customerSnapshot.email) || "",
        contact:
          (order.shippingAddress && order.shippingAddress.phone) ||
          (order.customerSnapshot && order.customerSnapshot.phone) ||
          "",
      },
    });
  } catch (err) {
    console.error("Razorpay create-order error", err.message);
    res.status(502).json({ error: "Could not start the payment. Please try again." });
  }
});

/** Browser calls this after the Razorpay popup succeeds. */
router.post("/verify", jsonBody, requireCustomer, async (req, res) => {
  try {
    if (!enabled()) return res.status(400).json({ error: "Online payment is not available right now" });

    const {
      orderId,
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: rzpSignature,
    } = req.body || {};
    if (!rzpOrderId || !rzpPaymentId || !rzpSignature) {
      return res.status(400).json({ error: "Missing payment details" });
    }

    const order = await findCustomerOrder(req.customer.id, orderId);
    if (!order) return res.status(404).json({ error: "Order not found" });

    // 1. The Razorpay order must be the one we created for this order.
    if (!order.payment || order.payment.razorpayOrderId !== rzpOrderId) {
      return res.status(400).json({ error: "Payment does not match this order" });
    }

    // 2. The signature must be valid (proves the result came from Razorpay).
    const expected = hmacHex(config.razorpayKeySecret, `${rzpOrderId}|${rzpPaymentId}`);
    if (!safeEqualHex(expected, rzpSignature)) {
      return res.status(400).json({ error: "Payment signature is invalid" });
    }

    // Already paid (for example the webhook got there first): just report it.
    if (order.paymentStatus === "paid") {
      return res.json({ ok: true, order: order.toPublic() });
    }

    // 3. Ask Razorpay for the payment itself and check amount, order and state.
    const payment = await rzpRequest("GET", `/payments/${encodeURIComponent(rzpPaymentId)}`);
    if (payment.order_id !== rzpOrderId) {
      return res.status(400).json({ error: "Payment does not match this order" });
    }
    if (payment.amount !== order.payment.amountPaise || payment.currency !== "INR") {
      return res.status(400).json({ error: "Payment amount does not match the order" });
    }
    if (payment.status !== "captured") {
      // Not settled yet. The webhook will mark the order paid when it is captured.
      return res.status(202).json({
        ok: false,
        pending: true,
        error: "Payment is not confirmed yet. Please check again in a moment.",
      });
    }

    await markPaid(order, payment);
    res.json({ ok: true, order: order.toPublic() });
  } catch (err) {
    console.error("Razorpay verify error", err.message);
    res.status(500).json({ error: "Could not confirm the payment" });
  }
});

/** Razorpay server-to-server notification. Needs the raw body for its signature. */
router.post("/webhook", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
  try {
    if (!config.razorpayWebhookSecret) {
      return res.status(503).json({ error: "Webhook is not configured" });
    }
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    const signature = req.get("x-razorpay-signature") || "";
    const expected = hmacHex(config.razorpayWebhookSecret, raw);
    if (!safeEqualHex(expected, signature)) {
      return res.status(400).json({ error: "Invalid signature" });
    }

    const event = JSON.parse(raw.toString("utf8"));
    const type = event && event.event;
    if (type !== "payment.captured" && type !== "order.paid") {
      return res.json({ ok: true, ignored: true });
    }

    const payload = (event.payload || {});
    const payment = payload.payment && payload.payment.entity;
    if (!payment || !payment.order_id) return res.json({ ok: true, ignored: true });

    const order = await Order.findOne({ "payment.razorpayOrderId": payment.order_id });
    if (!order) return res.json({ ok: true, ignored: true });

    if (
      payment.status === "captured" &&
      payment.amount === order.payment.amountPaise &&
      payment.currency === "INR"
    ) {
      await markPaid(order, payment);
    } else {
      console.warn("Razorpay webhook ignored: mismatch for order", order.orderNumber);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("Razorpay webhook error", err.message);
    res.status(500).json({ error: "Webhook failed" });
  }
});

module.exports = router;