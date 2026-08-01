// ビルドごとにHTMLシェルの版を変え、公開後も古い作品画面を残さない。
const pwaShellRevision = new Date().toISOString()

// WebGL作品のため開発ツールは無効化し、PWAとして池を端末へ持ち出せるようにする。
export default defineNuxtConfig({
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
      id: '/',
      name: '水鏡の金魚',
      short_name: '水鏡の金魚',
      description: '金魚とレンズ。夏のチルクリッカー。',
      lang: 'ja',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      orientation: 'any',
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
      navigateFallback: '/',
      cleanupOutdatedCaches: true
    }
  },
  app: {
    head: {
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
