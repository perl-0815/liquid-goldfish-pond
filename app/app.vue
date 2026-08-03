<script setup lang="ts">
// 通常の検索結果とSNS共有カードで紹介文がずれないよう、各メタタグから同じ文面を参照する。
const description = '金魚とレンズ。夏のチルクリッカー。'
const requestUrl = useRequestURL()
// 共有先がどのホストでも画像へ到達できるよう、実際のリクエスト元から絶対URLを作る。
const previewImageUrl = new URL('/og-image.png', requestUrl.origin).href

// JavaScriptを実行しないクローラーにも届くよう、NuxtのSSR段階で検索・共有用メタデータをheadへ出力する。
useSeoMeta({
  title: '水鏡の金魚',
  description,
  ogTitle: '水鏡の金魚',
  ogDescription: description,
  ogType: 'website',
  ogLocale: 'ja_JP',
  ogImage: previewImageUrl,
  ogImageWidth: 1200,
  ogImageHeight: 630,
  ogImageAlt: '砂の湖底を泳ぐ金魚と、光を屈折させるリキッドグラスのレンズ',
  twitterCard: 'summary_large_image',
  twitterTitle: '水鏡の金魚',
  twitterDescription: description,
  twitterImage: previewImageUrl
})

// manifest外でも参照されるfaviconとiOS固有のホーム画面表示は、文書のheadで明示する。
useHead({
  link: [
    // ユーザーが追加した原画を、そのままブラウザーのfaviconとして使う。
    { rel: 'icon', type: 'image/png', href: '/image.png' },
    { rel: 'apple-touch-icon', sizes: '180x180', href: '/apple-touch-icon.png' }
  ],
  meta: [
    { name: 'apple-mobile-web-app-capable', content: 'yes' },
    { name: 'apple-mobile-web-app-status-bar-style', content: 'black-translucent' },
    { name: 'apple-mobile-web-app-title', content: '水鏡の金魚' }
  ]
})
</script>

<template>
  <!-- PWAのmanifestをheadへ差し込み、インストール可能な作品として公開する。 -->
  <VitePwaManifest />
  <!-- クライアント専用の池を、余白のない単一作品として表示する。 -->
  <GoldfishPond />
</template>
