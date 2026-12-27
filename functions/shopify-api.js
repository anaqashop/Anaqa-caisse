/* Anaqa Shop — accès à l'API Admin Shopify (jeton, requêtes GraphQL, contrôle admin), commun aux fonctions Shopify */
const {HttpsError} = require('firebase-functions/v2/https');
const {defineSecret, defineString} = require('firebase-functions/params');
const {logger} = require('firebase-functions/v2');
const {getFirestore} = require('firebase-admin/firestore');

const BOUTIQUE_SHOPIFY = 'bvmphi-sy.myshopify.com';
const API = '2026-01';
const CLIENT_ID = defineString('SHOPIFY_CLIENT_ID', {description: 'Client ID de l’app « Caisse Anaqa » (Dev Dashboard Shopify, onglet Paramètres)'});
const CLIENT_SECRET = defineSecret('SHOPIFY_CLIENT_SECRET');

let jeton = null; // {valeur, expire} gardé entre deux appels sur la même instance

async function jetonShopify() {
  if (jeton && jeton.expire > Date.now() + 60e3) return jeton.valeur;
  const r = await fetch(`https://${BOUTIQUE_SHOPIFY}/admin/oauth/access_token`, {
    method: 'POST',
    headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: new URLSearchParams({grant_type: 'client_credentials', client_id: CLIENT_ID.value(), client_secret: CLIENT_SECRET.value()})
  });
  if (!r.ok) {
    logger.error('Jeton Shopify refusé', r.status, await r.text().catch(() => ''));
    throw new HttpsError('failed-precondition', 'Shopify refuse la connexion (app non installée ou identifiants faux)');
  }
  const j = await r.json();
  jeton = {valeur: j.access_token, expire: Date.now() + (j.expires_in || 86399) * 1000};
  return jeton.valeur;
}

const pause = ms => new Promise(r => setTimeout(r, ms));

/* Requête GraphQL Admin, avec attente si Shopify limite le débit (THROTTLED) */
async function gql(query, variables) {
  for (let essai = 0; essai < 6; essai++) {
    const r = await fetch(`https://${BOUTIQUE_SHOPIFY}/admin/api/${API}/graphql.json`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Shopify-Access-Token': await jetonShopify()},
      body: JSON.stringify({query, variables})
    });
    if (r.status === 401 && essai === 0) { jeton = null; continue; }
    if (r.status === 429 || r.status >= 500) { await pause(1500 * (essai + 1)); continue; }
    const texte = await r.text();
    let j = null;
    try { j = JSON.parse(texte); } catch (e) { /* réponse non JSON */ }
    // Shopify renvoie parfois errors sous forme de texte (ex. 403 : droit non accordé), pas de liste
    const erreurs = !j ? [{message: texte.slice(0, 300)}]
      : Array.isArray(j.errors) ? j.errors : j.errors ? [{message: typeof j.errors === 'string' ? j.errors : JSON.stringify(j.errors)}] : null;
    if (erreurs && erreurs.some(e => e.extensions && e.extensions.code === 'THROTTLED')) { await pause(2000 * (essai + 1)); continue; }
    if (!r.ok || erreurs || !j.data) {
      logger.error('Erreur Shopify', r.status, texte.slice(0, 2000));
      const msg = ((erreurs && erreurs[0].message) || 'réponse vide').slice(0, 300);
      throw new HttpsError(r.status === 401 || r.status === 403 ? 'permission-denied' : 'internal',
        `Shopify a refusé la demande (${r.status}) : ${msg}`);
    }
    return j.data;
  }
  throw new HttpsError('unavailable', 'Shopify est trop sollicité, réessaie dans une minute');
}

/* Enveloppe d'une fonction appelée par la caisse : une erreur imprévue remonte avec son texte
   (sinon la caisse n'affiche que « INTERNAL ») */
const lisible = fn => async req => {
  try { return await fn(req); } catch (e) {
    if (e instanceof HttpsError) throw e;
    logger.error('Erreur imprévue', e && e.stack || e);
    throw new HttpsError('internal', 'Erreur imprévue : ' + String(e && e.message || e).slice(0, 300));
  }
};

async function verifierAdmin(req) {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Connexion requise');
  const b = String((req.data && req.data.boutique) || '');
  if (!/^[\w-]{1,60}$/.test(b)) throw new HttpsError('invalid-argument', 'Boutique inconnue');
  const c = await getFirestore().doc(`boutiques/${b}/comptes/${req.auth.uid}`).get();
  if (!c.exists || c.data().role !== 'admin') throw new HttpsError('permission-denied', 'Réservé au gérant');
}

module.exports = {gql, lisible, verifierAdmin, jetonShopify, BOUTIQUE_SHOPIFY, API, CLIENT_ID, CLIENT_SECRET, pause};
