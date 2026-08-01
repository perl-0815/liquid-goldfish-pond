# Liquid Goldfish Pond

Three.js のシェーダーで描く、リキッドグラス越しの金魚池です。砂の湖底、水面の屈折、有限速度で広がる波紋、群泳する金魚、クリック時の光粒をすべてリアルタイム生成します。

## 起動

```bash
npm install
npm run dev
```

本番ビルドは `npm run build`、型検査は `npm run typecheck` で実行できます。

## 操作

- マウス、タッチ、スタイラスでリキッドグラスを移動
- 金魚をクリックまたはタップして加点（赤: 1点、黒: 5点）
- キーボードでは矢印キーで移動し、Enter または Space で選択

画像素材には依存せず、Nuxt・Vue・Three.jsだけで構成しています。
