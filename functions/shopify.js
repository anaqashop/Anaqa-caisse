/* Anaqa Shop — lecture du catalogue Shopify pour l'import dans la caisse (étape 2).
   LECTURE SEULE : aucune écriture sur Shopify ici.
   - shopifyCatalogue : produits, options (Taille / Couleur), variantes, stock du magasin, coût, photos
   - shopifyImage     : renvoie une photo du CDN Shopify (si le navigateur ne peut pas la lire directement)
   Réservé aux comptes admin de la boutique (boutiques/{b}/comptes/{uid}.role == 'admin').
   Jeton d'accès : « client credentials » de l'app « Caisse Anaqa » (Dev Dashboard), valable 24 h. */
const {onCall, HttpsError} = require('firebase-functions/v2/https');
const {logger} = require('firebase-functions/v2');

const {gql, lisible, verifierAdmin, CLIENT_SECRET} = require('./shopify-api');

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

exports.shopifyCatalogue = onCall({secrets: [CLIENT_SECRET], timeoutSeconds: 300, memory: '512MiB'}, lisible(async req => {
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
}));

exports.shopifyImage = onCall({timeoutSeconds: 60}, lisible(async req => {
  await verifierAdmin(req);
  const url = String(req.data.url || '');
  if (!/^https:\/\/cdn\.shopify\.com\//.test(url)) throw new HttpsError('invalid-argument', 'Adresse refusée');
  const r = await fetch(url + (url.includes('?') ? '&' : '?') + 'width=1000');
  if (!r.ok) throw new HttpsError('not-found', 'Photo introuvable');
  const type = r.headers.get('content-type') || 'image/jpeg';
  return {data: `data:${type};base64,` + Buffer.from(await r.arrayBuffer()).toString('base64')};
}));
