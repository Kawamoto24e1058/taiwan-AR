"""衣装レイヤー（1080x1620 RGBA）を、骨格追従用の部品に分ける。

部品は同じ 1080x1620 のキャンバスのまま書き出す（座標系を共通にするため）。
袖は「多角形の範囲内」かつ「白・灰色（彩度が低い）」の画素だけを切り出し、
上に重なる房飾り（色の付いた画素）は上半身側に残す。

"gap": [x0, dir] を指定すると、各行で x0 から dir（+1=右、-1=左）の向きに進み、最初に透明に
なった位置で切る（袖と胴体の間のすき間で分けるため）。x0 が透明な行やすき間が無い行は、下に袖が
あれば下の行の位置を使い、無ければ何も切り出さない。

衣装レイヤーが 1080x1620 より大きい（高解像度版）場合、部品の座標は 1080x1620 のまま指定し、
内部で倍率をかける。部品は透明でない範囲だけに切り抜いて書き出し、その範囲（1080x1620 の座標）を
rects.json に出力する（costumes.json の parts[].rect に使う。GPU のメモリを節約するため）。

使い方: python3 scripts/split_parts.py <衣装レイヤー.webp> <出力ディレクトリ> <部品定義.json>
"""
import json
import os
import sys
from PIL import Image, ImageChops, ImageDraw


def poly_mask(size, poly):
    m = Image.new("L", size, 0)
    ImageDraw.Draw(m).polygon([tuple(p) for p in poly], fill=255)
    return m


def gap_mask(alpha: Image.Image, poly, x0: int, direction: int) -> Image.Image:
    """多角形の範囲内で、各行の x0 から direction の向きに最初の透明画素までを残すマスク"""
    w, h = alpha.size
    px = alpha.load()
    ys = [p[1] for p in poly]
    y0, y1 = max(0, min(ys)), min(h - 1, max(ys))
    xs = [p[0] for p in poly]
    limit = max(xs) if direction > 0 else min(xs)
    cut = {}
    for y in range(y0, y1 + 1):
        # 開始位置が透明な行（肩の丸みの外、袖口より下）は境目なし
        if px[x0, y] < 20:
            cut[y] = None
            continue
        x = x0
        found = None
        while (x < limit if direction > 0 else x > limit):
            if px[x, y] < 20:
                found = x
                break
            x += direction
        # 胴体とつながっていて、すき間が無い行（肩・上腕）は多角形の端で切る
        cut[y] = found if found is not None else limit
    # 境目なしの行: 下に袖がある（肩の近く、脇の下で胴体とつながる行）なら下の行の境目を使い、
    # 下に袖が無い（袖口より下）なら何も切り出さない
    empty = min(xs) if direction > 0 else max(xs)
    nxt = None
    for y in range(y1, y0 - 1, -1):
        if cut[y] is None:
            cut[y] = nxt if nxt is not None else empty
        else:
            nxt = cut[y]
    m = Image.new("L", (w, h), 0)
    d = ImageDraw.Draw(m)
    for y in range(y0, y1 + 1):
        a, b = (min(xs), cut[y]) if direction > 0 else (cut[y], max(xs))
        d.line([(a, y), (b, y)], fill=255)
    return m


def low_saturation_mask(img: Image.Image, max_sat: int) -> Image.Image:
    hsv = img.convert("RGB").convert("HSV")
    _, s, _ = hsv.split()
    return s.point(lambda v: 255 if v <= max_sat else 0)


def main(src: str, outdir: str, spec_path: str) -> None:
    img = Image.open(src).convert("RGBA")
    spec = json.load(open(spec_path))
    os.makedirs(outdir, exist_ok=True)
    sc = img.width / 1080
    for part in spec["parts"]:
        if "polygon" in part:
            part["polygon"] = [[round(x * sc), round(y * sc)] for x, y in part["polygon"]]
        if "gap" in part:
            part["gap"] = [round(part["gap"][0] * sc), part["gap"][1]]
    rects = {}
    alpha = img.getchannel("A")
    remaining = Image.new("L", img.size, 255)  # まだどの部品にも割り当てていない画素
    for part in spec["parts"]:
        if part.get("rest"):
            m = remaining
        else:
            m = poly_mask(img.size, part["polygon"])
            if "gap" in part:
                m = ImageChops.multiply(m, gap_mask(alpha, part["polygon"], part["gap"][0], part["gap"][1]))
            if "maxSaturation" in part:
                m = ImageChops.multiply(m, low_saturation_mask(img, part["maxSaturation"]))
            m = ImageChops.multiply(m, remaining)
        remaining = ImageChops.subtract(remaining, m)
        out = img.copy()
        out.putalpha(ImageChops.multiply(alpha, m))
        bb = out.getchannel("A").point(lambda v: 255 if v > 4 else 0).getbbox()
        if bb:
            # 縁のぼかしが切れないよう少し余白を付け、1080x1620 の座標で割り切れる位置にそろえる
            step = max(1, round(sc))
            x0 = max(0, (bb[0] - 4 * step) // step * step)
            y0 = max(0, (bb[1] - 4 * step) // step * step)
            x1 = min(img.width, -(-(bb[2] + 4 * step) // step) * step)
            y1 = min(img.height, -(-(bb[3] + 4 * step) // step) * step)
            out = out.crop((x0, y0, x1, y1))
            rects[part["id"]] = [x0 / sc, y0 / sc, (x1 - x0) / sc, (y1 - y0) / sc]
        path = os.path.join(outdir, f"{part['id']}.webp")
        out.save(path, "WEBP", quality=88, method=6)
        print(part["id"], out.size, os.path.getsize(path), "bytes")
    with open(os.path.join(outdir, "rects.json"), "w") as f:
        json.dump(rects, f, indent=1)


if __name__ == "__main__":
    main(*sys.argv[1:4])
