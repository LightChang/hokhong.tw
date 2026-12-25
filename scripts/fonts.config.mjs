// 自架中文字型設定（流程見 font-subset.mjs）。只有粗體大標（粗細 800 以上）自架，其他粗細用系統字：
// dummy 是一個不含任何字的宣告，粗細 799 以下的字選到它就往下一個字型（系統字）找，不會被迫用成粗體。
// 母檔：Noto Sans TC 粗細 900（OFL 1.1，授權全文 public/fonts/），從 google/fonts 的 ttf 留 Big5 範圍約 1.6 萬字。
export default {
  families: [{
    name: 'Hokhong Heavy',
    dummy: '100 799',
    faces: [
      { id: 'hokhong-heavy', weight: '800 900', min: 800, source: '../assets/fonts/noto-sans-tc-900.woff2', preload: true, coreSize: 200 },
    ],
  }],
  fallback: 'var(--font-system)',
};
