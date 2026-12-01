/** イベント固有の設定。依頼元から確定情報をもらったら差し替える。 */
export const EVENT = {
  /** TODO: 依頼元に確認（イベント名） */
  name: 'EVENT NAME',
  /** TODO: 依頼元に確認（ハッシュタグ） */
  hashtags: ['#TaiwanCostumeTryOn'],
  /** 座標の基準となる画面サイズ（2:3）。衣装の関節の座標もこの大きさで書く */
  outputWidth: 1080,
  outputHeight: 1620,
  /** 描画・保存の倍率。保存画像は 1620x2430px になる（座標の基準は変えずに細かく描く） */
  renderScale: 1.5,
  jpegQuality: 0.9,
} as const;
