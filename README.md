# L'Héritage du Cèdre

Escape game sur téléphone pour 3 familles de 3 joueurs, avec puces NFC, shots et un maître du jeu (le notaire).

- `index.html` : l'appli des capitaines. Chaque puce NFC ouvre `index.html?p=CODE`. Il y a 5 puces : une par pièce, commune aux 3 familles, et la puce blanche du testament. Les liens à écrire sont dans l'onglet « Codes puces » de l'écran du notaire.
- `mj.html` : l'écran du notaire (code d'accès dans `js/config.js`).

## Mise en ligne (une fois)

1. **GitHub Pages** : dépôt public `paulslva/heritage-du-cedre` → Settings → Pages → Source « Deploy from a branch », branche `main`, dossier `/ (root)`.
   L'appli est alors en ligne sur `https://paulslva.github.io/heritage-du-cedre/`.
2. **Firebase** (pour que les 4 téléphones partagent la partie) :
   1. Sur https://console.firebase.google.com, créer un projet (Analytics inutile).
   2. Menu Build → Realtime Database → Créer une base de données → région Europe → « Démarrer en mode test ».
   3. Paramètres du projet → Vos applications → icône Web `</>` → enregistrer l'appli → copier l'objet `firebaseConfig`.
   4. Le coller dans `js/config.js` à la place de `null` (avec le champ `databaseURL`).

Sans Firebase, l'appli tourne en **mode démo** : tout reste sur un seul téléphone. Pratique pour tester, pas pour jouer à 3 équipes.

## Le jour J

1. Ouvrir `mj.html` sur le téléphone du notaire, taper le code.
2. Chaque capitaine ouvre `https://paulslva.github.io/heritage-du-cedre/` et choisit sa famille.
3. Les autres téléphones vont dans le panier, sur la table du notaire à l'entrée.
4. Le notaire touche « Lancer la partie » : les familles prêtent le serment des héritiers (5 questions sur le discours). L'appli fixe l'ordre de départ, à 2 minutes d'écart.
5. Avant chaque station et avant la finale, l'équipe passe au bureau du notaire et joue l'activité d'ouverture (obligatoire, 4 min max). Le notaire touche « Valider le passage » sur la carte de l'équipe.
6. Chaque pénalité : le joueur choisit 1 shot ou 4 minutes au bureau du notaire, à faire au passage suivant. Les indices et la cachette d'une puce se demandent au notaire, qui accorde ou refuse depuis son écran. Toutes les 5 mauvaises réponses, la saisie se bloque jusqu'à ce que le notaire la débloque.

En cas de souci : le bouton « Étape suivante » de l'écran du notaire débloque une équipe, et les capitaines peuvent taper le code écrit sur une puce qui ne répond pas.

## Tester sur un ordinateur

Ajouter `?local=1` à l'adresse (`index.html?local=1`, `mj.html?local=1`) pour jouer sans Firebase, dans des onglets du même navigateur.
