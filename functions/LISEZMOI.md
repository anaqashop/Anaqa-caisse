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
