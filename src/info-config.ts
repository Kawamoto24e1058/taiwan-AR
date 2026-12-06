/**
 * 会場の案内画面（/info）の内容。ここを書き換えるだけで反映される。
 * - 活動の写真は public/info/ に置き、image に 'info/ファイル名' と書く（無くても表示できる）
 * - link を書くと、そのスライドにも QR を出す（作品の URL など）
 * - LINE・Instagram の URL は、/info?line=...&ig=... でも上書きできる。未設定のものは出さない
 */
export interface Slide {
  /** 小さな見出し（例: 'ACTIVITY 01'、'ABOUT'） */
  label: string;
  title: string;
  body: string;
  /** 繁体字の一言（任意） */
  zh?: string;
  image?: string;
  link?: string;
}

export const INFO = {
  clubName: 'テック部',
  /** TODO: 公式 LINE・Instagram の URL */
  line: '',
  instagram: '',
  /** 1枚のスライドを表示する秒数（/info?sec=15 でも変更可） */
  seconds: 12,
  /** TODO: テック部から届いた文章に差し替える（下は仮の文章） */
  slides: [
    {
      label: 'ABOUT',
      title: 'テック部',
      body: '（仮）ここにテック部の紹介文が入ります。どんな人が集まって、何をつくっているのかを2〜3行で。',
      zh: '（暫定）社團介紹',
    },
    {
      label: 'ACTIVITY 01',
      title: '伝統衣装 試着体験',
      body: 'いま隣のモニターで体験できるこのAR。スマホのカメラに映るだけで、衣装が体に合わせて重なります。',
      zh: '這個 AR 試穿體驗也是我們做的',
      link: 'https://taiwan-ar.vercel.app/?src=info',
    },
    {
      label: 'ACTIVITY 02',
      title: '（仮）活動名',
      body: '（仮）活動の説明が入ります。',
    },
    {
      label: 'ACTIVITY 03',
      title: '（仮）活動名',
      body: '（仮）活動の説明が入ります。',
    },
  ] as Slide[],
};
