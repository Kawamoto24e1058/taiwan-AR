import type { FaceDetector } from '@mediapipe/tasks-vision';

/**
 * 顔検出（MediaPipe Face Detector, 近距離モデル）。映像は端末内でのみ処理する。
 *
 * 近距離モデルは画像全体を128pxに縮めて処理するため、背面カメラで全身を写すと顔が小さすぎて
 * 目の位置がずれる。そこで (1) 全体から顔のおおよその位置を出し、(2) その周りを切り出して
 * 拡大し、もう一度検出して位置・大きさ・傾きを精密化する。前フレームの位置も (2) に使う。
 */
let detector: FaceDetector | null = null;
let refiner: FaceDetector | null = null;
const cropCanvas = document.createElement('canvas');
const CROP_SIZE = 256;
cropCanvas.width = cropCanvas.height = CROP_SIZE;
const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: false });
let loading: Promise<boolean> | null = null;
let lastVideoTime = -1;
let lastResult: VideoFace | null = null;
/** 画面全体から最後に顔が見つかった時刻。前フレームの位置の使い回しはここから一定時間まで */
let lastFullFrameHitAt = 0;
const REUSE_LAST_MS = 1000;

/** 検出にかける画像（カメラ映像、またはアップロードした写真） */
export interface FrameSource {
  el: HTMLVideoElement | HTMLCanvasElement;
  width: number;
  height: number;
  /** フレームが変わったときだけ変わる値（映像は currentTime、写真は読み込みごとの番号） */
  stamp: number;
}

export function isFrameReady(src: FrameSource): boolean {
  return !(src.el instanceof HTMLVideoElement && src.el.readyState < 2) && src.width > 0;
}

/** 映像の画素座標での顔。w は推定の顔の横幅、angle は首の傾き（ラジアン） */
export interface VideoFace {
  cx: number;
  cy: number;
  w: number;
  angle: number;
}

/** 顔の横幅 ≒ 両目の間隔 × この値（一般的な顔の比率からの近似。実機で調整） */
const FACE_WIDTH_PER_EYE_DISTANCE = 2.3;

/** 初回のみ WASM とモデルを読み込む（約3MB）。失敗時は false（手動の顔はめパネルにフォールバック） */
export function initTracker(): Promise<boolean> {
  if (!loading) {
    loading = (async () => {
      try {
        const { FaceDetector, FilesetResolver } = await import('@mediapipe/tasks-vision');
        const base = import.meta.env.BASE_URL;
        const fileset = await FilesetResolver.forVisionTasks(`${base}mediapipe`);
        const create = (delegate: 'GPU' | 'CPU', runningMode: 'VIDEO' | 'IMAGE') =>
          FaceDetector.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: `${base}models/blaze_face_short_range.tflite`, delegate },
            runningMode,
            minDetectionConfidence: 0.5,
          });
        detector = await create('GPU', 'VIDEO').catch(() => create('CPU', 'VIDEO'));
        refiner = await create('GPU', 'IMAGE').catch(() => create('CPU', 'IMAGE')).catch(() => null);
        return true;
      } catch (e) {
        console.warn('face tracker unavailable', e);
        return false;
      }
    })();
  }
  return loading;
}

export function isTrackerReady(): boolean {
  return detector !== null;
}

type Detection = {
  boundingBox?: { originX: number; originY: number; width: number; height: number };
  keypoints: { x: number; y: number }[];
};

/** 検出結果1件を、画素座標の顔に変換する（sx,sy,size: 入力画像が映像のどこを切り出したものか） */
function toFace(d: Detection, sx: number, sy: number, sw: number, sh: number, boxScale: number): VideoFace | null {
  const kp = d.keypoints; // 0:右目 1:左目 2:鼻 3:口 4:右耳 5:左耳（正規化座標）
  if (kp && kp.length >= 4) {
    const [re, le, , mouth] = kp;
    const px = (p: { x: number }) => sx + p.x * sw;
    const py = (p: { y: number }) => sy + p.y * sh;
    const dx = px(le) - px(re);
    const dy = py(le) - py(re);
    return {
      cx: ((px(re) + px(le)) / 2 + px(mouth)) / 2,
      cy: ((py(re) + py(le)) / 2 + py(mouth)) / 2,
      w: Math.hypot(dx, dy) * FACE_WIDTH_PER_EYE_DISTANCE,
      angle: Math.atan2(dy, dx),
    };
  }
  const b = d.boundingBox;
  if (!b) return null;
  return { cx: sx + (b.originX + b.width / 2) * boxScale, cy: sy + (b.originY + b.height / 2) * boxScale, w: b.width * boxScale, angle: 0 };
}

/** 顔の周りを切り出して拡大し、再検出する */
function refine(src: FrameSource, rough: VideoFace): VideoFace | null {
  if (!refiner || !cropCtx) return null;
  const side = Math.max(48, rough.w * 2.6);
  const sx = rough.cx - side / 2;
  const sy = rough.cy - side / 2;
  cropCtx.fillStyle = '#000';
  cropCtx.fillRect(0, 0, CROP_SIZE, CROP_SIZE);
  cropCtx.drawImage(src.el, sx, sy, side, side, 0, 0, CROP_SIZE, CROP_SIZE);
  const { detections } = refiner.detect(cropCanvas);
  // 切り出しの中心に最も近い顔を採用する
  let best: VideoFace | null = null;
  let bestDist = Infinity;
  for (const d of detections as Detection[]) {
    const f = toFace(d, sx, sy, side, side, side / CROP_SIZE);
    if (!f) continue;
    const dist = Math.hypot(f.cx - rough.cx, f.cy - rough.cy);
    if (dist < bestDist) {
      best = f;
      bestDist = dist;
    }
  }
  return best;
}

/** 骨格から分かる頭の位置（映像の画素座標）。顔の精密な検出の手がかりにする */
export interface HeadHint {
  /** 骨格の目の位置から求めた顔（精密な検出に失敗したときに使う） */
  face: VideoFace;
  /** 両耳から求めた頭全体の中心（横位置）と幅。耳が見えなければ null */
  head: { cx: number; w: number } | null;
}

/**
 * 映像の現在フレームの顔を返す（映像の画素座標）。
 * - 骨格の手がかり（hint）があれば、その人の頭の周りだけを拡大して検出する。
 *   衣装の人形文様などを顔と誤検出しないよう、骨格がある間は画面全体の検出結果を使わない。
 *   精密な検出に失敗したら骨格の目の位置から求めた顔を使う。
 * - 手がかりが無ければ画面全体から検出する（骨格検出の準備ができる前など）。
 * 大きさと傾きは顔の枠ではなく目の位置から求める（枠は顔が小さいと実際より大きく出るため）。
 */
export function detectFace(src: FrameSource, hint: HeadHint | null = null): VideoFace | null {
  if (!detector || !isFrameReady(src)) return null;
  if (src.stamp === lastVideoTime && !hint) return lastResult;
  lastVideoTime = src.stamp;
  const vw = src.width;
  const vh = src.height;
  const now = performance.now();

  if (hint) {
    lastResult = refine(src, hint.face) ?? hint.face;
    return lastResult;
  }

  const { detections } = detector.detectForVideo(src.el, now);
  // いちばん確からしい顔（大きさでは選ばない。模様の誤検出が大きく出ることがあるため）
  let rough: VideoFace | null = null;
  let bestScore = 0;
  for (const d of detections as (Detection & { categories?: { score: number }[] })[]) {
    const score = d.categories?.[0]?.score ?? 0;
    const f = toFace(d, 0, 0, vw, vh, 1);
    if (f && score > bestScore) {
      rough = f;
      bestScore = score;
    }
  }
  if (rough) lastFullFrameHitAt = now;
  // 全体から見つからなければ、少しの間だけ前フレームの位置の周りを探す（小さい顔向け）
  else if (lastResult && now - lastFullFrameHitAt < REUSE_LAST_MS) rough = lastResult;
  lastResult = rough ? (refine(src, rough) ?? (detections.length ? rough : null)) : null;
  return lastResult;
}
