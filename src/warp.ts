import type { Costume } from './costumes';
import { applyTransform, type Transform } from './geometry';
import { LM } from './pose';

/**
 * 体幹（上衣・スカート）を体の曲がりに合わせて変形する（Moving Least Squares, 剛体版）。
 *
 * 肩で決まる剛体の配置（torso）を基準に、実際の腰の位置・傾きと太ももの向きとの
 * 「ずれ」だけをつまむ点（制御点）に与える。肩は動かさないので、袖や頭飾りとの
 * つながりは保たれ、「少し大きめ」の幅も変わらない。
 */
type Pt = { x: number; y: number };

export interface WarpSpec {
  /** 剛体配置での制御点（ステージ座標） */
  src: Pt[];
  /** 体に合わせて動かした制御点（ステージ座標） */
  dst: Pt[];
}

/** 腰の位置のずれの上限（肩幅に対する割合）と、角度のずれの上限 */
const MAX_HIP_SHIFT = 0.45;
const MAX_HIP_TILT = (30 * Math.PI) / 180;
const MAX_THIGH_SWING = (35 * Math.PI) / 180;

const mid = (a: Pt, b: Pt): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const angle = (a: Pt, b: Pt) => Math.atan2(b.y - a.y, b.x - a.x);
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (v: number, m: number) => Math.max(-m, Math.min(m, v));
function rotateAround(p: Pt, c: Pt, a: number): Pt {
  const cs = Math.cos(a);
  const sn = Math.sin(a);
  const dx = p.x - c.x;
  const dy = p.y - c.y;
  return { x: c.x + cs * dx - sn * dy, y: c.y + sn * dx + cs * dy };
}

/**
 * 制御点を求める。腰が映っていなければ null（変形しない）。
 * get は骨格の関節をステージ座標で返す関数（rig.ts の pickPose の結果）。
 */
export function torsoWarp(costume: Costume, torso: Transform, get: ((i: number) => Pt | null) | null): WarpSpec | null {
  const rig = costume.rig;
  if (!rig?.warp || !get) return null;
  const j = rig.joints;
  if (!j.hipL || !j.hipR) return null;
  const h1 = get(LM.hipA);
  const h2 = get(LM.hipB);
  const s1 = get(LM.shoulderA);
  const s2 = get(LM.shoulderB);
  if (!h1 && !h2) return null;
  if (!h1 || !h2 || !s1 || !s2) return null;

  const T = (p: number[]) => applyTransform(torso, p[0], p[1]);
  const neck = T(rig.neck ?? [costume.hole.cx, costume.hole.cy + costume.hole.ry]);
  const shL = T(j.shoulderL);
  const shR = T(j.shoulderR);
  const hipL = T(j.hipL);
  const hipR = T(j.hipR);
  const knL = T(j.kneeL);
  const knR = T(j.kneeR);
  const hipMidRigid = mid(hipL, hipR);
  const shoulderW = Math.hypot(shR.x - shL.x, shR.y - shL.y);

  // 腰: 位置のずれ（上限あり）と傾きのずれ
  const [lh, rh] = h1.x < h2.x ? [h1, h2] : [h2, h1];
  const hipMidLive = mid(lh, rh);
  let dx = hipMidLive.x - hipMidRigid.x;
  let dy = hipMidLive.y - hipMidRigid.y;
  const len = Math.hypot(dx, dy);
  const maxLen = shoulderW * MAX_HIP_SHIFT;
  if (len > maxLen) {
    dx *= maxLen / len;
    dy *= maxLen / len;
  }
  const hipMid = { x: hipMidRigid.x + dx, y: hipMidRigid.y + dy };
  const tilt = clamp(wrap(angle(lh, rh) - angle(hipL, hipR)), MAX_HIP_TILT);
  const move = (p: Pt) => rotateAround({ x: p.x + dx, y: p.y + dy }, hipMid, tilt);

  // ひざ（スカート）: 太ももの向き（腰の中点→ひざの中点）に合わせて振る。長さは変えない
  let swing = tilt;
  const k1 = get(LM.kneeA);
  const k2 = get(LM.kneeB);
  if (k1 && k2) {
    const kneeMidLive = mid(k1, k2);
    swing = clamp(wrap(angle(hipMidLive, kneeMidLive) - angle(hipMidRigid, mid(knL, knR))), MAX_THIGH_SWING);
  }
  const swingKnee = (p: Pt) => rotateAround({ x: p.x + dx, y: p.y + dy }, hipMid, swing);

  return {
    src: [neck, shL, shR, hipL, hipR, knL, knR],
    dst: [neck, shL, shR, move(hipL), move(hipR), swingKnee(knL), swingKnee(knR)],
  };
}

/** 剛体 MLS で点 v を変形する（重みは距離の2乗の逆数） */
export function mlsRigid(vx: number, vy: number, p: Pt[], q: Pt[]): Pt {
  const n = p.length;
  let ws = 0;
  let psx = 0;
  let psy = 0;
  let qsx = 0;
  let qsy = 0;
  const w = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const dx = p[i].x - vx;
    const dy = p[i].y - vy;
    const d2 = dx * dx + dy * dy;
    if (d2 < 1e-6) return { x: q[i].x, y: q[i].y };
    w[i] = 1 / d2;
    ws += w[i];
    psx += w[i] * p[i].x;
    psy += w[i] * p[i].y;
    qsx += w[i] * q[i].x;
    qsy += w[i] * q[i].y;
  }
  psx /= ws;
  psy /= ws;
  qsx /= ws;
  qsy /= ws;
  // 最適な回転 = Σ w·conj(p̂)·q̂ の向き（2次元の剛体 MLS は複素数で表せる）
  let cr = 0;
  let ci = 0;
  for (let i = 0; i < n; i++) {
    const phx = p[i].x - psx;
    const phy = p[i].y - psy;
    const qhx = q[i].x - qsx;
    const qhy = q[i].y - qsy;
    cr += w[i] * (phx * qhx + phy * qhy);
    ci += w[i] * (phx * qhy - phy * qhx);
  }
  const m = Math.hypot(cr, ci) || 1;
  const rr = cr / m;
  const ri = ci / m;
  const ux = vx - psx;
  const uy = vy - psy;
  return { x: ux * rr - uy * ri + qsx, y: ux * ri + uy * rr + qsy };
}

/**
 * 前フレームとの補間。体が動いている間に基準（src）と移動先（dst）の補間がずれて
 * 歪まないよう、基準からの「ずれ」（dst - src）を補間する。
 */
export function lerpWarp(a: WarpSpec | null, b: WarpSpec | null, t: number): WarpSpec | null {
  if (!b) return null;
  if (!a || a.dst.length !== b.dst.length) return b;
  return {
    src: b.src,
    dst: b.dst.map((p, i) => {
      const ox = a.dst[i].x - a.src[i].x;
      const oy = a.dst[i].y - a.src[i].y;
      const nx = p.x - b.src[i].x;
      const ny = p.y - b.src[i].y;
      return { x: b.src[i].x + ox + (nx - ox) * t, y: b.src[i].y + oy + (ny - oy) * t };
    }),
  };
}
