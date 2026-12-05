import { applyTransform } from './geometry';
import type { Bone, BoneTransforms } from './rig';
import { mlsRigid, type WarpSpec } from './warp';

/**
 * 衣装を WebGL で描く。体幹は網目（メッシュ）に分けて MLS で曲げ、他の部品は板のまま置く。
 * WebGL が使えない端末では create() が null を返すので、呼び出し側は Canvas 2D で描く。
 */
const GRID_X = 30;
const GRID_Y = 45;

const VS = `
attribute vec2 aPos;
attribute vec2 aUV;
uniform vec2 uSize;
varying vec2 vUV;
void main() {
  vec2 c = aPos / uSize * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
  vUV = aUV;
}`;
const FS = `
precision mediump float;
uniform sampler2D uTex;
varying vec2 vUV;
void main() { gl_FragColor = texture2D(uTex, vUV); }`;

export interface Part {
  bone: Bone;
  img: HTMLImageElement;
  /** 画像を置く範囲 [x, y, 幅, 高さ]（ステージ座標）。省略時は全面 */
  rect?: [number, number, number, number];
}

/** 1人分の描画内容 */
export interface RenderItem {
  parts: Part[];
  bones: BoneTransforms;
  warp: WarpSpec | null;
}

interface GLPart {
  bone: Bone;
  tex: WebGLTexture;
  rect: [number, number, number, number];
}

export class CostumeRenderer {
  private gl: WebGLRenderingContext;
  private prog: WebGLProgram;
  private posBuf: WebGLBuffer;
  private uvBuf: WebGLBuffer;
  private idxBuf: WebGLBuffer;
  private texCache = new WeakMap<HTMLImageElement, WebGLTexture>();
  private gridUV: Float32Array;
  private gridIdx: Uint16Array;
  private quadIdx = new Uint16Array([0, 1, 2, 2, 1, 3]);
  private quadUV = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);

  private constructor(
    readonly canvas: HTMLCanvasElement,
    gl: WebGLRenderingContext,
    private w: number,
    private h: number,
  ) {
    this.gl = gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('link');
    this.prog = prog;
    this.posBuf = gl.createBuffer()!;
    this.uvBuf = gl.createBuffer()!;
    this.idxBuf = gl.createBuffer()!;

    // 網目の UV と三角形（共通）
    const uv: number[] = [];
    for (let y = 0; y <= GRID_Y; y++) for (let x = 0; x <= GRID_X; x++) uv.push(x / GRID_X, y / GRID_Y);
    this.gridUV = new Float32Array(uv);
    const idx: number[] = [];
    for (let y = 0; y < GRID_Y; y++)
      for (let x = 0; x < GRID_X; x++) {
        const a = y * (GRID_X + 1) + x;
        idx.push(a, a + 1, a + GRID_X + 1, a + GRID_X + 1, a + 1, a + GRID_X + 2);
      }
    this.gridIdx = new Uint16Array(idx);

    gl.useProgram(prog);
    gl.uniform2f(gl.getUniformLocation(prog, 'uSize'), w, h);
    gl.enable(gl.BLEND);
    // 乗算済みアルファで合成（縁がにじまないように）
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  }

  static create(canvas: HTMLCanvasElement, w: number, h: number): CostumeRenderer | null {
    try {
      const opts = { premultipliedAlpha: true, preserveDrawingBuffer: true, antialias: true };
      // WebGL2 なら縮小時にミップマップが使える（全身を写したときの模様のギザギザ・ちらつき防止）
      const gl = (canvas.getContext('webgl2', opts) as WebGLRenderingContext | null) ?? (canvas.getContext('webgl', opts) as WebGLRenderingContext | null);
      if (!gl) return null;
      return new CostumeRenderer(canvas, gl, w, h);
    } catch (e) {
      console.warn('WebGL renderer unavailable', e);
      return null;
    }
  }

  /** 部品画像をテクスチャにする（一度作ったものは使い回す） */
  private toGL(parts: Part[]): GLPart[] {
    const gl = this.gl;
    return parts.map((p) => {
      let tex = this.texCache.get(p.img);
      if (!tex) {
        tex = gl.createTexture()!;
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, p.img);
        const isGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
        if (isGL2) gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, isGL2 ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
        const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
        if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        this.texCache.set(p.img, tex);
      }
      return { bone: p.bone, tex, rect: p.rect ?? [0, 0, this.w, this.h] };
    });
  }

  clear(): void {
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** 人数分の衣装を、渡された順（奥の人から）に描く。各衣装は部品を下から順に描き、warp があれば体幹を曲げる */
  render(items: RenderItem[]): void {
    this.clear();
    for (const it of items) this.drawOne(this.toGL(it.parts), it.bones, it.warp);
  }

  private drawOne(parts: GLPart[], bones: BoneTransforms, warp: WarpSpec | null): void {
    const gl = this.gl;
    const aPos = gl.getAttribLocation(this.prog, 'aPos');
    const aUV = gl.getAttribLocation(this.prog, 'aUV');
    for (const part of parts) {
      const t = bones[part.bone];
      const [rx, ry, rw, rh] = part.rect;
      let pos: Float32Array;
      let uv: Float32Array;
      let idx: Uint16Array;
      if (part.bone === 'torso' && warp) {
        pos = new Float32Array(this.gridUV.length);
        for (let i = 0; i < this.gridUV.length; i += 2) {
          const s = applyTransform(t, rx + this.gridUV[i] * rw, ry + this.gridUV[i + 1] * rh);
          const d = mlsRigid(s.x, s.y, warp.src, warp.dst);
          pos[i] = d.x;
          pos[i + 1] = d.y;
        }
        uv = this.gridUV;
        idx = this.gridIdx;
      } else {
        const c = [applyTransform(t, rx, ry), applyTransform(t, rx + rw, ry), applyTransform(t, rx, ry + rh), applyTransform(t, rx + rw, ry + rh)];
        pos = new Float32Array(c.flatMap((p) => [p.x, p.y]));
        uv = this.quadUV;
        idx = this.quadIdx;
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, pos, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuf);
      gl.bufferData(gl.ARRAY_BUFFER, uv, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(aUV);
      gl.vertexAttribPointer(aUV, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.DYNAMIC_DRAW);
      gl.bindTexture(gl.TEXTURE_2D, part.tex);
      gl.drawElements(gl.TRIANGLES, idx.length, gl.UNSIGNED_SHORT, 0);
    }
  }
}
