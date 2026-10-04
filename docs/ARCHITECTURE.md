# Minicrafter — Architecture

> Ce document décrit l'état du code après les phases 10–20 et 22 de `PLAN.md`.
> Il est censé pouvoir être écrit (ou réécrit) par la personne qui apprend sur ce
> projet — s'il est faux ou incompréhensible, c'est que le code est trop compliqué,
> pas que la doc est mal écrite.

## Principe général

Le jeu tourne dans le navigateur, sans étape de build : `index.html` charge
`src/main.js` comme module ES natif, qui importe tout le reste. Pas de bundler,
pas de `npm run build` — `git push` suffit à déployer (GitHub Pages sert les
fichiers tels quels).

Chaque système du jeu suit la même règle : **séparer l'état pur du rendu**. Un
fichier qui ne touche ni au DOM ni à Three.js est testable avec `node --test`, sans
navigateur. C'est le fil rouge de tout le projet.

## Carte des dossiers

```
src/
├── main.js          wiring uniquement : construit tout, lance la boucle animate()
├── core/             utilitaires transverses, sans dépendance au reste du jeu
│   ├── events.js      bus pub/sub (l'UI s'abonne, le jeu émet)
│   ├── math.js        bruit 2D/3D, hash déterministe, rng
│   ├── raycast.js      DDA voxel — sert au viseur ET à la ligne de vue des mobs
│   └── commands.js    parseur de commandes chat (/give, /tp...), pur
├── data/              pure donnée, jamais de logique
│   ├── blocks.js       BLOCK_TYPES (id, hardness, texture, drops, liquid...)
│   ├── items.js        ITEM_NAMES, RECIPES, FOOD, TOOL_CATEGORY
│   ├── mobs.js         MOBS (stats + modèle en boîtes)
│   ├── recipes.js      SMELTING, FUELS (fourneau)
│   └── commands.js     table des commandes chat (nom -> arité + aide)
├── world/             tout ce qui décrit le monde voxel
│   ├── chunk.js         Uint8Array + index math                    [PUR]
│   ├── generator.js     terrain, biomes, océans/rivières, grottes  [PUR]
│   ├── biomes.js        température/humidité -> biome              [PUR]
│   ├── light.js         BFS de lumière de bloc                     [PUR]
│   ├── fluid.js         file active d'écoulement eau/lave          [PUR]
│   ├── physics.js       mouvement/gravité/collision du joueur      [PUR]
│   ├── block-entities.js état + horloge des fourneaux
│   ├── world.js          chunk map, streaming, diffs, remesh, collision
│   ├── clouds.js         nuages voxel
│   └── sky.js            cycle jour/nuit, soleil/lune/étoiles
├── render/            Uint8Array -> BufferGeometry, aucune logique de jeu
│   ├── textures.js      canvas procéduraux (zéro asset externe)
│   ├── block-assets.js  matériaux + icônes hotbar/inventaire
│   ├── atlas.js         atlas de texture + table d'UV
│   └── mesher.js         chunk -> géométrie (opaque + liquide séparée)  [PUR]
├── entities/          "choses dans le monde qui ne sont pas des blocs"
│   ├── entity.js         base commune (gravité + collision)        [PUR-ish]
│   ├── inventory.js      slots, addItem/removeItem/moveSlot        [PUR]
│   ├── item-entity.js    items au sol (drops), pool InstancedMesh
│   ├── particles.js      particules de cassage, même pool par type
│   ├── model.js, limb.js construction de modèles en boîtes
│   ├── mob.js             IA (errance/chasse/ligne de vue), tonte
│   ├── boat-physics.js    règles du bateau, tic fixe 20 Hz          [PUR]
│   ├── boat.js            bateaux : modèle, tics, coups, passager
│   └── player.js          caméra, avatar 3e personne, main/objet tenu
├── ui/                DOM only, aucune logique de jeu
│   ├── hud.js, hotbar.js, health.js, hunger.js, craft.js, furnace.js,
│   │   chat.js, touch.js, style.css
├── audio/             sfx.js (Web Audio synthétisé), music.js
└── worker/            chunk-worker.js — génération+meshing hors-thread,
                        CORRECT et TESTÉ mais pas câblé (cf. son en-tête)
```

## Le flux d'une frame

`main.js` — `animate()`, appelée par `requestAnimationFrame` :

1. Ciel, nuages, textures d'eau/lave animées.
2. `worldApi.update(pos, dt)` : charge/décharge les chunks proches, avance la file
   d'écoulement des liquides (Phase 16).
3. Lumière des torches proches (pool de 8 `PointLight`, recalculé 2x/s).
4. Particules, feedback de pose.
5. Si aucun menu n'est ouvert : lecture des entrées, faim/soif/noyade, physique
   (`world/physics.js`), mobs, items au sol.
6. HUD (position, bloc visé), cassage progressif.
7. `renderer.render(scene, camera)`.

## Le monde : chunks, pas une grille infinie en mémoire

`world/chunk.js` définit un chunk comme un `Uint8Array` de `16×64×16` = 16384
octets — un id de bloc par octet, `0` = air. `world/world.js` garde une `Map` de
chunks chargés (clé `"cx,cz"`), streamés autour du joueur : chargés dans un rayon
(`renderDistance`), déchargés au-delà. Les modifications du joueur sont stockées à
part (`diffs`, dans `localStorage`) et réappliquées au rechargement — le chunk
lui-même n'est jamais sauvegardé, il est régénéré (déterministe) puis rejoué.

## Eau et lave sont des blocs (Phase 16)

Avant la Phase 16, l'eau et la lave vivaient dans des listes à part
(`waterCells`/`lavaCells`), dessinées comme des `InstancedMesh` séparés du chunk.
Ça cassait le culling de face (un mur de terre à côté d'un lac dessinait quand même
sa face cachée) et empêchait tout écoulement.

Depuis la Phase 16 : eau et lave sont des `BLOCK_TYPES` normaux (`liquid: true,
solid: false`), écrites directement dans le `Uint8Array` du chunk par le
générateur. `render/mesher.js` a deux passes : `meshChunk` (blocs opaques, culling
contre "opaque OU non chargé", jamais contre un liquide) et `meshLiquid` (une passe
par liquide, face émise seulement contre de l'air ou un AUTRE liquide). `world/
fluid.js` gère l'écoulement : une file ACTIVE de cellules à réévaluer (jamais un
balayage du monde), alimentée quand un bloc devient de l'air à côté d'un liquide.

## Lumière (Phase 13)

`world/light.js` fait un BFS classique sur un `Uint8Array` de niveaux 0-15 par
chunk : `propagate()` étale la lumière depuis des sources (torches, lave, ciel
ouvert), `removeLight()` éteint une source puis "resparkle" depuis les cellules
encore éclairées par une AUTRE source trouvées à la frontière de la zone éteinte —
c'est la partie difficile, testée explicitement (`test/light.test.js`). Le mesher
écrit ce niveau comme une couleur par sommet (`vertexColors: true`), zéro appel de
rendu supplémentaire.

Limite assumée (v1) : le BFS s'arrête aux bords du chunk, pas de repropagation
inter-chunks. Documenté dans `world/light.js` et `PLAN.md`.

## Biomes, océans, rivières (Phase 17)

`world/biomes.js` ajoute deux champs de bruit (température, humidité) échantillonnés
par colonne, comme `getHeight` l'est déjà. `generator.js` compose TROIS bruits de
plus pour façonner le relief : `mountainMaskAt` (déjà là avant), `oceanCarve`
(continentalness, pousse une grande zone sous le niveau de la mer) et `riverCarve`
(bruit "ridged", carve un canal étroit). Tout est une fonction continue de `(x, z)`
mélangée par `lerp`, donc jamais de falaise nette à une frontière — c'est la seule
façon dont un monde infini généré à la volée peut rester cohérent entre deux chunks
sans coordination.

**Non fait, volontairement** (cf. `PLAN.md` Phase 17.1 et le risque documenté) :
`CHUNK_Y` reste à 64 et `SEA_LEVEL` à 4. Les faire passer à 128/40 demanderait de
retuner presque toutes les constantes du générateur (grottes, minerais, arbres,
neige) pour un monde 2x plus haut — un travail d'équilibrage itératif, pas un
changement de code, hors budget de cette session.

## Inventaire à slots (Phase 10)

`entities/inventory.js` est un tableau de 36 emplacements (9 hotbar + 27 sac à
dos), pas un dictionnaire `{item: count}`. `addItem`/`removeItem`/`moveSlot` sont
pures et testées en détail (remplissage de stacks partiels avant d'ouvrir un
nouveau slot, fusion capée à `MAX_STACK`, etc.). Casser un bloc ne remplit plus
l'inventaire directement : `entities/item-entity.js` fait apparaître les drops au
sol (un `InstancedMesh` PAR TYPE D'ITEM, jamais un `Mesh` par item — la même leçon
de perf que les particules de cassage et les mares d'eau/lave).

## Sauvegarde de l'inventaire (Phase 41)

`entities/inventory-save.js` (`serializeInventory`/`deserializeInventory`) est PUR (aucun
import, aucun accès à `localStorage`) -- testé sous `node --test` sans DOM, même séparation
que `world/physics.js`. main.js charge la sauvegarde (clé `minicrafter_inventory_v1`,
même convention que les diffs de blocs et les coffres/fourneaux) AVANT de calculer
`selectedIndex`/`selectedBlock`, et la ré-écrit à chaque `inventory:changed` (déjà émis par
tout ce qui touche `slots`/`armorSlots` : ramassage, craft, équipement, mort...) ainsi
qu'à chaque changement de case tenue en main (`selectSlot`, qui n'émet pas cet événement).
Une sauvegarde absente, vide ou d'une taille différente (le jeu a changé depuis) redonne
un inventaire vide plutôt que de lever une exception ; le contenu du sac à dos, la hotbar,
l'armure équipée et la case tenue en main sont tous couverts. Bouton "Quitter le monde"
(écran de pause, Phase 40) : recharge juste la page, cette sauvegarde continue est ce qui
la rend indolore.

## Sauvegarde de la position, réinitialisation du monde (Phase 42)

`entities/position-save.js` (`serializePosition`/`deserializePosition`) est PUR, même
principe que `inventory-save.js` : position, orientation (yaw/pitch) et dimension
('overworld'/'nether'). main.js la réécrit toutes les 2s (`setInterval`, comme les diffs
de blocs et les coffres/fourneaux -- une position change à chaque frame en se déplaçant,
bien trop souvent pour un événement) et sur `beforeunload` en dernier filet, gelée tant
que `gameStarted` est faux. Au clic sur "Survie", une sauvegarde existante restaure
position/orientation/dimension et saute la chute d'arrivée (mise en scène réservée à un
tout premier lancement) ; `player.pos` est posé sur les x/z sauvegardés AVANT
`travelToDimension('nether')` (qui précharge les chunks autour de `player.pos` et recale
la hauteur au sol) pour que ce préchargement vise la bonne colonne, puis la hauteur EXACTE
sauvegardée écrase ce recalage au sol.

Bouton "Réinitialiser le monde" (Options, racine) : `world/world.js` (`resetWorldStorage`,
overworld + Nether) et `world/block-entities.js` (`resetBlockEntityStorage`, coffres +
fourneaux) exposent chacun un petit reset qui connaît ses propres clés `localStorage`,
que main.js combine avec l'inventaire et la position avant de recharger la page.
Confirmation native (`confirm()`) avant d'agir : contrairement à "Quitter le monde"
(Phase 40), c'est irréversible. Ne touche jamais aux réglages (sensibilité, touches,
volumes, pack de textures) : ce sont des préférences du joueur, pas une partie.

## Distance de rendu réglable (Phase 43)

`renderDistance` (main.js) est devenue une variable réglable (2 à 32 chunks, clé
`localStorage` dédiée `minicrafter_render_distance_v1`, lue avant même le gros objet
`settings`) plutôt qu'une constante fixée une fois pour toutes. Le curseur (Options ->
Distance de rendu) répercute le changement en direct, sans recharger la page ni recréer le
monde :

- `world/world.js` expose `setRenderDistance(v)` : `RENDER_DISTANCE`/`UNLOAD_DISTANCE`
  passent de `const` à `let`, et `lastPcx`/`lastPcz` sont remis à `null` pour forcer la
  file de chargement/le scan de déchargement à se reconstruire au prochain `update()` --
  appelé sur overworldApi ET, s'il existe déjà, netherApi.
- `entities/mob.js` expose `setRenderDistance(v)` : le rayon de simulation des mobs
  (`mobActiveRadiusSqFor`, PURE dans `entities/mob-spawn.js`) doit rester sous le rayon de
  chunks réellement chargés, sans quoi un mob actif hors zone chargée ne verrait que des
  blocs "inconnus" -- important surtout aux petites distances de rendu (2 chunks).
- Le fog (`render/fog-distance.js`, PUR : `fogNearFor`/`fogFarFor`) est calculé à CHAQUE
  frame à partir de `renderDistance` : rien à répercuter explicitement au changement du
  curseur, il suit tout seul.

Un `MAX_CHUNKS_PER_FRAME`/budget de temps (déjà existant, cf. "Le monde : chunks" plus
haut) absorbe une grande distance de rendu en la chargeant progressivement plutôt que
d'un coup ; la chute de FPS au régime établi (beaucoup plus de chunks affichés à la fois),
elle, est attendue et assumée -- annoncée dans le sous-écran Options.

## Le Rampant, mob qui explose (Phase 44)

Équivalent renommé du mob "qui explose" bien connu, `ai: 'explode'` dans
`data/mobs.js` (4 pattes, pas de bras -- `model.limbs` avec 4 `positions`, aucun groupe
`arms`). Tout le comportement vit dans `entities/mob.js` :

- La branche `ai === 'explode'` de `Mob.update()` s'approche comme un hostile ordinaire
  (même aggro/ligne de vue) mais s'arrête et s'immobilise à `CREEPER_FUSE_RANGE` (3 blocs)
  au lieu de frapper au corps à corps. `fuseTimer` monte tant que le joueur reste à portée
  avec ligne de vue, redescend deux fois plus vite sinon ; à `CREEPER_FUSE_TIME` (1.5s),
  `Mob.explode()` se déclenche.
- Rendu : clignote en blanc, de plus en plus vite à mesure que `fuseTimer` avance (même
  système de matériaux que le flash rouge d'un coup, appliqué seulement quand ce flash
  n'est pas actif). `.color` seul ne peut pas rendre plus blanc que blanc (NORMAL_COLOR
  est déjà 0xffffff, un multiplicateur neutre) : le clignotement retire la texture elle-
  même un instant sur deux (`fuseMaps`, capturé une fois à la construction) plutôt que de
  mettre à l'échelle le mob, qui donnait l'impression qu'il lévitait.
- `Mob.explode()` délègue au monde/joueur via `ctx.explode(x, y, z)` (nouveau hook, implémenté
  dans main.js : `explodeAt`) puis s'auto-détruit avec `die({ drop: false, sound: false })` --
  **aucune poudre à canon** s'il va au bout de sa mèche. Tué autrement (combat, hit() normal),
  `die()` (son défaut `drop: true`) lit `data.drops` comme n'importe quel mob : 1 poudre à
  canon, nouvel item 2D (comme le silex/le bateau).
- `explodeAt` (main.js) : dégâts au joueur dégressifs avec la distance et knockback
  (`applyPlayerKnockback`, réutilisé de l'attaque au corps à corps), destruction de blocs en
  sphère avec un bord de cratère irrégulier (hasard croissant avec la distance) -- AUCUN drop
  d'objet pour les blocs détruits, comme le vrai jeu. La DÉCISION "ce bloc résiste-t-il ?"
  (incassable, ou structure multi-blocs qu'on préfère laisser intacte) et le calcul des
  dégâts sont PURS dans `world/explosion.js` (`explosionSpares`/`explosionDamageAt`), testés
  sans three.js ; l'itération de la sphère et le hasard du cratère restent dans main.js.

## Volume musique/effets (Phase 39)

`audio/sfx.js` (`setVolume`, sur `masterGain`, le nœud par lequel passent tous les sons)
et `audio/music.js` (`setVolume`, directement sur l'élément `<audio>`) exposent chacun un
réglage 0..1, indépendant du mute clavier (M) de la musique. Le menu Options -> Volume
(deux curseurs 0-100 %) les pilote et sauvegarde le choix dans les mêmes réglages que la
sensibilité (`localStorage`, `SETTINGS_KEY`), appliqué dès le chargement de la page.

## Mort et réapparition (Phase 38)

`respawnPlayer()` (main.js) drope l'inventaire à l'endroit exact de la mort (même
dimension : le Nether reste le Nether si on y meurt, les objets y réapparaîtront si on y
retourne -- `entities/item-entity.js` n'est pas conscient des dimensions, cf. le
commentaire au-dessus de `travelToDimension`), PUIS bascule sur l'overworld si la mort a
eu lieu ailleurs, avant d'appeler `respawn(spawnPoint())` : comme le vrai jeu, mourir
dans le Nether renvoie dans l'overworld plutôt que de réapparaître sur place.

## Spawn des mobs : jamais coincé dans un bloc (Phase 38)

`entities/mob-spawn.js` (`hasSpawnRoom`) est PUR (aucun import hors `data/mobs.js`,
elle-même pure donnée) et fait le même test que la physique du mob une fois posé
(`collidesAtBox`, avec son radius/height exact) plutôt qu'un simple coup d'œil au bloc
juste au-dessus du sol -- indispensable pour les mobs hauts de ~2 blocs (zombie,
villageois), qu'un plafond bas à 1 bloc de dégagement laisserait passer la tête dans le
plafond. Utilisé par les trois chemins de spawn de `entities/mob.js` (peuplement initial,
vagues autour du joueur, villageois) ; testé sans three.js dans `test/mob-spawn.test.js`.

## Pack de textures 16x16 (Phase 37)

`render/textures-select.js` choisit entre les textures procédurales de base
(`render/textures.js`) et un pack `render/textures-16.js` : une vraie grille de 16x16
cases par face (même technique que `texBoat` : palette de couleurs + 16 lignes de 16
caractères, cf. `pixelTex`), obtenue en réduisant chaque texture de base et en
regroupant ses couleurs (k-means, ~10 teintes). `render/atlas.js` (l'atlas de blocs du
mesher) et `render/block-assets.js` passent tous les deux par ce sélecteur au lieu
d'importer `textures.js` directement, pour que le réglage s'applique partout d'un coup.

Ne couvre que les 49 FACES DE BLOC du monde (celles listées dans `atlas.js`) ; outils,
nourriture, mobs et états on/off (redstone, leviers...) restent sur la texture de base
dans les deux modes. Le réglage (`localStorage`, menu Options -> Textures) est lu une
seule fois au chargement de la page : le changer recharge la page plutôt que de
reconstruire l'atlas et tous les chunks déjà maillés à chaud.

`tools/gen-pixel16.mjs` régénère `textures-16.js` (nécessite `npm install --no-save
canvas`, seule dépendance de ce script -- pas du jeu).

## Le bateau (Phase 36)

Deux fichiers, séparés comme le joueur (`world/physics.js`) et le rendu :

- `entities/boat-physics.js` : PURE (aucun import), donc testée sous `node --test`
  (`test/boat.test.js`). Elle porte les règles du vrai jeu à l'identique : tic fixe
  de 20 Hz, vitesse en blocs/tic, friction 0.9 sur l'eau / 0.6 à terre / 0.98 sur la
  glace, poussée d'Archimède (le bas du bateau flotte 0.366 sous la surface), virage
  qui dérive, coule s'il est entièrement sous l'eau (le passager est éjecté après 60
  tics), se brise en tombant de plus de 3 blocs. Un bateau a `y` = le BAS de sa boîte.
- `entities/boat.js` : le système (`createBoatSystem`) — modèle 3D (planches du jeu,
  masque d'eau qui n'écrit que la profondeur pour que la surface n'apparaisse pas
  « dans » la coque), simulation interpolée entre deux tics (rendu à la fréquence de
  l'écran), coups (5 à mains nues, 1 à l'épée), passager.

Côté `main.js` seul le joueur change : assis, il n'a plus de marche/gravité/saut, sa
position est accrochée à la position INTERPOLÉE du bateau à chaque frame, son regard
tourne avec le bateau (±105° max) et `updateVisuals` reçoit `ride` pour l'asseoir. Les
bateaux ne sont pas sauvegardés (comme les mobs et les objets au sol) et restent dans
l'overworld. L'objet est un item 2D (`toolTextures` + `iconCanvas`), non empilable
(`ITEM_MAX_STACK` dans `entities/inventory.js`, appliqué partout où des piles fusionnent).

## Ce que le worker (Phase 20) fait et ne fait pas

`src/worker/chunk-worker.js` existe, est correct, et est vérifié par test
(`test/chunk-worker.test.js` compare sa sortie à l'appel synchrone direct). Il
n'est **pas branché** dans `world/world.js` : le compteur FPS n'a jamais montré le
problème qu'il résout pendant cette session (60 FPS stable, y compris pendant les
Phases 16/17). Le brancher en vrai demanderait de rendre le cycle de vie d'un chunk
asynchrone dans `world.js` — un chantier à part, à faire le jour où le FPS le
réclame, pas avant (cf. le principe du plan : mesurer avant d'optimiser).

## Tests

`node --test` couvre tous les modules PURS listés ci-dessus (plus de 90 tests).
Rien qui touche à Three.js ou au DOM n'est testé automatiquement — c'est un choix
délibéré (cf. `PLAN.md` §1 principe 4), pas un oubli.
