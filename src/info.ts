import QRCode from 'qrcode';
import { INFO } from './info-config';

const q = new URLSearchParams(location.search);
const links = [
  { key: 'line', url: q.get('line') ?? INFO.line, title: 'LINE', sub: '公式アカウントで最新情報を', zh: '官方 LINE', cls: 'line' },
  { key: 'ig', url: q.get('ig') ?? INFO.instagram, title: 'Instagram', sub: '制作の裏側を発信中', zh: '官方 Instagram', cls: 'ig' },
  { key: 'try', url: q.get('try') ?? INFO.tryOn, title: 'スマホで試着', sub: '撮って保存、そのままシェア', zh: '用手機試穿・拍照', cls: 'try' },
].filter((l) => l.url);

const club = q.get('club') ?? INFO.clubName;
document.getElementById('club')!.textContent = club;
document.getElementById('club-zh')!.textContent = club;

const cards = document.getElementById('cards')!;
async function render(): Promise<void> {
for (const l of links) {
  const li = document.createElement('li');
  li.className = `item ${l.cls}`;
  const no = document.createElement('span');
  no.className = 'no';
  no.textContent = String(links.indexOf(l) + 1).padStart(2, '0');
  const h = document.createElement('h2');
  h.textContent = l.title;
  const p = document.createElement('p');
  p.className = 'sub';
  p.textContent = l.sub;
  const zh = document.createElement('p');
  zh.className = 'zh';
  zh.textContent = l.zh;
  const box = document.createElement('div');
  box.className = 'qr';
  // 読み取りやすいよう、誤り訂正は中程度・余白は標準。紙の色に合わせて墨色で刷る
  box.innerHTML = await QRCode.toString(l.url, { type: 'svg', errorCorrectionLevel: 'M', margin: 2, color: { dark: '#1a1714', light: '#f3ede2' } });
  li.append(no, h, p, zh, box);
  cards.append(li);
}
}
void render();
document.body.dataset.count = String(links.length);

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
