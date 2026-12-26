# 家族向け1週間食事予定管理アプリ 仕様書

本ドキュメントは、Antigravity CLI (`agy`) による実装を前提とした要件定義・基本設計書である。

## 1. プロジェクト概要

- **目的**: 家族4〜5人（iPhone / Android 混在）の1週間分の昼食・夕食の要否を、LINE上から直感的に登録・共有する。
- **運用前提**:
  - 料理担当者は固定せず、その日食べる人の誰かが作るため、**入力画面上で家族全員の予定と合計人数を一覧表示**する。
  - デフォルト状態は**「要」**とし、不要な日だけオフにする（最小操作で運用する）。
  - ステータスは**「要 / 不要」の2択**のみ（メモ欄なし）。
  - 編集できるのは**ログイン中の自分の列のみ**（他メンバーの列は閲覧専用）。
  - 当日変更の即時通知は行わず、週1回の定期アナウンスのみ送信する（LINE公式アカウント無料枠 月200通以内に余裕で収める）。

## 2. 技術スタック・ディレクトリ構成

- **フロントエンド**: 素の HTML / CSS / JavaScript（ビルド不要、外部依存は LIFF SDK CDN のみ）
- **バックエンド**: Google Apps Script (`gas/Code.gs`)
- **データベース**: Google スプレッドシート（2シート構成）
- **ホスティング**: GitHub Pages（または Cloudflare Pages）等の無料静的ホスティング

### 推奨ディレクトリ構成

```text
family-meal-app/
├── docs/                  # 静的サイト公開用ディレクトリ（GitHub Pages公開ルート）
│   ├── index.html         # LIFFアプリ本体HTML
│   ├── style.css          # スマホ縦画面最適化スタイル
│   ├── app.js             # LIFF初期化・UI描画・楽観的UI・API通信
│   └── config.js          # LIFF_ID / GAS_API_URL（公開設定）
├── gas/
│   └── Code.gs            # GASバックエンド（API・週次通知・過去データ掃除）
└── README.md              # ローカル確認・デプロイ手順メモ
```

> **セキュリティ注意**: `LINE_CHANNEL_ACCESS_TOKEN`、`LINE_CHANNEL_ID`、`SPREADSHEET_ID` は必ず **GAS のスクリプトプロパティ**に保存し、フロントエンドのファイルには絶対に含めないこと。

## 3. データベース設計（Googleスプレッドシート）

1つのスプレッドシート内に以下の2シートを作成する。

### 3.1 `users` シート

| 列 | カラム名 | 型 | 説明 |
| :--- | :--- | :--- | :--- |
| A | `line_user_id` | string | LINE ユーザーID（主キー、`idToken` 検証後の `sub`） |
| B | `display_name` | string | 画面表示名（初回登録時のみ LINE 表示名を設定） |
| C | `sort_order` | number | 列の表示順（昇順、初回登録時は最大値 + 1） |
| D | `is_active` | boolean | 有効フラグ（`TRUE` のメンバーのみ画面表示・通知対象） |

- **重要ルール**: 既存ユーザーがアクセスした際、スプレッドシート側で手動編集された `display_name`（例：「父」「母」）や `sort_order` を**絶対に上書きしない**こと。

### 3.2 `exceptions` シート

| 列 | カラム名 | 型 | 説明 |
| :--- | :--- | :--- | :--- |
| A | `date` | string | 日付（`YYYY-MM-DD` 形式、JST基準） |
| B | `meal_type` | string | `"lunch"` または `"dinner"` |
| C | `line_user_id` | string | LINE ユーザーID |
| D | `updated_at` | string | 更新日時（ISO 8601 形式、JST） |

- **疎なデータモデル**: **「不要」の枠のみ**行を保持する。該当行が存在しない場合は「要」とみなす。「要」に戻した場合は該当行を削除する。
- **複合一意キー**: `(date, meal_type, line_user_id)`。重複行を作らないこと。

## 4. バックエンドAPI仕様（`gas/Code.gs`）

### 4.1 スクリプトプロパティ（環境変数）

GAS の「プロジェクトの設定 ＞ スクリプト プロパティ」に以下を設定して読み込む。

- `SPREADSHEET_ID`: 対象スプレッドシートのID
- `LINE_CHANNEL_ID`: **LINEログインチャネル**のチャネルID（`idToken` 検証用）
- `LINE_CHANNEL_ACCESS_TOKEN`: **Messaging APIチャネル**のチャネルアクセストークン（週次通知送信用）

### 4.2 エンドポイント統一仕様

- `idToken` をURLクエリに含めず、かつ GAS 特有の CORS プリフライトを回避するため、**取得・更新ともに `doPost(e)` を使用し、フロントエンドからは `Content-Type: text/plain` の JSON 文字列で送信する**。
- すべてのリクエストで受け取った `idToken` を `https://api.line.me/oauth2/v2.1/verify` に POST して検証し、`sub`（`line_user_id`）と `name`（表示名）を取得する。検証失敗時はエラーを返す。
- スプレッドシートへの書き込み時は `LockService.getScriptLock().waitLock(10000)` を用いて同時編集の競合を防止し、`finally` ブロックで必ず `releaseLock()` する。

### 4.3 アクション一覧

#### 1) 指定週のデータ取得 (`action: "getWeek"`)

- **リクエスト**:
  ```json
  {
    "action": "getWeek",
    "idToken": "<LIFFから取得したIDトークン>",
    "startDate": "2026-12-28",
    "endDate": "2027-01-03"
  }
  ```
- **処理**:
  1. `idToken` を検証し、`sub` と `name` を取得。
  2. `users` シートに `sub` が存在しなければ、ロックを取得して新規行を追加（`display_name = name`, `sort_order = 既存最大値 + 1`, `is_active = true`）。
  3. `users` シートから `is_active === true` の行を `sort_order` 昇順で取得。
  4. `exceptions` シートから `startDate <= date <= endDate` の行を抽出（日付セルが Date オブジェクト化されている場合は `Utilities.formatDate(val, "Asia/Tokyo", "yyyy-MM-dd")` で正規化すること）。
- **レスポンス**:
  ```json
  {
    "ok": true,
    "currentUserId": "Uxxxxxxxx",
    "users": [
      { "lineUserId": "Uxxxxxxxx", "displayName": "父", "sortOrder": 1 }
    ],
    "exceptions": [
      { "date": "2026-12-29", "mealType": "dinner", "lineUserId": "Uxxxxxxxx" }
    ]
  }
  ```

#### 2) 食事予定の更新 (`action: "setMealStatus"`)

- **リクエスト**:
  ```json
  {
    "action": "setMealStatus",
    "idToken": "<LIFFから取得したIDトークン>",
    "date": "2026-12-29",
    "mealType": "dinner",
    "needed": false
  }
  ```
- **バリデーション**:
  - `date` が `YYYY-MM-DD` 形式であること。
  - `mealType` が `"lunch"` または `"dinner"` であること。
  - `needed` が boolean であること。
  - 対象ユーザーは**必ず `idToken` 検証結果の `sub` のみ**とし、クライアントから他人の `lineUserId` を指定できない仕様にする。
- **処理**:
  1. ロックを取得。
  2. `exceptions` シートから `(date, mealType, sub)` に一致する行を検索。
  3. `needed === false`（不要）の場合：一致行がなければ末尾に1行追加（日付は文字列として保存されるよう先頭に `'` を付与するか書式をプレーンテキストに設定）。
  4. `needed === true`（要）の場合：一致行があればすべて削除（下から削除）。
- **レスポンス**:
  ```json
  {
    "ok": true,
    "date": "2026-12-29",
    "mealType": "dinner",
    "needed": false,
    "updatedAt": "2026-12-26T18:30:00+09:00"
  }
  ```

#### 3) 共通エラーレスポンス

```json
{
  "ok": false,
  "errorCode": "INVALID_TOKEN",
  "message": "認証に失敗しました。画面を開き直してください。"
}
```

### 4.4 定期実行関数（GAS時間主導トリガー用）

1. **`sendWeeklyReminder()`**（毎週月曜朝トリガー想定・変更容易）
   - `users` シートの `is_active === true` の全 `line_user_id` を収集。
   - Messaging API の Multicast エンドポイント（`https://api.line.me/v2/bot/message/multicast`）へ1リクエストで送信。
   - メッセージ本文例：「今週・来週で昼食や夕食が不要な日がある人は、メニューの「食事予定」から入力してください！」
2. **`cleanupOldExceptions()`**（月1回トリガー想定）
   - JST基準で「今月1日」より古い日付の行を `exceptions` シートから削除（ロック使用）。

## 5. フロントエンドUI/UX仕様（`docs/`）

### 5.1 認証・初期化フロー

1. LIFF SDK (`https://static.line-scdn.net/liff/edge/2/sdk.js`) を読み込み、`liff.init({ liffId: CONFIG.LIFF_ID })` を実行。
2. 未ログインの場合は `liff.login()` を実行。
3. `liff.getIDToken()` でトークンを取得し、今週（月曜〜日曜）の `getWeek` を呼び出してテーブルを描画。
4. PCブラウザ等での開発・動作確認用に、`?mock=1` クエリ付与時は LIFF をスキップしてダミーデータ（家族4人分）で全操作を確認できるモックモードを実装する。

### 5.2 レイアウト・デザイン要件

- **モバイルファースト**: スマホ縦画面（360px〜430px幅）で横スクロールなし（または最小限）で全員分が見渡せるコンパクトなグリッド設計。
- **ヘッダー**:
  - 週切替ナビ：`＜ 前週` ｜ `MM/DD(月)〜MM/DD(日)` ｜ `次週 ＞`
  - 補助アクション：`今週へ戻る` ボタン、`更新（再読み込み）` ボタン、右上に控えめな保存ステータス表示（`保存中...` / `保存済み`）。
- **テーブル構造**:
  - 縦軸：月曜〜日曜の7日間 × 昼・夕の14行（例：`12/28(月) 昼`, `夕`）。
  - 横軸：`日付/枠` | `計`（要の合計人数） | `メンバー1` | `メンバー2` | ...（4〜5人）。
  - **当日ハイライト**: JST基準で今日の日付に該当する行を背景色や左ボーダーで強調。
  - **自分の列の強調**: `currentUserId` に一致する列のヘッダーとセルを淡いアクセントカラーで区別し、ボタンとしてタップ可能にする（タップ領域は最低 40×40px 以上）。他メンバーの列は操作不可（閲覧専用）。
  - **ステータス表現**:
    - `要`：`〇`（視認性の高い緑/ティール系）
    - `不要`：`×`（控えめなグレー系）

### 5.3 楽観的UI・エラー処理・連打制御

- 自分のセルをタップした瞬間に、ローカル状態・セル表示（`〇 ⇄ ×`）・該当行の合計人数を即座に更新する。
- 同一セルの保存リクエスト実行中はそのセルをロック（連打防止・半透明または軽いローディング表現）し、完了後に解除する。
- API通信が失敗した場合（ネットワーク切断、`ok: false` 等）は、対象セルの表示と合計人数を**元の状態にロールバック**し、画面上部に分かりやすいエラートーストを表示する。
- 週を切り替えた際、未完了の通信が古い週の表示を壊さないよう、週キー単位で状態を管理する。

## 6. 受入テストチェックリスト

- [ ] 初回LIFF起動で `users` シートに自動登録され、シート側で `display_name` を変更しても次回アクセス時に上書きされないこと
- [ ] 自分の列のみタップでき、他メンバーの列は変更できないこと
- [ ] タップ直後に表示と合計人数が即更新され、画面リロード後もスプレッドシートの内容と一致すること
- [ ] 前週・今週・次週・翌々週の切替と先取り登録が正しく動作すること
- [ ] オフライン時やAPIエラー時に元の状態へロールバックされ、エラー表示が出ること
- [ ] 複数人が同時タップしても `exceptions` シートに重複行や破損が発生しないこと
- [ ] `sendWeeklyReminder()` で有効ユーザー全員にLINEメッセージが届くこと
- [ ] `cleanupOldExceptions()` で過去月の不要レコードのみ削除されること
