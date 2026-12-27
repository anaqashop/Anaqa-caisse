/* Anaqa Shop — synchro en temps réel caisse <-> Shopify (étape 3). Le stock de la caisse fait foi.
   - shopifyProduitModifie (à chaque écriture d'une fiche liée à Shopify) :
       · stock d'une case ou d'un produit simple -> quantité « available » du magasin sur Shopify ;
       · fiche cochée « Visible sur Shopify » sans produit Shopify : création (en brouillon par défaut) ;
       · fiche liée : nom / marque, prix, nouvelles tailles ou couleurs, nouvelles photos recopiés,
         seulement pour ce qui a changé dans la caisse ; décochée ou inactive : produit repassé en brouillon.
         Rien n'est jamais supprimé sur Shopify (variantes, photos, description, collections restent).
   - shopifyWebhook : commande du site -> stock de la caisse baissé ; remboursement avec remise en stock -> remonté.
   - shopifySynchro : Options > Shopify (gérant) : active / coupe la synchro, abonne les webhooks,
       recopie une première fois le stock de la caisse sur Shopify.
   Tant que parametres/shopify.actif n'est pas vrai, ces fonctions ne font rien. */
const crypto = require('crypto');
const {onDocumentWritten} = require('firebase-functions/v2/firestore');
const {onRequest, onCall} = require('firebase-functions/v2/https');
const {defineString} = require('firebase-functions/params');
const {logger} = require('firebase-functions/v2');
const {getFirestore, FieldValue} = require('firebase-admin/firestore');
const {gql, lisible, verifierAdmin, CLIENT_SECRET, pause} = require('./shopify-api');

const BOUTIQUE = defineString('CAISSE_BOUTIQUE', {default: 'anaqa', description: 'Identifiant de la boutique dans la caisse (boutiques/{id}) qui reçoit les commandes Shopify'});
const REGION = 'europe-west1';
const db = () => getFirestore();
const bref = b => db().collection('boutiques').doc(b);
const jour = () => new Date().toLocaleDateString('sv-SE', {timeZone: 'Europe/Paris'});
const slug = s => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'x';
const prix = v => (Math.round((+v || 0) * 100) / 100).toFixed(2);
const qte = v => Math.max(0, Math.round(+v || 0));

/* ---------- réglages (parametres/shopify), gardés 30 s par instance ---------- */
let reglages = null;
async function lireReglages(b) {
  if (reglages && reglages.b === b && reglages.lu > Date.now() - 30e3) return reglages.d;
  const s = await bref(b).collection('parametres').doc('shopify').get();
  reglages = {b, lu: Date.now(), d: s.exists ? s.data() : {}};
  return reglages.d;
}

async function emplacement() {
  const d = await gql(`{ locations(first: 10) { nodes { id name isActive } } }`);
  const l = d.locations.nodes.filter(x => x.isActive);
  if (!l.length) throw new Error('Aucun emplacement actif sur Shopify');
  return l[0];
}

function verifier(r, quoi) {
  if (r && r.userErrors && r.userErrors.length) throw new Error(quoi + ' : ' + r.userErrors.map(e => e.message).join(' ; '));
  return r;
}

/* ---------- stock : quantités absolues ---------- */
async function pousserStocks(locationId, lignes) {
  for (let i = 0; i < lignes.length; i += 200) {
    const d = await gql(`mutation($input: InventorySetQuantitiesInput!, $cle: String!) {
        inventorySetQuantities(input: $input) @idempotent(key: $cle) { userErrors { field message } } }`,
      {cle: crypto.randomUUID(), input: {name: 'available', reason: 'correction', ignoreCompareQuantity: true,
        referenceDocumentUri: 'gid://caisse-anaqa/Synchro/' + Date.now(),
        quantities: lignes.slice(i, i + 200).map(l => ({inventoryItemId: l.inv, locationId, quantity: qte(l.stock)}))}});
    verifier(d.inventorySetQuantities, 'Stock Shopify');
  }
}

/* ---------- photos ---------- */
async function envoyerPhoto(dataUrl, nom) {
  const m = /^data:(image\/[\w+.-]+);base64,(.*)$/.exec(dataUrl || '');
  if (!m) return null;
  const d = await gql(`mutation($input: [StagedUploadInput!]!) { stagedUploadsCreate(input: $input) {
      stagedTargets { url resourceUrl parameters { name value } } userErrors { message } } }`,
    {input: [{filename: nom, mimeType: m[1], httpMethod: 'POST', resource: 'IMAGE'}]});
  verifier(d.stagedUploadsCreate, 'Envoi photo');
  const t = d.stagedUploadsCreate.stagedTargets[0];
  const f = new FormData();
  t.parameters.forEach(p => f.append(p.name, p.value));
  f.append('file', new Blob([Buffer.from(m[2], 'base64')], {type: m[1]}), nom);
  const r = await fetch(t.url, {method: 'POST', body: f});
  if (!r.ok) throw new Error('Envoi photo refusé (' + r.status + ')');
  return t.resourceUrl;
}

/* photos de la galerie pas encore sur Shopify, dans l'ordre : [{cle, source, couleur}] */
const galerie = (id, p) => Array.isArray(p.galerie) && p.galerie.length ? p.galerie : [id];
async function photosAEnvoyer(b, id, p) {
  const deja = (p.shopify && p.shopify.photos) || {}, res = [];
  for (const cle of galerie(id, p).slice(0, 16)) {
    if (deja[cle]) continue;
    const s = await bref(b).collection('photos').doc(cle).get();
    const img = s.exists && s.data().img;
    if (!img) continue;
    const source = await envoyerPhoto(img, slug(cle) + '.jpg');
    if (source) res.push({cle, source, couleur: (p.galerieCoul || {})[cle] || ''});
  }
  return res;
}

/* 1re photo de chaque couleur (ordre de la galerie) -> média Shopify ; posée sur les variantes de cette couleur qui n'ont pas de photo */
async function photosDesVariantes(productId, p, kids, medias) {
  const coul = p.galerieCoul || {}, premiere = {};
  (p.galerie || []).forEach(k => { const c = coul[k]; if (c && !premiere[c] && medias[k]) premiere[c] = medias[k]; });
  if (!Object.keys(premiere).length) return;
  const d = await gql(`query($id: ID!) { product(id: $id) { media(first: 100) { nodes { id status } }
      variants(first: 250) { nodes { id media(first: 1) { nodes { id } } } } } }`, {id: productId});
  const sans = new Set(d.product.variants.nodes.filter(v => !v.media.nodes.length).map(v => v.id));
  const lots = kids.filter(k => k.actif !== false && k.shopify && sans.has(k.shopify.id) && premiere[k.couleur])
    .map(k => ({variantId: k.shopify.id, mediaIds: [premiere[k.couleur]]}));
  if (!lots.length) return;
  /* Shopify n'accepte de rattacher une photo à une variante qu'une fois la photo traitée */
  const voulus = new Set(lots.map(l => l.mediaIds[0]));
  for (let i = 0, m = d.product.media.nodes; i < 10; i++) {
    if (m.filter(x => voulus.has(x.id)).every(x => x.status === 'READY')) break;
    await pause(2000);
    m = (await gql(`query($id: ID!) { product(id: $id) { media(first: 100) { nodes { id status } } } }`, {id: productId})).product.media.nodes;
  }
  const a = await gql(`mutation($p: ID!, $m: [ProductVariantAppendMediaInput!]!) {
      productVariantAppendMedia(productId: $p, variantMedia: $m) { userErrors { message } } }`, {p: productId, m: lots});
  if (a.productVariantAppendMedia.userErrors.length) logger.warn('Photos des couleurs', JSON.stringify(a.productVariantAppendMedia.userErrors));
}

/* ---------- options : noms Shopify des options Taille / Couleur ---------- */
const RX_T = /taille|size|pointure|^[aâ]ge$/i, RX_C = /couleur|colou?r|coloris|teinte/i;
function optionsCaisse(p) {
  const d = p.decl || {};
  return {taille: (d.tailles || []).length ? 'Taille' : '', couleur: (d.couleurs || []).length ? 'Couleur' : ''};
}
function optionsShopify(pr) {
  const n = pr.options.map(o => o.name).filter(x => x !== 'Title');
  return {taille: n.find(x => RX_T.test(x)) || '', couleur: n.find(x => RX_C.test(x)) || '', autres: n.filter(x => !RX_T.test(x) && !RX_C.test(x))};
}
/* valeurs d'options Shopify d'une case ; un produit importé garde ses valeurs Shopify complètes
   (ex. taille caisse « 4 ans » = « 4 ans L - (44cmX2) H - (92cm) » sur Shopify) */
const valShop = (p, quoi, v) => ((((p.shopify || {}).valeurs || {})[quoi]) || {})[v] || v;
const valeursCase = (k, opt, p) => [opt.couleur && {optionName: opt.couleur, name: valShop(p, 'couleurs', k.couleur)},
  opt.taille && {optionName: opt.taille, name: valShop(p, 'tailles', k.taille)}].filter(Boolean);
const correspond = (k, sel, opt, p) => valeursCase(k, opt, p).every(o => ((sel || []).find(s => s.name === o.optionName) || {}).value === o.name);

/* ---------- création ---------- */
async function creerProduit(b, id, p, kids, loc, reg) {
  const simple = !p.decl, opt = optionsCaisse(p);
  const lignes = (simple ? [{id, ...p}] : kids.filter(k => k.actif !== false));
  if (!lignes.length) throw new Error('Aucune taille / couleur active');
  const photos = await photosAEnvoyer(b, id, p);
  const statut = reg.statutCreation === 'ACTIVE' && p.shopify.visible !== false && p.actif !== false ? 'ACTIVE' : 'DRAFT';
  const input = {
    title: p.nom, vendor: p.marque || 'Anaqa Shop', status: statut,
    productOptions: simple ? [{name: 'Title', values: [{name: 'Default Title'}]}]
      : [opt.couleur && {name: opt.couleur, values: [...new Set(lignes.map(k => k.couleur))].map(name => ({name}))},
         opt.taille && {name: opt.taille, values: [...new Set(lignes.map(k => k.taille))].map(name => ({name}))}].filter(Boolean),
    files: photos.map(f => ({originalSource: f.source, contentType: 'IMAGE', alt: f.couleur || p.nom})),
    variants: lignes.map(k => ({
      optionValues: simple ? [{optionName: 'Title', name: 'Default Title'}] : valeursCase(k, opt, p),
      price: prix(k.pv || p.pv),
      ...(/^\d{8,14}$/.test(k.codeBarre || '') ? {barcode: k.codeBarre} : {}),
      inventoryItem: {tracked: true, sku: String(k.codeBarre || '').slice(0, 255), ...(+k.pa ? {cost: prix(k.pa)} : {})},
      inventoryQuantities: [{locationId: loc, name: 'available', quantity: qte(k.stock)}]
    }))
  };
  const d = await gql(`mutation($input: ProductSetInput!, $cle: String!) { productSet(synchronous: true, input: $input) @idempotent(key: $cle) {
      product { id handle status media(first: 100) { nodes { id } } variants(first: 250) { nodes { id inventoryItem { id } selectedOptions { name value } } } }
      userErrors { field message } } }`, {input, cle: 'creation-' + id + '-' + Date.now()});
  verifier(d.productSet, 'Création sur Shopify');
  const pr = d.productSet.product, medias = {};
  photos.forEach((f, i) => { if (pr.media.nodes[i]) medias[f.cle] = pr.media.nodes[i].id; });
  const batch = db().batch(), col = bref(b).collection('produits');
  if (simple) {
    const v = pr.variants.nodes[0];
    batch.update(col.doc(id), {'shopify.id': pr.id, 'shopify.handle': pr.handle, 'shopify.statut': pr.status, 'shopify.photos': medias,
      'shopify.variante': v.id, 'shopify.inv': v.inventoryItem.id, 'shopify.cree': Date.now()});
  } else {
    batch.update(col.doc(id), {'shopify.id': pr.id, 'shopify.handle': pr.handle, 'shopify.statut': pr.status, 'shopify.photos': medias, 'shopify.cree': Date.now()});
    pr.variants.nodes.forEach(v => {
      const k = lignes.find(x => correspond(x, v.selectedOptions, opt, p));
      if (k) batch.update(col.doc(k.id), {shopify: {id: v.id, inv: v.inventoryItem.id}});
    });
  }
  await batch.commit();
  if (!simple) await photosDesVariantes(pr.id, p, lignes.map(k => {
    const v = pr.variants.nodes.find(x => correspond(k, x.selectedOptions, opt, p));
    return v ? {...k, shopify: {id: v.id}} : k;
  }), medias);
  logger.info('Créé sur Shopify', id, pr.id);
}

/* ---------- mise à jour (seulement ce qui a changé) ---------- */
async function mettreAJour(b, id, p, kids, loc, reg, ch) {
  const s = p.shopify, simple = !p.decl, col = bref(b).collection('produits');
  const pr = (await gql(`query($id: ID!) { product(id: $id) { id status options { name } media(first: 100) { nodes { id } }
      variants(first: 250) { nodes { id } } } }`, {id: s.id})).product;
  if (!pr) throw new Error('Produit introuvable sur Shopify (supprimé ?)');
  const maj = {}, prod = {id: s.id};
  let medias = {...(s.photos || {})}, photos = [];
  /* produit importé : le titre Shopify (souvent plus long, avec l'accroche) et le vendeur restent ceux de Shopify */
  if (ch.has('titre') && p.origine !== 'shopify') Object.assign(prod, {title: p.nom, vendor: p.marque || 'Anaqa Shop'});
  if (ch.has('statut')) {
    const cache = s.visible === false || p.actif === false;
    if (cache && pr.status === 'ACTIVE') { prod.status = 'DRAFT'; maj['shopify.statutAvant'] = 'ACTIVE'; }
    if (!cache && pr.status === 'DRAFT' && (s.statutAvant === 'ACTIVE' || reg.statutCreation === 'ACTIVE')) { prod.status = 'ACTIVE'; maj['shopify.statutAvant'] = FieldValue.delete(); }
  }
  if (ch.has('photos')) photos = await photosAEnvoyer(b, id, p);
  if (Object.keys(prod).length > 1 || photos.length) {
    const r = await gql(`mutation($product: ProductUpdateInput!, $media: [CreateMediaInput!]) { productUpdate(product: $product, media: $media) {
        product { status media(first: 100) { nodes { id } } } userErrors { field message } } }`,
      {product: prod, media: photos.length ? photos.map(f => ({originalSource: f.source, mediaContentType: 'IMAGE', alt: f.couleur || p.nom})) : null});
    verifier(r.productUpdate, 'Mise à jour Shopify');
    maj['shopify.statut'] = r.productUpdate.product.status;
    const avant = new Set(pr.media.nodes.map(x => x.id)), nouveaux = r.productUpdate.product.media.nodes.filter(x => !avant.has(x.id));
    photos.forEach((f, i) => { if (nouveaux[i]) medias[f.cle] = nouveaux[i].id; });
    if (photos.length) maj['shopify.photos'] = medias;
  }
  const variantes = new Set(pr.variants.nodes.map(v => v.id));
  if (simple) {
    if (ch.has('prix') && s.variante && variantes.has(s.variante)) {
      const u = await gql(`mutation($p: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $p, variants: $v) { userErrors { message } } }`,
        {p: s.id, v: [{id: s.variante, price: prix(p.pv)}]});
      verifier(u.productVariantsBulkUpdate, 'Prix Shopify');
    }
  } else {
    if (ch.has('prix')) {
      const l = kids.filter(k => k.shopify && variantes.has(k.shopify.id));
      if (l.length) verifier((await gql(`mutation($p: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $p, variants: $v) { userErrors { message } } }`,
        {p: s.id, v: l.map(k => ({id: k.shopify.id, price: prix(k.pv || p.pv)}))})).productVariantsBulkUpdate, 'Prix Shopify');
    }
    if (ch.has('cases')) {
      const nouvelles = kids.filter(k => k.actif !== false && !(k.shopify && k.shopify.id));
      if (nouvelles.length) {
        const opt = optionsShopify(pr);
        if (opt.autres.length) throw new Error('Nouvelles tailles / couleurs à ajouter à la main sur Shopify (le produit a aussi l\u2019option ' + opt.autres.join(', ') + ')');
        if ((p.decl.tailles || []).length && !opt.taille || (p.decl.couleurs || []).length && !opt.couleur)
          throw new Error('Le produit Shopify n\u2019a pas d\u2019option ' + (!opt.taille ? 'Taille' : 'Couleur') + ' : à ajouter à la main sur Shopify');
        const c = await gql(`mutation($p: ID!, $v: [ProductVariantsBulkInput!]!) { productVariantsBulkCreate(productId: $p, variants: $v) {
            productVariants { id inventoryItem { id } selectedOptions { name value } } userErrors { field message } } }`,
          {p: s.id, v: nouvelles.map(k => ({optionValues: valeursCase(k, opt, p), price: prix(k.pv || p.pv),
            inventoryItem: {tracked: true, sku: String(k.codeBarre || '').slice(0, 255)},
            inventoryQuantities: [{locationId: loc, availableQuantity: qte(k.stock)}]}))});
        verifier(c.productVariantsBulkCreate, 'Nouvelles tailles / couleurs sur Shopify');
        const batch = db().batch();
        c.productVariantsBulkCreate.productVariants.forEach(v => {
          const k = nouvelles.find(x => correspond(x, v.selectedOptions, opt, p));
          if (k) { batch.update(col.doc(k.id), {shopify: {id: v.id, inv: v.inventoryItem.id}}); k.shopify = {id: v.id, inv: v.inventoryItem.id}; }
        });
        await batch.commit();
      }
    }
    if (ch.has('photos') || ch.has('cases')) await photosDesVariantes(s.id, p, kids, medias);
  }
  if (Object.keys(maj).length) await col.doc(id).update(maj);
}

/* ---------- file d'attente par fiche : une synchro à la fois, les changements arrivés pendant sont rejoués ---------- */
async function synchroniser(b, id, ch) {
  const ref = bref(b).collection('produits').doc(id);
  const prendre = await db().runTransaction(async t => {
    const s = await t.get(ref);
    if (!s.exists || !s.data().shopify) return false;
    if (Date.now() - (s.data().shopify.verrou || 0) < 240e3) { t.update(ref, {'shopify.encore': FieldValue.arrayUnion(...ch)}); return false; }
    t.update(ref, {'shopify.verrou': Date.now()});
    return true;
  });
  if (!prendre) return;
  let tours = 0;
  while (ch && tours++ < 4) {
    const p = (await ref.get()).data();
    try {
      const reg = await lireReglages(b);
      const loc = reg.locationId || (await emplacement()).id;
      const kids = p.decl ? (await bref(b).collection('produits').where('modele', '==', id).get()).docs.map(d => ({id: d.id, ...d.data()})) : [];
      if (!p.shopify.id) { if (p.shopify.visible !== false && p.actif !== false) await creerProduit(b, id, p, kids, loc, reg); }
      else await mettreAJour(b, id, p, kids, loc, reg, new Set(ch));
      await ref.update({'shopify.erreur': FieldValue.delete(), 'shopify.synchro': Date.now()});
    } catch (e) {
      logger.error('Synchro Shopify', id, e.message);
      await ref.update({'shopify.erreur': String(e.message || e).slice(0, 300), 'shopify.synchro': Date.now()});
    }
    ch = await db().runTransaction(async t => {
      const x = (await t.get(ref)).data().shopify || {};
      if (x.encore && x.encore.length) { t.update(ref, {'shopify.encore': FieldValue.delete(), 'shopify.verrou': Date.now()}); return x.encore; }
      t.update(ref, {'shopify.verrou': FieldValue.delete()});
      return null;
    });
  }
  if (ch) await ref.update({'shopify.verrou': FieldValue.delete()});
}

/* ce qui a changé dans la fiche (les champs shopify.* écrits par la synchro elle-même sont ignorés) */
const SUIVIS = {
  titre: p => [p.nom, p.marque],
  prix: p => [p.pv],
  cases: p => [p.decl && p.decl.tailles, p.decl && (p.decl.couleurs || []).map(c => c.n)],
  photos: p => [p.galerie, p.galerieCoul],
  statut: p => [p.shopify && p.shopify.visible !== false, p.actif !== false]
};
const changements = (av, ap) => Object.keys(SUIVIS).filter(k => !av || JSON.stringify(SUIVIS[k](av)) !== JSON.stringify(SUIVIS[k](ap)));

exports.shopifyProduitModifie = onDocumentWritten({document: 'boutiques/{b}/produits/{id}', region: REGION, secrets: [CLIENT_SECRET], timeoutSeconds: 300, memory: '512MiB'}, async ev => {
  const {b, id} = ev.params;
  const av = ev.data.before.exists ? ev.data.before.data() : null, ap = ev.data.after.exists ? ev.data.after.data() : null;
  if (!ap) return;
  const reg = (ap.shopify || ap.modele) ? await lireReglages(b) : {};
  if (!reg.actif) return;
  try {
    /* stock d'une case ou d'un produit simple déjà relié (une case qui vient d'être créée sur Shopify a déjà son stock) */
    const inv = ap.shopify && ap.shopify.inv;
    if (inv && av && av.shopify && av.shopify.inv === inv && (av.stock !== ap.stock || (av.actif !== false) !== (ap.actif !== false)))
      await pousserStocks(reg.locationId, [{inv, stock: ap.actif === false ? 0 : ap.stock}]);
    /* prix d'une case : la fiche mère s'en charge */
    if (ap.modele) {
      if (av && av.pv !== ap.pv && ap.shopify && ap.shopify.id) await synchroniser(b, ap.modele, ['prix']);
      return;
    }
    if (!ap.shopify || ap.pack) return;
    if (!ap.shopify.id) {
      if (ap.shopify.visible !== false && ap.actif !== false && (!av || !av.shopify || av.shopify.visible === false || av.actif === false || av.shopify.demande !== ap.shopify.demande || changements(av, ap).length))
        await synchroniser(b, id, Object.keys(SUIVIS));
      return;
    }
    const ch = changements(av, ap);
    if (ch.length) await synchroniser(b, id, ch);
  } catch (e) {
    logger.error('Synchro Shopify', id, e.message);
  }
});

/* ---------- webhooks : commandes et remboursements du site ---------- */
function signatureValide(req) {
  const h = String(req.get('X-Shopify-Hmac-Sha256') || '');
  const calc = crypto.createHmac('sha256', CLIENT_SECRET.value()).update(req.rawBody || '').digest('base64');
  return h.length === calc.length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(calc));
}

async function ficheDeVariante(b, variantId) {
  const gid = 'gid://shopify/ProductVariant/' + variantId, col = bref(b).collection('produits');
  let s = await col.where('shopify.id', '==', gid).limit(1).get();
  if (s.empty) s = await col.where('shopify.variante', '==', gid).limit(1).get();
  return s.empty ? null : s.docs[0];
}

function nomFiche(x) {
  return [x.nom, x.marque].filter(Boolean).join(' \u00b7 ') + (x.taille || x.couleur ? ' \u2014 ' + [x.taille, x.couleur].filter(Boolean).join(' / ') : '');
}

async function appliquer(b, lignes, type, com) {
  const batch = db().batch(), now = Date.now(), inconnues = [];
  let n = 0;
  for (const l of lignes) {
    const d = await ficheDeVariante(b, l.variant);
    if (!d) { inconnues.push(l.titre); continue; }
    batch.update(d.ref, {stock: FieldValue.increment(l.qte), maj: now});
    batch.set(bref(b).collection('mouvements').doc(), {ts: now, date: jour(), ref: d.id, nom: nomFiche(d.data()), type, qte: l.qte, vendeur: 'Site web', com});
    n++;
  }
  if (n) await batch.commit();
  if (inconnues.length) logger.info('Articles Shopify sans fiche dans la caisse', inconnues.join(' ; '));
  return n;
}

exports.shopifyWebhook = onRequest({region: REGION, secrets: [CLIENT_SECRET], timeoutSeconds: 60, maxInstances: 3}, async (req, res) => {
  if (req.method !== 'POST' || !signatureValide(req)) { res.status(401).send('signature'); return; }
  const b = BOUTIQUE.value(), sujet = String(req.get('X-Shopify-Topic') || ''), evt = String(req.get('X-Shopify-Event-Id') || req.get('X-Shopify-Webhook-Id') || '');
  try {
    if (!(await lireReglages(b)).actif) { res.status(200).send('synchro coupée'); return; }
    if (evt) {
      try { await bref(b).collection('shopifyEvenements').doc(slug(evt)).create({sujet, ts: Date.now()}); }
      catch (e) { if (e.code === 6 || /already exists/i.test(e.message)) { res.status(200).send('déjà traité'); return; } throw e; }
    }
    const o = req.body || {};
    let n = 0;
    if (sujet === 'orders/create') {
      n = await appliquer(b, (o.line_items || []).filter(l => l.variant_id && l.quantity > 0)
        .map(l => ({variant: l.variant_id, qte: -l.quantity, titre: l.title})), 'WEB', 'Commande ' + (o.name || o.id));
    } else if (sujet === 'refunds/create') {
      n = await appliquer(b, (o.refund_line_items || []).filter(l => (l.restock_type === 'return' || l.restock_type === 'cancel') && l.quantity > 0 && l.line_item && l.line_item.variant_id)
        .map(l => ({variant: l.line_item.variant_id, qte: l.quantity, titre: l.line_item.title})), 'RETOUR WEB', 'Remboursement commande ' + (o.order_id || ''));
    }
    logger.info('Webhook Shopify', sujet, evt, n + ' ligne(s)');
    res.status(200).send('ok');
  } catch (e) {
    if (evt) await bref(b).collection('shopifyEvenements').doc(slug(evt)).delete().catch(() => {});
    logger.error('Webhook Shopify', sujet, e.message);
    res.status(500).send('erreur');
  }
});

/* ---------- activation / arrêt depuis la caisse (gérant) ---------- */
const SUJETS = ['ORDERS_CREATE', 'REFUNDS_CREATE'];

exports.shopifySynchro = onCall({region: REGION, secrets: [CLIENT_SECRET], timeoutSeconds: 540, memory: '512MiB'}, lisible(async req => {
  await verifierAdmin(req);
  const b = req.data.boutique, actif = !!req.data.actif, pref = bref(b).collection('parametres').doc('shopify');
  const uri = `https://${REGION}-${process.env.GCLOUD_PROJECT}.cloudfunctions.net/shopifyWebhook`;
  const existants = (await gql(`{ webhookSubscriptions(first: 50) { nodes { id topic uri } } }`)).webhookSubscriptions.nodes.filter(w => w.uri === uri);
  for (const w of existants) await gql(`mutation($id: ID!) { webhookSubscriptionDelete(id: $id) { userErrors { message } } }`, {id: w.id});
  reglages = null;
  if (!actif) {
    await pref.set({actif: false, coupe: Date.now()}, {merge: true});
    return {actif: false};
  }
  const loc = await emplacement();
  for (const topic of SUJETS) {
    const d = await gql(`mutation($t: WebhookSubscriptionTopic!, $w: WebhookSubscriptionInput!) { webhookSubscriptionCreate(topic: $t, webhookSubscription: $w) { userErrors { message } } }`,
      {t: topic, w: {uri, format: 'JSON'}});
    verifier(d.webhookSubscriptionCreate, 'Abonnement ' + topic);
  }
  /* alignement : le stock de la caisse est recopié sur Shopify pour toutes les fiches reliées */
  const lies = (await bref(b).collection('produits').get()).docs.map(d => d.data()).filter(p => p.shopify && p.shopify.inv);
  await pousserStocks(loc.id, lies.map(p => ({inv: p.shopify.inv, stock: p.actif === false ? 0 : p.stock})));
  await pref.set({actif: true, locationId: loc.id, emplacement: loc.name, active: Date.now(), alignes: lies.length,
    statutCreation: req.data.statutCreation === 'ACTIVE' ? 'ACTIVE' : 'DRAFT'}, {merge: true});
  /* produits cochés « Visible sur Shopify » pendant que la synchro était coupée : création maintenant */
  const aCreer = (await bref(b).collection('produits').get()).docs
    .filter(d => { const p = d.data(); return p.shopify && !p.shopify.id && p.shopify.visible !== false && p.actif !== false && !p.modele && !p.pack; });
  for (let i = 0; i < aCreer.length; i += 400) {
    const batch = db().batch();
    aCreer.slice(i, i + 400).forEach(d => batch.update(d.ref, {'shopify.demande': Date.now()}));
    await batch.commit();
  }
  return {actif: true, emplacement: loc.name, alignes: lies.length, aCreer: aCreer.length};
}));
