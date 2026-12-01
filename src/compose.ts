import { EVENT } from './config';
import { coverRect, RENDER_SCALE, STAGE_H, STAGE_W } from './geometry';

/** カメラ映像の現在フレーム（または写真）と衣装レイヤーを合成した Canvas を返す */
export function composeFrame(
  frame: { el: CanvasImageSource; width: number; height: number },
  /** プレビューと同じく左右反転して描く（前面カメラのみ。決定事項: 見たまま保存） */
  mirror: boolean,
  /** 衣装を描く（プレビューと同じ描画処理を使う） */
  drawOverlay: (ctx: CanvasRenderingContext2D) => void,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(STAGE_W * RENDER_SCALE);
  canvas.height = Math.round(STAGE_H * RENDER_SCALE);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D context unavailable');

  const r = coverRect(frame.width, frame.height);
  ctx.save();
  // 以降はすべて STAGE_W×STAGE_H の座標で描く
  ctx.scale(RENDER_SCALE, RENDER_SCALE);
  if (mirror) {
    ctx.translate(STAGE_W, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(frame.el, r.x, r.y, r.w, r.h);
  ctx.restore();

  // 衣装はキャンバスの画素座標で描く（drawOverlay 側で倍率を扱う）
  drawOverlay(ctx);
  return canvas;
}

export function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('toBlob failed'))),
      'image/jpeg',
      EVENT.jpegQuality,
    );
  });
}
