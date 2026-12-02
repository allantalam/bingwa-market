require('dotenv').config();
const axios = require('axios');

async function getAccessToken() {
  const environment = (process.env.DARAJA_ENV || 'sandbox').toLowerCase();

  if (!['sandbox', 'production'].includes(environment)) {
    throw new Error('Invalid DARAJA_ENV setting.');
  }

  const isProduction = environment === 'production';

  const consumerKey = isProduction
    ? process.env.DARAJA_PROD_CONSUMER_KEY
    : process.env.DARAJA_CONSUMER_KEY;

  const consumerSecret = isProduction
    ? process.env.DARAJA_PROD_CONSUMER_SECRET
    : process.env.DARAJA_CONSUMER_SECRET;

  if (!consumerKey || !consumerSecret) {
    throw new Error('Daraja credentials are missing for the selected environment.');
  }

  const baseUrl = isProduction
    ? 'https://api.safaricom.co.ke'
    : 'https://sandbox.safaricom.co.ke';

  const credentials = Buffer.from(
    `${consumerKey}:${consumerSecret}`
  ).toString('base64');

  const response = await axios.get(
    `${baseUrl}/oauth/v1/generate?grant_type=client_credentials`,
    {
      headers: {
        Authorization: `Basic ${credentials}`,
      },
      timeout: 30000,
    }
  );

  return response.data.access_token;
}

module.exports = { getAccessToken };
