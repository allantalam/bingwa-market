
const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

const encodedKey = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64?.trim();

console.log(
  'Firebase environment variable detected:',
  Boolean(encodedKey),
  '| Length:',
  encodedKey?.length || 0
);

let serviceAccount;

if (encodedKey) {
  try {
    serviceAccount = JSON.parse(
      Buffer.from(encodedKey, 'base64').toString('utf8')
    );
  } catch (error) {
    throw new Error('Firebase service account Base64 is invalid.');
  }
} else if (process.env.RENDER) {
  throw new Error(
    'FIREBASE_SERVICE_ACCOUNT_BASE64 is missing from the Render runtime environment.'
  );
} else {
  serviceAccount = require('./serviceAccountKey.json');
}

const app = getApps().length
  ? getApps()[0]
  : initializeApp({
      credential: cert(serviceAccount),
    });

const db = getFirestore(app);

module.exports = { db, app };
