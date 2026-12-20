# Notifications de vente (Cloud Functions)

Trois fonctions, dans `index.js` :
- `notifierVente` : à chaque vente faite à la caisse (pas les retours, pas les imports), notification
  sur les téléphones abonnés : montant, mode de paiement, vendeuse, nombre d'articles, total du jour.
- `resumeDuSoir` : tous les jours à 20 h (heure de Paris), chiffre total de la journée.
- `notifierEssai` : notification d'essai (activation et bouton « Envoyer un essai »).

Les téléphones s'abonnent dans la caisse : Options > Notifications sur ce téléphone (appareil admin).
Ils sont rangés dans `boutiques/{b}/abonnes/{id}`. Envoi en Web Push standard (clés VAPID) :
iPhone avec iOS 16.4 ou plus (caisse ouverte depuis son icône sur l'écran d'accueil) et Android (Chrome).

## Mise en ligne (une seule fois, puis à chaque changement de ce dossier)
Le projet Firebase doit être au forfait Blaze.

```sh
npm install -g firebase-tools        # si besoin
firebase login
npm ci --prefix functions
# clé privée VAPID (la clé publique est dans index.html et index.js)
firebase functions:secrets:set VAPID_PRIVEE --data-file chemin/vers/cle-privee.txt
firebase deploy --only functions,firestore:rules
```

`REGION` (en haut de `index.js`) doit correspondre à l'emplacement de la base Firestore :
`eur3` -> `europe-west1`, `nam5` -> `us-central1`, sinon la même région que la base.

## Shopify (lecture du catalogue pour l'import dans la caisse)

Dans `shopify.js`, lecture seule, réservé aux comptes admin :
- `shopifyCatalogue` : produits, options Taille / Couleur, variantes, prix, coût, stock du magasin, photos.
- `shopifyImage` : renvoie une photo du CDN Shopify si le navigateur ne peut pas la lire directement.

Prérequis : l'app « Caisse Anaqa » (Dev Dashboard Shopify) installée sur la boutique, avec les droits
`read_products`, `read_inventory`, `read_locations`.
- Secret : `SHOPIFY_CLIENT_SECRET` (déjà créé dans Secret Manager).
- Paramètre : `SHOPIFY_CLIENT_ID` (le Client ID de l'app, pas secret). `firebase deploy` le demande
  la première fois et l'enregistre dans `functions/.env.<projet>`.

Dans la caisse : Options > Shopify > « Importer les produits de Shopify ».
