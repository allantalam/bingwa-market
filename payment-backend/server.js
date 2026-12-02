
const express = require('express');
const cors = require('cors');
require('dotenv').config();

const { db } = require('./firebase');
const { initiateSTKPush, querySTKPush } = require('./mpesa');

const app = express();
const PORT = process.env.PORT || 3000;

const CALLBACK_COLLECTION = 'mpesaCallbacks';
const MAX_CALLBACK_ATTEMPTS = 10;
const RETRY_INTERVAL_MS = 60 * 1000;

app.use(cors());
app.use(express.json({ limit: '100kb' }));

// Health checks
app.get('/', (req, res) => {
  res.json({
    success: true,
    message: 'Bingwa Market Payment Backend is running',
  });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    service: 'Bingwa Market Payments',
  });
});

// Initiate M-PESA STK Push
app.post('/api/mpesa/stkpush', async (req, res) => {
  let orderRef;

  try {
    const { offerId, phone } = req.body;

    if (
      typeof offerId !== 'string' ||
      !offerId ||
      typeof phone !== 'string' ||
      !phone
    ) {
      return res.status(400).json({
        success: false,
        message: 'Offer ID and phone number are required.',
      });
    }

    if (!/^(?:2547|2541)\d{8}$/.test(phone)) {
      return res.status(400).json({
        success: false,
        message: 'Enter a valid Kenyan phone number in 254 format.',
      });
    }

    if (!process.env.DARAJA_CALLBACK_URL) {
      return res.status(503).json({
        success: false,
        message: 'Payment service is not yet configured.',
      });
    }

    // Retrieve offer from Firestore
    const offerDoc = await db.collection('offers').doc(offerId).get();

    if (!offerDoc.exists) {
      return res.status(404).json({
        success: false,
        message: 'Offer not found.',
      });
    }

    const offer = offerDoc.data();

    if (
      offer.isActive !== true ||
      offer.approvalStatus !== 'approved'
    ) {
      return res.status(400).json({
        success: false,
        message: 'This offer is not available for purchase.',
      });
    }

    const amount = Number(offer.price);

    if (!Number.isSafeInteger(amount) || amount < 1) {
      return res.status(400).json({
        success: false,
        message: 'Offer has an invalid price.',
      });
    }

    // Create order before requesting payment
    orderRef = db.collection('orders').doc();

    await orderRef.set({
      offerId,
      offerTitle: offer.title,
      sellerName: offer.sellerName,
      amount,
      phone,
      paymentStatus: 'initiating',
      fulfilmentStatus: 'pending',
      createdAt: new Date(),
    });

    let stkResponse;

    // Request STK Push
    try {
      stkResponse = await initiateSTKPush({
        phone,
        amount,
        accountReference: orderRef.id,
      });
    } catch (error) {
      // A network error does not prove that Safaricom
      // rejected the request. Keep the order for investigation.
      await orderRef.update({
        paymentStatus: 'initiation_unknown',
        initiationError: error.message,
        updatedAt: new Date(),
      });

      throw error;
    }

    // Safaricom explicitly rejected the request
    if (stkResponse.ResponseCode !== '0') {
      await orderRef.update({
        paymentStatus: 'initiation_failed',
        failureReason:
          stkResponse.ResponseDescription ||
          'Safaricom rejected the STK request.',
        updatedAt: new Date(),
      });

      return res.status(502).json({
        success: false,
        message: 'Safaricom rejected the payment request.',
      });
    }

    // Check the accepted response
    if (
      !stkResponse.CheckoutRequestID ||
      !stkResponse.MerchantRequestID
    ) {
      await orderRef.update({
        paymentStatus: 'initiation_unknown',
        initiationError: 'STK response missing request IDs.',
        updatedAt: new Date(),
      });

      return res.status(502).json({
        success: false,
        message: 'Payment status could not be confirmed. Please contact support.',
      });
    }

    // Save Safaricom request IDs
    await orderRef.update({
      paymentStatus: 'pending',
      checkoutRequestID: stkResponse.CheckoutRequestID,
      merchantRequestID: stkResponse.MerchantRequestID,
      updatedAt: new Date(),
    });

    // Process any callback that arrived early
    processStoredCallback(stkResponse.CheckoutRequestID).catch(error => {
      console.error('Stored callback processing error:', error.message);
    });

    return res.json({
      success: true,
      message: 'STK Push sent. Enter your M-PESA PIN.',
      orderId: orderRef.id,
    });

  } catch (error) {
    console.error('STK Push error:', error.response?.data || error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to initiate payment. Please try again.',
    });
  }
});

// Verify and process Safaricom callback
async function processStkCallback(callback) {
  const checkoutRequestID = callback.CheckoutRequestID;

  if (!checkoutRequestID) {
    throw new Error('Callback has no CheckoutRequestID.');
  }

  const orders = await db.collection('orders')
    .where('checkoutRequestID', '==', checkoutRequestID)
    .limit(1)
    .get();

  if (orders.empty) {
    throw new Error('Order not yet found for callback.');
  }

  const orderRef = orders.docs[0].ref;
  const order = orders.docs[0].data();

  if (order.paymentStatus === 'paid') return;

  if (order.paymentStatus !== 'pending') {
    throw new Error('Order is not awaiting payment.');
  }

  // Independently query Safaricom
  const queryResult = await querySTKPush(checkoutRequestID);

  // ResponseCode confirms the query request was accepted.
  if (String(queryResult.ResponseCode) !== '0') {
    throw new Error(
      queryResult.ResponseDescription || 'Safaricom STK Query was not accepted.'
    );
  }

  if (
    String(queryResult.CheckoutRequestID) !== checkoutRequestID ||
    String(queryResult.MerchantRequestID) !== String(order.merchantRequestID)
  ) {
    throw new Error('STK Query request IDs do not match.');
  }

  // Validate callback IDs for both successful and unsuccessful results.
  if (
    String(callback.MerchantRequestID) !== String(order.merchantRequestID)
  ) {
    throw new Error('Callback merchant request ID does not match.');
  }

  const queryCode = String(queryResult.ResultCode);
  const callbackCode = String(callback.ResultCode);

  if (queryCode === 'undefined' || callbackCode === 'undefined') {
    throw new Error('Safaricom payment result code is missing.');
  }

  // Only mark failed when both sources agree on a final non-pending result.
  if (queryCode !== '0') {
    if (
      callbackCode !== '0' &&
      callbackCode === queryCode &&
      queryCode !== '499'
    ) {
      await db.runTransaction(async transaction => {
        const current = await transaction.get(orderRef);

        if (
          current.exists &&
          current.data().paymentStatus === 'pending'
        ) {
          transaction.update(orderRef, {
            paymentStatus: 'failed',
            failureReason: queryResult.ResultDesc || 'Payment failed',
            updatedAt: new Date(),
          });
        }
      });

      return;
    }

    throw new Error('STK Query has not confirmed a final payment result.');
  }

  if (callbackCode !== '0') {
    throw new Error('Callback and STK Query results do not agree.');
  }

  // Read payment metadata
  const items = callback.CallbackMetadata?.Item || [];

  const getItem = name =>
    items.find(item => item.Name === name)?.Value;

  const paidAmount = Number(getItem('Amount'));
  const paidPhone = String(getItem('PhoneNumber') ?? '');
  const receipt = getItem('MpesaReceiptNumber');

  if (
    !Number.isSafeInteger(paidAmount) ||
    paidAmount !== Number(order.amount)
  ) {
    throw new Error('Payment amount does not match the order.');
  }

  if (paidPhone !== String(order.phone)) {
    throw new Error('Payment phone number does not match the order.');
  }

  if (
    typeof receipt !== 'string' ||
    !/^[A-Za-z0-9]{6,20}$/.test(receipt)
  ) {
    throw new Error('Invalid M-PESA receipt number.');
  }

  // Prevent duplicate receipt usage
  const receiptRef = db.collection('mpesaReceipts').doc(receipt);

  await db.runTransaction(async transaction => {
    const currentOrder = await transaction.get(orderRef);
    const existingReceipt = await transaction.get(receiptRef);

    if (!currentOrder.exists) {
      throw new Error('Order no longer exists.');
    }

    if (currentOrder.data().paymentStatus === 'paid') return;

    if (currentOrder.data().paymentStatus !== 'pending') {
      throw new Error('Order is no longer awaiting payment.');
    }

    if (existingReceipt.exists) {
      if (existingReceipt.data().orderId !== orderRef.id) {
        throw new Error('M-PESA receipt has already been used.');
      }
    } else {
      transaction.create(receiptRef, {
        orderId: orderRef.id,
        receiptNumber: receipt,
        amount: paidAmount,
        phone: paidPhone,
        createdAt: new Date(),
      });
    }

    transaction.update(orderRef, {
      paymentStatus: 'paid',
      fulfilmentStatus: 'pending',
      mpesaReceiptNumber: receipt,
      paidAmount,
      paidPhone,
      paidAt: new Date(),
    });
  });
}

// Process callback stored in Firestore
async function processStoredCallback(checkoutRequestID) {
  const callbackRef = db.collection(CALLBACK_COLLECTION).doc(checkoutRequestID);

  const stored = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(callbackRef);
    if (!snapshot.exists) return null;

    const data = snapshot.data();
    const now = new Date();

    if (['processed', 'failed', 'review_required'].includes(data.status)) {
      return null;
    }

    if (
      data.status === 'processing' &&
      data.leaseUntil &&
      data.leaseUntil.toDate() > now
    ) {
      return null;
    }

    if (
      data.status === 'pending' &&
      data.nextAttemptAt &&
      data.nextAttemptAt.toDate() > now
    ) {
      return null;
    }

    transaction.update(callbackRef, {
      status: 'processing',
      leaseUntil: new Date(now.getTime() + 2 * 60 * 1000),
    });

    return data;
  });

  if (!stored) return;

  try {
    await processStkCallback(stored.callback);

    await callbackRef.update({
      status: 'processed',
      processedAt: new Date(),
      lastError: null,
      leaseUntil: null,
    });
  } catch (error) {
    const attempts = Number(stored.attempts || 0) + 1;

    await callbackRef.update({
      status: attempts >= MAX_CALLBACK_ATTEMPTS ? 'review_required' : 'pending',
      attempts,
      lastError: error.message,
      leaseUntil: null,
      nextAttemptAt: new Date(
        Date.now() + Math.min(
          RETRY_INTERVAL_MS * Math.pow(2, attempts - 1),
          60 * 60 * 1000
        )
      ),
    });

    throw error;
  }
}

async function retryPendingCallbacks() {
  const callbacks = await db.collection(CALLBACK_COLLECTION)
    .where('status', 'in', ['pending', 'processing'])
    .limit(100)
    .get();

  for (const doc of callbacks.docs) {
    try {
      await processStoredCallback(doc.id);
    } catch (error) {
      console.error('Callback retry failed:', doc.id, error.message);
    }
  }
}

// Retry worker
const retryWorker = setInterval(() => {
  retryPendingCallbacks().catch(error => {
    console.error('Callback retry worker error:', error.message);
  });
}, RETRY_INTERVAL_MS);

retryWorker.unref();

// Check pending callbacks when backend starts
retryPendingCallbacks().catch(error => {
  console.error('Initial callback recovery error:', error.message);
});

app.listen(PORT, () => {
  console.log(`Bingwa Market backend running on port ${PORT}`);
});
