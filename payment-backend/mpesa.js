require('dotenv').config();
const axios = require('axios');
const { getAccessToken } = require('./daraja');

function getTimestamp() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');

  return d.getFullYear() +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds());
}

function getDarajaConfig() {
  const environment = (process.env.DARAJA_ENV || 'sandbox').toLowerCase();

  if (!['sandbox', 'production'].includes(environment)) {
    throw new Error('Invalid DARAJA_ENV setting.');
  }

  const isProduction = environment === 'production';

  const shortcode = isProduction
    ? process.env.DARAJA_PROD_SHORTCODE
    : process.env.DARAJA_SHORTCODE;

  const passkey = isProduction
    ? process.env.DARAJA_PROD_PASSKEY
    : process.env.DARAJA_PASSKEY;

  const baseUrl = isProduction
    ? 'https://api.safaricom.co.ke'
    : 'https://sandbox.safaricom.co.ke';

  if (!shortcode || !passkey) {
    throw new Error('Daraja shortcode or passkey is missing.');
  }

  return { shortcode, passkey, baseUrl, isProduction };
}

async function initiateSTKPush({ phone, amount, accountReference }) {
  const { shortcode, passkey, baseUrl, isProduction } = getDarajaConfig();

  const partyB = isProduction
    ? process.env.DARAJA_PROD_TILL
    : shortcode;

  if (!partyB) {
    throw new Error('Daraja Till configuration is missing.');
  }

  const timestamp = getTimestamp();

  const password = Buffer.from(
    `${shortcode}${passkey}${timestamp}`
  ).toString('base64');

  const token = await getAccessToken();

  const response = await axios.post(
    `${baseUrl}/mpesa/stkpush/v1/processrequest`,
    {
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: isProduction
        ? 'CustomerBuyGoodsOnline'
        : 'CustomerPayBillOnline',
      Amount: amount,
      PartyA: phone,
      PartyB: partyB,
      PhoneNumber: phone,
      CallBackURL: process.env.DARAJA_CALLBACK_URL,
      AccountReference: accountReference,
      TransactionDesc: 'Bingwa Market',
    },
    {
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    }
  );

  return response.data;
}

async function querySTKPush(checkoutRequestID) {
  if (!checkoutRequestID) {
    throw new Error('Checkout Request ID is required.');
  }

  const { shortcode, passkey, baseUrl } = getDarajaConfig();

  const timestamp = getTimestamp();

  const password = Buffer.from(
    `${shortcode}${passkey}${timestamp}`
  ).toString('base64');

  const token = await getAccessToken();

  const response = await axios.post(
    `${baseUrl}/mpesa/stkpushquery/v1/query`,
    {
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      CheckoutRequestID: checkoutRequestID,
    },
    {
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    }
  );

  return response.data;
}

module.exports = { initiateSTKPush, querySTKPush };
