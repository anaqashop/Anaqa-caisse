/* Anaqa Shop — lecture du catalogue Shopify pour l'import dans la caisse (étape 2).
   LECTURE SEULE : aucune écriture sur Shopify ici.
   - shopifyCatalogue : produits, options (Taille / Couleur), variantes, stock du magasin, coût, photos
   - shopifyImage     : renvoie une photo du CDN Shopify (si le navigateur ne peut pas la lire directement)
   Réservé aux comptes admin de la boutique (boutiques/{b}/comptes/{uid}.role == 'admin').
   Jeton d'accès : « client credentials » de l'app « Caisse Anaqa » (Dev Dashboard), valable 24 h. */
const {onCall, HttpsError} = require('firebase-functions/v2/https');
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
    if (r.status === 401) { jeton = null; continue; }
    if (r.status === 429 || r.status >= 500) { await pause(1500 * (essai + 1)); continue; }
    const j = await r.json();
    if (j.errors && j.errors.some(e => e.extensions && e.extensions.code === 'THROTTLED')) { await pause(2000 * (essai + 1)); continue; }
    if (j.errors) {
      logger.error('Erreur GraphQL Shopify', JSON.stringify(j.errors).slice(0, 2000));
      throw new HttpsError('internal', 'Shopify a renvoyé une erreur : ' + (j.errors[0].message || ''));
    }
    return j.data;
  }
  throw new HttpsError('unavailable', 'Shopify est trop sollicité, réessaie dans une minute');
}

async function verifierAdmin(req) {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Connexion requise');
  const b = String((req.data && req.data.boutique) || '');
  if (!/^[\w-]{1,60}$/.test(b)) throw new HttpsError('invalid-argument', 'Boutique inconnue');
  const c = await getFirestore().doc(`boutiques/${b}/comptes/${req.auth.uid}`).get();
  if (!c.exists || c.data().role !== 'admin') throw new HttpsError('permission-denied', 'Réservé au gérant');
}

const Q_PRODUITS = `query($apres: String) {
  products(first: 20, after: $apres) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id title handle vendor productType status tags
      options { name values }
      collections(first: 10) { nodes { title } }
      media(first: 30, sortKey: POSITION) { nodes { id ... on MediaImage { image { url altText } } } }
    }
  }
}`;

const Q_VARIANTES = `query($apres: String) {
  productVariants(first: 100, after: $apres) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id sku barcode price position
      product { id }
      selectedOptions { name value }
      media(first: 1) { nodes { id } }
      inventoryItem {
        id
        unitCost { amount }
        inventoryLevels(first: 1) { nodes { location { id name } quantities(names: ["available"]) { quantity } } }
      }
    }
  }
}`;

async function tout(query, cle) {
  const res = [];
  let apres = null;
  for (let page = 0; page < 200; page++) {
    const d = (await gql(query, {apres}))[cle];
    res.push(...d.nodes);
    if (!d.pageInfo.hasNextPage) break;
    apres = d.pageInfo.endCursor;
  }
  return res;
}

exports.shopifyCatalogue = onCall({secrets: [CLIENT_SECRET], timeoutSeconds: 300, memory: '512MiB'}, async req => {
  await verifierAdmin(req);
  const [produits, variantes] = await Promise.all([tout(Q_PRODUITS, 'products'), tout(Q_VARIANTES, 'productVariants')]);
  const parProduit = {};
  variantes.forEach(v => {
    const niv = v.inventoryItem && v.inventoryItem.inventoryLevels.nodes[0];
    (parProduit[v.product.id] = parProduit[v.product.id] || []).push({
      id: v.id,
      position: v.position,
      options: v.selectedOptions,
      prix: +v.price || 0,
      cout: v.inventoryItem && v.inventoryItem.unitCost ? +v.inventoryItem.unitCost.amount || 0 : 0,
      sku: v.sku || '',
      ean: v.barcode || '',
      stock: niv && niv.quantities[0] ? niv.quantities[0].quantity : 0,
      emplacement: niv ? niv.location.name : '',
      inventaire: v.inventoryItem ? v.inventoryItem.id : '',
      photo: v.media.nodes[0] ? v.media.nodes[0].id : ''
    });
  });
  const res = produits.map(p => ({
    id: p.id, titre: p.title, handle: p.handle, marque: p.vendor || '', type: p.productType || '', statut: p.status, tags: p.tags,
    collections: p.collections.nodes.map(c => c.title),
    options: p.options.map(o => ({nom: o.name, valeurs: o.values})),
    photos: p.media.nodes.filter(m => m.image).map(m => ({id: m.id, url: m.image.url, alt: m.image.altText || ''})),
    variantes: (parProduit[p.id] || []).sort((a, b) => a.position - b.position)
  }));
  logger.info('Catalogue Shopify lu', res.length, 'produits', variantes.length, 'variantes');
  return {produits: res, lu: Date.now()};
});

exports.shopifyImage = onCall({timeoutSeconds: 60}, async req => {
  await verifierAdmin(req);
  const url = String(req.data.url || '');
  if (!/^https:\/\/cdn\.shopify\.com\//.test(url)) throw new HttpsError('invalid-argument', 'Adresse refusée');
  const r = await fetch(url + (url.includes('?') ? '&' : '?') + 'width=1000');
  if (!r.ok) throw new HttpsError('not-found', 'Photo introuvable');
  const type = r.headers.get('content-type') || 'image/jpeg';
  return {data: `data:${type};base64,` + Buffer.from(await r.arrayBuffer()).toString('base64')};
});
