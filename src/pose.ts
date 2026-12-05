import type { PoseLandmarker } from '@mediapipe/tasks-vision';
import { isFrameReady, type FrameSource } from './tracker';
import { DISPLAY_MODE } from './geometry';

/**
 * 骨格検出（MediaPipe Pose Landmarker lite, 約5.8MB）。映像は端末内でのみ処理する。
 * 顔検出の準備ができた後に裏で読み込む。失敗した場合は顔追従だけで動く。
 */
let landmarker: PoseLandmarker | null = null;
let loading: Promise<boolean> | null = null;
let lastVideoTime = -1;
let lastResult: PoseLandmark[][] = [];
/** 骨格検出1回にかかる時間の平均（ms）と、何フレームに1回検出するか（重い端末では間引く） */
let avgMs = 0;
let frameCount = 0;
const TARGET_MS_PER_FRAME = 25;
const MAX_STRIDE = 4;

/** 正規化座標（0〜1）と、映っている確からしさ */
export interface PoseLandmark {
  x: number;
  y: number;
  visibility: number;
}

/** 使う関節の番号（MediaPipe Pose の定義） */
/** 衣装を着せる最大人数 */
export const MAX_PEOPLE = 4;
/** いちばん手前の人の肩幅に対して、これより小さく映る人（後ろを通る人など）は対象外 */
const MIN_RELATIVE_SIZE = 0.45;

export const LM = {
  nose: 0,
  eyeA: 2,
  eyeB: 5,
  earA: 7,
  earB: 8,
  shoulderA: 11,
  shoulderB: 12,
  elbowA: 13,
  elbowB: 14,
  wristA: 15,
  wristB: 16,
  hipA: 23,
  hipB: 24,
  kneeA: 25,
  kneeB: 26,
  ankleA: 27,
  ankleB: 28,
} as const;

export function initPose(): Promise<boolean> {
  if (!loading) {
    loading = (async () => {
      try {
        const { PoseLandmarker, FilesetResolver } = await import('@mediapipe/tasks-vision');
        const base = import.meta.env.BASE_URL;
        const fileset = await FilesetResolver.forVisionTasks(`${base}mediapipe`);
        const create = (model: 'lite' | 'full', delegate: 'GPU' | 'CPU') =>
          PoseLandmarker.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: `${base}models/pose_landmarker_${model}.task`, delegate },
            runningMode: 'VIDEO',
            numPoses: MAX_PEOPLE, // 複数人に衣装を着せる
            minPoseDetectionConfidence: 0.5,
            minTrackingConfidence: 0.5,
          });
        // PC（会場モニター）は GPU で高精度な full モデルを使う（人が重なったときに強い）。
        // 使えなければ軽い lite モデル、それも GPU が使えなければ CPU で動かす
        const tries: ['lite' | 'full', 'GPU' | 'CPU'][] = DISPLAY_MODE
          ? [['full', 'GPU'], ['lite', 'GPU'], ['lite', 'CPU']]
          : [['lite', 'GPU'], ['lite', 'CPU']];
        for (const [model, delegate] of tries) {
          try {
            landmarker = await create(model, delegate);
            info = `${model}/${delegate}`;
            break;
          } catch (e) {
            console.warn(`pose ${model}/${delegate} unavailable`, e);
          }
        }
        if (!landmarker) throw new Error('no pose model');
        return true;
      } catch (e) {
        console.warn('pose tracker unavailable', e);
        return false;
      }
    })();
  }
  return loading;
}

let info = '';
/** 使っている骨格検出モデルと処理装置（例: full/GPU）。デバッグ表示用 */
export function poseInfo(): string {
  return info;
}

/** 骨格検出1回の平均時間（デバッグ表示用） */
export function poseCostMs(): number {
  return avgMs;
}

export function isPoseReady(): boolean {
  return landmarker !== null;
}

/** 映像の現在フレームの骨格（人数分） */
export function detectPoses(src: FrameSource): PoseLandmark[][] {
  if (!landmarker || !isFrameReady(src)) return [];
  if (src.stamp === lastVideoTime) return lastResult;
  lastVideoTime = src.stamp;
  const stride = Math.min(MAX_STRIDE, Math.max(1, Math.ceil(avgMs / TARGET_MS_PER_FRAME)));
  // 写真（映像ではない）は1回で必ず検出する
  if (src.el instanceof HTMLVideoElement && frameCount++ % stride !== 0) return lastResult;
  const t0 = performance.now();
  const res = landmarker.detectForVideo(src.el, t0);
  const ms = performance.now() - t0;
  avgMs = avgMs === 0 ? ms : avgMs * 0.9 + ms * 0.1;
  lastResult = res.landmarks.map((pose) => pose.map((p) => ({ x: p.x, y: p.y, visibility: p.visibility ?? 0 })));
  return lastResult;
}

/** 顔の横幅 ≒ 両目の間隔 × この値（tracker.ts と同じ近似） */
const FACE_WIDTH_PER_EYE_DISTANCE = 2.3;

/** 肩幅（映像の画素）。肩が見えなければ 0 */
function shoulderWidth(p: PoseLandmark[], vw: number, vh: number): number {
  const a = p[LM.shoulderA];
  const b = p[LM.shoulderB];
  if (!a || !b || a.visibility < 0.5 || b.visibility < 0.5) return 0;
  return Math.hypot((a.x - b.x) * vw, (a.y - b.y) * vh);
}

/**
 * 衣装を着せる人を、手前（肩幅が広い）の順に返す（頭の位置つき）。
 * 顔（鼻と両目）が見えない人、手前の人よりかなり小さく映る人は除く。
 */
export function allPeople(poses: PoseLandmark[][], vw: number, vh: number) {
  const sized = poses
    .map((p) => ({ p, w: shoulderWidth(p, vw, vh) }))
    .filter((x) => x.w > 0 && x.p[LM.nose].visibility >= 0.5)
    .sort((a, b) => b.w - a.w);
  if (!sized.length) return [];
  const minW = sized[0].w * MIN_RELATIVE_SIZE;
  return sized
    .filter((x) => x.w >= minW)
    .map((x) => headOf(x.p, vw, vh))
    .filter((h): h is NonNullable<ReturnType<typeof headOf>> => h !== null);
}

/** 一番手前（肩幅が最も広い）の人の頭の位置（映像の画素座標）。見つからなければ null */
export function mainPerson(poses: PoseLandmark[][], vw: number, vh: number) {
  return allPeople(poses, vw, vh)[0] ?? null;
}

/** 骨格から頭の位置を求める。鼻と両目が見えない場合は null */
function headOf(best: PoseLandmark[], vw: number, vh: number) {
  const e1 = best[LM.eyeA];
  const e2 = best[LM.eyeB];
  const nose = best[LM.nose];
  if (e1.visibility < 0.5 || e2.visibility < 0.5) return null;
  // 画像の左にある目から右にある目への向きで傾きを出す
  const [l, r] = e1.x < e2.x ? [e1, e2] : [e2, e1];
  const dx = (r.x - l.x) * vw;
  const dy = (r.y - l.y) * vh;
  let w = Math.hypot(dx, dy) * FACE_WIDTH_PER_EYE_DISTANCE;
  // 横を向くと目の間隔が縮むので、耳の間隔（顔の幅より少し広い）も参考にする
  const ea = best[LM.earA];
  const eb = best[LM.earB];
  if (ea.visibility > 0.5 && eb.visibility > 0.5) w = Math.max(w, Math.hypot((ea.x - eb.x) * vw, (ea.y - eb.y) * vh) * 0.9);
  // 顔の中心は目と口の中間あたり。骨格には口が無いので、鼻から少し下げる
  const cx = ((l.x + r.x) / 2) * vw * 0.4 + nose.x * vw * 0.6;
  const cy = nose.y * vh + w * 0.08;
  // 頭全体（髪・帽子を含む）の目安: 両耳の中点と間隔。斜めを向くと顔の中心より頭の中心が後ろ側にずれる
  const head =
    ea.visibility > 0.2 && eb.visibility > 0.2
      ? { cx: ((ea.x + eb.x) / 2) * vw, w: Math.hypot((ea.x - eb.x) * vw, (ea.y - eb.y) * vh) }
      : null;
  return { face: { cx, cy, w, angle: Math.atan2(dy, dx) }, head };
}
