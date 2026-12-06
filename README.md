# 台湾原住民族衣装 バーチャル試着

QRコードから開くWebアプリ。カメラに映った人の顔と骨格を検出し、衣装を体に合わせて重ねて、撮影・保存・共有する。映像と画像は端末内でのみ処理し、サーバーへ送信しない。

- 本番URL: https://taiwan-ar.vercel.app （QR: `docs/qr-taiwan-ar.png`）
- 調整用: `https://taiwan-ar.vercel.app/?debug` で、検出した骨格と骨格検出1回の処理時間を表示する
- 会場の案内画面（Mac 本体の画面）: `https://taiwan-ar.vercel.app/info`
  - 左: テック部の活動紹介が自動で切り替わるスライド（既定 12 秒、`?sec=秒数`、←→ キーで手動送り）。右: 公式LINE・Instagram のQRを常時表示
  - 内容はすべて `src/info-config.ts`（写真は `public/info/` に置く）。LINE・Instagram は `/info?line=...&ig=...` でも指定でき、未設定なら右の列ごと隠す
- 会場モニター用: `https://taiwan-ar.vercel.app/display`（PC＋Webカメラ＋モニター、Chrome で F11 全画面。`?display` でも可）
  - C キー: カメラ選択（Mac 内蔵、iPhone の連係カメラ、USB Webカメラ、Android の Camo/DroidCam など）。選んだカメラは次回も使い、後から接続されたら自動で切り替える。見つからなければ既定のカメラ
  - M キー: 左右反転のオン・オフ（設定は保存）
  - 骨格検出は高精度な full モデルを GPU で使う（使えなければ lite / CPU に切り替え）。モニター用ページでは骨格の線や処理時間は表示しない（確認はスマホ用ページの `?debug` で）
  - 撮影・保存ボタンなし（会場PCに写真を残さない）。左に案内と衣装、右に「スマホでも試せます」のQR（?src=venue）
  - 衣装は 40 秒ごとに自動で切り替え（`&rotate=秒数`、`&rotate=0` で止める）。クリックまたは 1〜3 キー、←→ キーでも切り替え
  - 画面が消えないようにし（Wake Lock）、マウスを 3 秒動かさないとカーソルを隠す
  - 縦置きモニター（横幅が足りない画面）では案内を隠して映像を大きく表示
  - 映像は 16:9 で画面いっぱい（横長の PC カメラをそのまま使い、複数人が並べる）。左上にイベント名の1行、右下に小さなQRだけを重ねる
  - 複数人（最大4人）にそれぞれ衣装を着せる。モニター表示では一人ずつ違う衣装、スマホでは全員同じ衣装

## 機能

| 機能 | 内容 |
|---|---|
| 言語 | 日本語／繁体字中国語 |
| 衣装 | 3種類（アミ族・ブヌン族・パイワン族。AIで作成した絵） |
| 追従 | 最大4人まで、一人ずつ追従（後ろに小さく映る人は除外）。頭飾り＝顔と両耳、上半身＝両肩、袖＝上腕・前腕、脚＝すね。全衣装で体幹（上衣・スカート）を体の曲がりに合わせて変形（WebGL、使えない端末は変形なし）。人が映っている間だけ衣装を表示 |
| 大きさ | 横は肩幅×1.35（少し大きめ。頭飾りの大きさ以上）、縦は胴・腕・すねの長さ（横の0.9〜1.4倍に制限）。頭飾りは顔と両耳の間隔のうち大きい方×1.25 |
| カメラ | 前面／背面の切り替え（前面のみ左右反転、保存も見たまま） |
| 写真モード | カメラが使えない場合に写真を撮る・選ぶ。1本指で移動、2本指で拡大縮小 |
| 画質 | 衣装画像は超解像（Real-ESRGAN x4plus）で4倍→2倍に縮小した高解像度版。部品ごとに切り抜き（3衣装で約1MB）。WebGL2 のミップマップで縮小時のギザギザを抑制。保存画像は 1620×2430px |
| 保存・共有 | Web Share API（非対応端末はダウンロード） |
| 通信対策 | 「はじめる」でモデルを先読み。Service Worker で WASM・モデル・衣装画像をキャッシュ |
| アプリ内ブラウザ | LINE は外部ブラウザへ切り替え、その他は注意を表示 |

## 要項書からの変更点

| 項目 | 要項書 | 現在 | 理由 |
|---|---|---|---|
| 位置合わせ | 来場者が手動で合わせる（顔認識は対象外） | 顔・骨格を検出して自動で合わせる | 依頼者の希望（腕の動きにも合わせる） |
| 配信 | Cloudflare Pages | Vercel（Hobby） | この環境から Cloudflare へデプロイできなかったため。**Hobby は非商用のみ**。報酬のある案件なら Cloudflare か有料プランへ移す（`wrangler.jsonc` は用意済み） |
| 初回の通信量 | 5MB以内 | 約8MB（うち骨格検出モデル約5MB） | 腕の追従に必要。読み込み中は顔だけで追従する |

## 開発

```bash
npm install
npm run dev      # 実機でカメラを使うには HTTPS が必要
npm run build    # 型チェック + dist/ 出力（prebuild で MediaPipe の WASM を public/ にコピー）
```

`claude/trusting-gates-fqmta0` へ push すると Vercel が自動で本番デプロイする（Framework=Vite / Build=`npm run build` / Output=`dist`）。

## 衣装の追加手順

1. 顔なしマネキン・正面・腕を体から少し離した姿勢・白背景の下絵（1024×1536 など 2:3）を用意し、`assets-src/` に置く
2. 背景・顔・肌（腕・手・首・脚）・靴を透過する

   ```bash
   python3 scripts/process_costume.py assets-src/<下絵> public/costumes/<名前>.webp <顔の内側の点x,y> --skin R,G,B --cut-below Y --erase x0,y0,x1,y1
   ```

   座標は入力画像のもの。出力の `suggested anchor` を `costumes.json` の `face` に使う
3. 部品に分ける（定義例: `assets-src/costume2-parts.json`）

   ```bash
   python3 scripts/split_parts.py public/costumes/<名前>.webp public/costumes/<名前>/ assets-src/<名前>-parts.json
   ```

   高解像度版: 下絵を超解像で4倍にしてから下絵の2倍の大きさに縮小し、`process_costume.py` に `--hires <画像> --out-scale 2` を付ける（座標の指定は下絵のまま）。`split_parts.py` は部品を切り抜き、置く範囲を `rects.json` に出す
4. `public/costumes/costumes.json` に関節の座標（1080×1620 上）と部品（`rect` は rects.json の値）を登録する。`warp: true` で体幹を曲げる。`published: false` で非表示
5. 衣装画像の形式を変えたら `public/sw.js` の `CACHE` の番号を上げる

## 構成

| パス | 役割 |
|---|---|
| `src/main.ts` | 画面遷移、追従ループ、写真モード、撮影 |
| `src/tracker.ts` | 顔検出。骨格があれば頭の周りだけを拡大して検出（衣装の模様の誤検出対策） |
| `src/pose.ts` | 骨格検出。重い端末では数フレームに1回に間引く |
| `src/rig.ts` | 部品ごとの配置の計算と描画 |
| `src/geometry.ts` | 座標変換（プレビューと保存画像で共通） |
| `public/sw.js` | キャッシュ |
| `docs/` | 衣装の調査メモ、QRコード |

## 未確定・要確認

- 3衣装とも部族名・各部の名称が未確定（`docs/costume1-research.md`, `docs/costume2-3-research.md`）。公開前に監修者の確認が必要
- AIで下絵を作ることの依頼元の許可
- イベント名・ハッシュタグ（`src/config.ts` は仮）
- 繁体字の文言の確認
