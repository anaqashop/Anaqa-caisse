/* Textes des notifications (séparés pour pouvoir les tester sans Firebase) */
const TZ = 'Europe/Paris';
const eur = n => (+n || 0).toLocaleString('fr-FR', {style: 'currency', currency: 'EUR'}).replace(/ /g, ' ');
const heure = ts => new Date(ts || Date.now()).toLocaleTimeString('fr-FR', {timeZone: TZ, hour: '2-digit', minute: '2-digit'});
const MODES = {CB: 'Carte', ESP: 'Espèces', MIX: 'Mixte', AVOIR: 'Avoir', ECHANGE: 'Échange'};
const MODES_LONG = {CB: 'Carte bancaire', ESP: 'Espèces', MIX: 'Paiement mixte', AVOIR: 'Avoir', ECHANGE: 'Échange'};

/* Texte de la notification d'une vente */
function messageVente(v, resume) {
  const nbArt = (v.lignes || []).reduce((s, l) => s + (+l.qte || 0), 0);
  const mode = v.mode || ((v.reglements || [])[0] || {}).mode;
  const h = heure(v.ts);
  const art = nbArt + ' article' + (nbArt > 1 ? 's' : '');
  let corps = `${v.vendeur || 'Caisse'} · ${art} · ${h}`;
  if (resume && +resume.nbt) corps += `\nTotal du jour : ${eur(resume.ca)} (${resume.nbt} vente${resume.nbt > 1 ? 's' : ''})`;
  return {
    titre: `Vente · ${eur(v.total)}${MODES[mode] ? ' · ' + MODES[mode] : ''}`,
    corps,
    tag: 'vente-' + v.num,
    info: {t: `Vente de ${h} · ${eur(v.total)}`, c: `${v.vendeur || 'Caisse'} · ${MODES_LONG[mode] || 'Règlement'} · ${art} · ticket ${v.num}`},
  };
}

/* Texte du résumé du soir */
function messageResume(r, jour) {
  const date = new Date(jour + 'T12:00:00Z').toLocaleDateString('fr-FR', {timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long'});
  const nbt = +(r && r.nbt) || 0;
  if (!nbt) return {titre: `Résumé du ${date}`, corps: 'Aucune vente aujourd’hui.', tag: 'resume-' + jour, info: {t: `Résumé du ${date}`, c: 'Aucune vente aujourd’hui'}};
  const m = r.modes || {};
  const detail = [['CB', 'Carte'], ['ESP', 'Espèces'], ['AVOIR', 'Avoirs']].filter(x => +m[x[0]]).map(x => `${x[1]} ${eur(m[x[0]])}`).join(' · ');
  const total = `Total : ${eur(r.ca)} · ${nbt} vente${nbt > 1 ? 's' : ''}`;
  return {titre: `Résumé du ${date}`, corps: total + (detail ? '\n' + detail : ''), tag: 'resume-' + jour, info: {t: `Résumé du ${date}`, c: total}};
}

module.exports = {messageVente, messageResume, eur};
