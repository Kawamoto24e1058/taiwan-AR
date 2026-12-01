import type { Costume } from './costumes';
import { applyTransform, coverRect, STAGE_W, type StageFace, type Transform } from './geometry';
import { LM, type PoseLandmark } from './pose';

export type Bone = 'head' | 'torso' | 'armL' | 'armR' | 'forearmL' | 'forearmR' | 'legL' | 'legR';
export type BoneTransforms = Record<Bone, Transform>;

type Pt = { x: number; y: number };

/** 関節をこの確からしさ以上で、画面内に映っているときだけ使う */
const MIN_VISIBILITY = 0.5;
/** 体の横の大きさを、頭飾りの大きさに対してこの範囲に収める（下限: 斜め向きで肩幅が縮んでも小さくしない。上限: 誤検出対策） */
const BODY_SCALE_CLAMP = [1.0, 2.4] as const;
/** 縦の倍率は横の倍率のこの範囲に収める（伸ばしすぎると模様がゆがむため） */
const STRETCH_CLAMP = [0.9, 1.4] as const;
/** 体の線より少し大きめに着せる倍率の既定値（はみ出し防止） */
const DEFAULT_BODY_FIT = 1.35;
/** 骨格が使えないとき、体の部分を顔に対してどれだけ大きくするか（マネキンは頭が大きい比率のため） */
const DEFAULT_FACE_BODY_SCALE = 1.3;

const angle = (a: Pt, b: Pt) => Math.atan2(b.y - a.y, b.x - a.x);
const dist = (a: Pt, b: Pt) => Math.hypot(b.x - a.x, b.y - a.y);
const mid = (a: Pt, b: Pt): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const pt = (a: number[]): Pt => ({ x: a[0], y: a[1] });
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** 衣装画像上の点 P が画面上の点 A に来るように、横倍率 k・縦倍率 ky・回転 rot で配置する */
function pinned(P: Pt, A: Pt, k: number, rot: number, ky = k): Transform {
  const t = applyTransform({ k, ky, rot, tx: 0, ty: 0 }, P.x, P.y);
  return { k, ky, rot, tx: A.x - t.x, ty: A.y - t.y };
}

/**
 * 衣装の区間（P0→P1, 衣装では縦向き）を、画面の区間（A0→A1）に合わせる。
 * 横は k、縦（区間の長さ方向）は実際の長さの比（横の倍率に対して一定範囲）。
 */
function segment(P0: Pt, P1: Pt, A0: Pt, A1: Pt, k: number): Transform {
  const ky = clamp(dist(A0, A1) / dist(P0, P1), k * STRETCH_CLAMP[0], k * STRETCH_CLAMP[1]);
  return pinned(P0, A0, k, angle(A0, A1) - angle(P0, P1), ky);
}

/** 全部品を同じ配置にする（骨格が使えないとき） */
export function uniform(t: Transform): BoneTransforms {
  return { head: t, torso: t, armL: t, armR: t, forearmL: t, forearmR: t, legL: t, legR: t };
}

/** 骨格（正規化座標）を画面（ステージ）座標に変換する */
function toStage(pose: PoseLandmark[], vw: number, vh: number, mirror: boolean) {
  const r = coverRect(vw, vh);
  return (i: number): Pt | null => {
    const p = pose[i];
    if (!p || p.visibility < MIN_VISIBILITY || p.x < -0.05 || p.x > 1.05 || p.y < -0.05 || p.y > 1.05) return null;
    const x = r.x + p.x * vw * r.scale;
    return { x: mirror ? STAGE_W - x : x, y: r.y + p.y * vh * r.scale };
  };
}

/** 顔に最も近い骨格を選ぶ（複数人が映っているとき、頭と体が別人にならないように） */
export function pickPose(
  poses: PoseLandmark[][],
  face: StageFace,
  vw: number,
  vh: number,
  mirror: boolean,
): ((i: number) => Pt | null) | null {
  let best: ((i: number) => Pt | null) | null = null;
  let bestD = face.w * 1.5;
  for (const pose of poses) {
    const get = toStage(pose, vw, vh, mirror);
    const nose = get(LM.nose);
    if (!nose) continue;
    const d = dist(nose, { x: face.cx, y: face.cy });
    if (d < bestD) {
      best = get;
      bestD = d;
    }
  }
  return best;
}

/**
 * 顔の配置（head）と骨格から、部品ごとの配置を求める。
 * 映っていない関節の部品は、上の階層（胴体、さらに頭）の配置に従う。
 */
export function rigTransforms(costume: Costume, head: Transform, get: ((i: number) => Pt | null) | null): BoneTransforms {
  const rig = costume.rig;
  const out = uniform(head);
  if (!rig) return out;
  const j = rig.joints;
  const neckC = pt(rig.neck ?? [costume.hole.cx, costume.hole.cy + costume.hole.ry]);

  // 骨格が無いときの体: 首を軸に、顔に対して大きめにする
  const faceK = head.k * (rig.faceBodyScale ?? DEFAULT_FACE_BODY_SCALE);
  const faceBody = pinned(neckC, applyTransform(head, neckC.x, neckC.y), faceK, head.rot);
  out.torso = out.armL = out.armR = out.forearmL = out.forearmR = out.legL = out.legR = faceBody;
  if (!get) return out;

  // 胴体: 両肩。画面上で左にある肩を衣装の左（L）に対応させる
  const s1 = get(LM.shoulderA);
  const s2 = get(LM.shoulderB);
  if (!s1 || !s2) return out;
  const [L, R] = [
    { s: s1, e: get(LM.elbowA), w: get(LM.wristA) },
    { s: s2, e: get(LM.elbowB), w: get(LM.wristB) },
  ].sort((a, b) => a.s.x - b.s.x);
  const cL = pt(j.shoulderL);
  const cR = pt(j.shoulderR);

  // 横: 肩幅に少し余裕を足す。縦: 胴の長さ（肩→腰）に合わせる（横に対して一定範囲）
  const fit = rig.bodyFit ?? DEFAULT_BODY_FIT;
  const k = clamp((dist(L.s, R.s) / dist(cL, cR)) * fit, head.k * BODY_SCALE_CLAMP[0], head.k * BODY_SCALE_CLAMP[1]);
  let ky = k;
  const h1 = get(LM.hipA);
  const h2 = get(LM.hipB);
  if (h1 && h2 && j.hipL && j.hipR) {
    const lenRatio = dist(mid(L.s, R.s), mid(h1, h2)) / dist(mid(cL, cR), mid(pt(j.hipL), pt(j.hipR)));
    ky = clamp(lenRatio, k * STRETCH_CLAMP[0], k * STRETCH_CLAMP[1]);
  }
  const rot = angle(L.s, R.s) - angle(cL, cR);
  out.torso = pinned(mid(cL, cR), mid(L.s, R.s), k, rot, ky);

  // 腕を上げると肩が上がり、襟があごにかぶるので、襟が顔の穴より上に来ないように下げる
  const chin = applyTransform(head, costume.hole.cx, costume.hole.cy + costume.hole.ry);
  const collar = applyTransform(out.torso, neckC.x, neckC.y);
  const shiftY = Math.max(0, chin.y - collar.y);
  out.torso = { ...out.torso, ty: out.torso.ty + shiftY };
  out.armL = out.armR = out.forearmL = out.forearmR = out.legL = out.legR = out.torso;

  // 袖（上腕）: 肩を軸に上腕（肩→ひじ）へ。前腕: ひじを軸に前腕（ひじ→手首）へ（長袖の衣装用）
  const arm = (side: typeof L, cS: number[], cE: number[], cW?: number[]): [Transform, Transform] => {
    if (!side.e) return [out.torso, out.torso];
    const S = { x: side.s.x, y: side.s.y + shiftY };
    const E = { x: side.e.x, y: side.e.y + shiftY };
    const upper = segment(pt(cS), pt(cE), S, E, k);
    if (!cW || !side.w) return [upper, upper];
    // ひじは上腕の部品の上で決まる位置にそろえる（袖の継ぎ目が離れないように）
    const elbow = applyTransform(upper, cE[0], cE[1]);
    const W = { x: side.w.x + (elbow.x - E.x), y: side.w.y + (elbow.y - E.y) };
    return [upper, segment(pt(cE), pt(cW), elbow, W, k)];
  };
  [out.armL, out.forearmL] = arm(L, j.shoulderL, j.elbowL, j.wristL);
  [out.armR, out.forearmR] = arm(R, j.shoulderR, j.elbowR, j.wristR);

  // 脚: ひざを軸に、すね（ひざ→足首）の向きと長さに合わせる
  const legs = [
    { kn: get(LM.kneeA), an: get(LM.ankleA) },
    { kn: get(LM.kneeB), an: get(LM.ankleB) },
  ];
  if (legs.every((l) => l.kn && l.an)) {
    legs.sort((a, b) => a.kn!.x - b.kn!.x);
    out.legL = segment(pt(j.kneeL), pt(j.ankleL), legs[0].kn!, legs[0].an!, k);
    out.legR = segment(pt(j.kneeR), pt(j.ankleR), legs[1].kn!, legs[1].an!, k);
  }
  return out;
}

export function lerpBones(a: BoneTransforms, b: BoneTransforms, t: number): BoneTransforms {
  const mix = (x: Transform, y: Transform): Transform => ({
    k: x.k + (y.k - x.k) * t,
    ky: (x.ky ?? x.k) + ((y.ky ?? y.k) - (x.ky ?? x.k)) * t,
    // 角度は ±180° をまたぐときに遠回りしないよう、最短の向きで補間する
    rot: x.rot + Math.atan2(Math.sin(y.rot - x.rot), Math.cos(y.rot - x.rot)) * t,
    tx: x.tx + (y.tx - x.tx) * t,
    ty: x.ty + (y.ty - x.ty) * t,
  });
  const out = {} as BoneTransforms;
  for (const key of Object.keys(a) as Bone[]) out[key] = mix(a[key], b[key]);
  return out;
}

/** 部品を順に描く（下の部品から。袖は胴体の下、頭飾りは一番上） */
export function drawCostume(
  ctx: CanvasRenderingContext2D,
  parts: { bone: Bone; img: CanvasImageSource; rect?: [number, number, number, number] }[],
  bones: BoneTransforms,
  w: number,
  h: number,
  /** キャンバスの解像度の倍率（座標はそのまま、細かく描く） */
  scale = 1,
): void {
  for (const p of parts) {
    const { k, ky = k, rot, tx, ty } = bones[p.bone];
    const c = Math.cos(rot) * scale;
    const s = Math.sin(rot) * scale;
    ctx.setTransform(k * c, k * s, -ky * s, ky * c, tx * scale, ty * scale);
    const [rx, ry, rw, rh] = p.rect ?? [0, 0, w, h];
    ctx.drawImage(p.img, rx, ry, rw, rh);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

/** 全部品を、ステージ上の点 (cx, cy) を中心に s 倍し、(dx, dy) 動かす（写真モードの手動調整） */
export function adjustBones(b: BoneTransforms, dx: number, dy: number, s: number, cx: number, cy: number): BoneTransforms {
  if (dx === 0 && dy === 0 && s === 1) return b;
  const out = {} as BoneTransforms;
  for (const key of Object.keys(b) as Bone[]) {
    const t = b[key];
    out[key] = { k: t.k * s, ky: (t.ky ?? t.k) * s, rot: t.rot, tx: s * (t.tx - cx) + cx + dx, ty: s * (t.ty - cy) + cy + dy };
  }
  return out;
}
