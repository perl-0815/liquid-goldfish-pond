// ビルドごとにHTMLシェルの版を変え、公開後も古い作品画面を残さない。
const pwaShellRevision = new Date().toISOString()

// WebGL作品のため開発ツールは無効化し、PWAとして池を端末へ持ち出せるようにする。
export default defineNuxtConfig({
  // Nuxtの将来の既定値変更に影響されないよう、この日付時点の互換動作へ固定する。
  compatibilityDate: '2025-07-15',
  devtools: { enabled: false },
  modules: ['@vite-pwa/nuxt'],
  pwa: {
    // 更新版が公開されたときは、次回起動を待たず安全にキャッシュを入れ替える。
    registerType: 'autoUpdate',
    includeAssets: [
      'image.png',
      'apple-touch-icon.png',
      'pwa-192.png',
      'pwa-512.png'
    ],
    manifest: {
      // 起動先と制御範囲をサイト直下に揃え、どの画面から追加しても同じアプリとして扱う。
      id: '/',
      name: '水鏡の金魚',
      short_name: '水鏡の金魚',
      description: '金魚とレンズ。夏のチルクリッカー。',
      lang: 'ja',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      orientation: 'any',
      // スプラッシュ画面から作品背景へ切り替わる際の色差を抑える。
      background_color: '#856138',
      theme_color: '#856138',
      categories: ['entertainment'],
      icons: [
        {
          src: '/pwa-192.png',
          sizes: '192x192',
          type: 'image/png',
          purpose: 'any'
        },
        {
          src: '/pwa-512.png',
          sizes: '512x512',
          type: 'image/png',
          purpose: 'any'
        },
        // 端末側で安全領域に合わせて切り抜けるよう、マスク対応アイコンも提供する。
        {
          src: '/pwa-512.png',
          sizes: '512x512',
          type: 'image/png',
          purpose: 'maskable'
        }
      ]
    },
    workbox: {
      // Three.js本体と画像も事前保存し、インストール後は通信なしで遊べるようにする。
      globPatterns: ['**/*.{js,css,html,ico,png,svg,webmanifest}'],
      // SSRのトップページもインストール時に取得し、完全オフラインの起動先にする。
      additionalManifestEntries: [{ url: '/', revision: pwaShellRevision }],
      // 未保存のURLへ直接移動した場合も、キャッシュ済みの作品シェルから起動する。
      navigateFallback: '/',
      // 古いWorkboxが作成した互換性のないprecacheを削除し、端末ストレージに残さない。
      cleanupOutdatedCaches: true
    }
  },
  app: {
    head: {
      // 全ページ共通のSSR headとして、既定タイトル・文書言語・ブラウザーUI色を定義する。
      title: '水鏡の金魚',
      htmlAttrs: { lang: 'ja' },
      meta: [
        {
          name: 'theme-color',
          content: '#856138'
        }
      ]
    }
  }
})
