/**
 * 家族向け1週間食事予定管理アプリ - Google Apps Script バックエンド
 *
 * 必要なスクリプトプロパティ:
 * - SPREADSHEET_ID            : 対象スプレッドシートのID
 * - LINE_CHANNEL_ID           : LINEログインチャネルのチャネルID（idToken検証用）
 * - LINE_CHANNEL_ACCESS_TOKEN : Messaging APIチャネルのチャネルアクセストークン（通知送信用）
 * - LIFF_URL                  : (任意) 週次通知テキストに含めるLIFFアプリのURL
 *
 * 自動管理されるスクリプトプロパティ（月間上限ガード用）:
 * - MONTHLY_PUSH_MONTH        : カウント対象月（YYYY-MM、JST）
 * - MONTHLY_PUSH_COUNT        : 当月の送信通数（整数）
 */

const TIMEZONE = 'Asia/Tokyo';
const USERS_SHEET_NAME = 'users';
const EXCEPTIONS_SHEET_NAME = 'exceptions';
const PENDING_NOTIFICATIONS_SHEET_NAME = 'pending_notifications';
const LOCK_TIMEOUT_MS = 10000;

// 当日変更通知の月間上限ガード（週次通知は止めずにカウント加算のみ行う）
const MONTHLY_PUSH_LIMIT = 100;

// 当日変更通知の時間帯フィルタ（JSTの時・0〜23）
// 例: 昼は10時以降・夕は15時以降のみ通知したい場合は { lunch: 10, dinner: 15 } に変更
const NOTIFY_START_HOUR = {
  lunch: 0,
  dinner: 0,
};

const PROP_MONTHLY_PUSH_MONTH = 'MONTHLY_PUSH_MONTH';
const PROP_MONTHLY_PUSH_COUNT = 'MONTHLY_PUSH_COUNT';

/**
 * 初回セットアップ用: users / exceptions / pending_notifications シートとヘッダー行を作成する。
 * GASエディタから手動実行しても、すでにシートがある場合は上書きしない。
 */
function initializeSheets() {
  const ss = getSpreadsheet_();

  let usersSheet = ss.getSheetByName(USERS_SHEET_NAME);
  if (!usersSheet) {
    usersSheet = ss.insertSheet(USERS_SHEET_NAME);
    usersSheet.appendRow(['line_user_id', 'display_name', 'sort_order', 'is_active']);
    usersSheet.setFrozenRows(1);
  }

  let exceptionsSheet = ss.getSheetByName(EXCEPTIONS_SHEET_NAME);
  if (!exceptionsSheet) {
    exceptionsSheet = ss.insertSheet(EXCEPTIONS_SHEET_NAME);
    exceptionsSheet.appendRow(['date', 'meal_type', 'line_user_id', 'updated_at']);
    exceptionsSheet.setFrozenRows(1);
  }

  getOrCreatePendingNotificationsSheet_(ss);
}

/**
 * Webアプリ POST エンドポイント
 * フロントエンドからは CORS プリフライト回避のため Content-Type: text/plain の JSON 文字列で送信される。
 */
function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonError_('INVALID_REQUEST', 'リクエストボディが空です。');
    }

    let payload;
    try {
      payload = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return jsonError_('INVALID_JSON', 'JSONの解析に失敗しました。');
    }

    const action = payload.action;
    const idToken = payload.idToken;

    if (!action || typeof action !== 'string') {
      return jsonError_('INVALID_ACTION', 'actionが指定されていません。');
    }

    // すべてのリクエストで idToken を検証
    const verifiedUser = verifyLineIdToken_(idToken);
    if (!verifiedUser) {
      return jsonError_('INVALID_TOKEN', '認証に失敗しました。画面を開き直してください。');
    }

    if (action === 'getWeek') {
      return handleGetWeek_(payload, verifiedUser);
    }
    if (action === 'setMealStatus') {
      return handleSetMealStatus_(payload, verifiedUser);
    }

    return jsonError_('UNKNOWN_ACTION', '未対応のactionです: ' + action);
  } catch (err) {
    console.error('doPost error:', err);
    return jsonError_('INTERNAL_ERROR', 'サーバーエラーが発生しました。しばらくしてからお試しください。');
  }
}

/**
 * 指定週のデータ取得 (action: "getWeek")
 */
function handleGetWeek_(payload, verifiedUser) {
  const startDate = payload.startDate;
  const endDate = payload.endDate;

  if (!isValidDateString_(startDate) || !isValidDateString_(endDate)) {
    return jsonError_('INVALID_DATE_RANGE', '日付の形式が正しくありません（YYYY-MM-DD）。');
  }
  if (startDate > endDate) {
    return jsonError_('INVALID_DATE_RANGE', '開始日が終了日より後になっています。');
  }

  const ss = getSpreadsheet_();
  const usersSheet = getRequiredSheet_(ss, USERS_SHEET_NAME);
  const exceptionsSheet = getRequiredSheet_(ss, EXCEPTIONS_SHEET_NAME);

  // 未登録ユーザーであればロックを取得して新規登録（既存ユーザーのdisplay_name/sort_orderは絶対に上書きしない）
  ensureUserRegistered_(usersSheet, verifiedUser.sub, verifiedUser.name);

  // アクティブユーザー一覧を sort_order 昇順で取得
  const users = getActiveUsers_(usersSheet);

  // 指定期間の exceptions を抽出
  const exceptions = getExceptionsInRange_(exceptionsSheet, startDate, endDate);

  return jsonResponse_({
    ok: true,
    currentUserId: verifiedUser.sub,
    users: users,
    exceptions: exceptions,
  });
}

/**
 * 食事予定の更新 (action: "setMealStatus")
 */
function handleSetMealStatus_(payload, verifiedUser) {
  const date = payload.date;
  const mealType = payload.mealType;
  const needed = payload.needed;

  if (!isValidDateString_(date)) {
    return jsonError_('INVALID_DATE', '日付の形式が正しくありません（YYYY-MM-DD）。');
  }
  if (mealType !== 'lunch' && mealType !== 'dinner') {
    return jsonError_('INVALID_MEAL_TYPE', 'mealTypeは "lunch" または "dinner" を指定してください。');
  }
  if (typeof needed !== 'boolean') {
    return jsonError_('INVALID_NEEDED', 'neededは真偽値で指定してください。');
  }

  // JST基準で昨日以前（過去日）の更新は拒否
  const todayStr = getTodayJstString_();
  if (date < todayStr) {
    return jsonError_('PAST_DATE_NOT_ALLOWED', '過去の日付の予定は変更できません。');
  }

  const ss = getSpreadsheet_();
  const exceptionsSheet = getRequiredSheet_(ss, EXCEPTIONS_SHEET_NAME);
  const targetUserId = verifiedUser.sub;
  const updatedAt = getNowJstIsoString_();

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(LOCK_TIMEOUT_MS);

    const lastRow = exceptionsSheet.getLastRow();
    const matchedRowIndices = [];

    if (lastRow >= 2) {
      const values = exceptionsSheet.getRange(2, 1, lastRow - 1, 3).getValues();
      for (let i = 0; i < values.length; i++) {
        const rowDate = normalizeDateCell_(values[i][0]);
        const rowMealType = String(values[i][1] || '').trim();
        const rowUserId = String(values[i][2] || '').trim();
        if (rowDate === date && rowMealType === mealType && rowUserId === targetUserId) {
          matchedRowIndices.push(i + 2); // 1-indexed sheet row
        }
      }
    }

    const initialNeeded = matchedRowIndices.length === 0;

    if (needed === false) {
      // 不要: 一致行がなければ末尾に追加（先頭にシングルクォートを付けてプレーンテキストとして保存）
      if (matchedRowIndices.length === 0) {
        exceptionsSheet.appendRow(["'" + date, mealType, targetUserId, updatedAt]);
      } else if (matchedRowIndices.length > 1) {
        // 万一重複行があれば1行だけ残して削除
        for (let i = matchedRowIndices.length - 1; i >= 1; i--) {
          exceptionsSheet.deleteRow(matchedRowIndices[i]);
        }
      }
    } else {
      // 要: 一致行があれば下からすべて削除
      for (let i = matchedRowIndices.length - 1; i >= 0; i--) {
        exceptionsSheet.deleteRow(matchedRowIndices[i]);
      }
    }

    // JST基準で当日分の変更、かつ通知対象時間帯であれば pending_notifications へ仮記録
    if (date === todayStr && isWithinNotifyHour_(mealType)) {
      recordPendingNotification_(ss, date, mealType, targetUserId, initialNeeded, needed, updatedAt);
    }

    return jsonResponse_({
      ok: true,
      date: date,
      mealType: mealType,
      needed: needed,
      updatedAt: updatedAt,
    });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 週次リマインド送信（GAS 時間主導トリガー: 毎週月曜朝を想定）
 */
function sendWeeklyReminder() {
  const token = getScriptProperty_('LINE_CHANNEL_ACCESS_TOKEN');
  const liffUrl = getOptionalScriptProperty_('LIFF_URL');
  const ss = getSpreadsheet_();
  const usersSheet = getRequiredSheet_(ss, USERS_SHEET_NAME);

  const activeUsers = getActiveUsers_(usersSheet);
  const userIds = activeUsers.map(function (u) { return u.lineUserId; }).filter(Boolean);

  if (userIds.length === 0) {
    console.log('sendWeeklyReminder: 送信対象のアクティブユーザーがいません。');
    return;
  }

  let text = '今週・来週で昼食や夕食が不要な日がある人は、メニューの「食事予定」から入力してください！';
  if (liffUrl) {
    text = '今週・来週で昼食や夕食が不要な日がある人は、こちらから入力してください！\n' + liffUrl;
  }

  // Messaging API multicast は1リクエスト最大500件
  // 週次リマインドは上限ガードで止めずに送信し、送信人数分を月間カウントに加算する
  sendLineMulticast_(token, userIds, text);

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(LOCK_TIMEOUT_MS);
    incrementMonthlyPushCount_(getCurrentJstMonthString_(), userIds.length);
  } finally {
    lock.releaseLock();
  }

  console.log('sendWeeklyReminder: ' + userIds.length + '人に送信しました。');
}

/**
 * 当日変更のまとめ通知送信（GAS 時間主導トリガー: 5分または10分おき実行を想定）
 * - initial_needed === latest_needed の誤タップ戻しは通知せず削除
 * - 当日以外の古い未処理行は通知せず削除
 * - 変更が確定した枠で現在「要」になっている他の有効ユーザーへまとめて送信
 * - 月間送信通数が MONTHLY_PUSH_LIMIT (100通) を超える場合は送信スキップ（行は削除）
 */
function flushPendingNotifications() {
  const ss = getSpreadsheet_();
  const pendingSheet = ss.getSheetByName(PENDING_NOTIFICATIONS_SHEET_NAME);
  if (!pendingSheet) {
    return;
  }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(LOCK_TIMEOUT_MS);

    const lastRow = pendingSheet.getLastRow();
    if (lastRow < 2) {
      return;
    }

    const todayStr = getTodayJstString_();
    const values = pendingSheet.getRange(2, 1, lastRow - 1, 6).getValues();
    const confirmedChanges = [];

    for (let i = 0; i < values.length; i++) {
      const rowDate = normalizeDateCell_(values[i][0]);
      const mealType = String(values[i][1] || '').trim();
      const changedByUserId = String(values[i][2] || '').trim();
      const initialNeeded = parseBooleanCell_(values[i][3]);
      const latestNeeded = parseBooleanCell_(values[i][4]);

      if (!rowDate || (mealType !== 'lunch' && mealType !== 'dinner') || !changedByUserId) {
        continue;
      }
      // 当日以外の古い行、または元に戻した行（initial === latest）は通知せず削除対象
      if (rowDate !== todayStr || initialNeeded === latestNeeded) {
        continue;
      }

      confirmedChanges.push({
        date: rowDate,
        mealType: mealType,
        changedByUserId: changedByUserId,
        latestNeeded: latestNeeded,
      });
    }

    if (confirmedChanges.length === 0) {
      clearSheetDataRows_(pendingSheet);
      return;
    }

    const usersSheet = getRequiredSheet_(ss, USERS_SHEET_NAME);
    const exceptionsSheet = getRequiredSheet_(ss, EXCEPTIONS_SHEET_NAME);
    const activeUsers = getActiveUsers_(usersSheet);
    const todayExceptions = getExceptionsInRange_(exceptionsSheet, todayStr, todayStr);

    const userNameById = {};
    for (let i = 0; i < activeUsers.length; i++) {
      userNameById[activeUsers[i].lineUserId] = activeUsers[i].displayName;
    }

    // 枠ごとの「不要」ユーザー集合を構築
    const notNeededByMeal = {
      lunch: {},
      dinner: {},
    };
    for (let i = 0; i < todayExceptions.length; i++) {
      const ex = todayExceptions[i];
      if (notNeededByMeal[ex.mealType]) {
        notNeededByMeal[ex.mealType][ex.lineUserId] = true;
      }
    }

    // 昼食→夕食の順に並べ替えて読みやすくする
    confirmedChanges.sort(function (a, b) {
      if (a.mealType === b.mealType) return 0;
      return a.mealType === 'lunch' ? -1 : 1;
    });

    // 宛先ユーザーごとに通知行を集約
    const recipientLines = {};
    for (let i = 0; i < confirmedChanges.length; i++) {
      const ch = confirmedChanges[i];
      const mealNotNeeded = notNeededByMeal[ch.mealType] || {};

      // 現在「要」になっている有効ユーザーを抽出
      const neededUsers = [];
      for (let j = 0; j < activeUsers.length; j++) {
        const u = activeUsers[j];
        if (!mealNotNeeded[u.lineUserId]) {
          neededUsers.push(u);
        }
      }

      const actorName = userNameById[ch.changedByUserId] || '家族';
      const mealLabel = ch.mealType === 'lunch' ? '昼食' : '夕食';
      const statusLabel = ch.latestNeeded ? '要' : '不要';
      const line = '・' + mealLabel + '：' + actorName + 'さんが「' + statusLabel + '」に変更（計' + neededUsers.length + '人）';

      // 変更した本人以外の「要」ユーザーへ通知
      for (let j = 0; j < neededUsers.length; j++) {
        const recipientId = neededUsers[j].lineUserId;
        if (recipientId === ch.changedByUserId) {
          continue;
        }
        if (!recipientLines[recipientId]) {
          recipientLines[recipientId] = [];
        }
        recipientLines[recipientId].push(line);
      }
    }

    const recipientIds = Object.keys(recipientLines);
    if (recipientIds.length === 0) {
      clearSheetDataRows_(pendingSheet);
      console.log('flushPendingNotifications: 通知対象の宛先がいないため送信をスキップしました。');
      return;
    }

    // 月間上限ガード（100通）チェック
    const currentMonth = getCurrentJstMonthString_();
    const currentCount = getMonthlyPushCount_(currentMonth);
    if (currentCount + recipientIds.length > MONTHLY_PUSH_LIMIT) {
      clearSheetDataRows_(pendingSheet);
      console.warn(
        'flushPendingNotifications: 月間上限(' +
          MONTHLY_PUSH_LIMIT +
          '通)を超えるため送信をスキップしました（現在: ' +
          currentCount +
          '通, 今回対象: ' +
          recipientIds.length +
          '人）。'
      );
      return;
    }

    // 同じメッセージ本文の宛先をまとめて multicast 送信（API呼び出し回数を削減）
    const token = getScriptProperty_('LINE_CHANNEL_ACCESS_TOKEN');
    const recipientsByText = {};
    for (let i = 0; i < recipientIds.length; i++) {
      const uid = recipientIds[i];
      const text = '【本日の食事変更】\n' + recipientLines[uid].join('\n');
      if (!recipientsByText[text]) {
        recipientsByText[text] = [];
      }
      recipientsByText[text].push(uid);
    }

    let sentCount = 0;
    try {
      const texts = Object.keys(recipientsByText);
      for (let i = 0; i < texts.length; i++) {
        const msgText = texts[i];
        const toIds = recipientsByText[msgText];
        sendLineMulticast_(token, toIds, msgText);
        sentCount += toIds.length;
      }
    } finally {
      if (sentCount > 0) {
        incrementMonthlyPushCount_(currentMonth, sentCount);
      }
    }

    clearSheetDataRows_(pendingSheet);
    console.log('flushPendingNotifications: ' + sentCount + '人に当日変更通知を送信しました。');
  } finally {
    lock.releaseLock();
  }
}

/**
 * 過去月の不要レコード掃除（GAS 時間主導トリガー: 月1回を想定）
 * JST基準で「今月1日」より古い日付の行を exceptions シートから削除する。
 */
function cleanupOldExceptions() {
  const ss = getSpreadsheet_();
  const exceptionsSheet = getRequiredSheet_(ss, EXCEPTIONS_SHEET_NAME);
  const firstDayOfMonth = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM') + '-01';

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(LOCK_TIMEOUT_MS);

    const lastRow = exceptionsSheet.getLastRow();
    if (lastRow < 2) {
      return;
    }

    const values = exceptionsSheet.getRange(2, 1, lastRow - 1, 1).getValues();
    let deletedCount = 0;

    // 下の行から削除して行番号のズレを防ぐ
    for (let i = values.length - 1; i >= 0; i--) {
      const rowDate = normalizeDateCell_(values[i][0]);
      if (rowDate && isValidDateString_(rowDate) && rowDate < firstDayOfMonth) {
        exceptionsSheet.deleteRow(i + 2);
        deletedCount++;
      }
    }

    console.log('cleanupOldExceptions: ' + firstDayOfMonth + ' より前の ' + deletedCount + ' 件を削除しました。');
  } finally {
    lock.releaseLock();
  }
}

// =============================================================================
// 内部ヘルパー関数
// =============================================================================

/**
 * LINE IDトークンを検証し、{ sub, name } を返す。失敗時は null。
 */
function verifyLineIdToken_(idToken) {
  if (!idToken || typeof idToken !== 'string') {
    return null;
  }

  const channelId = getScriptProperty_('LINE_CHANNEL_ID');
  const res = UrlFetchApp.fetch('https://api.line.me/oauth2/v2.1/verify', {
    method: 'post',
    payload: {
      id_token: idToken,
      client_id: channelId,
    },
    muteHttpExceptions: true,
  });

  if (res.getResponseCode() !== 200) {
    console.warn('LINE idToken verify failed:', res.getResponseCode(), res.getContentText());
    return null;
  }

  const data = JSON.parse(res.getContentText());
  if (!data || !data.sub) {
    return null;
  }

  return {
    sub: String(data.sub),
    name: data.name ? String(data.name) : 'メンバー',
  };
}

/**
 * ユーザーが users シートに未登録の場合のみ追加する。
 * 既存ユーザーの display_name や sort_order は絶対に上書きしない。
 */
function ensureUserRegistered_(usersSheet, lineUserId, displayName) {
  // まずはロックなしで存在確認（ほとんどのアクセスは既存ユーザー）
  if (userExists_(usersSheet, lineUserId)) {
    return;
  }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(LOCK_TIMEOUT_MS);

    // ロック取得後に再チェック（同時アクセスでの重複登録防止）
    const lastRow = usersSheet.getLastRow();
    let maxSortOrder = 0;

    if (lastRow >= 2) {
      const values = usersSheet.getRange(2, 1, lastRow - 1, 3).getValues();
      for (let i = 0; i < values.length; i++) {
        const existingId = String(values[i][0] || '').trim();
        if (existingId === lineUserId) {
          return;
        }
        const order = Number(values[i][2]);
        if (!isNaN(order) && order > maxSortOrder) {
          maxSortOrder = order;
        }
      }
    }

    usersSheet.appendRow([lineUserId, displayName, maxSortOrder + 1, true]);
  } finally {
    lock.releaseLock();
  }
}

function userExists_(usersSheet, lineUserId) {
  const lastRow = usersSheet.getLastRow();
  if (lastRow < 2) {
    return false;
  }
  const ids = usersSheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || '').trim() === lineUserId) {
      return true;
    }
  }
  return false;
}

/**
 * users シートから is_active === true のユーザーを sort_order 昇順で取得する。
 */
function getActiveUsers_(usersSheet) {
  const lastRow = usersSheet.getLastRow();
  if (lastRow < 2) {
    return [];
  }

  const values = usersSheet.getRange(2, 1, lastRow - 1, 4).getValues();
  const users = [];

  for (let i = 0; i < values.length; i++) {
    const lineUserId = String(values[i][0] || '').trim();
    const displayName = String(values[i][1] || '').trim();
    const sortOrder = Number(values[i][2]);
    const isActive = parseBooleanCell_(values[i][3]);

    if (!lineUserId || !isActive) {
      continue;
    }

    users.push({
      lineUserId: lineUserId,
      displayName: displayName || 'メンバー',
      sortOrder: isNaN(sortOrder) ? 9999 : sortOrder,
    });
  }

  users.sort(function (a, b) {
    return a.sortOrder - b.sortOrder;
  });

  return users;
}

/**
 * exceptions シートから指定期間内のレコードを取得する。
 */
function getExceptionsInRange_(exceptionsSheet, startDate, endDate) {
  const lastRow = exceptionsSheet.getLastRow();
  if (lastRow < 2) {
    return [];
  }

  const values = exceptionsSheet.getRange(2, 1, lastRow - 1, 3).getValues();
  const result = [];
  const seen = {};

  for (let i = 0; i < values.length; i++) {
    const rowDate = normalizeDateCell_(values[i][0]);
    const mealType = String(values[i][1] || '').trim();
    const lineUserId = String(values[i][2] || '').trim();

    if (!rowDate || !mealType || !lineUserId) {
      continue;
    }
    if (rowDate < startDate || rowDate > endDate) {
      continue;
    }

    const key = rowDate + '|' + mealType + '|' + lineUserId;
    if (seen[key]) {
      continue;
    }
    seen[key] = true;

    result.push({
      date: rowDate,
      mealType: mealType,
      lineUserId: lineUserId,
    });
  }

  return result;
}

function getSpreadsheet_() {
  const spreadsheetId = getScriptProperty_('SPREADSHEET_ID');
  return SpreadsheetApp.openById(spreadsheetId);
}

function getRequiredSheet_(ss, sheetName) {
  const sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    throw new Error('シート "' + sheetName + '" が見つかりません。initializeSheets() を実行して作成してください。');
  }
  return sheet;
}

function getScriptProperty_(key) {
  const val = PropertiesService.getScriptProperties().getProperty(key);
  if (!val) {
    throw new Error('スクリプトプロパティ "' + key + '" が設定されていません。');
  }
  return val.trim();
}

function getOptionalScriptProperty_(key) {
  const val = PropertiesService.getScriptProperties().getProperty(key);
  return val ? val.trim() : '';
}

function normalizeDateCell_(val) {
  if (val instanceof Date) {
    return Utilities.formatDate(val, TIMEZONE, 'yyyy-MM-dd');
  }
  if (val === null || val === undefined) {
    return '';
  }
  const str = String(val).trim();
  // 先頭にシングルクォートが残っていた場合は除去
  return str.charAt(0) === "'" ? str.slice(1) : str;
}

function parseBooleanCell_(val) {
  if (typeof val === 'boolean') {
    return val;
  }
  if (typeof val === 'string') {
    return val.trim().toUpperCase() === 'TRUE';
  }
  return false;
}

function isValidDateString_(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return false;
  }
  const parts = str.split('-');
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function getTodayJstString_() {
  return Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd');
}

function getCurrentJstMonthString_() {
  return Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM');
}

function getNowJstHour_() {
  return Number(Utilities.formatDate(new Date(), TIMEZONE, 'H'));
}

function getNowJstIsoString_() {
  return Utilities.formatDate(new Date(), TIMEZONE, "yyyy-MM-dd'T'HH:mm:ss+09:00");
}

function isWithinNotifyHour_(mealType) {
  const startHour = Number(NOTIFY_START_HOUR[mealType]);
  if (isNaN(startHour) || startHour <= 0) {
    return true;
  }
  return getNowJstHour_() >= startHour;
}

function getOrCreatePendingNotificationsSheet_(ss) {
  let sheet = ss.getSheetByName(PENDING_NOTIFICATIONS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(PENDING_NOTIFICATIONS_SHEET_NAME);
    sheet.appendRow([
      'date',
      'meal_type',
      'changed_by_user_id',
      'initial_needed',
      'latest_needed',
      'updated_at',
    ]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

/**
 * pending_notifications シートへ仮記録する（ロック取得済みの前提で呼ぶ）。
 * 同じ (date, meal_type, changed_by_user_id) の未処理行がある場合は
 * initial_needed を維持したまま latest_needed と updated_at のみ上書きする。
 */
function recordPendingNotification_(ss, date, mealType, userId, initialNeeded, latestNeeded, updatedAt) {
  const sheet = getOrCreatePendingNotificationsSheet_(ss);
  const lastRow = sheet.getLastRow();

  if (lastRow >= 2) {
    const values = sheet.getRange(2, 1, lastRow - 1, 3).getValues();
    for (let i = 0; i < values.length; i++) {
      const rowDate = normalizeDateCell_(values[i][0]);
      const rowMealType = String(values[i][1] || '').trim();
      const rowUserId = String(values[i][2] || '').trim();
      if (rowDate === date && rowMealType === mealType && rowUserId === userId) {
        sheet.getRange(i + 2, 5, 1, 2).setValues([[latestNeeded, updatedAt]]);
        return;
      }
    }
  }

  if (initialNeeded !== latestNeeded) {
    sheet.appendRow(["'" + date, mealType, userId, initialNeeded, latestNeeded, updatedAt]);
  }
}

function clearSheetDataRows_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    sheet.deleteRows(2, lastRow - 1);
  }
}

function sendLineMulticast_(token, userIds, text) {
  const chunkSize = 500;
  for (let i = 0; i < userIds.length; i += chunkSize) {
    const chunk = userIds.slice(i, i + chunkSize);
    const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/multicast', {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Authorization: 'Bearer ' + token,
      },
      payload: JSON.stringify({
        to: chunk,
        messages: [
          {
            type: 'text',
            text: text,
          },
        ],
      }),
      muteHttpExceptions: true,
    });

    const code = res.getResponseCode();
    if (code < 200 || code >= 300) {
      throw new Error('LINE multicast送信に失敗しました (HTTP ' + code + '): ' + res.getContentText());
    }
  }
}

function getMonthlyPushCount_(currentMonth) {
  const props = PropertiesService.getScriptProperties();
  const storedMonth = props.getProperty(PROP_MONTHLY_PUSH_MONTH);
  if (storedMonth !== currentMonth) {
    props.setProperties({
      [PROP_MONTHLY_PUSH_MONTH]: currentMonth,
      [PROP_MONTHLY_PUSH_COUNT]: '0',
    });
    return 0;
  }
  const raw = props.getProperty(PROP_MONTHLY_PUSH_COUNT);
  const parsed = parseInt(raw, 10);
  return isNaN(parsed) || parsed < 0 ? 0 : parsed;
}

function incrementMonthlyPushCount_(currentMonth, delta) {
  const current = getMonthlyPushCount_(currentMonth);
  const next = current + delta;
  PropertiesService.getScriptProperties().setProperties({
    [PROP_MONTHLY_PUSH_MONTH]: currentMonth,
    [PROP_MONTHLY_PUSH_COUNT]: String(next),
  });
  return next;
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function jsonError_(errorCode, message) {
  return jsonResponse_({
    ok: false,
    errorCode: errorCode,
    message: message,
  });
}
