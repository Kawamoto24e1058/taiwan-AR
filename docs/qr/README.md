# QRコード（印刷・告知用）

| ファイル | URL | 使う場所 |
|---|---|---|
| qr-flyer.svg / .png | https://taiwan-ar.vercel.app/?src=flyer | 手渡しのチラシ |
| qr-sns.svg / .png | https://taiwan-ar.vercel.app/?src=sns | SNS告知画像 |
| qr-venue.svg / .png | https://taiwan-ar.vercel.app/?src=venue | 会場の掲示・展示台 |

- 誤り訂正レベル H（約30%が欠けても読める）。中央に小さなロゴを重ねる余地あり（QRの幅の20%以内）
- 印刷は SVG を推奨（拡大しても劣化しない）。PNG は 2400px
- 印刷サイズの目安: チラシ 25mm 角以上、ポスター 60mm 角以上。周囲に白い余白（QRの幅の約1割）を残す
- 色を変える場合は、濃い色（墨など）× 明るい背景にする。反転（白いQR）や薄い色は読めない端末がある
- `?src=` は配布場所の区別用。現在は集計していない（集計するには Vercel Web Analytics 等の導入が必要）
- 本番URLを変える場合（Cloudflare へ移すなど）は作り直しが必要。印刷前に URL を確定すること
