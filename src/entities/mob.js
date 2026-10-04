// Mobs (cochons, vaches, poulets, zombies). Ne dépend d'aucun autre système de jeu
// par import direct : tout ce qu'un Mob doit lire/déclencher (collisions, dégâts au
// joueur, inventaire, son, mort) lui est passé via `ctx` au constructeur. Ça garde
// le graphe de dépendances un DAG sans avoir encore besoin du bus d'événements
// (Phase 3). Stats + apparence viennent de data/mobs.js : ajouter un mob ne touche
// plus ce fichier.

import * as THREE from 'three';
import { buildBoxModel } from './model.js';
import * as tex from '../render/textures.js';
import { MOBS } from '../data/mobs.js';
import { hasSpawnRoom as spawnRoomCheck, mobActiveRadiusSqFor } from './mob-spawn.js';
import { Entity } from './entity.js';
import { voxelRaycast } from '../core/raycast.js';
import { worldToChunk, CHUNK_X, CHUNK_Y, CHUNK_Z } from '../world/chunk.js';
import { getBiome } from '../world/generator.js';
import { BIOMES } from '../world/biomes.js';
import { findVillagesNear, villageDoorSpots } from '../world/villages.js';

// Combustion au soleil (Phase burn) : un tic par seconde (comme la faim/la lave côté
// joueur, cf. main.js), pas à chaque frame -- 1 PV/s tue un zombie (6 PV) en 6s
// d'exposition continue, cohérent avec le rythme "assez vite pour être un vrai risque,
// pas instantané" de Minecraft.
const BURN_TICK_INTERVAL = 1; // s
const BURN_TICK_DAMAGE = 1;

// Construit l'overlay visuel "en feu" : deux plans texturés en croix (même technique
// que les brins d'herbe/fleurs de Minecraft), dimensionnés sur la hitbox du mob et
// centrés dessus. Un seul Group, caché par défaut (cf. Mob.setOnFire) -- créé une
// seule fois par mob, à la première combustion (pas à la construction : la plupart
// des mobs ne brûlent jamais, cf. data.burnsInSunlight).
function buildFireOverlay(radius, height, fireTexture) {
  const w = radius * 2 * 1.5;
  const h = height * 1.15;
  const geo = new THREE.PlaneGeometry(w, h);
  const mat = new THREE.MeshBasicMaterial({
    map: fireTexture,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const planeA = new THREE.Mesh(geo, mat);
  const planeB = new THREE.Mesh(geo, mat);
  planeB.rotation.y = Math.PI / 2;
  const group = new THREE.Group();
  group.position.y = h / 2;
  group.add(planeA, planeB);
  group.visible = false;
  return group;
}

export function createMobTextures() {
  return {
    pigSkin: tex.texMobSkin('#fbbdc4', '#df818e'),
    pigFace: tex.texPigFace(),
    cowSkin: tex.texCowSkin(),
    cowFace: tex.texCowFace(),
    zombieSkin: tex.texMobSkin('#538e42', '#3d6c30'),
    zombieFace: tex.texZombieFace(),
    zombieShirt: tex.texZombieShirt(),
    chickenBody: tex.texChickenBody(),
    chickenBeak: tex.texChickenBeak(),
    sheepWool: tex.texMobSkin('#f2ede0', '#d8d2c0'),
    sheepSkin: tex.texMobSkin('#e8b98f', '#c99468'), // corps "nu" une fois tondu
    sheepFace: tex.texSheepFace(),
    villagerRobe: tex.texVillagerRobe(),
    villagerSkin: tex.texMobSkin('#e8b98f', '#c99468'),
    villagerFace: tex.texVillagerFace(),
    rampantSkin: tex.texMobSkin('#4e9a3c', '#2f6b25'),
    rampantFace: tex.texRampantFace(),
    // Overlay "en feu" (zombies au soleil, cf. burnsInSunlight/data/mobs.js) :
    // UNE seule texture partagée par tous les mobs -- offset.y animé une fois par
    // frame dans createMobSystem().update(), pas par mob (cf. buildFireOverlay
    // plus bas, qui ne fait QUE créer les plans, jamais de nouvelle texture).
    fireOverlay: tex.texFireOverlay(),
  };
}

export function buildMobMesh(type, mobAssets) {
  return buildBoxModel(MOBS[type].model, mobAssets);
}

function randInt(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

// hauteur max qu'un mob peut "monter" en un pas (comme le joueur ne peut pas
// escalader plus d'un bloc d'un coup) — c'est ce qui empêche les mobs de se
// retrouver téléportés en haut d'un arbre ou d'une falaise
const MOB_STEP_HEIGHT = 1;
// vitesse verticale donnée au mob pour "sauter" par-dessus un obstacle d'un bloc,
// au lieu de le téléporter directement à pos.y + MOB_STEP_HEIGHT. Même valeur que
// jumpForce du joueur (src/entities/player.js) pour un arc de saut cohérent avec
// GRAVITY=20 (src/entities/entity.js) : hauteur max ≈ 7²/(2*20) ≈ 1.2 bloc.
const MOB_JUMP_VELOCITY = 7;

// Rayon (en blocs) au-delà duquel un mob n'est plus simulé du tout. Doit rester
// STRICTEMENT inférieur au rayon de chunks chargés, sans quoi un mob simulé hors zone
// chargée ne verrait que des blocs "inconnus" et n'aurait de toute façon aucune collision
// utile -- calculé dans createMobSystem (cf. mobActiveRadiusSq), puisqu'il dépend
// maintenant de renderDistance (Phase 43, réglable dans Options), pas d'une constante
// fixe. 56 blocs reste la valeur par défaut (render distance 6, comme avant ce réglage).
const DEFAULT_MOB_ACTIVE_RADIUS = 56;

// Ligne de vue (Phase 12) : réutilise voxelRaycast (core/raycast.js), déjà écrit pour
// le viseur du joueur — un algorithme "bloc touché par un rayon" résout aussi bien
// "que vise le joueur" que "le zombie voit-il le joueur", sans rien réécrire.
const AGGRO_RANGE = 9;
const LOS_RECHECK_INTERVAL = 0.25; // s — pas la peine de relancer le DDA à 60Hz par mob
const LOS_GRACE = 3; // s sans ligne de vue avant de perdre l'aggro et repartir en errance

// Flash rouge au moment où le mob encaisse un coup : donne un retour visuel
// immédiat même quand le clic ne le tue pas. 1/4 de seconde, comme demandé.
// Rouge adouci (pas un rouge pur) pour rester lisible sans écraser la texture.
const HIT_FLASH_DURATION = 0.25;
const HIT_FLASH_COLOR = new THREE.Color(0xff8a8a);
const NORMAL_COLOR = new THREE.Color(0xffffff);
const WHITE_COLOR = new THREE.Color(0xffffff); // clignotement du Rampant (cf. CREEPER_FUSE_*) -- distinct de NORMAL_COLOR même s'il a la même valeur, pour ne pas dépendre de leur égalité accidentelle

// Knockback (coup reçu) : recule le mob d'environ 1 bloc dans l'axe attaquant -> mob,
// étalé sur une courte durée plutôt qu'un téléportage instantané (plus lisible, et
// passe par moveAxis donc respecte toujours les collisions avec le décor).
const KNOCKBACK_DISTANCE = 1; // bloc
const KNOCKBACK_DURATION = 0.15; // s

// Fuite : un animal (tout mob non hostile) qui encaisse un coup détale en sprintant
// à l'opposé du joueur pendant quelques secondes, plutôt que de continuer à errer
// tranquillement juste à côté de celui qui vient de le frapper.
const FLEE_DURATION = 3; // s
const FLEE_SPEED_MULT = 3; // "vitesse x3 de la normale" pendant la fuite (retour utilisateur)

// Rampant (Phase 44, ai: 'explode') : mêmes distances que le mob qu'il évoque -- s'approche
// jusqu'à CREEPER_FUSE_RANGE puis s'arrête et s'immobilise en sifflant (fuseTimer croît),
// explose si le joueur reste à portée jusqu'à CREEPER_FUSE_TIME. S'il recule avant, la mèche
// redescend deux fois plus vite qu'elle n'est montée (CREEPER_FUSE_DECAY_MULT) plutôt que de
// se couper net, pour laisser un peu de tension si le joueur s'approche à nouveau vite.
const CREEPER_FUSE_RANGE = 3; // blocs
const CREEPER_FUSE_TIME = 1.5; // s à portée avant l'explosion
const CREEPER_FUSE_DECAY_MULT = 2;

// Animation de mort : au lieu de disparaître instantanément (die() retirait le
// group de la scène dans la même frame que le coup fatal), le mob bascule sur le
// côté et s'enfonce légèrement en s'estompant, comme un "évanouissement" bref --
// lisible sans être un gros morceau d'anim (pas de squelette/rig, juste le group
// entier qu'on incline). Le son et les drops partent tout de suite (feedback
// immédiat au coup porté), seule la disparition visuelle + le nettoyage
// (mobs[], hitboxes, onDeath) sont différés le temps de l'anim.
const DEATH_ANIM_DURATION = 0.5; // s
const DEATH_SINK_DISTANCE = 0.3; // blocs, enfoncement dans le sol pendant la chute
const DEATH_FADE_START = 0.3; // fraction de l'anim avant que le fondu ne démarre (laisse voir la bascule d'abord)

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}
function canSeeTarget(getBlock, from, to) {
  const dx = to.x - from.x,
    dy = to.y - from.y,
    dz = to.z - from.z;
  const dist = Math.hypot(dx, dy, dz);
  if (dist < 1e-6) return true;
  const dir = { x: dx / dist, y: dy / dist, z: dz / dist };
  return !voxelRaycast(getBlock, from, dir, dist);
}

// canSeeTarget() ci-dessus part des yeux du mob (pos.y + height*0.9) vers le
// point visé chez le joueur (pos.y + 1.2). Quand mob et joueur sont au même
// niveau Y (même sol), ces deux points sont TOUS LES DEUX au-dessus d'un mur
// d'un seul bloc de haut qui les sépare : le rayon passe par-dessus sans
// jamais croiser le mur, donc canSeeTarget répond "visible" -- et le mob
// peut alors frapper "à travers" le mur. hasClearMeleePath() referait le même
// test mais au ras du sol (hauteur des pieds, pas des yeux) pour s'assurer
// qu'aucun bloc ne sépare vraiment les deux au niveau où le coup est porté.
function hasClearMeleePath(getBlock, mobPos, playerPos) {
  const y = Math.min(mobPos.y, playerPos.y) + 0.1;
  const from = { x: mobPos.x, y, z: mobPos.z };
  const to = { x: playerPos.x, y, z: playerPos.z };
  return canSeeTarget(getBlock, from, to);
}

export class Mob extends Entity {
  // ctx: { scene, mobAssets, collidesAtBox, getGroundHeight, itemSystem,
  //        playSound, onPlayerHurt(dmg, attackerPos), refreshMobHitboxes, onDeath }
  constructor(type, x, z, ctx) {
    const data = MOBS[type];
    super(x, ctx.getGroundHeight(x, z), z, {
      radius: data.hitbox.radius,
      height: data.hitbox.height,
      collidesAtBox: ctx.collidesAtBox,
    });
    this.ctx = ctx;
    this.type = type;
    this.data = data;
    this.speed = data.speed;
    this.health = data.health;
    this.maxHealth = data.health;
    const built = buildMobMesh(type, ctx.mobAssets);
    this.group = built.group;
    built.parts.forEach((p) => (p.userData.mob = this));
    this.hitParts = built.parts;
    this.legs = built.legs;
    this.arms = built.arms;
    // Aplatit les matériaux de toutes les parts (certaines ont un tableau de 6
    // matériaux, une par face, pour le museau/visage texturé) afin de pouvoir les
    // teinter en rouge lors d'un coup. Chaque Mob a ses propres instances de
    // matériaux (matFor() en crée une neuve à chaque appel, cf. model.js) : les
    // modifier ici ne touche donc jamais les autres mobs du même type.
    this.flashMaterials = built.parts.flatMap((p) =>
      Array.isArray(p.material) ? p.material : [p.material],
    );
    this.flashTimer = 0;
    // Rampant (ai: 'explode') uniquement : les textures d'origine de chaque matériau,
    // retirées puis remises pendant le clignotement (cf. update()) -- `.color` seul ne
    // peut pas rendre un matériau plus "blanc" que NORMAL_COLOR (déjà blanc, 0xffffff :
    // un simple multiplicateur neutre sur la texture), donc le clignotement enlève la
    // texture elle-même le temps du "flash" pour obtenir un VRAI blanc plein, pas une
    // teinte. Vide pour tout autre mob (jamais lu).
    this.fuseMaps = type === 'rampant' ? this.flashMaterials.map((m) => m.map) : null;
    // Knockback en cours (cf. hit()) : vitesse constante appliquée pendant
    // knockbackTimer secondes, puis retombe à 0 -- voir update().
    this.knockbackTimer = 0;
    this.knockbackVX = 0;
    this.knockbackVZ = 0;
    // Fuite en cours (cf. hit() / update()) : temps restant à sprinter loin du joueur.
    this.fleeTimer = 0;
    // Tonte (Phase 18) : `built.parts[i]` correspond à `data.model.parts[i]` dans le
    // même ordre (buildBoxModel pousse les parts avant les membres) -- on garde les
    // meshes marqués `wool: true` pour pouvoir changer juste leur texture.
    this.woolMeshes = (data.model.parts || [])
      .map((p, i) => (p.wool ? built.parts[i] : null))
      .filter(Boolean);
    this.sheared = false;
    this.regrowTimer = 0;
    this.group.position.copy(this.pos);
    ctx.scene.add(this.group);
    this.wanderAngle = Math.random() * Math.PI * 2;
    this.wanderTimer = 0;
    this.moving = true;
    this.hitCooldown = 0;
    this.onGround = true;
    this.walkPhase = 0;
    // ligne de vue (Phase 12) : recalculée au plus 4x/s (pas à chaque frame pour
    // chaque mob), le résultat reste valable entre deux tests
    this.sightTimer = Math.random() * 0.25; // décalé pour ne pas tester tous les mobs la même frame
    this.canSeePlayer = false;
    this.aggroTimer = 0; // temps restant avant de perdre l'aggro si la vue est coupée
    // Rampant (ai: 'explode') uniquement : temps (s) passé à portée de mèche sans
    // interruption -- explose à CREEPER_FUSE_TIME (cf. update()). Toujours à 0 pour
    // tout autre mob.
    this.fuseTimer = 0;
    // Villageois (Phase 20) : clé du village d'origine (`village.key` dans
    // world/villages.js), posée après coup par trySpawnVillagers -- `null` pour
    // tout mob qui n'est pas un villageois. Déclaré ici (plutôt que laissé
    // "surgir" au premier `m.villageKey = ...`) pour que TypeScript/checkJs
    // reconnaisse le champ sur la classe (cf. tsconfig.json).
    this.villageKey = null;
    // Combustion au soleil (cf. data.burnsInSunlight, update()) : `burnCheckTimer`
    // décalé aléatoirement pour ne pas vérifier tous les mobs hostiles la même
    // frame (juste un étalement de charge, comme sightTimer plus haut).
    this.onFire = false;
    this.fireOverlay = null;
    this.burnCheckTimer = Math.random() * BURN_TICK_INTERVAL;
    // Animation de mort (cf. startDeath()/updateDeath()) : `dying` couvre la
    // fenêtre entre le coup fatal et la disparition réelle -- `alive` repasse à
    // false dès le coup fatal (plus d'IA/collision/dégâts), `dying` reste true
    // jusqu'à la fin de l'anim (le mob continue donc d'être update() pendant ce
    // court laps, cf. update()).
    this.dying = false;
    this.deathTimer = 0;
    this.deathRotAxis = 'z';
    this.deathRotSign = 1;
    this.deathBaseY = 0;
  }
  // essaie de déplacer le mob sur un axe ; si un bloc bloque le chemin, autorise
  // à "monter la marche" seulement si l'obstacle ne fait pas plus de 1 bloc de haut
  moveAxis(axis, delta) {
    const { collidesAtBox } = this.ctx;
    const nx = axis === 'x' ? this.pos.x + delta : this.pos.x;
    const nz = axis === 'z' ? this.pos.z + delta : this.pos.z;
    if (!collidesAtBox(nx, this.pos.y, nz, this.radius, this.height)) {
      this.pos.x = nx;
      this.pos.z = nz;
      return true;
    }
    if (
      this.onGround &&
      !collidesAtBox(nx, this.pos.y + MOB_STEP_HEIGHT, nz, this.radius, this.height)
    ) {
      // Saute par-dessus l'obstacle au lieu de téléporter directement le mob à
      // pos.y + MOB_STEP_HEIGHT : on se contente de donner une impulsion
      // verticale, et c'est applyGravity() (appelé juste après dans update())
      // qui fait monter puis retomber le mob comme un vrai saut. Le déplacement
      // horizontal suit tout seul une fois le mob assez haut : la première
      // branche ci-dessus est réévaluée à chaque frame et finit par passer.
      this.velY = MOB_JUMP_VELOCITY;
      this.onGround = false;
      return false;
    }
    return false; // bloqué (obstacle trop haut)
  }
  // Tonte (Phase 18) : le premier mob avec un ÉTAT visuel qui change dans le temps
  // sans mourir -- ni un simple aller-retour d'animation, une vraie transition
  // "tondu" -> (60s) -> "regarni". `randInt` (drops) est réutilisé pour la quantité.
  shear() {
    if (this.sheared || this.woolMeshes.length === 0) return false;
    const { itemSystem, playSound } = this.ctx;
    this.sheared = true;
    this.regrowTimer = 60;
    const bareTex = this.ctx.mobAssets.sheepSkin;
    this.woolMeshes.forEach((mesh) => {
      mesh.material.map = bareTex;
      mesh.material.needsUpdate = true;
    });
    const count = randInt(1, 3);
    itemSystem.spawn(this.pos.x, this.pos.y + this.height * 0.5, this.pos.z, 'wool', count);
    playSound('break'); // pas de son dédié -- le clic de tonte ressemble à un "snip"
    return true;
  }
  regrow() {
    this.sheared = false;
    const woolTex = this.ctx.mobAssets.sheepWool;
    this.woolMeshes.forEach((mesh) => {
      mesh.material.map = woolTex;
      mesh.material.needsUpdate = true;
    });
  }
  update(dt, playerPos) {
    if (this.dying) {
      this.updateDeath(dt);
      return;
    }
    if (!this.alive) return;
    const { playSound, onPlayerHurt } = this.ctx;
    // fin du flash rouge (cf. hit()) : revient à la teinte normale une fois écoulé
    if (this.flashTimer > 0) {
      this.flashTimer -= dt;
      if (this.flashTimer <= 0) {
        this.flashTimer = 0;
        this.flashMaterials.forEach((m) => m.color.copy(NORMAL_COLOR));
      }
    }
    // Rampant qui siffle (fuseTimer > 0) : clignote en blanc, de plus en plus vite à
    // mesure que la mèche avance, comme le vrai jeu -- seulement quand le flash rouge
    // d'un coup n'est PAS actif (sinon les deux se disputeraient la couleur des mêmes
    // matériaux à chaque frame).
    if (this.data.ai === 'explode' && this.flashTimer <= 0) {
      if (this.fuseTimer > 0) {
        const t = this.fuseTimer / CREEPER_FUSE_TIME;
        const blinksPerSecond = 0.7 + 1.8 * t; // de ~0,7/s au début à ~2,5/s juste avant l'explosion (retour utilisateur : 3-5x plus lent)
        const blinkOn = Math.floor(this.fuseTimer * blinksPerSecond * 2) % 2 === 0;
        // "blink on" : retire la texture le temps du flash -- .color seul ne peut pas
        // rendre plus blanc que blanc (cf. le commentaire sur fuseMaps au constructeur) --
        // et remet un blanc plein, pas une teinte verdâtre éclaircie.
        this.flashMaterials.forEach((m, i) => {
          m.map = blinkOn ? null : this.fuseMaps[i];
          m.color.copy(WHITE_COLOR);
          m.needsUpdate = true;
        });
      } else if (this.flashMaterials[0]?.map !== this.fuseMaps[0]) {
        // mèche redescendue à 0 (le joueur a reculé) : remet la texture si elle était
        // retirée (ne touche rien si on est déjà au repos, pour ne pas spammer needsUpdate)
        this.flashMaterials.forEach((m, i) => {
          m.map = this.fuseMaps[i];
          m.color.copy(NORMAL_COLOR);
          m.needsUpdate = true;
        });
      }
    }
    if (this.sheared) {
      this.regrowTimer -= dt;
      if (this.regrowTimer <= 0) this.regrow();
    }
    this.wanderTimer -= dt;
    this.hitCooldown -= dt;
    let moveAngle = this.wanderAngle;
    let speedMultiplier = 1; // > 1 pendant la fuite (cf. FLEE_SPEED_MULT), pour "sprinter"

    const dx = playerPos.x - this.pos.x,
      dz = playerPos.z - this.pos.z;
    const distToPlayer = Math.hypot(dx, dz);

    if (this.fleeTimer > 0) {
      // Fuite (coup reçu, animal non hostile, cf. hit()) : détale à l'opposé du
      // joueur, recalculé chaque frame pour bien fuir même si le joueur se déplace.
      // Prioritaire sur l'errance normale, mais laisse volontiers place à l'aggro
      // si jamais data.ai==='hostile' passait ici (n'arrive jamais, cf. hit()).
      this.fleeTimer -= dt;
      moveAngle = Math.atan2(-dx, -dz);
      this.wanderAngle = moveAngle;
      this.moving = true;
      speedMultiplier = FLEE_SPEED_MULT;
    } else if (this.data.ai === 'hostile' && distToPlayer < AGGRO_RANGE) {
      // Phase 12 : ne chasse (et ne frappe) que s'il y a une ligne de vue dégagée
      // vers le joueur — recalculée au plus 4x/s, pas à chaque frame pour chaque mob.
      this.sightTimer -= dt;
      if (this.sightTimer <= 0) {
        this.sightTimer = LOS_RECHECK_INTERVAL;
        const eyes = { x: this.pos.x, y: this.pos.y + this.height * 0.9, z: this.pos.z };
        const target = { x: playerPos.x, y: playerPos.y + 1.2, z: playerPos.z };
        this.canSeePlayer = canSeeTarget(this.ctx.getBlock, eyes, target);
      }
      if (this.canSeePlayer) this.aggroTimer = LOS_GRACE;
      else this.aggroTimer -= dt;

      if (this.aggroTimer > 0) {
        moveAngle = Math.atan2(dx, dz);
        this.wanderAngle = moveAngle;
        this.moving = true; // en chasse, ne s'arrête jamais tant qu'il a l'aggro
        if (
          distToPlayer < 1.1 &&
          this.hitCooldown <= 0 &&
          this.canSeePlayer &&
          hasClearMeleePath(this.ctx.getBlock, this.pos, playerPos)
        ) {
          onPlayerHurt(1, this.pos);
          this.hitCooldown = 1.0;
          playSound('hurt');
        }
      } else if (this.wanderTimer <= 0) {
        // vue perdue depuis plus de LOS_GRACE : retombe en errance, comme un mob passif
        this.wanderAngle = Math.random() * Math.PI * 2;
        this.wanderTimer = 2 + Math.random() * 3;
        this.moving = Math.random() > 0.3;
        moveAngle = this.wanderAngle;
      } else {
        moveAngle = this.wanderAngle;
      }
    } else if (this.data.ai === 'explode' && distToPlayer < AGGRO_RANGE) {
      // Rampant : s'approche comme un hostile ordinaire, mais s'arrête et s'immobilise à
      // portée de mèche (CREEPER_FUSE_RANGE) au lieu de frapper au corps à corps -- la
      // montée/descente de fuseTimer et l'explosion elle-même sont gérées ici, le rendu
      // (blanchiment/enflement) juste au-dessus.
      this.sightTimer -= dt;
      if (this.sightTimer <= 0) {
        this.sightTimer = LOS_RECHECK_INTERVAL;
        const eyes = { x: this.pos.x, y: this.pos.y + this.height * 0.9, z: this.pos.z };
        const target = { x: playerPos.x, y: playerPos.y + 1.2, z: playerPos.z };
        this.canSeePlayer = canSeeTarget(this.ctx.getBlock, eyes, target);
      }
      if (this.canSeePlayer) this.aggroTimer = LOS_GRACE;
      else this.aggroTimer -= dt;

      const inFuseRange = distToPlayer < CREEPER_FUSE_RANGE && this.canSeePlayer;
      if (inFuseRange) {
        if (this.fuseTimer === 0) playSound('fuse'); // juste au moment où la mèche démarre, pas à chaque frame
        this.fuseTimer += dt;
        if (this.fuseTimer >= CREEPER_FUSE_TIME) {
          this.explode();
          return; // le mob vient de s'auto-détruire -- rien d'autre à mettre à jour cette frame
        }
      } else {
        this.fuseTimer = Math.max(0, this.fuseTimer - dt * CREEPER_FUSE_DECAY_MULT);
      }

      if (this.aggroTimer > 0) {
        if (inFuseRange || this.fuseTimer > 0) {
          this.moving = false; // à portée (ou mèche encore allumée en reculant) : immobile, comme le vrai jeu
        } else {
          moveAngle = Math.atan2(dx, dz);
          this.wanderAngle = moveAngle;
          this.moving = true;
        }
      } else if (this.wanderTimer <= 0) {
        this.wanderAngle = Math.random() * Math.PI * 2;
        this.wanderTimer = 2 + Math.random() * 3;
        this.moving = Math.random() > 0.3;
        moveAngle = this.wanderAngle;
      } else {
        moveAngle = this.wanderAngle;
      }
    } else {
      this.aggroTimer = 0;
      if (this.wanderTimer <= 0) {
        this.wanderAngle = Math.random() * Math.PI * 2;
        this.wanderTimer = 2 + Math.random() * 3;
        this.moving = Math.random() > 0.3;
      }
      moveAngle = this.wanderAngle;
    }

    // this.moving persiste entre les frames (posé sur l'instance, pas une variable
    // locale) : sans ça, la décision "s'arrêter" prise ci-dessus ne durait qu'une
    // seule frame (~16ms) avant d'être écrasée par une valeur par défaut à chaque
    // appel de update(), et les mobs ne semblaient donc jamais vraiment s'arrêter.
    let actuallyMoved = false;
    if (this.moving) {
      const stepX = Math.sin(moveAngle) * this.speed * speedMultiplier * dt;
      const stepZ = Math.cos(moveAngle) * this.speed * speedMultiplier * dt;
      const movedX = this.moveAxis('x', stepX);
      const movedZ = this.moveAxis('z', stepZ);
      actuallyMoved = movedX || movedZ;
    }

    // Knockback (coup reçu, cf. hit()) : s'ajoute au déplacement normal ci-dessus
    // plutôt que de le remplacer -- le mob continue son IA tout en étant repoussé.
    if (this.knockbackTimer > 0) {
      this.knockbackTimer -= dt;
      this.moveAxis('x', this.knockbackVX * dt);
      this.moveAxis('z', this.knockbackVZ * dt);
    }

    // gravité + collision verticale, comme le joueur : ça fait vraiment "tomber"
    // et "toucher le sol" le mob, au lieu de le clipper directement sur la surface
    // (Phase 10 : extraite dans entities/entity.js, partagée avec item-entity.js)
    this.applyGravity(dt);

    this.group.position.copy(this.pos);
    this.group.rotation.y = moveAngle;

    // animation de marche : balancier des pattes/bras en opposition de phase,
    // uniquement quand le mob avance réellement et touche le sol
    if (actuallyMoved && this.onGround) this.walkPhase += dt * this.speed * speedMultiplier * 6;
    else this.walkPhase *= 1 - Math.min(1, dt * 6); // retour progressif au repos
    const swing = Math.sin(this.walkPhase) * 0.6;
    this.legs.forEach((pivot, i) => {
      pivot.rotation.x = i % 2 === 0 ? swing : -swing;
    });
    this.arms.forEach((pivot, i) => {
      pivot.rotation.x = (i % 2 === 0 ? -swing : swing) * 0.6;
    });

    // Combustion au soleil (zombies, cf. data.burnsInSunlight) : vérifiée au tic
    // (1x/s, pas à chaque frame -- inutile, le ciel ne change pas d'une frame à
    // l'autre) plutôt qu'en continu. Exposé = pas nuit, pas dans l'eau, ciel
    // dégagé au-dessus (hasSkyAbove, même fonction que trySpawnAroundPlayer plus
    // bas) -- s'éteint dès que l'une de ces conditions cesse d'être vraie, comme
    // dans Minecraft (pas de minuterie qui "épuise" un feu déjà allumé).
    if (this.data.burnsInSunlight && this.alive) {
      this.burnCheckTimer -= dt;
      if (this.burnCheckTimer <= 0) {
        this.burnCheckTimer = BURN_TICK_INTERVAL;
        const fx = Math.floor(this.pos.x);
        const fy = Math.floor(this.pos.y);
        const fz = Math.floor(this.pos.z);
        const inWater = this.ctx.getBlock(fx, fy, fz) === 'water';
        const exposed =
          !this.ctx.isNight() && !inWater && hasSkyAbove(this.ctx.getBlock, fx, fy, fz);
        if (exposed) {
          this.setOnFire(true);
          this.burnDamage(BURN_TICK_DAMAGE);
        } else {
          this.setOnFire(false);
        }
      }
    }
  }
  // Bascule l'overlay visuel "en feu" (cf. buildFireOverlay) -- construit à la
  // demande, la première fois qu'un mob prend feu (la plupart n'y recourent
  // jamais, cf. data.burnsInSunlight). `no-op` si l'état ne change pas, pour ne
  // pas re-toucher `visible` à chaque tic tant que le mob reste au soleil.
  setOnFire(on) {
    if (this.onFire === on) return;
    this.onFire = on;
    if (on) {
      if (!this.fireOverlay) {
        this.fireOverlay = buildFireOverlay(
          this.radius,
          this.height,
          this.ctx.mobAssets.fireOverlay,
        );
        this.group.add(this.fireOverlay);
      }
      this.fireOverlay.visible = true;
    } else if (this.fireOverlay) {
      this.fireOverlay.visible = false;
    }
  }
  // Dégât environnemental (combustion) : même trajectoire de mort que hit() (drops,
  // son, onDeath) mais SANS le flash rouge ni le knockback -- ce n'est pas un coup
  // porté par le joueur, ça n'a pas à en avoir l'air.
  burnDamage(dmg) {
    if (!this.alive) return;
    this.health -= dmg;
    this.ctx.playSound('hurt');
    if (this.health <= 0 && this.alive) this.die();
  }
  // Trajectoire de mort partagée par hit() et burnDamage() : lâche les drops et
  // joue le son tout de suite (feedback immédiat au coup fatal), puis lance
  // l'anim de bascule/fondu (updateDeath()) -- le retrait effectif de la scène et
  // le nettoyage (mobs[], hitboxes, onDeath) arrivent à la fin de celle-ci
  // (finishDeath()).
  die({ drop = true, sound = true } = {}) {
    const { itemSystem, playSound, refreshMobHitboxes } = this.ctx;
    this.alive = false;
    this.dying = true;
    this.deathTimer = 0;
    // exclut tout de suite le cadavre des hitboxes cliquables (cf.
    // refreshMobHitboxes()) : sans ça il resterait "visable"/visé jusqu'à la fin
    // de l'anim, même si hit() ignore déjà tout coup porté à un mob dying.
    refreshMobHitboxes();
    // axe/sens de bascule tirés au sort à chaque mort : évite que tous les mobs
    // s'écroulent exactement de la même façon.
    this.deathRotAxis = Math.random() < 0.5 ? 'x' : 'z';
    this.deathRotSign = Math.random() < 0.5 ? 1 : -1;
    this.deathBaseY = this.pos.y;
    // fige les membres dans leur pose actuelle : sans ça le balancier de marche
    // continuerait de tourner sous le mob pendant qu'il s'écroule, ce qui casse
    // la lisibilité de l'anim.
    this.legs.forEach((pivot) => (pivot.rotation.x = 0));
    this.arms.forEach((pivot) => (pivot.rotation.x = 0));
    // rend tous les matériaux du mob transparents une fois pour pouvoir animer
    // leur opacité (ils sont opaques par défaut, cf. model.js) -- flashMaterials
    // couvre déjà toutes les faces/parts (cf. constructeur).
    this.flashMaterials.forEach((m) => {
      m.transparent = true;
    });
    if (this.fireOverlay) this.fireOverlay.visible = false;
    if (drop) {
      this.data.drops.forEach(({ item, min, max }) => {
        const count = randInt(min, max);
        if (count > 0)
          itemSystem.spawn(this.pos.x, this.pos.y + this.height * 0.5, this.pos.z, item, count);
      });
    }
    if (sound) playSound('mobDeath');
  }
  // Rampant qui a fini de siffler (fuseTimer >= CREEPER_FUSE_TIME, cf. update()) :
  // délègue les VRAIES conséquences (dégâts au joueur selon la distance, destruction de
  // blocs, son) à main.js (ctx.explode), qui seul connaît le monde et le joueur -- ce
  // fichier ne s'occupe que du mob lui-même. `drop: false` : pas de poudre à canon quand
  // il explose (seulement s'il est tué avant, cf. hit()/die() par défaut) ; `sound: false`
  // pour ne pas jouer aussi le son de mort normal par-dessus le boom de l'explosion.
  explode() {
    this.ctx.explode(this.pos.x, this.pos.y, this.pos.z);
    this.die({ drop: false, sound: false });
  }
  // Bascule + enfoncement + fondu, jusqu'à DEATH_ANIM_DURATION -- purement
  // visuel, ne touche ni pos ni la physique (le mob ne bouge plus une fois mort).
  updateDeath(dt) {
    this.deathTimer += dt;
    const t = Math.min(1, this.deathTimer / DEATH_ANIM_DURATION);
    const eased = easeOutCubic(t);
    const topple = eased * (Math.PI / 2) * this.deathRotSign;
    if (this.deathRotAxis === 'x') this.group.rotation.x = topple;
    else this.group.rotation.z = topple;
    this.group.position.set(this.pos.x, this.deathBaseY - DEATH_SINK_DISTANCE * eased, this.pos.z);
    const fadeT = Math.max(0, (t - DEATH_FADE_START) / (1 - DEATH_FADE_START));
    const opacity = 1 - fadeT;
    this.flashMaterials.forEach((m) => (m.opacity = opacity));
    if (t >= 1) this.finishDeath();
  }
  // Fin de l'anim : retire (enfin) le group de la scène et prévient onDeath, qui
  // fait le ménage côté createMobSystem (mobs[], hitboxes, village, callback UI).
  finishDeath() {
    const { scene, onDeath } = this.ctx;
    scene.remove(this.group);
    onDeath(this);
  }
  hit(dmg, attackerPos) {
    if (!this.alive || this.dying) return; // déjà mort/en train de mourir : plus de coups qui comptent
    const { playSound } = this.ctx;
    this.health -= dmg;
    playSound('hit');
    // teinte rouge immédiate (1/4 de seconde, cf. update()) pour un retour visuel
    // au coup, même mortel -- si le mob meurt son group est retiré juste après donc
    // ça ne se voit pas, mais ça ne coûte rien de le faire dans tous les cas
    this.flashTimer = HIT_FLASH_DURATION;
    this.flashMaterials.forEach((m) => m.color.copy(HIT_FLASH_COLOR));
    // Knockback : direction horizontale attaquant -> mob, normalisée. Si les deux
    // sont exactement à la même position (cas limite), on pousse dans une direction
    // aléatoire plutôt que de ne rien faire (dx/dz nuls sinon).
    if (attackerPos) {
      let dx = this.pos.x - attackerPos.x;
      let dz = this.pos.z - attackerPos.z;
      const len = Math.hypot(dx, dz);
      if (len > 1e-4) {
        dx /= len;
        dz /= len;
      } else {
        const a = Math.random() * Math.PI * 2;
        dx = Math.sin(a);
        dz = Math.cos(a);
      }
      this.knockbackVX = dx * (KNOCKBACK_DISTANCE / KNOCKBACK_DURATION);
      this.knockbackVZ = dz * (KNOCKBACK_DISTANCE / KNOCKBACK_DURATION);
      this.knockbackTimer = KNOCKBACK_DURATION;
    }
    // Un animal (pas un zombie/mob hostile, ni un Rampant qui siffle déjà) qui se fait
    // taper détale en sprintant à l'opposé du joueur pendant quelques secondes (cf.
    // update()) -- un Rampant en pleine mèche, lui, continue de siffler sur place plutôt
    // que de fuir, comme le vrai jeu.
    if (this.data.ai !== 'hostile' && this.data.ai !== 'explode') {
      this.fleeTimer = FLEE_DURATION;
    }
    if (this.health <= 0 && this.alive) this.die();
  }
}

// Gère la collection de mobs vivants + la liste plate de hitboxes utilisée par
// le raycast d'attaque. `makeCtx` construit le ctx d'un Mob (voir plus haut) et
// reçoit le mob à sa mort pour que l'appelant puisse le retirer de `mobs`.
// Phase 12.2 : spawn continu autour du joueur, pas juste au boot.
const SPAWN_INTERVAL = 4; // s
const MIN_SPAWN_DIST = 24; // jamais littéralement sur le joueur
const MAX_SPAWN_ATTEMPTS = 6; // par vague — si rien ne convainc en 6 essais, tant pis pour ce tour
const MAX_MOBS_TOTAL = 40;
// Plafond SÉPARÉ pour les animaux. Sans lui, MAX_MOBS_TOTAL était le seul frein : le
// jour, comme rien d'hostile ne peut apparaître, les vagues remplissaient les 40
// places avec des bêtes et le joueur finissait cerné par un troupeau. Les hostiles
// gardent le plafond global, donc les nuits restent peuplées.
const MAX_PASSIVE_MOBS = 16;
const MAX_MOBS_PER_CHUNK = 4;
const DESPAWN_HARD_DIST = 80; // au-delà : despawn immédiat
const DESPAWN_SOFT_DIST = 56; // au-delà pendant DESPAWN_SOFT_TIME : despawn aussi
const DESPAWN_SOFT_TIME = 60;
const HOSTILE_TYPES = ['zombie', 'rampant'];

// Villageois (Phase 20) : peuplement des villages générés par world/villages.js.
// Contrairement à trySpawnAroundPlayer (mobs random dans un anneau), ici les
// EMPLACEMENTS sont déterministes (une porte de maison) -- on vérifie juste, à
// intervalle régulier, si un village à portée n'a pas encore ses villageois.
const VILLAGER_SPAWN_INTERVAL = 3; // s
const VILLAGER_SEARCH_RADIUS = 72; // un peu au-delà du rayon de spawn des animaux

// « Cette case voit-elle le ciel ? » — remonte la colonne depuis (x, y) et cherche
// le premier bloc plein. Remplace l'ancienne heuristique `groundY < 12`, qui était
// fausse : le relief de base tourne autour de y = 6-10, donc la quasi-totalité de la
// SURFACE passait pour « souterraine » et faisait apparaître des zombies en plein
// jour sur l'herbe. Un chunk inconnu compte comme ciel dégagé (on ne suppose pas un
// plafond qu'on n'a pas lu) : au pire un mob passif de plus, jamais un zombie de trop.
function hasSkyAbove(getBlock, x, y, z) {
  for (let sy = y + 1; sy < CHUNK_Y; sy++) {
    const b = getBlock(x, sy, z);
    if (b === undefined) return true;
    if (b) return false;
  }
  return true;
}

export function createMobSystem({
  scene,
  mobAssets,
  collidesAtBox,
  getGroundHeight,
  getHeight,
  getBlock,
  isNight,
  itemSystem,
  playSound,
  onPlayerHurt,
  explode, // Rampant (ai: 'explode') : dégâts joueur + destruction de blocs, cf. main.js
  spawnHalf,
  seaLevel,
  renderDistance: initialRenderDistance,
  onMobDeath,
}) {
  const mobs = [];
  // `let`, pas `const` : setRenderDistance() (cf. plus bas, appelée depuis Options) doit
  // pouvoir la faire varier en cours de partie -- lue par trySpawnAroundPlayer (distance
  // max de spawn) et par mobActiveRadiusSq (rayon de simulation) juste en dessous.
  let renderDistance = initialRenderDistance;
  // Ne dépasse JAMAIS DEFAULT_MOB_ACTIVE_RADIUS (56, cf. plus haut) même à très grande
  // distance de rendu -- au-delà, plus de mobs actifs à la fois ne ferait qu'aggraver la
  // chute de FPS déjà attendue, sans rien apporter (un mob à 200 blocs ne se voit pas).
  // En dessous en revanche (petite distance de rendu), se réduit pour ne jamais dépasser
  // le rayon de chunks réellement chargés.
  let mobActiveRadiusSq = mobActiveRadiusSqFor(renderDistance, CHUNK_X, DEFAULT_MOB_ACTIVE_RADIUS);
  function setRenderDistance(v) {
    renderDistance = v;
    mobActiveRadiusSq = mobActiveRadiusSqFor(renderDistance, CHUNK_X, DEFAULT_MOB_ACTIVE_RADIUS);
  }
  let mobHitboxes = [];
  let spawnTimer = SPAWN_INTERVAL;
  let villagerSpawnTimer = 0.5; // premier essai vite après le boot, pas besoin d'attendre 3s
  const farTimers = new Map(); // mob -> secondes passées au-delà de DESPAWN_SOFT_DIST
  // clés (village.key) déjà peuplées, pour ne pas re-spawner des villageois à chaque
  // vague. Une clé est relâchée (cf. releaseVillageIfEmpty) quand plus aucun de ses
  // villageois n'est en vie/à portée -- le village pourra être repeuplé si le joueur revient.
  const spawnedVillages = new Set();
  // Dimensions (Phase 31) : groupe unique pour TOUS les mobs, exactement comme
  // world.js `group` pour un monde -- main.js masque `mobSystem.group` en
  // entrant dans le Nether. Sans ça, un mob de l'overworld (suivi par
  // POSITION, pas par dimension, cf. le gel de mobSystem.update déjà en place)
  // resterait visible/rendu tel quel, flottant dans le décor du Nether au lieu
  // de disparaître avec le reste de l'overworld.
  const mobsGroup = new THREE.Group();
  scene.add(mobsGroup);

  function refreshMobHitboxes() {
    mobHitboxes = [];
    // les mobs en cours d'anim de mort (m.dying) restent dans mobs[] jusqu'à la
    // fin de l'anim (cf. Mob.finishDeath()) mais ne doivent plus être une cible
    // valide entre-temps -- hit() les ignore déjà, mais les exclure ici évite en
    // plus qu'un raycast désigne un cadavre comme "visé" pendant qu'il s'estompe.
    mobs.forEach((m) => {
      if (m.dying) return;
      m.hitParts.forEach((p) => mobHitboxes.push(p));
    });
  }

  function makeCtx() {
    return {
      // `scene: mobsGroup` (Phase 31) : le SEUL usage de `ctx.scene` dans tout
      // ce fichier est `ctx.scene.add(this.group)` (Mob, plus haut) -- le
      // faire pointer vers le groupe partagé plutôt que la scène réelle
      // suffit à regrouper tous les mobs pour main.js (cf. le commentaire de
      // `mobsGroup` plus haut), sans toucher au reste du fichier.
      scene: mobsGroup,
      mobAssets,
      collidesAtBox,
      getGroundHeight,
      getBlock,
      isNight,
      itemSystem,
      playSound,
      onPlayerHurt,
      explode, // Rampant (ai: 'explode') uniquement, cf. Mob.explode()
      refreshMobHitboxes,
      onDeath(mob) {
        const idx = mobs.indexOf(mob);
        if (idx >= 0) mobs.splice(idx, 1);
        farTimers.delete(mob);
        releaseVillageIfEmpty(mob.villageKey);
        refreshMobHitboxes();
        onMobDeath();
      },
    };
  }

  // peuplement initial, au boot. PASSIFS UNIQUEMENT (fix) : l'ancienne version
  // incluait `zombie: 14` dans `counts`, donc 14 hostiles apparaissaient à moins de
  // `spawnHalf` blocs du joueur avant même la première frame, quelle que soit
  // l'heure — d'où la meute qui sautait sur le joueur au démarrage. Les hostiles
  // relèvent maintenant exclusivement de trySpawnAroundPlayer (nuit ou grotte),
  // qui respecte MIN_SPAWN_DIST.
  // Densité : les anciens comptes (20 cochons, 14 vaches, 16 poulets, 14 moutons)
  // faisaient 64 tentatives, soit ~55 bêtes réellement posées dans le carré de 80x80
  // autour du joueur — une ferme, pas une plaine. Pire, la boucle ne regardait même pas
  // MAX_MOBS_TOTAL (40), donc le peuplement initial dépassait à lui seul le plafond du
  // jeu et bloquait tout spawn ultérieur jusqu'aux premiers despawns. Ces comptes-ci
  // donnent une quinzaine d'animaux dispersés, et le plafond est respecté.
  // Vrai si un mob du TYPE donné tiendrait à cet endroit sans mordre sur un bloc solide --
  // même test que la physique du mob une fois posé (collidesAtBox, avec son radius/height
  // exacts), donc fiable même pour les mobs hauts de 2 blocs (zombie, villageois) qu'un
  // simple coup d'œil au bloc juste au-dessus du sol laisserait passer la tête dans un
  // plafond bas. Avant ce contrôle, un mob pouvait apparaître coincé dans un bloc -- immobile
  // et sans échappatoire, donc trivial à tuer, ce qui n'a rien à voir avec un spawn normal.
  const INITIAL_COUNTS = { pig: 5, cow: 4, chicken: 5, sheep: 4 };
  // Vrai si un mob du TYPE donné tiendrait à cet endroit sans mordre sur un bloc solide --
  // règle PURE dans entities/mob-spawn.js (testée à part, sans three.js) ; ici on ne fait
  // que lui fournir `collidesAtBox`, seule chose que ce module connaît d'un « monde ».
  function hasSpawnRoom(x, groundY, z, type) {
    return spawnRoomCheck(collidesAtBox, x, groundY, z, type);
  }
  function spawnMobs() {
    const half = spawnHalf;
    Object.entries(INITIAL_COUNTS).forEach(([type, n]) => {
      for (let i = 0; i < n; i++) {
        if (mobs.length >= MAX_MOBS_TOTAL) return; // le plafond vaut aussi au boot
        const x = Math.floor((Math.random() * 2 - 1) * half);
        const z = Math.floor((Math.random() * 2 - 1) * half);
        if (getHeight(x, z) < seaLevel) continue; // pas de mobs dans les lacs
        // le biome décide qui vit ici (même règle que trySpawnAroundPlayer) : plus
        // de vaches en plein désert ni de poulets au milieu de l'océan
        if (!BIOMES[getBiome(x, z)].mobs.includes(type)) continue;
        const groundY = getGroundHeight(x, z);
        if (!hasSpawnRoom(x, groundY, z, type)) continue; // pas assez de place -> on saute cette tentative
        mobs.push(new Mob(type, x, z, makeCtx()));
      }
    });
    refreshMobHitboxes();
  }

  function passiveCount() {
    let n = 0;
    for (const m of mobs) if (!HOSTILE_TYPES.includes(m.type)) n++;
    return n;
  }

  function chunkMobCount(cx, cz) {
    let n = 0;
    for (const m of mobs) {
      const [mcx, mcz] = worldToChunk(m.pos.x, m.pos.z);
      if (mcx === cx && mcz === cz) n++;
    }
    return n;
  }

  // une vague : tente de faire apparaître un petit lot de mobs dans un anneau
  // [MIN_SPAWN_DIST, renderDistance*CHUNK_X] autour du joueur, sur un sol chargé,
  // solide, non liquide, avec de l'air au-dessus (cf. Phase 12.2 du plan).
  function trySpawnAroundPlayer(playerPos) {
    if (mobs.length >= MAX_MOBS_TOTAL) return;
    const maxDist = Math.max(MIN_SPAWN_DIST + 8, renderDistance * CHUNK_X - 16);
    for (let attempt = 0; attempt < MAX_SPAWN_ATTEMPTS && mobs.length < MAX_MOBS_TOTAL; attempt++) {
      const angle = Math.random() * Math.PI * 2;
      const dist = MIN_SPAWN_DIST + Math.random() * (maxDist - MIN_SPAWN_DIST);
      const x = Math.round(playerPos.x + Math.sin(angle) * dist);
      const z = Math.round(playerPos.z + Math.cos(angle) * dist);

      const [cx, cz] = worldToChunk(x, z);
      if (chunkMobCount(cx, cz) >= MAX_MOBS_PER_CHUNK) continue;

      const groundY = getGroundHeight(x, z);
      const floorType = getBlock(x, groundY - 1, z);
      if (floorType === undefined) continue; // chunk pas encore chargé : pas de spawn au hasard dedans
      if (!floorType) continue; // pas de sol solide (au-dessus du vide/d'une grotte non détectée)

      const night = isNight();
      const underground = !hasSkyAbove(getBlock, x, groundY, z); // pas de ciel visible -> "grotte"
      let type;
      if (night || underground) {
        type = HOSTILE_TYPES[randInt(0, HOSTILE_TYPES.length - 1)];
      } else {
        if (passiveCount() >= MAX_PASSIVE_MOBS) continue; // troupeau déjà au complet
        // Phase 17 : le biome pilote QUI peut spawner ici -- des moutons en plaine,
        // rien dans l'océan/le désert/les montagnes (BIOMES[x].mobs, cf. world/biomes.js).
        const biomeMobs = BIOMES[getBiome(x, z)].mobs;
        if (biomeMobs.length === 0) continue;
        type = biomeMobs[randInt(0, biomeMobs.length - 1)];
      }

      // contrôle générique (cf. hasSpawnRoom) : APRÈS avoir choisi `type`, sa hauteur en
      // dépend (un zombie/villageois a besoin de presque 2 blocs, un poulet de moins d'un)
      if (!hasSpawnRoom(x, groundY, z, type)) continue;

      mobs.push(new Mob(type, x, z, makeCtx()));
      refreshMobHitboxes();
    }
  }

  // un village n'a plus AUCUN villageois vivant à portée -> on le retire de la liste
  // des villages peuplés, pour qu'il puisse être repeuplé si le joueur revient plus tard.
  function releaseVillageIfEmpty(key) {
    if (key == null) return;
    for (const m of mobs) if (m.villageKey === key) return;
    spawnedVillages.delete(key);
  }

  // peuple les villages générés (world/villages.js) à portée du joueur, un
  // villageois par porte de maison. Les emplacements sont déterministes (pas de
  // hasard comme trySpawnAroundPlayer) -- on ne fait qu'attendre que le chunk
  // concerné soit chargé (comme trySpawnAroundPlayer le fait déjà pour ses propres
  // spawns) avant de poser les villageois, une seule fois par village.
  function trySpawnVillagers(playerPos) {
    if (mobs.length >= MAX_MOBS_TOTAL) return;
    const villages = findVillagesNear(playerPos.x, playerPos.z, VILLAGER_SEARCH_RADIUS);
    for (const village of villages) {
      if (spawnedVillages.has(village.key)) continue;
      const spots = villageDoorSpots(village);
      if (spots.length === 0) continue;
      const probeX = Math.round(spots[0].x),
        probeZ = Math.round(spots[0].z);
      const floorType = getBlock(probeX, spots[0].y, probeZ);
      if (floorType === undefined) continue; // chunk pas encore généré : on retentera à la prochaine vague
      spawnedVillages.add(village.key);
      for (const spot of spots) {
        if (mobs.length >= MAX_MOBS_TOTAL) break;
        const sx = Math.round(spot.x),
          sz = Math.round(spot.z);
        // emplacement de porte figé (déterministe, pas un tirage au sort comme
        // trySpawnAroundPlayer) : si un joueur a construit/creusé depuis, on saute cette
        // porte plutôt que de coincer un villageois dedans -- il sera repeuplé si la porte
        // se libère un jour (releaseVillageIfEmpty relâche le village quand il n'a plus
        // aucun villageois).
        if (!hasSpawnRoom(sx, spot.y, sz, 'villager')) continue;
        const m = new Mob('villager', sx, sz, makeCtx());
        m.villageKey = village.key;
        mobs.push(m);
      }
      refreshMobHitboxes();
    }
  }

  function despawnFar(dt, playerPos) {
    for (let i = mobs.length - 1; i >= 0; i--) {
      const m = mobs[i];
      const dx = m.pos.x - playerPos.x,
        dz = m.pos.z - playerPos.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > DESPAWN_HARD_DIST * DESPAWN_HARD_DIST) {
        m.alive = false;
        scene.remove(m.group);
        mobs.splice(i, 1);
        farTimers.delete(m);
        releaseVillageIfEmpty(m.villageKey);
        continue;
      }
      if (d2 > DESPAWN_SOFT_DIST * DESPAWN_SOFT_DIST) {
        const t = (farTimers.get(m) || 0) + dt;
        if (t > DESPAWN_SOFT_TIME) {
          m.alive = false;
          scene.remove(m.group);
          mobs.splice(i, 1);
          farTimers.delete(m);
          releaseVillageIfEmpty(m.villageKey);
          continue;
        }
        farTimers.set(m, t);
      } else if (farTimers.has(m)) {
        farTimers.delete(m); // revenu à portée : le sursis est annulé
      }
    }
    refreshMobHitboxes();
  }

  function update(dt, playerPos) {
    // Flammes (overlay "en feu", cf. Mob.setOnFire) : une SEULE texture partagée
    // par tous les mobs -- l'offset défile une fois par frame ici plutôt que dans
    // chaque Mob.update(), pour animer tous les feux en même temps sans dupliquer
    // le calcul (même principe que le défilement de lavaTexture, cf. main.js).
    mobAssets.fireOverlay.offset.y = (mobAssets.fireOverlay.offset.y + dt * 1.3) % 1;

    spawnTimer -= dt;
    if (spawnTimer <= 0) {
      spawnTimer = SPAWN_INTERVAL;
      trySpawnAroundPlayer(playerPos);
      despawnFar(dt, playerPos);
    }
    villagerSpawnTimer -= dt;
    if (villagerSpawnTimer <= 0) {
      villagerSpawnTimer = VILLAGER_SPAWN_INTERVAL;
      trySpawnVillagers(playerPos);
    }
    for (const m of mobs) {
      const dx = m.pos.x - playerPos.x;
      const dz = m.pos.z - playerPos.z;
      const far = dx * dx + dz * dz > mobActiveRadiusSq;
      // masqué aussi côté rendu : un mob gelé à 150 blocs n'a rien à coûter au GPU
      if (m.group.visible === far) m.group.visible = !far;
      if (far) continue;
      m.update(dt, playerPos);
    }
  }

  return {
    mobs,
    get mobHitboxes() {
      return mobHitboxes;
    },
    spawnMobs,
    refreshMobHitboxes,
    update,
    setRenderDistance,
    group: mobsGroup, // Phase 31 : main.js le masque en entrant dans le Nether
  };
}
