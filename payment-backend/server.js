
const express = require('express');
const cors = require('cors');
require('dotenv').config();

const { db } = require('./firebase');
const { initiateSTKPush } = require('./mpesa');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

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

// Initiate an M-PESA payment
app.post('/api/mpesa/stkpush', async (req, res) => {
  try {
    const { offerId, phone } = req.body;

    if (!offerId || !phone) {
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

    // Retrieve the offer directly from Firestore
    const offerRef = db.collection('offers').doc(offerId);
    const offerDoc = await offerRef.get();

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

    // Create a unique pending order
    const orderRef = db.collection('orders').doc();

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

    try {
      const stkResponse = await initiateSTKPush({
        phone,
        amount,
        accountReference: orderRef.id,
      });

      if (stkResponse.ResponseCode !== '0') {
        throw new Error('Safaricom did not accept the STK request.');
      }

      await orderRef.update({
        paymentStatus: 'pending',
        checkoutRequestID: stkResponse.CheckoutRequestID,
        merchantRequestID: stkResponse.MerchantRequestID,
      });

      return res.json({
        success: true,
        message: 'STK Push sent. Enter your M-PESA PIN.',
        orderId: orderRef.id,
      });
    } catch (error) {
      await orderRef.update({
        paymentStatus: 'initiation_failed',
      });
      throw error;
    }
  } catch (error) {
    console.error('STK Push error:', error.response?.data || error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to initiate payment. Please try again.',
    });
  }
});

// Receive Safaricom payment callback
app.post('/api/mpesa/callback', async (req, res) => {
  try {
    const callback = req.body?.Body?.stkCallback;

    if (!callback) {
      console.error('Invalid M-PESA callback received.');
      return res.sendStatus(200);
    }

    const checkoutRequestID = callback.CheckoutRequestID;
    const resultCode = callback.ResultCode;

    if (!checkoutRequestID) {
      return res.sendStatus(200);
    }

    const orders = await db.collection('orders')
      .where('checkoutRequestID', '==', checkoutRequestID)
      .limit(1)
      .get();

    if (orders.empty) {
      console.error('Callback order not found:', checkoutRequestID);
      return res.sendStatus(200);
    }

    const orderRef = orders.docs[0].ref;

    // Only update orders that are still awaiting payment
    await db.runTransaction(async (transaction) => {
      const orderDoc = await transaction.get(orderRef);

      if (!orderDoc.exists || orderDoc.data().paymentStatus !== 'pending') {
        return;
      }

      if (resultCode === 0) {
        const items = callback.CallbackMetadata?.Item || [];

        const getItem = (name) =>
          items.find(item => item.Name === name)?.Value;

        transaction.update(orderRef, {
          paymentStatus: 'paid',
          fulfilmentStatus: 'pending',
          mpesaReceiptNumber: getItem('MpesaReceiptNumber') || null,
          paidAmount: getItem('Amount') || null,
          paidPhone: getItem('PhoneNumber') || null,
          paidAt: new Date(),
        });
      } else {
        transaction.update(orderRef, {
          paymentStatus: 'failed',
          failureReason: callback.ResultDesc || 'Payment failed',
        });
      }
    });

    return res.sendStatus(200);
  } catch (error) {
    console.error('M-PESA callback error:', error.message);
    return res.sendStatus(200);
  }
});

app.listen(PORT, () => {
  console.log(`Bingwa Market backend running on port ${PORT}`);
});
