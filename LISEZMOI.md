# INSET Relevés — V1

Application web installable (PWA) pour les relevés photo sur chantier, à partir des plans PDF de l'architecte.
Fonctionne sur iPad et Android, entièrement hors ligne une fois installée.

## Ce que fait la V1
- Affaires → plans PDF (un niveau par page) → points de relevé.
- Toucher une pièce sur le plan : le nom de la pièce est proposé à partir des textes du PDF (modifiable).
- Trois types de prise de vue : photo orientée (flèche réglable), photos depuis le centre (multi-clichés), vidéo (boussole enregistrée pendant le film).
- Note écrite par point.
- Boussole + calage du plan (sur un mur ou par le nord du plan), plan qui tourne avec la tablette.
- Sauvegarder / Ouvrir une affaire : un fichier ZIP unique (plans, points, notes, photos) pour passer une affaire de l'iPad au PC ou inversement, via Google Drive ou Fichiers. Sert aussi de sauvegarde.
- Export : ZIP (photos classées Niveau / Pièce + PDF annoté + tableau CSV) ou PDF annoté seul, via le menu de partage (Google Drive, Mail, Fichiers).

## Fichiers
| Fichier | Rôle |
| --- | --- |
| index.html | Page de l'application |
| app.js | Tout le fonctionnement |
| style.css | Charte INSET (bleu marine, bleu, orange, violet) |
| sw.js | Mise en cache hors ligne (changer VERSION à chaque mise à jour) |
| manifest.webmanifest, icon-*.png, icon.svg | Installation sur l'écran d'accueil |
| lib/ | pdf.js, pdf-lib, JSZip (embarqués, aucune connexion requise) |

## Mettre l'appli sur la tablette
La caméra, la boussole et le mode hors ligne exigent une adresse en **https**.
Le plus simple : glisser le dossier `INSET-Releves` sur https://app.netlify.com/drop → une adresse https est créée.
Ouvrir cette adresse sur la tablette, puis :
- iPad (Safari) : Partager → « Sur l'écran d'accueil ».
- Android (Chrome) : menu ⋮ → « Installer l'application ».

## Test rapide sur le PC
Dans ce dossier : `python -m http.server 8000`, puis ouvrir http://localhost:8000 (sans caméra ni boussole).

## Limites connues
- Les photos restent dans la tablette tant qu'elles ne sont pas exportées : exporter avant de supprimer une affaire.
- Les PDF scannés (images) ne contiennent pas de texte : le nom de pièce est alors à saisir.
- La boussole peut dériver près des structures métalliques : la flèche reste toujours corrigeable.

## Mettre à jour l'appli
1. Sur GitHub, dans le dépôt inset-releves : « Add file » → « Upload files », déposer les fichiers modifiés, « Commit changes ».
2. Sur la tablette, ouvrir l'appli avec du réseau : elle se recharge toute seule avec la nouvelle version (une ou deux ouvertures peuvent être nécessaires).
