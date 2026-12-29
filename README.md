# Font x ShuffleSnap

[fontsnap.mugisus.me](https://fontsnap.mugisus.me/) — Google Fonts を対象とした、ShuffleSnap による二次元フォント探索 Web アプリケーション。

## 主な特徴

- **特徴量・クラスタリング・配置パイプライン** (`src/pipeline/`):
  - ウェイト別（100–900）の FontCLIP (ViT-B/32) 公式 4 行パングラム画像 (`"The quick\nbrown fox\njumps over\nthe lazy dog"`) から 512 次元埋め込みと 35 O'Donovan 属性を事前計算
  - Complete-Linkage AHC（z-scoring、単位直径スケーリング、`distanceThreshold = 0.25`）と `culori` による JzCzhz クラスタ色
  - Style-Hinted UMAP（Z-score 標準化、PCA + スタイル方位コンパスによるウォームスタート、線形減衰ソフトアンカー、直交 Procrustes 整列）+ ShuffleSnap（arXiv:2612.06808、strided windowed exact LAP）によるウェイト別（100–900）2 次元グリッド配置
- **WebGL2 高速レンダリング**:
  - インスタンシング 1 ドローコール描画 + デュアル解像度（128px 常駐ベース + 256px 拡大ハイレゾ）`R8` `TEXTURE_2D_ARRAY` アトラス
  - マウスホイール / トラックパッド 2 本指パン / ピンチズーム判別ヒューリスティック
  - Web Worker でのデータセット取得・索引構築、IndexedDB キャッシュ、Google Fonts CSS2 のビューポート遅延読み込み

## 開発

Node.js 24 と pnpm を使用します。

```sh
pnpm install
pnpm dev
```

- `pnpm check`: TypeScript 型チェック・Oxlint・Oxfmt の一括確認
- `pnpm build`: 本番ビルド (`dist/`)
- `pnpm precompute`: Google Fonts メタデータと実グリフからのデータセット事前計算 (`public/data/fonts.json`)
- `pnpm evaluate`: グリッド配置のオフライン評価と 35 属性 PCA の検証（保存済みマップのみ採点する場合は `--mode=saved`、詳細は [docs/layout-evaluation.md](./docs/layout-evaluation.md)）

## 公開

`main` に push すると、Cloudflare Workers Builds が `pnpm run build` と `pnpm exec wrangler deploy` を順に実行して [fontsnap.mugisus.me](https://fontsnap.mugisus.me/) へデプロイします。設定は [wrangler.jsonc](./wrangler.jsonc) にあります。
