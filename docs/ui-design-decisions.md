# UI / メニュー設計の判断ログ

FontSnap の View Options メニュー・アイコン・表示挙動について検討した案、採用・不採用の判断、および所感のまとめ。

---

## 1. View Options メニュー構成とコントロール選定

対象: [src/components/ViewOptionsMenu.tsx](../src/components/ViewOptionsMenu.tsx)

### 最終構成（セクションの島分け）

1. **レイアウト設定**: `Dock side`（4 択 `ToggleGroup`: left / bottom / right / hidden）
   - `Toolbar` が OFF のときのみ、下に `Preview text` と `Weight` を展開
2. **マップ描画設定**: `ShuffleSnap`（`Switch`）＋ `Fisheye`（`Switch`）
3. **画面クローム / 表示モード**: `Toolbar`（`Switch`）＋ `Fullscreen`（アクションボタン）

> **`ShuffleSnap` / `Fisheye` と `Toolbar` は別の島に分ける**
> どちらも Switch だが、「マップの描画・操作設定（`ShuffleSnap` / `Fisheye`）」と「画面構成・表示モード（`Toolbar` / `Fullscreen`）」で役割が異なるため、区切り線で分離して `Toolbar` は `Fullscreen` のすぐ上に配置する。`ShuffleSnap` を OFF にするとセルがクラスタ色の小円へ縮小して UMAP 座標へ移動し、`Fisheye` は ON 時（グリッドセルの拡大）と OFF 時（選択中・キーボード／タッチフォーカス点の周辺だけを正円のまま放射状に押し広げ、マウスホバーには追従しない）の両方で有効にできる。

### 通過した検討と決定

#### `Toolbar`：アクションボタン vs Switch

- **初期判断（一度据え置き）**:
  - トップバーの表示切替はヘッダー消失・トリガーボタンのフローティング化・メニュー内容の変化を伴うため、「アクションが発生するか否か」という尺度では `Fullscreen` と同じボタン（`Hide top bar` / `Show top bar`、押すとメニューを閉じる）の方が自然ではないかと一度据え置いた。
- **再検討・最終採用（Switch）**:
  - 実際に Switch を試したところ、**メニューを開いたまま `Toolbar` を OFF にすると、その場で `Preview text` と `Weight` が現れて「隠してもここで操作できる」ことが即座に伝わる**のが大きかった。
  - `Hide / Show ...` の動的ラベルより、固定ラベル `Toolbar` ＋右端 Switch の方が一覧性が高く、全体のデザインリズムも整うため Switch を採用。

#### `Toolbar` のラベルと ON/OFF 方向

- **ラベル**: `Top bar`（位置ベース）より、プレビュー入力とウェイト切替という操作ツール群を正確に表す **`Toolbar`** を採用（`Header` や `Controls` よりアプリ UI として自然）。
- **ON/OFF 方向**: **ON ＝ 表示 / OFF ＝ 非表示** に統一。
  - `Hide toolbar` のように「隠す側を true」にする否定ラベルは二重否定になり迷うため不採用。
  - `Fisheye`（ON ＝ 有効・デフォルト ON）とも意味が揃う。

#### `Zen mode` の検討（不採用）

- Dock パネルと Toolbar を一括で隠す `Zen mode`（肯定モード名なら「隠す＝ON」が成立する）も検討した。
- ただし `Dock side`（hidden）や `Toolbar` と状態が絡み合って複雑になりやすく、初見での分かりにくさや「パネルだけ／ツールバーだけ隠す」部分切替のしにくさも出るため見送り。独立した 3 項目（`Dock side` / `Toolbar` / `Fullscreen`）のシンプルさを優先した。

#### Switch と Checkbox の混在（不採用）

- `Toolbar` を Checkbox にする案も考えたが、同じメニュー内で Switch と Checkbox が隣接・混在すると視線と操作語彙が散らかる。
- `Fisheye`・`Toolbar` はどちらも切り替えた瞬間にリアルタイム反映される設定のため、Switch に統一する方が自然。

#### `Fullscreen`：Switch vs アクションボタン（ボタン維持）

- ブラウザ / OS レベルの画面モード遷移であり、実行直後にメニューを閉じるべき操作（開いたまま残ると邪魔だが、`Fullscreen` の Switch だけ押すと閉じるようにすると他の Switch と挙動が矛盾する）。
- `Esc` などアプリ外から解除される点・ブラウザ制約で失敗しうる点も踏まえ、Switch にはせず `Fullscreen` / `Exit fullscreen` のアクションボタンを維持。

---

## 2. アイコン設計と選定

対象: [src/components/ui/icons.tsx](../src/components/ui/icons.tsx)

### 基本方針

- アプリ全体が `border-radius: 0`・1px 黒線のシャープなモノクロ設計。
- 当初はすべて手書きインライン SVG だったが、線幅のブレや `App.tsx` / `FontSpecimen.tsx` 間の重複（`Download`・`×`）があったため監査を実施。
- 角丸・丸端ベースの Lucide / Tabler / Phosphor ではなく、スイスデザイン直系・16px グリッド最適化・Apache 2.0 の **IBM Carbon Icons**（`unplugin-icons` + `@iconify-json/carbon`）をベースに採用（VS Code Codicons / Material Symbols Sharp / TDesign / Streamline Sharp 等と比較の上で選定）。
- 機能コンポーネント側で `~icons/carbon/*` と自作 SVG が混在しないよう、`src/components/ui/icons.tsx` に全アイコンを集約した。

### 各アイコンの判断

| 箇所                               | 採用アイコン                                       | 判断・所感                                                                                                                                                                                                           |
| ---------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| メニュー（`⋮`）                    | Carbon `overflow-menu-vertical`                    | 標準的でクッキリ                                                                                                                                                                                                     |
| Dock side（左 / 下 / 右 / 非表示） | 自作（Carbon 32×32・2px 準拠、**角丸ゼロ**）       | Carbon 標準 `open-panel-filled-*` は外枠 4 隅に `r=2` の角丸が入っており四角いボタン内で丸く見えたため、外枠角丸を除去した角 0 バージョンを採用                                                                      |
| ShuffleSnap                        | Carbon `shuffle`                                   | ShuffleSnap の名前・概念と直接一致し、16px でも明快に判別できる標準アイコンを採用                                                                                                                                    |
| Fisheye                            | 自作（**3×3 魚眼グリッド**、32×32・2px・角丸ゼロ） | `center-circle`（クロスヘア）は従来の二重丸より遠く、`aperture`（絞り）や `recording`（二重丸）とも比較した結果、FontSnap のグリッド膨張そのものを表す 3×3 魚眼グリッドが一番しっくり来た                            |
| Toolbar                            | Carbon `up-to-top`（固定）                         | `bottom-panel-close-filled`（反転）は 16px で情報過多だった。上バー線＋シェブロンの `up-to-top` がシンプルでかっこよく、横バー単体の自作案と比較してもこちらを維持。シンプルさのため ON/OFF でアイコンを変化させない |
| Fullscreen / Exit                  | Carbon `maximize` / `minimize`                     | 直角・鋭角でデザインの雰囲気と一致                                                                                                                                                                                   |
| Google Fonts リンク                | Carbon `wikis`（ワイヤーフレーム地球儀）           | 外部リンク矢印（`launch`）より従来の地球儀モチーフの方が好みとの判断で Carbon の `wikis` を採用                                                                                                                      |
| Download / Close                   | Carbon `download` / `close`                        | 共通化して重複と `viewBox` のズレを解消                                                                                                                                                                              |

---

## 3. 描画・レイアウト・構成の判断

### 魚眼圧縮セルでのフォントサンプルサイズ下限

- 対象: [src/canvas/webglShaders.ts](../src/canvas/webglShaders.ts)
- 魚眼の周辺（圧縮リング）でセルの幅・高さが元の 1x サイズ（`cellPx`）より小さくなっても、**フォントサンプル自体の描画サイズは 1x 未満に縮小しない**（`glyphBoxPx = max(max(cellPx, 4.0), min(spanX, spanY))`）。
- 拡大領域では従来通りセルに追従して大きくなり、圧縮領域では 1x の可読性を保ったままセル境界で自然にクリップされる。

### History テキストのディセンダ保護

- 対象: [src/components/FontSpecimen.tsx](../src/components/FontSpecimen.tsx)
- `truncate`（`overflow: hidden`）＋ `leading-[1.2]` だと上下もクリップされ、ディセンダやアセンダの深い書体が欠けていた。
- `overflow-x-clip overflow-y-visible text-ellipsis whitespace-nowrap` ＋ `leading-[1.25]` に変更し、横の `...` 省略を維持しつつ上下の欠けを解消した。

### コンポーネント分割

- `src/App.tsx`（約 760 行）に UI・状態・アイコン・履歴操作が集中していたため、以下に分割して `App.tsx` を 160 行前後の合成レイヤーに整理した：
  - `src/types/layout.ts` / `src/state/layoutState.ts`: Dock・Toolbar・Fullscreen・Fisheye のレイアウト状態
  - `src/components/ui/icons.tsx`: 全アイコンの集約
  - `src/components/WeightSelector.tsx`: トップバーと Popover で二重実装していたウェイト選択を Kobalte `ToggleGroup` に統一
  - `src/components/TopBar.tsx` / `ViewOptionsMenu.tsx` / `DockPanel.tsx` / `HistoryPanel.tsx`
