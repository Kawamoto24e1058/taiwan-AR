import { applyTranslations, getLang, setLang, t, type Lang, type MsgKey } from './i18n';
import { loadCostumes, loadImage, type Costume } from './costumes';
import { CameraError, isCameraActive, startCamera, stopCamera, type Facing } from './camera';
import { canvasToBlob, composeFrame } from './compose';
import { canShareFile, downloadFile, shareFile, toFile } from './share';
import { isInAppBrowser, redirectLineToExternal } from './browser';
import { detectFace, initTracker, isTrackerReady, type FrameSource } from './tracker';
import { defaultTransform, RENDER_SCALE, STAGE_H, STAGE_W, trackedTransform, videoFaceToStage } from './geometry';
import { detectPoses, initPose, isPoseReady, mainPerson, poseCostMs } from './pose';
import { adjustBones, drawCostume, lerpBones, pickPose, rigTransforms, uniform, type Bone, type BoneTransforms } from './rig';
import { CostumeRenderer, type Part } from './renderer';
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
let current: BoneTransforms = uniform({ k: 1, rot: 0, tx: 0, ty: 0 });
/** 体幹の曲げ（制御点）。曲げない衣装・腰が映っていないときは null */
let warp: WarpSpec | null = null;
/** ?debug 付きで開くと、検出した関節を描く（実機での調整用） */
const DEBUG = new URLSearchParams(location.search).has('debug');
/** ?nowarp 付きで開くと体幹を曲げない（見比べ用） */
const NOWARP = new URLSearchParams(location.search).has('nowarp');
/** ?display 付きで開くと会場モニター用の表示（撮影なし、衣装の自動切り替え） */
const DISPLAY = new URLSearchParams(location.search).has('display');
/** 自動で次の衣装に切り替えるまでの秒数（?display&rotate=0 で切り替えない） */
const ROTATE_SEC = Number(new URLSearchParams(location.search).get('rotate') ?? 20);
let debugPose: ((i: number) => { x: number; y: number } | null) | null = null;
/** 選択中の衣装の部品画像（下から描く順） */
let parts: Part[] = [];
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
const isMirrored = () => !photo && facing === 'user';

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
async function loadParts(costume: Costume): Promise<Part[]> {
  const defs: { bone: Bone; image: string; rect?: [number, number, number, number] }[] = costume.rig?.parts ?? [
    { bone: 'head', image: costume.image },
  ];
  return Promise.all(defs.map(async (d) => ({ bone: d.bone, img: await loadImage(d.image), rect: d.rect })));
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
  overlayCtx.fillText(`pose ${Math.round(poseCostMs())}ms`, 30, 1590);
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

/** 衣装を描く（WebGL が使えれば体幹を曲げて描く） */
function drawCostumeTo(ctx: CanvasRenderingContext2D, bones: BoneTransforms, w: WarpSpec | null): void {
  if (renderer) {
    renderer.render(bones, w);
    ctx.drawImage(glCanvas, 0, 0, ctx.canvas.width, ctx.canvas.height);
  } else {
    drawCostume(ctx, parts, bones, STAGE_W, STAGE_H, ctx.canvas.width / STAGE_W);
  }
}

function applyTransform(raw: BoneTransforms): void {
  const bones = adjustBones(raw, adjust.dx, adjust.dy, adjust.s, STAGE_W / 2, STAGE_H / 2);
  overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  if (renderer) renderer.render(bones, adjustedWarp(warp));
  else drawCostume(overlayCtx, parts, bones, STAGE_W, STAGE_H, RENDER_SCALE);
  // デバッグ表示は座標の基準（STAGE_W×STAGE_H）で描く
  overlayCtx.setTransform(RENDER_SCALE, 0, 0, RENDER_SCALE, 0, 0);
  if (DEBUG && debugPose) drawDebug(debugPose);
  if (DEBUG && warp) {
    overlayCtx.fillStyle = '#ffd600';
    for (const p of adjustedWarp(warp)!.dst) overlayCtx.fillRect(p.x - 9, p.y - 9, 18, 18);
  }
  const tr = bones.head;
  if (selected) {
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
    setCostumeVisible(true);
    setHint(selected.face ? 'manualMode' : 'alignHint');
    return;
  }
  guide.style.display = 'none';

  // 骨格が使えるときは、一番手前の人の頭の周りで顔を探す（模様の誤検出を防ぐ）
  const poses = selected.rig && isPoseReady() ? detectPoses(src) : [];
  const hint = poses.length ? mainPerson(poses, src.width, src.height) : null;
  // 骨格検出の準備ができた後は、骨格で人が見つからなければ顔も無しとする（全体検出に戻ると誤検出が起きるため）
  const poseMode = !!selected.rig && isPoseReady();
  const detected = poseMode ? (hint ? detectFace(src, hint) : null) : detectFace(src);
  const now = performance.now();
  if (detected) {
    const face = videoFaceToStage(detected, src.width, src.height, isMirrored());
    // 頭飾りを頭全体（髪・帽子を含む）に合わせる: 耳の間隔で大きさを補い、斜め向きでは頭の中心へ少し寄せる
    if (hint?.head) {
      const h = videoFaceToStage({ cx: hint.head.cx, cy: detected.cy, w: hint.head.w, angle: 0 }, src.width, src.height, isMirrored());
      face.w = Math.max(face.w, h.w);
      face.cx += (h.cx - face.cx) * HEAD_CENTER_PULL;
    }
    const head = trackedTransform(selected, face);
    if (head) {
      // 骨格が使えれば、顔に最も近い人の骨格に合わせて部品ごとに動かす
      const pose = poses.length ? pickPose(poses, face, src.width, src.height, isMirrored()) : null;
      debugPose = pose;
      if (DEBUG) {
        const w = window as unknown as { __debug?: { pose: unknown; current: unknown; frames: number; poseFrames: number } };
        const d = (w.__debug ??= { pose: null, current: null, frames: 0, poseFrames: 0 });
        d.pose = pose;
        d.current = current;
        d.frames++;
        (d as { poseMs?: number }).poseMs = Math.round(poseCostMs());
        if (pose) d.poseFrames++;
      }
      const target = rigTransforms(selected, head, pose);
      // 見失った直後（と写真）は飛びつかせ、追従中は滑らかに
      const jump = !!photo || now - lastFaceAt > LOST_FACE_MS;
      current = jump ? target : lerpBones(current, target, SMOOTHING);
      // 体幹の曲げは、補間後の胴体の位置を基準に求める
      const targetWarp = NOWARP ? null : torsoWarp(selected, current.torso, pose);
      warp = jump ? targetWarp : lerpWarp(warp, targetWarp, SMOOTHING);
      applyTransform(current);
    }
    lastFaceAt = now;
    setCostumeVisible(true);
    setHint(photo ? 'photoAdjustOk' : 'alignHint');
  } else if (photo) {
    // 写真で顔が見つからないときは、既定の位置に出して指で合わせてもらう
    if (lastFaceAt === 0 && (!selected.rig || isPoseReady())) {
      current = rigTransforms(selected, defaultTransform(selected, 'environment'), null);
      warp = null;
      applyTransform(current);
      setCostumeVisible(true);
      setHint('photoAdjust');
    }
  } else if (now - lastFaceAt > LOST_FACE_MS) {
    // 人が映っていない間は衣装を消し、撮影もできないようにする
    setCostumeVisible(false);
    setHint('faceSearching');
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
  parts = [];
  warp = null;
  overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
  overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
  renderer?.setParts([]);
  renderer?.clear();
  const partsReady = loadParts(costume).then((p) => {
    if (selected !== costume) return;
    parts = p;
    renderer?.setParts(p);
  });
  stage.classList.toggle('mirror', isMirrored());
  cameraStatus.hidden = false;
  show('camera');
  current = uniform(defaultTransform(costume, facing));
  lastFaceAt = 0;
  // 顔追従する衣装は、顔を検出するまで表示しない
  guide.style.display = costume.face ? 'none' : '';
  setCostumeVisible(!costume.face);
  setHint(costume.face ? 'preparing' : 'alignHint');
  try {
    await startCamera(video, facing);
    cameraStatus.hidden = true;
    await partsReady;
    applyTransform(current);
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
  parts = await loadParts(costume);
  renderer?.setParts(parts);
  warp = null;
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
  applyTransform(current);
});
const endPointer = (e: PointerEvent) => pointers.delete(e.pointerId);
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', endPointer);

flipBtn.addEventListener('click', () => {
  facing = facing === 'user' ? 'environment' : 'user';
  if (selected) void openCamera(selected);
});

// 画面回転・サイズ変更時に表示pxを再計算
window.addEventListener('resize', () => currentScreen === 'camera' && applyTransform(current));

// iOS はタブ復帰時に video が停止していることがある
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || currentScreen !== 'camera' || !selected || photo) return;
  if (isCameraActive()) void video.play().catch(() => undefined);
  else void openCamera(selected);
});

$('#btn-shoot').addEventListener('click', async () => {
  const src = frameSource();
  if (!selected || !src || shootBtn.disabled) return;
  const bones = adjustBones(current, adjust.dx, adjust.dy, adjust.s, STAGE_W / 2, STAGE_H / 2);
  const w = adjustedWarp(warp);
  const canvas = composeFrame(src, isMirrored(), (ctx) => drawCostumeTo(ctx, bones, w));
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
let rotateTimer = 0;
let rotateStartedAt = 0;

/** カメラを止めずに衣装だけ切り替える */
async function switchCostume(costume: Costume): Promise<void> {
  selected = costume;
  // 先に選択表示と自動切り替えのタイマーを更新する（画像の読み込み中に次の切り替えが連続で起きないように）
  markDisplayCostume();
  const p = await loadParts(costume);
  if (selected !== costume) return;
  parts = p;
  renderer?.setParts(p);
  warp = null;
  lastFaceAt = 0;
  current = uniform(defaultTransform(costume, facing));
  setCostumeVisible(false);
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
      name.textContent = `${c.name.ja} ${c.name['zh-Hant']}`;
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
  void keepScreenOn();
  void initTracker().then((ok) => ok && void initPose());
  await loadCostumeData();
  if (!costumes.length) return;
  renderDisplayCostumes();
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
