'use strict';
// AWS Signature Version 4 for the two KMS calls the signer makes (GetPublicKey, Sign), so that no
// AWS SDK has to be installed. Checked against AWS's published "get-vanilla" test vector.
const crypto = require('crypto');

const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();
const hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

// Returns the headers to send (the given ones plus x-amz-date, the session token and Authorization).
function sign({ method, url, region, service, headers = {}, body = '', accessKeyId, secretAccessKey, sessionToken = '', now = new Date() }) {
  const u = new URL(url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const all = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')])), host: u.host, 'x-amz-date': amzDate };
  if (sessionToken) all['x-amz-security-token'] = sessionToken;
  const names = Object.keys(all).sort();
  const canonicalHeaders = names.map((n) => n + ':' + all[n] + '\n').join('');
  const signedHeaders = names.join(';');
  const query = [...u.searchParams.entries()].map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1)).map(([k, v]) => k + '=' + v).join('&');
  const canonicalPath = u.pathname.split('/').map((p) => enc(decodeURIComponent(p))).join('/') || '/';
  const canonicalRequest = [method.toUpperCase(), canonicalPath, query, canonicalHeaders, signedHeaders, hex(body)].join('\n');
  const scope = date + '/' + region + '/' + service + '/aws4_request';
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, hex(canonicalRequest)].join('\n');
  const key = hmac(hmac(hmac(hmac('AWS4' + secretAccessKey, date), region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(stringToSign).digest('hex');
  const out = { ...headers, 'x-amz-date': amzDate, Authorization: 'AWS4-HMAC-SHA256 Credential=' + accessKeyId + '/' + scope + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature };
  if (sessionToken) out['x-amz-security-token'] = sessionToken;
  return { headers: out, signature, canonicalRequest, stringToSign };
}

module.exports = { sign };
