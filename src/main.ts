import { applyTranslations, getLang, setLang, t, type Lang, type MsgKey } from './i18n';
import { loadCostumes, loadImage, type Costume } from './costumes';
import { CameraError, currentCameraId, isCameraActive, listCameras, startCamera, stopCamera, type Facing } from './camera';
import { canvasToBlob, composeFrame } from './compose';
import { canShareFile, downloadFile, shareFile, toFile } from './share';
import { isInAppBrowser, redirectLineToExternal } from './browser';
import { detectFace, initTracker, isTrackerReady, type FrameSource } from './tracker';
import { defaultTransform, DISPLAY_MODE, RENDER_SCALE, STAGE_H, STAGE_W, trackedTransform, videoFaceToStage, type StageFace } from './geometry';
import { allPeople, detectPoses, initPose, isPoseReady, MAX_PEOPLE, poseCostMs, poseInfo } from './pose';
import { adjustBones, drawCostume, lerpBones, pickPose, rigTransforms, uniform, type Bone, type BoneTransforms } from './rig';
import { CostumeRenderer, type Part, type RenderItem } from './renderer';
import { lerpWarp, torsoWarp, type WarpSpec } from './warp';

type Screen = 'top' | 'select' | 'camera' | 'camera-error' | 'result';

const $ = <T extends Element>(sel: string) => document.querySelector<T>(sel)!;

const stage = $<HTMLDivElement>('#stage');
const video = $<HTMLVideoElement>('#video');
const overlay = $<HTMLCanvasElement>('#costume-canvas');
const overlayCtx = overlay.getContext('2d')!;
/** 体幹を曲げて描く WebGL の描画（使えない端末では null → 2D で描く） */
const glCanvas = $<HTMLCanvasElement>('#costume-gl');
// 描画用キャンバスは座標の基準（STAGE_W×STAGE_H）より細かい解像度にする
for (const c of [overlay, glCanvas]) {
  c.width = Math.round(STAGE_W * RENDER_SCALE);
  c.height = Math.round(STAGE_H * RENDER_SCALE);
}
const renderer = CostumeRenderer.create(glCanvas, STAGE_W, STAGE_H);
if (!renderer) glCanvas.hidden = true;
const guide = $<SVGSVGElement>('#guide');
guide.setAttribute('viewBox', `0 0 ${STAGE_W} ${STAGE_H}`);
const guideEllipse = $<SVGEllipseElement>('#guide-ellipse');
const cameraStatus = $<HTMLParagraphElement>('#camera-status');
const cameraHint = $<HTMLParagraphElement>('#camera-hint');
const resultImage = $<HTMLImageElement>('#result-image');
const shareBtn = $<HTMLButtonElement>('#btn-share');
const shootBtn = $<HTMLButtonElement>('#btn-shoot');
const flipBtn = $<HTMLButtonElement>('#btn-flip');
const photoView = $<HTMLCanvasElement>('#photo-view');
const photoInput = $<HTMLInputElement>('#photo-input');

/** 顔を見失ってから「顔を映してください」を出すまでの時間 */
const LOST_FACE_MS = 800;
/** 斜めを向いたとき、頭飾りを顔の中心から頭（両耳）の中心へ寄せる割合 */
const HEAD_CENTER_PULL = 0.3;
/** 追従の滑らかさ（0〜1、大きいほど機敏・小さいほど揺れにくい） */
const SMOOTHING = 0.35;

let costumes: Costume[] = [];
let selected: Costume | null = null;
let facing: Facing = 'user';
type PoseGetter = (i: number) => { x: number; y: number } | null;
/** 衣装を着せている1人分の状態。フレームごとに頭の位置の近さで同じ人に対応させる */
interface Track {
  /** 何番目に現れた人か（モニター表示ではこの番号で衣装を変える） */
  slot: number;
  costume: Costume;
  current: BoneTransforms;
  /** 体幹の曲げ（制御点）。曲げない衣装・腰が映っていないときは null */
  warp: WarpSpec | null;
  lastSeen: number;
  cx: number;
  cy: number;
  w: number;
  pose: PoseGetter | null;
  /** 顔を検出しない既定位置の表示（顔はめパネル・写真で顔が無いとき） */
  pinned?: boolean;
}
let tracks: Track[] = [];
/** ?debug 付きで開くと、検出した関節を描く（実機での調整用） */
const DEBUG = new URLSearchParams(location.search).has('debug');
/** ?nowarp 付きで開くと体幹を曲げない（見比べ用） */
const NOWARP = new URLSearchParams(location.search).has('nowarp');
/** ?display 付きで開くと会場モニター用の表示（撮影なし、衣装の自動切り替え） */
const DISPLAY = DISPLAY_MODE;
/** 自動で次の衣装に切り替えるまでの秒数（既定 40 秒。&rotate=秒数 で変更、&rotate=0 で切り替えない） */
const ROTATE_SEC = Number(new URLSearchParams(location.search).get('rotate') ?? 40);
let lastFaceAt = 0;
let loopId = 0;
let resultFile: File | null = null;
let resultUrl: string | null = null;
let currentScreen: Screen = 'top';

/* ---------- 写真モード（カメラが使えない場合の代替） ---------- */
/** 読み込んだ写真（null ならカメラモード） */
let photo: HTMLCanvasElement | null = null;
let photoStamp = 0;
/** 写真モードで指で調整した量（ステージ座標の移動量と倍率） */
let adjust = { dx: 0, dy: 0, s: 1 };

/** 検出・合成にかける画像（カメラ映像または写真） */
function frameSource(): FrameSource | null {
  if (photo) return { el: photo, width: photo.width, height: photo.height, stamp: photoStamp };
  if (!video.videoWidth) return null;
  return { el: video, width: video.videoWidth, height: video.videoHeight, stamp: video.currentTime };
}

/** 前面カメラだけ鏡のように左右反転する（写真は反転しない） */
const isMirrored = () => !photo && (DISPLAY ? displayMirror : facing === 'user');

const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');

/** 画面を切り替える。対応ブラウザではフェードし、切り替え後は見出しにフォーカスを移す */
function show(screen: Screen, animate = true): void {
  const update = () => {
    currentScreen = screen;
    document.querySelectorAll<HTMLElement>('[data-screen]').forEach((el) => {
      el.hidden = el.dataset.screen !== screen;
    });
    // 撮影画面は暗い背景なので、ブラウザのバーの色も合わせる
    themeColor?.setAttribute('content', screen === 'camera' ? '#1c1915' : '#f4ede2');
    window.scrollTo(0, 0);
  };
  if (screen !== 'camera') {
    stopCamera();
    cancelAnimationFrame(loopId);
  }
  const focusHeading = () =>
    document.querySelector<HTMLElement>(`[data-screen="${screen}"] h1, [data-screen="${screen}"] h2`)?.focus({ preventScroll: true });
  if (!animate || !document.startViewTransition || screen === currentScreen) {
    update();
    // 最初の表示ではフォーカスを動かさない（画面を切り替えたときだけ見出しに移す）
    if (animate) focusHeading();
    return;
  }
  // 続けて切り替えると前のアニメーションは打ち切られる（画面の更新自体は行われる）ので、その通知は無視する
  const vt = document.startViewTransition(update);
  vt.ready.catch(() => undefined);
  vt.finished.catch(() => undefined).finally(focusHeading);
}

/** 衣装を表示するか（顔を検出している間だけ表示する） */
function setCostumeVisible(visible: boolean): void {
  overlay.classList.toggle('hidden', !visible);
  glCanvas.classList.toggle('hidden', !visible);
  shootBtn.disabled = !visible;
  // モニター用ページ: 誰も映っていない間は大きな呼び込みを出し、映ったら着ている衣装の名前を出す
  if (DISPLAY) {
    document.body.classList.toggle('nobody', !visible);
    updateWearing(visible);
  }
}

let wearingText = '';
function updateWearing(visible: boolean): void {
  const el = document.getElementById('promo-wearing');
  if (!el) return;
  const names = [...new Set([...tracks].sort((a, b) => a.cx - b.cx).map((t) => t.costume.name.ja))];
  const text = visible && names.length ? names.join('・') : '';
  if (text === wearingText) return;
  wearingText = text;
  el.hidden = !text;
  el.replaceChildren();
  if (!text) return;
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = 'いま着ているのは';
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = text;
  el.append(label, name);
}

function setHint(key: MsgKey): void {
  if (cameraHint.dataset.i18n === key) return;
  cameraHint.dataset.i18n = key;
  cameraHint.textContent = t(key);
}

/* ---------- 言語 ---------- */
document.querySelectorAll<HTMLButtonElement>('[data-lang]').forEach((btn) => {
  btn.addEventListener('click', () => {
    setLang(btn.dataset.lang as Lang);
    renderCostumeList();
  });
});

/* ---------- 画面遷移ボタン ---------- */
document.querySelectorAll<HTMLButtonElement>('[data-go]').forEach((btn) => {
  btn.addEventListener('click', () => show(btn.dataset.go as Screen));
});

$('#btn-start').addEventListener('click', () => {
  // 顔検出（約3MB）と骨格検出（約5MB）は、衣装を選んでカメラを許可するまでの間に裏で読み込む
  void initTracker().then((ok) => ok && void initPose());
  show('select');
});

/* ---------- 衣装選択 ---------- */
function renderCostumeList(): void {
  const list = $<HTMLUListElement>('#costume-list');
  list.replaceChildren(
    ...costumes.map((c) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'costume-item';
      const thumb = document.createElement('span');
      thumb.className = 'thumb';
      const img = document.createElement('img');
      img.src = `${import.meta.env.BASE_URL}${c.image}`;
      img.alt = '';
      img.decoding = 'async';
      thumb.append(img);
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = c.name[getLang()];
      btn.append(thumb, name);
      const sub = c.subName?.[getLang()];
      if (sub) {
        const s = document.createElement('span');
        s.className = 'sub-name';
        s.textContent = sub;
        btn.append(s);
      }
      if (c.badge) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = c.badge[getLang()];
        btn.append(badge);
      }
      if (c.description) {
        const desc = document.createElement('small');
        desc.textContent = c.description[getLang()];
        btn.append(desc);
      }
      btn.addEventListener('click', () => openCamera(c));
      li.append(btn);
      return li;
    }),
  );
}

/** トップ画面に衣装を並べる（装飾なので読み上げ対象外） */
function renderHero(): void {
  $<HTMLUListElement>('#hero-costumes').replaceChildren(
    ...costumes.slice(0, 3).map((c) => {
      const li = document.createElement('li');
      const img = document.createElement('img');
      img.src = `${import.meta.env.BASE_URL}${c.image}`;
      img.alt = '';
      img.decoding = 'async';
      li.append(img);
      return li;
    }),
  );
}

/* ---------- 衣装レイヤーの描画 ---------- */
/** 衣装の部品画像を読み込む（骨格追従しない衣装は1枚を頭に付ける） */
const partsLoading = new Map<Costume, Promise<Part[]>>();
const partsReady = new Map<Costume, Part[]>();
function loadParts(costume: Costume): Promise<Part[]> {
  let pr = partsLoading.get(costume);
  if (!pr) {
    const defs: { bone: Bone; image: string; rect?: [number, number, number, number] }[] = costume.rig?.parts ?? [
      { bone: 'head', image: costume.image },
    ];
    pr = Promise.all(defs.map(async (d) => ({ bone: d.bone, img: await loadImage(d.image), rect: d.rect })));
    partsLoading.set(costume, pr);
    pr.then((p) => partsReady.set(costume, p)).catch(() => partsLoading.delete(costume));
  }
  return pr;
}

/** その人に着せる衣装（モニター表示では一人ずつ違う衣装、スマホでは全員同じ衣装） */
function costumeForSlot(slot: number): Costume | null {
  if (!selected) return null;
  if (!DISPLAY || costumes.length < 2) return selected;
  const i = Math.max(0, costumes.indexOf(selected));
  return costumes[(i + slot) % costumes.length];
}

/** 既定位置に1人分を表示する（顔はめパネル・写真で顔が無いとき） */
function setDefaultTrack(costume: Costume, bones: BoneTransforms): void {
  tracks = [{ slot: 0, costume, current: bones, warp: null, lastSeen: performance.now(), cx: 0, cy: 0, w: 0, pose: null, pinned: true }];
}

/** 検出した人を前のフレームの人に対応させ、それぞれの衣装の配置を更新する */
function updateTracks(found: { face: StageFace; pose: PoseGetter | null }[], now: number): void {
  const used = new Set<Track>();
  for (const f of [...found].sort((a, b) => b.face.w - a.face.w)) {
    let best: Track | null = null;
    let bestD = Infinity;
    for (const t of tracks) {
      if (used.has(t) || t.pinned) continue;
      const d = Math.hypot(t.cx - f.face.cx, t.cy - f.face.cy);
      if (d < Math.max(t.w, f.face.w) * 1.5 && d < bestD) {
        best = t;
        bestD = d;
      }
    }
    let jump = !!photo;
    if (!best) {
      const taken = new Set(tracks.filter((t) => !t.pinned).map((t) => t.slot));
      let slot = 0;
      while (taken.has(slot)) slot++;
      const c = costumeForSlot(slot);
      if (!c) continue;
      best = { slot, costume: c, current: uniform({ k: 1, rot: 0, tx: 0, ty: 0 }), warp: null, lastSeen: now, cx: 0, cy: 0, w: 0, pose: null };
      tracks.push(best);
      jump = true;
    }
    used.add(best);
    const costume = costumeForSlot(best.slot);
    if (!costume) continue;
    if (costume !== best.costume) {
      best.costume = costume;
      jump = true;
    }
    const head = trackedTransform(costume, f.face);
    if (!head) continue;
    const target = rigTransforms(costume, head, f.pose);
    // 現れた直後（と写真）は飛びつかせ、追従中は滑らかに
    best.current = jump ? target : lerpBones(best.current, target, SMOOTHING);
    // 体幹の曲げは、補間後の胴体の位置を基準に求める
    const targetWarp = NOWARP ? null : torsoWarp(costume, best.current.torso, f.pose);
    best.warp = jump ? targetWarp : lerpWarp(best.warp, targetWarp, SMOOTHING);
    best.lastSeen = now;
    best.cx = f.face.cx;
    best.cy = f.face.cy;
    best.w = f.face.w;
    best.pose = f.pose;
    void loadParts(costume);
  }
  // 見えなくなった人は少しの間だけ残してから消す
  tracks = tracks.filter((t) => !t.pinned && (used.has(t) || now - t.lastSeen <= LOST_FACE_MS));
}

function drawDebug(get: (i: number) => { x: number; y: number } | null): void {
  const bones: [number, number][] = [[11, 12], [11, 13], [12, 14], [13, 15], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [24, 26], [25, 27], [26, 28]];
  overlayCtx.lineWidth = 6;
  overlayCtx.strokeStyle = '#00e5ff';
  for (const [a, b] of bones) {
    const p = get(a);
    const q = get(b);
    if (!p || !q) continue;
    overlayCtx.beginPath();
    overlayCtx.moveTo(p.x, p.y);
    overlayCtx.lineTo(q.x, q.y);
    overlayCtx.stroke();
  }
  overlayCtx.font = '40px sans-serif';
  overlayCtx.fillStyle = '#fff';
  overlayCtx.fillText(`pose ${Math.round(poseCostMs())}ms  ${poseInfo()}`, 30, STAGE_H - 30);
  overlayCtx.fillStyle = '#ff1744';
  for (let i = 0; i <= 28; i++) {
    const p = get(i);
    if (p) overlayCtx.fillRect(p.x - 7, p.y - 7, 14, 14);
  }
}

/** 写真モードの手動調整を制御点にも反映する */
function adjustedWarp(w: WarpSpec | null): WarpSpec | null {
  if (!w || (adjust.dx === 0 && adjust.dy === 0 && adjust.s === 1)) return w;
  const cx = STAGE_W / 2;
  const cy = STAGE_H / 2;
  const f = (p: { x: number; y: number }) => ({ x: adjust.s * (p.x - cx) + cx + adjust.dx, y: adjust.s * (p.y - cy) + cy + adjust.dy });
  return { src: w.src.map(f), dst: w.dst.map(f) };
}

/** 描く内容（奥＝小さく映る人から順に。手前の人の衣装が上に重なる） */
function renderItems(): RenderItem[] {
  return [...tracks]
    .sort((a, b) => a.w - b.w)
    .flatMap((t) => {
      const p = partsReady.get(t.costume);
      if (!p) {
        void loadParts(t.costume);
        return [];
      }
      return [{ parts: p, bones: adjustBones(t.current, adjust.dx, adjust.dy, adjust.s, STAGE_W / 2, STAGE_H / 2), warp: adjustedWarp(t.warp) }];
    });
}

/** 衣装を描く（WebGL が使えれば体幹を曲げて描く）。撮影時に使う */
function drawCostumeTo(ctx: CanvasRenderingContext2D): void {
  const items = renderItems();
  if (renderer) {
    renderer.render(items);
    ctx.drawImage(glCanvas, 0, 0, ctx.canvas.width, ctx.canvas.height);
  } else {
    for (const it of items) drawCostume(ctx, it.parts, it.bones, STAGE_W, STAGE_H, ctx.canvas.width / STAGE_W);
  }
}

/** 画面の衣装レイヤーを描き直す */
function renderTracks(): void {
  const items = renderItems();
  overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  if (renderer) renderer.render(items);
  else for (const it of items) drawCostume(overlayCtx, it.parts, it.bones, STAGE_W, STAGE_H, RENDER_SCALE);
  // デバッグ表示は座標の基準（STAGE_W×STAGE_H）で描く
  overlayCtx.setTransform(RENDER_SCALE, 0, 0, RENDER_SCALE, 0, 0);
  // 骨格の線・点や処理時間の表示は、スマホ用ページで ?debug を付けたときだけ（モニター用ページでは出さない）
  if (DEBUG && !DISPLAY) {
    for (const t of tracks) {
      if (t.pose) drawDebug(t.pose);
      if (t.warp) {
        overlayCtx.fillStyle = '#ffd600';
        for (const p of adjustedWarp(t.warp)!.dst) overlayCtx.fillRect(p.x - 9, p.y - 9, 18, 18);
      }
    }
  }
  const t0 = tracks[0];
  if (selected && t0) {
    const tr = adjustBones(t0.current, adjust.dx, adjust.dy, adjust.s, STAGE_W / 2, STAGE_H / 2).head;
    const h = selected.hole;
    guideEllipse.setAttribute('cx', String(tr.k * h.cx + tr.tx));
    guideEllipse.setAttribute('cy', String(tr.k * h.cy + tr.ty));
    guideEllipse.setAttribute('rx', String(tr.k * h.rx));
    guideEllipse.setAttribute('ry', String(tr.k * h.ry));
  }
}

function tick(): void {
  loopId = requestAnimationFrame(tick);
  const src = frameSource();
  if (!selected || !src) return;

  if (!selected.face || !isTrackerReady()) {
    // 顔検出が使えない端末・衣装は、顔はめパネル（手動）として常に表示する
    guide.style.display = '';
    if (!tracks[0]?.pinned || tracks[0].costume !== selected) setDefaultTrack(selected, uniform(defaultTransform(selected, facing)));
    renderTracks();
    setCostumeVisible(true);
    setHint(selected.face ? 'manualMode' : 'alignHint');
    return;
  }
  guide.style.display = 'none';
  if (!photo) tracks = tracks.filter((t) => !t.pinned);

  // 骨格が使えるときは、映っている人それぞれの頭の周りで顔を探す（模様の誤検出を防ぐ）。
  // 骨格検出の準備ができた後は、骨格で人が見つからなければ顔も無しとする（全体検出に戻ると誤検出が起きるため）
  const poseMode = !!selected.rig && isPoseReady();
  const poses = poseMode ? detectPoses(src) : [];
  const mirror = isMirrored();
  const found: { face: StageFace; pose: PoseGetter | null }[] = [];
  if (poseMode) {
    for (const hint of allPeople(poses, src.width, src.height).slice(0, MAX_PEOPLE)) {
      const d = detectFace(src, hint);
      if (!d) continue;
      const face = videoFaceToStage(d, src.width, src.height, mirror);
      // 頭飾りを頭全体（髪・帽子を含む）に合わせる: 耳の間隔で大きさを補い、斜め向きでは頭の中心へ少し寄せる
      if (hint.head) {
        const h = videoFaceToStage({ cx: hint.head.cx, cy: d.cy, w: hint.head.w, angle: 0 }, src.width, src.height, mirror);
        face.w = Math.max(face.w, h.w);
        face.cx += (h.cx - face.cx) * HEAD_CENTER_PULL;
      }
      found.push({ face, pose: pickPose(poses, face, src.width, src.height, mirror) });
    }
  } else {
    const d = detectFace(src);
    if (d) found.push({ face: videoFaceToStage(d, src.width, src.height, mirror), pose: null });
  }

  const now = performance.now();
  if (found.length) {
    updateTracks(found, now);
    lastFaceAt = now;
    renderTracks();
    setCostumeVisible(true);
    if (DISPLAY) updateWearing(true);
    setHint(photo ? 'photoAdjustOk' : 'alignHint');
  } else if (photo) {
    // 写真で顔が見つからないときは、既定の位置に出して指で合わせてもらう
    if (lastFaceAt === 0 && (!selected.rig || isPoseReady()) && !tracks.length) {
      setDefaultTrack(selected, rigTransforms(selected, defaultTransform(selected, 'environment'), null));
      renderTracks();
      setCostumeVisible(true);
      setHint('photoAdjust');
    }
  } else {
    // 見えなくなった人は少しの間だけ残してから消す
    tracks = tracks.filter((t) => now - t.lastSeen <= LOST_FACE_MS);
    renderTracks();
    if (!tracks.length) {
      // 人が映っていない間は衣装を消し、撮影もできないようにする
      setCostumeVisible(false);
      setHint('faceSearching');
    }
  }
  if (DEBUG) {
    const w = window as unknown as { __debug?: { pose: unknown; current: unknown; frames: number; poseFrames: number; people?: number } };
    const d = (w.__debug ??= { pose: null, current: null, frames: 0, poseFrames: 0 });
    const t0 = [...tracks].sort((a, b) => b.w - a.w)[0];
    d.pose = t0?.pose ?? null;
    d.current = t0?.current ?? null;
    d.people = tracks.length;
    d.frames++;
    (d as { poseMs?: number }).poseMs = Math.round(poseCostMs());
    if (t0?.pose) d.poseFrames++;
  }
}

/* ---------- カメラ ---------- */
function setPhotoMode(on: boolean): void {
  if (!on) photo = null;
  adjust = { dx: 0, dy: 0, s: 1 };
  video.hidden = on;
  photoView.hidden = !on;
  flipBtn.hidden = on;
  stage.classList.toggle('adjustable', on);
}

async function openCamera(costume: Costume): Promise<void> {
  setPhotoMode(false);
  selected = costume;
  tracks = [];
  overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  renderer?.clear();
  const costumeReady = loadParts(costume).catch(() => undefined);
  stage.classList.toggle('mirror', isMirrored());
  cameraStatus.hidden = false;
  show('camera');
  lastFaceAt = 0;
  // 顔追従する衣装は、顔を検出するまで表示しない
  guide.style.display = costume.face ? 'none' : '';
  setCostumeVisible(!costume.face);
  setHint(costume.face ? 'preparing' : 'alignHint');
  try {
    // モニター用ページで選ばれたカメラが見つからない（外れた）ときは、既定のカメラで起動する
    const camId = DISPLAY ? await resolveDisplayCamera() : null;
    await startCamera(video, facing, camId).catch((e) => {
      if (camId) return startCamera(video, facing);
      throw e;
    });
    // 既定のカメラで起動した後でないとカメラの名前が取れないので、保存したカメラがあればもう一度探して切り替える
    if (DISPLAY && !camId && displayCameraLabel) {
      const again = await resolveDisplayCamera();
      if (again && again !== currentCameraId()) await startCamera(video, facing, again).catch(() => undefined);
    }
    cameraStatus.hidden = true;
    await costumeReady;
    renderTracks();
    if (costume.face) await initTracker();
    // 骨格検出（約5.8MB）は裏で読み込み、準備ができ次第使う
    if (costume.rig) void initPose();
    cancelAnimationFrame(loopId);
    tick();
  } catch (e) {
    const kind = e instanceof CameraError ? e.kind : 'other';
    $('#camera-error-message').textContent = t(kind === 'denied' ? 'cameraErrorDenied' : 'cameraErrorOther');
    show('camera-error');
  }
}

$('#btn-retry').addEventListener('click', () => selected && openCamera(selected));

/** 写真を読み込み、写真モードで撮影画面を開く */
async function openPhoto(file: File): Promise<void> {
  if (!selected) return;
  const costume = selected;
  // 端末の向き（EXIF）を反映して読み込み、長辺1600pxに縮める（処理を軽くするため）
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return;
  }
  const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  stopCamera();
  photo = c;
  photoStamp++;
  setPhotoMode(true);
  photoView.width = c.width;
  photoView.height = c.height;
  photoView.getContext('2d')!.drawImage(c, 0, 0);
  stage.classList.remove('mirror');
  cameraStatus.hidden = true;
  show('camera');
  await loadParts(costume);
  tracks = [];
  lastFaceAt = 0;
  setCostumeVisible(false);
  setHint('preparing');
  const ok = await initTracker();
  // 写真では骨格検出の準備を待つ（腕・脚の位置合わせに必要）
  if (costume.rig && ok) await initPose();
  cancelAnimationFrame(loopId);
  tick();
}

document.querySelectorAll<HTMLButtonElement>('[data-photo]').forEach((btn) =>
  btn.addEventListener('click', () => photoInput.click()),
);
photoInput.addEventListener('change', () => {
  const file = photoInput.files?.[0];
  photoInput.value = '';
  if (file) void openPhoto(file);
});

/* 写真モード: 1本指で移動、2本指で拡大縮小 */
const pointers = new Map<number, { x: number; y: number }>();
stage.addEventListener('pointerdown', (e) => {
  if (!photo) return;
  stage.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
});
stage.addEventListener('pointermove', (e) => {
  if (!photo || !pointers.has(e.pointerId)) return;
  const prev = [...pointers.values()];
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const next = [...pointers.values()];
  const toStage = STAGE_W / stage.clientWidth;
  const center = (ps: { x: number; y: number }[]) => ({
    x: ps.reduce((a, p) => a + p.x, 0) / ps.length,
    y: ps.reduce((a, p) => a + p.y, 0) / ps.length,
  });
  const c0 = center(prev);
  const c1 = center(next);
  adjust.dx += (c1.x - c0.x) * toStage;
  adjust.dy += (c1.y - c0.y) * toStage;
  if (prev.length >= 2 && next.length >= 2) {
    const d0 = Math.hypot(prev[0].x - prev[1].x, prev[0].y - prev[1].y);
    const d1 = Math.hypot(next[0].x - next[1].x, next[0].y - next[1].y);
    if (d0 > 0) adjust.s = Math.min(3, Math.max(0.3, adjust.s * (d1 / d0)));
  }
  renderTracks();
});
const endPointer = (e: PointerEvent) => pointers.delete(e.pointerId);
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', endPointer);

flipBtn.addEventListener('click', () => {
  facing = facing === 'user' ? 'environment' : 'user';
  if (selected) void openCamera(selected);
});

// 画面回転・サイズ変更時に表示pxを再計算
window.addEventListener('resize', () => currentScreen === 'camera' && renderTracks());

// iOS はタブ復帰時に video が停止していることがある
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || currentScreen !== 'camera' || !selected || photo) return;
  if (isCameraActive()) void video.play().catch(() => undefined);
  else void openCamera(selected);
});

$('#btn-shoot').addEventListener('click', async () => {
  const src = frameSource();
  if (!selected || !src || shootBtn.disabled) return;
  const canvas = composeFrame(src, isMirrored(), (ctx) => drawCostumeTo(ctx));
  const blob = await canvasToBlob(canvas);
  resultFile = toFile(blob);
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  resultUrl = URL.createObjectURL(blob);
  resultImage.src = resultUrl;
  shareBtn.hidden = !canShareFile(resultFile);
  show('result');
});

/* ---------- 結果 ---------- */
$('#btn-share').addEventListener('click', async () => {
  if (!resultFile) return;
  try {
    await shareFile(resultFile);
  } catch {
    downloadFile(resultFile);
  }
});

$('#btn-save').addEventListener('click', async () => {
  if (!resultFile) return;
  // iOS は <a download> だと新規タブ表示になるため、共有シート（「画像を保存」がある）を優先
  if (canShareFile(resultFile) && /iPhone|iPad|iPod/.test(navigator.userAgent)) {
    try {
      await shareFile(resultFile);
      return;
    } catch {
      /* fallthrough */
    }
  }
  downloadFile(resultFile);
});

$('#btn-retake').addEventListener('click', () => {
  if (photo) photoInput.click();
  else if (selected) void openCamera(selected);
});

/* ---------- 初期化 ---------- */
/* ---------- 会場モニター用の表示 ---------- */
const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* 保存できなくても動作は続ける */
    }
  },
};
/** モニター用ページで使うカメラ（C キーで選ぶ。次回も同じカメラを使う） */
let displayCameraId: string | null = store.get('displayCameraId');
/** モニター用ページの左右反転（M キーで切り替え。既定は鏡のように反転） */
let displayMirror = store.get('displayMirror') !== 'off';

/** カメラの名前（ID はブラウザの設定によって起動ごとに変わることがあるので、名前でも探せるようにする） */
let displayCameraLabel: string | null = store.get('displayCameraLabel');

async function useDisplayCamera(cam: MediaDeviceInfo): Promise<void> {
  displayCameraId = cam.deviceId;
  displayCameraLabel = cam.label || null;
  store.set('displayCameraId', cam.deviceId);
  if (cam.label) store.set('displayCameraLabel', cam.label);
  if (selected) await openCamera(selected);
}

/** 保存したカメラの今の ID（ID が変わっていれば名前で探す）。見つからなければ null */
async function resolveDisplayCamera(): Promise<string | null> {
  if (!displayCameraId && !displayCameraLabel) return null;
  const cams = await listCameras().catch(() => []);
  const hit = cams.find((c) => c.deviceId === displayCameraId) ?? cams.find((c) => !!displayCameraLabel && c.label === displayCameraLabel);
  if (hit && hit.deviceId !== displayCameraId) {
    displayCameraId = hit.deviceId;
    store.set('displayCameraId', hit.deviceId);
  }
  return hit?.deviceId ?? null;
}

/** C キーで開くカメラ選択 */
async function toggleCameraPicker(): Promise<void> {
  const panel = $<HTMLDivElement>('#camera-picker');
  if (!panel.hidden) {
    panel.hidden = true;
    return;
  }
  const cams = await listCameras();
  const now = currentCameraId();
  const list = $<HTMLUListElement>('#camera-picker-list');
  list.replaceChildren(
    ...cams.map((c, i) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = `${i + 1}. ${c.label || `カメラ ${i + 1}`}`;
      btn.setAttribute('aria-pressed', String(c.deviceId === now));
      btn.addEventListener('click', () => {
        panel.hidden = true;
        void useDisplayCamera(c);
      });
      li.append(btn);
      return li;
    }),
  );
  $('#camera-picker-mirror').textContent = `M：左右反転 ${displayMirror ? 'オン' : 'オフ'}`;
  panel.hidden = false;
}

let rotateTimer = 0;
let rotateStartedAt = 0;

/** カメラを止めずに衣装だけ切り替える */
async function switchCostume(costume: Costume): Promise<void> {
  selected = costume;
  // 先に選択表示と自動切り替えのタイマーを更新する（画像の読み込み中に次の切り替えが連続で起きないように）
  markDisplayCostume();
  // 映っている人の衣装は、次のフレームで新しい割り当てに切り替わる
  await loadParts(costume);
  if (costume.rig) void initPose();
}

function markDisplayCostume(): void {
  document.querySelectorAll<HTMLButtonElement>('#display-costumes button').forEach((b, i) => {
    b.setAttribute('aria-pressed', String(costumes[i] === selected));
  });
  rotateStartedAt = performance.now();
}

function nextCostume(step = 1): void {
  if (!selected || costumes.length < 2) return;
  const i = costumes.indexOf(selected);
  void switchCostume(costumes[(i + step + costumes.length) % costumes.length]);
}

function renderAttractCostumes(): void {
  $<HTMLUListElement>('#attract-costumes').replaceChildren(
    ...costumes.map((c) => {
      const li = document.createElement('li');
      const img = document.createElement('img');
      img.src = `${import.meta.env.BASE_URL}${c.image}`;
      img.alt = '';
      const name = document.createElement('span');
      name.textContent = c.name.ja;
      li.append(img, name);
      return li;
    }),
  );
}

function renderDisplayCostumes(): void {
  $<HTMLUListElement>('#display-costumes').replaceChildren(
    ...costumes.map((c) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.tabIndex = -1;
      const img = document.createElement('img');
      img.src = `${import.meta.env.BASE_URL}${c.image}`;
      img.alt = '';
      const name = document.createElement('span');
      name.textContent = c.name.ja;
      const bar = document.createElement('span');
      bar.className = 'bar';
      bar.append(document.createElement('i'));
      btn.append(img, name, bar);
      btn.addEventListener('click', () => void switchCostume(c));
      li.append(btn);
      return li;
    }),
  );
}

/** 自動切り替えの残り時間を棒で表示し、時間が来たら次の衣装へ */
function displayLoop(): void {
  rotateTimer = requestAnimationFrame(displayLoop);
  if (!(ROTATE_SEC > 0) || !selected) return;
  const ratio = (performance.now() - rotateStartedAt) / (ROTATE_SEC * 1000);
  const i = costumes.indexOf(selected);
  document.querySelectorAll<HTMLElement>('#display-costumes .bar i').forEach((el, k) => {
    el.style.width = k === i ? `${Math.min(100, ratio * 100)}%` : '0';
  });
  if (ratio >= 1) nextCostume();
}

/** 画面が消えないようにする（対応ブラウザのみ） */
async function keepScreenOn(): Promise<void> {
  try {
    await (navigator as Navigator & { wakeLock?: { request(t: 'screen'): Promise<unknown> } }).wakeLock?.request('screen');
  } catch {
    /* 非対応・拒否時は何もしない */
  }
}

async function startDisplay(): Promise<void> {
  document.body.classList.add('display');
  // 1〜9 キーで衣装を選ぶ、←→ で前後の衣装
  window.addEventListener('keydown', (e) => {
    const picker = $<HTMLDivElement>('#camera-picker');
    if (e.key === 'c' || e.key === 'C') {
      void toggleCameraPicker();
      return;
    }
    if (e.key === 'm' || e.key === 'M') {
      displayMirror = !displayMirror;
      store.set('displayMirror', displayMirror ? 'on' : 'off');
      stage.classList.toggle('mirror', isMirrored());
      tracks = [];
      $('#camera-picker-mirror').textContent = `M：左右反転 ${displayMirror ? 'オン' : 'オフ'}`;
      return;
    }
    if (e.key === 'Escape') picker.hidden = true;
    // カメラ選択を開いている間は、数字キーでカメラを選ぶ
    if (!picker.hidden) {
      const btn = picker.querySelectorAll<HTMLButtonElement>('button')[Number(e.key) - 1];
      btn?.click();
      return;
    }
    const n = Number(e.key);
    if (n >= 1 && n <= costumes.length) void switchCostume(costumes[n - 1]);
    if (e.key === 'ArrowRight') nextCostume(1);
    if (e.key === 'ArrowLeft') nextCostume(-1);
  });
  // マウスを動かさなければ 3 秒でカーソルを隠す
  let idle = 0;
  window.addEventListener('pointermove', () => {
    document.body.classList.remove('idle');
    clearTimeout(idle);
    idle = window.setTimeout(() => document.body.classList.add('idle'), 3000);
  });
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && void keepScreenOn());
  // 選んだカメラ（iPhone など）が後からつながったら、そのカメラに切り替える
  navigator.mediaDevices?.addEventListener?.('devicechange', async () => {
    if (!displayCameraId && !displayCameraLabel) return;
    const id = await resolveDisplayCamera();
    if (id && id !== currentCameraId() && selected) void openCamera(selected);
  });
  void keepScreenOn();
  void initTracker().then((ok) => ok && void initPose());
  await loadCostumeData();
  if (!costumes.length) return;
  renderDisplayCostumes();
  renderAttractCostumes();
  document.body.classList.add('nobody');
  // 全衣装の部品画像を先読みしておく（切り替えを速くするため）
  costumes.forEach((c) => void loadParts(c).catch(() => undefined));
  await openCamera(costumes[0]);
  markDisplayCostume();
  cancelAnimationFrame(rotateTimer);
  displayLoop();
}

async function init(): Promise<void> {
  if (DISPLAY) {
    applyTranslations();
    await startDisplay();
    return;
  }
  if (redirectLineToExternal()) return;
  $<HTMLElement>('#in-app-warning').hidden = !isInAppBrowser;
  applyTranslations();
  // 先にトップを表示する（衣装データの読み込みを待ってから表示すると、
  // 回線が遅いときに「はじめる」を押した後でトップへ戻されてしまう）
  show('top', false);
  await loadCostumeData();
}

/** 衣装データを読み込む。会場Wi-Fiの一時的な失敗に備えて再試行し、だめなら再読み込みボタンを出す */
async function loadCostumeData(): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      costumes = await loadCostumes();
      renderCostumeList();
      renderHero();
      // 衣装画像を先読みしておく（会場Wi-Fiが混んでいても撮影時に待たせないため）
      costumes.forEach((c) => void loadImage(c.image).catch(() => undefined));
      return;
    } catch (e) {
      console.error(e);
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  const list = $<HTMLUListElement>('#costume-list');
  const li = document.createElement('li');
  li.className = 'load-error';
  const msg = document.createElement('p');
  msg.dataset.i18n = 'loadError';
  msg.textContent = t('loadError');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'primary';
  btn.dataset.i18n = 'reload';
  btn.textContent = t('reload');
  btn.addEventListener('click', () => location.reload());
  li.append(msg, btn);
  list.replaceChildren(li);
}

void init();

// 2回目以降や通信が途切れたときに備えて、WASM・モデル・衣装画像を端末にキャッシュする（本番のみ）
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => undefined);
  });
}
