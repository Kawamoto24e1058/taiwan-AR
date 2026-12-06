import QRCode from 'qrcode';
import { INFO, type Slide } from './info-config';

const q = new URLSearchParams(location.search);
const $ = (id: string) => document.getElementById(id)!;
const base = import.meta.env.BASE_URL;
const seconds = Math.max(4, Number(q.get('sec') ?? INFO.seconds));

const qrSvg = (url: string) =>
  QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 2, color: { dark: '#1a1714', light: '#f3ede2' } });

$('club').textContent = INFO.clubName;

/* ---------- 右: いつでも読み取れる LINE・Instagram ---------- */
const follow = [
  { url: q.get('line') ?? INFO.line, name: 'LINE', note: '公式アカウント' },
  { url: q.get('ig') ?? INFO.instagram, name: 'Instagram', note: '制作の裏側も発信中' },
].filter((f) => f.url);

async function renderFollow(): Promise<void> {
  if (!follow.length) {
    $('follow').hidden = true;
    document.body.classList.add('no-follow');
    return;
  }
  for (const f of follow) {
    const li = document.createElement('li');
    const box = document.createElement('div');
    box.className = 'qr';
    box.innerHTML = await qrSvg(f.url);
    const name = document.createElement('p');
    name.className = 'name';
    name.innerHTML = `${f.name}<small>${f.note}</small>`;
    li.append(box, name);
    $('follow-list').append(li);
  }
}

/* ---------- 左: 自動で切り替わる活動紹介 ---------- */
const slides: Slide[] = INFO.slides;
const els: HTMLElement[] = [];

async function renderSlides(): Promise<void> {
  for (const [i, s] of slides.entries()) {
    const el = document.createElement('article');
    el.className = `slide${s.image ? ' has-image' : ''}${s.link ? ' has-link' : ''}`;
    el.hidden = i !== 0;
    const text = document.createElement('div');
    text.className = 'text';
    text.innerHTML = `<p class="label"></p><h1></h1><p class="body"></p>${s.zh ? '<p class="zh"></p>' : ''}`;
    text.querySelector('.label')!.textContent = s.label;
    text.querySelector('h1')!.textContent = s.title;
    text.querySelector('.body')!.textContent = s.body;
    if (s.zh) text.querySelector('.zh')!.textContent = s.zh;
    el.append(text);
    if (s.link) {
      const box = document.createElement('div');
      box.className = 'qr slide-qr';
      box.innerHTML = await qrSvg(s.link);
      text.append(box);
    }
    if (s.image) {
      const fig = document.createElement('figure');
      const img = document.createElement('img');
      img.src = `${base}${s.image}`;
      img.alt = '';
      fig.append(img);
      el.append(fig);
    }
    $('slides').append(el);
    els.push(el);
  }
}

let index = 0;
let startedAt = performance.now();
function go(n: number): void {
  els[index].hidden = true;
  index = (n + els.length) % els.length;
  els[index].hidden = false;
  startedAt = performance.now();
  $('counter').textContent = `${String(index + 1).padStart(2, '0')} / ${String(els.length).padStart(2, '0')}`;
}
function loop(): void {
  requestAnimationFrame(loop);
  if (els.length < 2) return;
  const r = (performance.now() - startedAt) / (seconds * 1000);
  ($('progress') as HTMLElement).style.width = `${Math.min(100, r * 100)}%`;
  if (r >= 1) go(index + 1);
}

// ←→ キーで手動送り（スタッフ用）
window.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowRight') go(index + 1);
  if (e.key === 'ArrowLeft') go(index - 1);
});

// 画面が消えないように（対応ブラウザのみ）
const lock = () =>
  (navigator as Navigator & { wakeLock?: { request(t: 'screen'): Promise<unknown> } }).wakeLock?.request('screen').catch(() => undefined);
void lock();
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && void lock());

// マウスを動かさなければカーソルを隠す
let idle = 0;
window.addEventListener('pointermove', () => {
  document.body.classList.remove('idle');
  clearTimeout(idle);
  idle = window.setTimeout(() => document.body.classList.add('idle'), 3000);
});

void (async () => {
  await Promise.all([renderFollow(), renderSlides()]);
  go(0);
  loop();
})();
