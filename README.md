# 家族向け1週間食事予定管理アプリ

LINE（LIFF）上から、家族4〜5人の1週間分の昼食・夕食の要否を直感的に登録・共有できるアプリです。

## 主な仕様

- **デフォルトは「要（〇）」**: 不要な枠だけタップして「不要（×）」に切り替えます。
- **自分の列のみ編集可能**: ログイン中の自分の列だけタップでき、他メンバーの列は閲覧専用です。
- **過去日は閲覧専用**: JST基準で昨日以前の日付は誤タップ防止のため変更できません。
- **楽観的UI & 連打制御**: タップ直後に表示と合計人数を即更新し、通信失敗時は自動で元に戻します。
- **当日変更のまとめ通知 & 月間100通上限ガード**: 当日分の変更だけを5〜10分おきにまとめて「要」の家族へ通知し、誤タップで元に戻した場合は通知しません。
- **週次リマインド & 自動掃除**: GAS の時間主導トリガーで週1回の通知送信と過去月データの削除を行います。

## ディレクトリ構成

```text
family-meal-app/
├── docs/                  # GitHub Pages 公開ルート
│   ├── index.html         # LIFFアプリ本体
│   ├── style.css          # スマホ縦画面最適化スタイル
│   ├── app.js             # LIFF初期化・UI描画・楽観的UI・API通信
│   └── config.js          # LIFF_ID / GAS_API_URL（公開設定）
├── gas/
│   └── Code.gs            # GASバックエンド（API・週次通知・過去データ掃除）
├── family_meal_app_spec.md
└── README.md
```

---

## 1. ローカルでの動作確認（モックモード）

ビルド不要です。`docs/` を任意の静的サーバーで配信し、`?mock=1` を付けてブラウザで開くと、LIFF認証やGASなしで家族4人分のダミーデータによる全操作を確認できます。

```powershell
# 例: Python がある場合
python -m http.server 8080 -d docs
```

- 通常確認: `http://localhost:8080/?mock=1`
- 通信エラー時のロールバック確認: `http://localhost:8080/?mock=1&mockError=1`

---

## 2. セットアップ・デプロイ手順

### 2-1. Google スプレッドシートの準備

1. 新規スプレッドシートを作成し、URL の `/d/【ここ】/edit` から **スプレッドシートID** を控えます。
2. シート作成は手動でも、後述の GAS 関数 `initializeSheets()` を1回実行するだけでも自動で作成されます。
   - `users` シート: `line_user_id` | `display_name` | `sort_order` | `is_active`
   - `exceptions` シート: `date` | `meal_type` | `line_user_id` | `updated_at`
   - `pending_notifications` シート（当日変更通知の仮記録用・未作成でも自動作成されます）: `date` | `meal_type` | `changed_by_user_id` | `initial_needed` | `latest_needed` | `updated_at`

### 2-2. GAS バックエンドの設置・デプロイ

1. [Google Apps Script](https://script.google.com/) で新規プロジェクトを作成します。
2. `gas/Code.gs` の内容をエディタに貼り付けて保存します。
3. **プロジェクトの設定 ＞ スクリプト プロパティ** に以下を登録します（フロントエンドには絶対に記載しないでください）。

   | プロパティ名 | 内容 |
   | :--- | :--- |
   | `SPREADSHEET_ID` | スプレッドシートのID |
   | `LINE_CHANNEL_ID` | **LINEログインチャネル** のチャネルID（`idToken` 検証用） |
   | `LINE_CHANNEL_ACCESS_TOKEN` | **Messaging APIチャネル** のチャネルアクセストークン（週次通知用） |
   | `LIFF_URL` | （任意）週次通知の本文に含める LIFF URL（例: `https://liff.line.me/2013443110-yYsLKzH7`） |

4. エディタ上部の関数選択から `initializeSheets` を選んで **実行** し、シートのヘッダーを作成します（権限承認画面が出たら許可してください）。
5. 右上の **デプロイ ＞ 新しいデプロイ** をクリックします。
   - 種類: **ウェブアプリ**
   - 次のユーザーとして実行: **自分**
   - アクセスできるユーザー: **全員**
6. 発行された **ウェブアプリのURL**（`https://script.google.com/macros/s/.../exec`）をコピーします。

### 2-3. GAS 定期実行トリガーの設定

GAS の左メニュー「トリガー」から以下3つを追加します。

1. **当日変更のまとめ通知**: 関数 `flushPendingNotifications` / 時間主導型 / 分ベースのタイマー / 5分おき（または10分おき）
2. **週次リマインド**: 関数 `sendWeeklyReminder` / 時間主導型 / 週ベースのタイマー / 毎週月曜 朝7〜8時など
3. **過去データ掃除**: 関数 `cleanupOldExceptions` / 時間主導型 / 月ベースのタイマー / 毎月1日 午前3〜4時など

### 2-4. フロントエンド設定と GitHub Pages 公開

1. `docs/config.js` の `GAS_API_URL` を、手順 2-2 で発行されたウェブアプリのURLに差し替えます。
2. GitHub リポジトリへプッシュします。
3. GitHub リポジトリの **Settings ＞ Pages** で Source を **Deploy from a branch**、Branch を `main`、フォルダを `/docs` に設定して公開します。
4. LINE Developers の LIFF 設定で、エンドポイントURLに GitHub Pages の公開URLを設定します。

---

## 3. 運用メモ

- **表示名・並び順の変更**: 初回アクセス時に `users` シートへ自動登録されます。登録後に `display_name`（例：「父」「母」）や `sort_order` をスプレッドシート上で手動編集しても、次回アクセス時に上書きされることはありません。
- **メンバーの非表示**: `users` シートの `is_active` を `FALSE` にすると、画面表示および通知の対象から除外されます。
- **当日変更通知の時間帯フィルタ**: `gas/Code.gs` 上部の `NOTIFY_START_HOUR = { lunch: 0, dinner: 0 }` を変更すると、「昼は10時以降・夕は15時以降のみ通知」といった調整ができます。
- **月間上限ガード**: 当日変更通知は月間100通（スクリプトプロパティ `MONTHLY_PUSH_MONTH` / `MONTHLY_PUSH_COUNT` で自動管理）を超えると自動スキップされます。週次リマインド（`sendWeeklyReminder`）はスキップせず送信し、通数のみカウントに加算されます。
