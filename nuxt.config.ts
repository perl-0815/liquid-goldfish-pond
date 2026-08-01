// WebGL作品のため開発ツールは無効化し、画面と同じ砂色をブラウザーUIへ伝える。
export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  devtools: { enabled: false },
  app: {
    head: {
      title: '水鏡の金魚',
      htmlAttrs: { lang: 'ja' },
      meta: [
        {
          name: 'description',
          content: 'リキッドグラスのレンズで、水面の金魚と遊ぶメディアアート。'
        },
        {
          name: 'theme-color',
          content: '#856138'
        }
      ]
    }
  }
})
