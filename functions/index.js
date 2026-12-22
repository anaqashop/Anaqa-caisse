/* Anaqa Shop — notifications push sur le téléphone du dirigeant
   - notifierVente   : à chaque vente enregistrée par la caisse
   - resumeDuSoir    : tous les jours à 20 h (heure de Paris), chiffre total de la journée
   - notifierEssai   : notification d'essai (bouton « Envoyer un essai » et activation)
   Les téléphones abonnés sont dans boutiques/{b}/abonnes/{id} (écrits par la caisse, Options).
   Envoi en Web Push standard (VAPID) : iPhone (iOS 16.4+, caisse sur l'écran d'accueil) et Android. */
const {onDocumentCreated, onDocumentWritten} = require('firebase-functions/v2/firestore');
const {onSchedule} = require('firebase-functions/v2/scheduler');
const {setGlobalOptions, logger} = require('firebase-functions/v2');
const {defineSecret} = require('firebase-functions/params');
const {initializeApp} = require('firebase-admin/app');
const {getFirestore} = require('firebase-admin/firestore');
const webpush = require('web-push');

// Région des fonctions : celle de la base Firestore (eur3 -> europe-west1, nam5 -> us-central1)
const REGION = 'europe-west1';
setGlobalOptions({region: REGION, maxInstances: 3, memory: '256MiB'});

initializeApp();
const db = getFirestore();

const VAPID_PUBLIQUE = 'BNezYGxjIqJRqxQbrcT5cxraHI74ZspXMPasmLo9bsetUIiwlaJqOY73Ipv8F91lCldZGlwqsEWZ7V01nymxBRg';
const VAPID_PRIVEE = defineSecret('VAPID_PRIVEE');
const SUJET = 'https://anaqashop.github.io/Anaqa-caisse/';
const TZ = 'Europe/Paris';

const {messageVente, messageResume} = require('./messages');

/* Envoie un message à une liste d'abonnés ; retire les abonnements expirés (téléphone désabonné) */
async function envoyer(abonnes, message) {
  webpush.setVapidDetails(SUJET, VAPID_PUBLIQUE, VAPID_PRIVEE.value());
  const corps = JSON.stringify(message);
  await Promise.all(abonnes.map(async d => {
    const a = d.data();
    if (!a.sub || !a.sub.endpoint) return;
    try {
      await webpush.sendNotification(a.sub, corps, {TTL: 6 * 3600, urgency: 'high'});
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) {
        logger.info('Abonnement expiré, retiré', d.id);
        await d.ref.delete().catch(() => {});
      } else {
        logger.warn('Envoi impossible', d.id, e.statusCode, e.body || e.message);
      }
    }
  }));
}

async function abonnesDe(b, champ) {
  const s = await db.collection('boutiques').doc(b).collection('abonnes').get();
  return s.docs.filter(d => d.data()[champ] !== false);
}

/* Jour au format de la caisse (AAAA-MM-JJ, même calcul que today() dans index.html) */
const jourCaisse = () => new Date().toISOString().slice(0, 10);

exports.notifierVente = onDocumentCreated({document: 'boutiques/{b}/ventes/{num}', secrets: [VAPID_PRIVEE]}, async ev => {
  const v = ev.data && ev.data.data();
  // Ventes faites à la caisse seulement : pas les retours, pas les imports d'historique
  if (!v || v.type !== 'VENTE' || v.origine !== 'caisse' || !(+v.total > 0)) return;
  const abonnes = await abonnesDe(ev.params.b, 'vente');
  if (!abonnes.length) return;
  const r = await db.collection('boutiques').doc(ev.params.b).collection('resumes').doc(v.date).get();
  await envoyer(abonnes, messageVente(v, r.exists ? r.data() : null));
});

exports.resumeDuSoir = onSchedule({schedule: '0 20 * * *', timeZone: TZ, secrets: [VAPID_PRIVEE]}, async () => {
  const jour = jourCaisse();
  const boutiques = await db.collection('boutiques').listDocuments();
  for (const b of boutiques) {
    const abonnes = await abonnesDe(b.id, 'resume');
    if (!abonnes.length) continue;
    const r = await b.collection('resumes').doc(jour).get();
    await envoyer(abonnes, messageResume(r.exists ? r.data() : null, jour));
  }
});

exports.notifierEssai = onDocumentWritten({document: 'boutiques/{b}/abonnes/{id}', secrets: [VAPID_PRIVEE]}, async ev => {
  const avant = ev.data.before.exists ? ev.data.before.data() : {};
  const apres = ev.data.after.exists ? ev.data.after.data() : null;
  if (!apres || !apres.essai || apres.essai === avant.essai) return;
  await envoyer([ev.data.after], {
    titre: 'Notifications activées ✓',
    corps: 'Vous recevrez ici chaque vente' + (apres.resume !== false ? ' et le résumé du jour à 20 h.' : '.'),
    tag: 'essai',
    info: {t: 'Notifications activées', c: 'Ceci est une notification d’essai'},
  });
});

/* Shopify : lecture du catalogue pour l'import dans la caisse (étape 2, lecture seule) */
Object.assign(exports, require('./shopify'));
Object.assign(exports, require('./shopify-synchro'));
