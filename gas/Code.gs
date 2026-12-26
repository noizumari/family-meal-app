/**
 * 家族向け1週間食事予定管理アプリ - Google Apps Script バックエンド
 *
 * 必要なスクリプトプロパティ:
 * - SPREADSHEET_ID            : 対象スプレッドシートのID
 * - LINE_CHANNEL_ID           : LINEログインチャネルのチャネルID（idToken検証用）
 * - LINE_CHANNEL_ACCESS_TOKEN : Messaging APIチャネルのチャネルアクセストークン（週次通知送信用）
 * - LIFF_URL                  : (任意) 週次通知テキストに含めるLIFFアプリのURL
 */

const TIMEZONE = 'Asia/Tokyo';
const USERS_SHEET_NAME = 'users';
const EXCEPTIONS_SHEET_NAME = 'exceptions';
const LOCK_TIMEOUT_MS = 10000;

/**
 * 初回セットアップ用: users / exceptions シートとヘッダー行を作成する。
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

  console.log('sendWeeklyReminder: ' + userIds.length + '人に送信しました。');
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

function getNowJstIsoString_() {
  return Utilities.formatDate(new Date(), TIMEZONE, "yyyy-MM-dd'T'HH:mm:ss+09:00");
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
