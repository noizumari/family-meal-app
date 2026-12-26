(function () {
  'use strict';

  const CONFIG = window.APP_CONFIG || {};
  const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
  const WEEKDAYS_JA = ['日', '月', '火', '水', '木', '金', '土'];
  const MEALS = [
    { key: 'lunch', label: '昼' },
    { key: 'dinner', label: '夕' },
  ];

  // URLパラメータでモックモード判定 (?mock=1)
  const urlParams = new URLSearchParams(window.location.search);
  const IS_MOCK = urlParams.get('mock') === '1';
  const MOCK_FORCE_ERROR = urlParams.get('mockError') === '1';

  // DOM要素
  const elWeekRange = document.getElementById('week-range-label');
  const elPrevWeek = document.getElementById('prev-week-btn');
  const elNextWeek = document.getElementById('next-week-btn');
  const elTodayWeek = document.getElementById('today-week-btn');
  const elRefresh = document.getElementById('refresh-btn');
  const elSaveStatus = document.getElementById('save-status');
  const elMockBanner = document.getElementById('mock-banner');
  const elToast = document.getElementById('toast');
  const elLoadingView = document.getElementById('loading-view');
  const elLoadingText = document.getElementById('loading-text');
  const elErrorView = document.getElementById('error-view');
  const elErrorMessage = document.getElementById('error-message');
  const elRetryBtn = document.getElementById('retry-btn');
  const elTableContainer = document.getElementById('table-container');
  const elThead = document.getElementById('meal-thead');
  const elTbody = document.getElementById('meal-tbody');

  // アプリ状態
  const state = {
    todayJst: getTodayJstDateString(),
    currentWeekStart: null, // 'YYYY-MM-DD' (月曜)
    currentUserId: null,
    users: [],
    // 週キー ('YYYY-MM-DD') -> Set<'YYYY-MM-DD|mealType|userId'>（不要の枠を保持）
    weekExceptions: new Map(),
    // 通信中のセルキー Set<'YYYY-MM-DD|mealType|userId'>
    pendingCells: new Set(),
    // 週読み込みのリクエスト世代（古いレスポンス破棄用）
    loadSeq: 0,
    isLoadingWeek: false,
    inFlightSaveCount: 0,
    toastTimer: null,
  };

  // モック用データ（ページ内メモリで保持）
  const mockStore = {
    currentUserId: 'U_MOCK_FATHER',
    users: [
      { lineUserId: 'U_MOCK_FATHER', displayName: '父', sortOrder: 1 },
      { lineUserId: 'U_MOCK_MOTHER', displayName: '母', sortOrder: 2 },
      { lineUserId: 'U_MOCK_SON', displayName: '長男', sortOrder: 3 },
      { lineUserId: 'U_MOCK_DAUGHTER', displayName: '長女', sortOrder: 4 },
    ],
    exceptions: new Set(),
  };

  // ===========================================================================
  // 初期化
  // ===========================================================================

  async function init() {
    state.todayJst = getTodayJstDateString();
    state.currentWeekStart = getMondayDateString(state.todayJst);
    updateWeekHeader();

    bindEvents();

    if (IS_MOCK) {
      elMockBanner.hidden = false;
      seedMockExceptions(state.currentWeekStart);
      await loadWeek(state.currentWeekStart);
      return;
    }

    try {
      setLoading('LINE認証を確認しています...');
      if (!CONFIG.LIFF_ID) {
        throw new Error('LIFF_ID が設定されていません。docs/config.js を確認してください。');
      }
      if (!CONFIG.GAS_API_URL || CONFIG.GAS_API_URL.includes('YOUR_DEPLOYMENT_ID')) {
        throw new Error('GAS_API_URL が未設定です。GASをデプロイ後、docs/config.js を更新してください。');
      }
      if (typeof window.liff === 'undefined') {
        throw new Error('LIFF SDK の読み込みに失敗しました。通信環境を確認してください。');
      }

      await window.liff.init({ liffId: CONFIG.LIFF_ID });

      if (!window.liff.isLoggedIn()) {
        window.liff.login();
        return;
      }

      const idToken = window.liff.getIDToken();
      if (!idToken) {
        throw new Error('LINE IDトークンを取得できませんでした。アプリを開き直してください。');
      }

      await loadWeek(state.currentWeekStart);
    } catch (err) {
      console.error('Initialization error:', err);
      showErrorView(err.message || '初期化に失敗しました。画面を開き直してください。');
    }
  }

  function bindEvents() {
    elPrevWeek.addEventListener('click', function () {
      moveWeek(-7);
    });
    elNextWeek.addEventListener('click', function () {
      moveWeek(7);
    });
    elTodayWeek.addEventListener('click', function () {
      const thisMonday = getMondayDateString(getTodayJstDateString());
      if (state.currentWeekStart !== thisMonday) {
        state.currentWeekStart = thisMonday;
        updateWeekHeader();
      }
      loadWeek(state.currentWeekStart);
    });
    elRefresh.addEventListener('click', function () {
      loadWeek(state.currentWeekStart);
    });
    elRetryBtn.addEventListener('click', function () {
      loadWeek(state.currentWeekStart);
    });
  }

  function moveWeek(deltaDays) {
    state.currentWeekStart = addDays(state.currentWeekStart, deltaDays);
    updateWeekHeader();
    loadWeek(state.currentWeekStart);
  }

  // ===========================================================================
  // データ取得 (getWeek)
  // ===========================================================================

  async function loadWeek(weekStart) {
    const seq = ++state.loadSeq;
    const weekEnd = addDays(weekStart, 6);
    state.todayJst = getTodayJstDateString();
    state.isLoadingWeek = true;
    setNavDisabled(true);

    // すでにテーブル表示中なら軽い更新感、初回はローディング画面
    if (elTableContainer.hidden) {
      setLoading('予定を読み込んでいます...');
    } else {
      setSaveStatus('読み込み中...', 'saving');
    }

    try {
      const data = IS_MOCK
        ? await mockGetWeek(weekStart, weekEnd)
        : await apiRequest({
            action: 'getWeek',
            startDate: weekStart,
            endDate: weekEnd,
          });

      // 別の週へ切り替え済みなら古いレスポンスを破棄
      if (seq !== state.loadSeq || weekStart !== state.currentWeekStart) {
        return;
      }

      state.currentUserId = data.currentUserId;
      state.users = Array.isArray(data.users) ? data.users : [];

      const exSet = new Set();
      if (Array.isArray(data.exceptions)) {
        for (const item of data.exceptions) {
          exSet.add(makeCellKey(item.date, item.mealType, item.lineUserId));
        }
      }
      state.weekExceptions.set(weekStart, exSet);

      renderTable(weekStart);
      showTableView();
      if (state.inFlightSaveCount === 0) {
        setSaveStatus('', 'idle');
      }
    } catch (err) {
      if (seq !== state.loadSeq || weekStart !== state.currentWeekStart) {
        return;
      }
      console.error('loadWeek error:', err);
      const message = err.message || '予定の読み込みに失敗しました。';
      if (elTableContainer.hidden) {
        showErrorView(message);
      } else {
        showToast(message);
        setSaveStatus('読み込みエラー', 'error');
      }
    } finally {
      if (seq === state.loadSeq) {
        state.isLoadingWeek = false;
        setNavDisabled(false);
      }
    }
  }

  // ===========================================================================
  // ステータス更新 (setMealStatus) - 楽観的UI・連打制御・ロールバック
  // ===========================================================================

  async function onToggleMeal(weekStart, dateStr, mealType) {
    const userId = state.currentUserId;
    if (!userId) return;

    // 過去日は変更不可
    if (dateStr < state.todayJst) {
      return;
    }

    const cellKey = makeCellKey(dateStr, mealType, userId);

    // 同一セルの保存リクエスト実行中は連打を無視
    if (state.pendingCells.has(cellKey)) {
      return;
    }

    const exSet = state.weekExceptions.get(weekStart);
    if (!exSet) return;

    const wasNeeded = !exSet.has(cellKey);
    const nextNeeded = !wasNeeded;

    // 1. 楽観的UI更新（ローカル状態・セル表示・合計人数を即座に反映）
    applyCellState(exSet, cellKey, nextNeeded);
    state.pendingCells.add(cellKey);
    state.inFlightSaveCount++;
    setSaveStatus('保存中...', 'saving');

    if (state.currentWeekStart === weekStart) {
      updateCellAndTotalDom(weekStart, dateStr, mealType, userId);
    }

    // 2. サーバーへ非同期送信
    try {
      if (IS_MOCK) {
        await mockSetMealStatus(dateStr, mealType, nextNeeded);
      } else {
        await apiRequest({
          action: 'setMealStatus',
          date: dateStr,
          mealType: mealType,
          needed: nextNeeded,
        });
      }

      state.pendingCells.delete(cellKey);
      state.inFlightSaveCount = Math.max(0, state.inFlightSaveCount - 1);

      if (state.currentWeekStart === weekStart) {
        updateCellAndTotalDom(weekStart, dateStr, mealType, userId);
      }
      if (state.inFlightSaveCount === 0) {
        setSaveStatus('保存済み', 'idle');
      }
    } catch (err) {
      console.error('setMealStatus error:', err);

      // 3. 失敗時は元の状態へロールバック
      applyCellState(exSet, cellKey, wasNeeded);
      state.pendingCells.delete(cellKey);
      state.inFlightSaveCount = Math.max(0, state.inFlightSaveCount - 1);

      if (state.currentWeekStart === weekStart) {
        updateCellAndTotalDom(weekStart, dateStr, mealType, userId);
      }
      showToast(err.message || '保存に失敗しました。元の状態に戻しました。');
      if (state.inFlightSaveCount === 0) {
        setSaveStatus('保存失敗', 'error');
      }
    }
  }

  function applyCellState(exSet, cellKey, needed) {
    if (needed) {
      exSet.delete(cellKey);
    } else {
      exSet.add(cellKey);
    }
  }

  // ===========================================================================
  // UI描画
  // ===========================================================================

  function updateWeekHeader() {
    const start = state.currentWeekStart;
    const end = addDays(start, 6);
    elWeekRange.textContent = formatShortDateWithWeekday(start) + '〜' + formatShortDateWithWeekday(end);
  }

  function renderTable(weekStart) {
    const users = state.users;
    const exSet = state.weekExceptions.get(weekStart) || new Set();
    const dates = getWeekDates(weekStart);

    // thead 構築
    elThead.innerHTML = '';
    const headRow = document.createElement('tr');

    const thDate = document.createElement('th');
    thDate.className = 'col-date';
    thDate.textContent = '日付';
    headRow.appendChild(thDate);

    const thMeal = document.createElement('th');
    thMeal.className = 'col-meal';
    thMeal.textContent = '枠';
    headRow.appendChild(thMeal);

    const thTotal = document.createElement('th');
    thTotal.className = 'col-total';
    thTotal.textContent = '計';
    headRow.appendChild(thTotal);

    for (const user of users) {
      const th = document.createElement('th');
      th.className = 'col-member';
      const isMe = user.lineUserId === state.currentUserId;
      if (isMe) {
        th.classList.add('is-me-col');
      }
      th.title = user.displayName;

      const nameSpan = document.createElement('span');
      nameSpan.textContent = user.displayName;
      th.appendChild(nameSpan);

      if (isMe) {
        const tag = document.createElement('span');
        tag.className = 'me-tag';
        tag.textContent = '自分';
        th.appendChild(tag);
      }

      headRow.appendChild(th);
    }
    elThead.appendChild(headRow);

    // tbody 構築 (7日 × 昼・夕 = 14行)
    elTbody.innerHTML = '';
    const fragment = document.createDocumentFragment();

    for (const dateStr of dates) {
      const isToday = dateStr === state.todayJst;
      const isPast = dateStr < state.todayJst;
      const dateInfo = parseDateParts(dateStr);

      MEALS.forEach(function (meal, mealIndex) {
        const tr = document.createElement('tr');
        tr.classList.add('row-' + meal.key);
        if (isToday) tr.classList.add('is-today');
        if (isPast) tr.classList.add('is-past');

        // 日付セルは昼の行で rowspan=2
        if (mealIndex === 0) {
          const tdDate = document.createElement('td');
          tdDate.className = 'date-cell';
          tdDate.rowSpan = 2;

          const daySpan = document.createElement('span');
          daySpan.className = 'date-day';
          daySpan.textContent = dateInfo.month + '/' + dateInfo.day;
          tdDate.appendChild(daySpan);

          const wdSpan = document.createElement('span');
          wdSpan.className = 'date-weekday';
          if (dateInfo.weekday === 6) wdSpan.classList.add('is-sat');
          if (dateInfo.weekday === 0) wdSpan.classList.add('is-sun');
          wdSpan.textContent = '(' + WEEKDAYS_JA[dateInfo.weekday] + ')';
          tdDate.appendChild(wdSpan);

          if (isToday) {
            const badge = document.createElement('span');
            badge.className = 'today-badge';
            badge.textContent = '今日';
            tdDate.appendChild(badge);
          }

          tr.appendChild(tdDate);
        }

        // 枠セル（昼 / 夕）
        const tdMeal = document.createElement('td');
        tdMeal.className = 'meal-cell meal-label-' + meal.key;
        tdMeal.textContent = meal.label;
        tr.appendChild(tdMeal);

        // 合計人数セル
        const totalNeeded = countNeededForSlot(exSet, users, dateStr, meal.key);
        const tdTotal = document.createElement('td');
        tdTotal.className = 'total-cell' + (totalNeeded === 0 ? ' is-zero' : '');
        tdTotal.dataset.totalKey = dateStr + '|' + meal.key;
        tdTotal.textContent = String(totalNeeded);
        tr.appendChild(tdTotal);

        // 各メンバーのセル
        for (const user of users) {
          const td = document.createElement('td');
          td.className = 'member-cell';
          const isMe = user.lineUserId === state.currentUserId;
          if (isMe) {
            td.classList.add('is-me-col');
          }

          const cellKey = makeCellKey(dateStr, meal.key, user.lineUserId);
          const isNeeded = !exSet.has(cellKey);
          const isPending = state.pendingCells.has(cellKey);

          if (isMe && !isPast) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'status-btn' + (isPending ? ' is-pending' : '');
            btn.disabled = isPending;
            btn.dataset.cellKey = cellKey;
            btn.setAttribute(
              'aria-label',
              dateInfo.month + '月' + dateInfo.day + '日 ' + meal.label + ' ' + (isNeeded ? '要' : '不要') + '（タップで切替）'
            );
            btn.appendChild(createMarkElement(isNeeded));
            btn.addEventListener('click', function () {
              onToggleMeal(weekStart, dateStr, meal.key);
            });
            td.appendChild(btn);
          } else {
            const box = document.createElement('div');
            box.className = 'status-readonly';
            box.setAttribute(
              'aria-label',
              user.displayName + ' ' + dateInfo.month + '月' + dateInfo.day + '日 ' + meal.label + ' ' + (isNeeded ? '要' : '不要')
            );
            box.appendChild(createMarkElement(isNeeded));
            td.appendChild(box);
          }

          tr.appendChild(td);
        }

        fragment.appendChild(tr);
      });
    }

    elTbody.appendChild(fragment);
  }

  /**
   * 特定のセルと該当行の合計人数だけを部分更新する（フリッカー防止・高速反応）
   */
  function updateCellAndTotalDom(weekStart, dateStr, mealType, userId) {
    const exSet = state.weekExceptions.get(weekStart);
    if (!exSet) return;

    const cellKey = makeCellKey(dateStr, mealType, userId);
    const isNeeded = !exSet.has(cellKey);
    const isPending = state.pendingCells.has(cellKey);

    const btn = elTbody.querySelector('button[data-cell-key="' + CSS.escape(cellKey) + '"]');
    if (btn) {
      btn.disabled = isPending;
      btn.classList.toggle('is-pending', isPending);
      btn.innerHTML = '';
      btn.appendChild(createMarkElement(isNeeded));

      const dateInfo = parseDateParts(dateStr);
      const mealLabel = mealType === 'lunch' ? '昼' : '夕';
      btn.setAttribute(
        'aria-label',
        dateInfo.month + '月' + dateInfo.day + '日 ' + mealLabel + ' ' + (isNeeded ? '要' : '不要') + '（タップで切替）'
      );
    }

    const totalKey = dateStr + '|' + mealType;
    const tdTotal = elTbody.querySelector('td[data-total-key="' + CSS.escape(totalKey) + '"]');
    if (tdTotal) {
      const total = countNeededForSlot(exSet, state.users, dateStr, mealType);
      tdTotal.textContent = String(total);
      tdTotal.classList.toggle('is-zero', total === 0);
    }
  }

  function createMarkElement(isNeeded) {
    const span = document.createElement('span');
    span.className = 'mark ' + (isNeeded ? 'mark-needed' : 'mark-not-needed');
    span.textContent = isNeeded ? '〇' : '×';
    return span;
  }

  function countNeededForSlot(exSet, users, dateStr, mealType) {
    let count = 0;
    for (const user of users) {
      if (!exSet.has(makeCellKey(dateStr, mealType, user.lineUserId))) {
        count++;
      }
    }
    return count;
  }

  // ===========================================================================
  // 表示切替・トースト・ステータス
  // ===========================================================================

  function setLoading(text) {
    elLoadingText.textContent = text;
    elLoadingView.hidden = false;
    elErrorView.hidden = true;
    elTableContainer.hidden = true;
  }

  function showErrorView(message) {
    elErrorMessage.textContent = message;
    elLoadingView.hidden = true;
    elErrorView.hidden = false;
    elTableContainer.hidden = true;
  }

  function showTableView() {
    elLoadingView.hidden = true;
    elErrorView.hidden = true;
    elTableContainer.hidden = false;
  }

  function setNavDisabled(disabled) {
    elPrevWeek.disabled = disabled;
    elNextWeek.disabled = disabled;
    elTodayWeek.disabled = disabled;
    elRefresh.disabled = disabled;
  }

  function setSaveStatus(text, mode) {
    elSaveStatus.textContent = text;
    elSaveStatus.classList.remove('is-saving', 'is-error');
    if (mode === 'saving') {
      elSaveStatus.classList.add('is-saving');
    } else if (mode === 'error') {
      elSaveStatus.classList.add('is-error');
    }
  }

  function showToast(message) {
    elToast.textContent = message;
    elToast.hidden = false;
    if (state.toastTimer) {
      clearTimeout(state.toastTimer);
    }
    state.toastTimer = setTimeout(function () {
      elToast.hidden = true;
      state.toastTimer = null;
    }, 4000);
  }

  // ===========================================================================
  // GAS API 通信
  // ===========================================================================

  async function apiRequest(body) {
    const idToken = window.liff.getIDToken();
    if (!idToken) {
      throw new Error('認証トークンが取得できませんでした。画面を開き直してください。');
    }

    const res = await fetch(CONFIG.GAS_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8',
      },
      body: JSON.stringify(Object.assign({}, body, { idToken: idToken })),
    });

    if (!res.ok) {
      throw new Error('サーバーとの通信に失敗しました（HTTP ' + res.status + '）。');
    }

    let data;
    try {
      data = await res.json();
    } catch (e) {
      throw new Error('サーバーからの応答を解析できませんでした。');
    }

    if (!data || data.ok !== true) {
      const msg = (data && data.message) || '処理に失敗しました。';
      throw new Error(msg);
    }

    return data;
  }

  // ===========================================================================
  // モックモード (?mock=1)
  // ===========================================================================

  function seedMockExceptions(weekStart) {
    const d1 = addDays(weekStart, 1); // 火
    const d2 = addDays(weekStart, 2); // 水
    const d4 = addDays(weekStart, 4); // 金
    const d5 = addDays(weekStart, 5); // 土

    mockStore.exceptions.add(makeCellKey(d1, 'dinner', 'U_MOCK_FATHER'));
    mockStore.exceptions.add(makeCellKey(d2, 'lunch', 'U_MOCK_SON'));
    mockStore.exceptions.add(makeCellKey(d2, 'dinner', 'U_MOCK_DAUGHTER'));
    mockStore.exceptions.add(makeCellKey(d4, 'dinner', 'U_MOCK_FATHER'));
    mockStore.exceptions.add(makeCellKey(d4, 'dinner', 'U_MOCK_SON'));
    mockStore.exceptions.add(makeCellKey(d5, 'lunch', 'U_MOCK_MOTHER'));
  }

  function delay(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  async function mockGetWeek(startDate, endDate) {
    await delay(200);
    const exceptions = [];
    for (const key of mockStore.exceptions) {
      const parts = key.split('|');
      const date = parts[0];
      const mealType = parts[1];
      const lineUserId = parts[2];
      if (date >= startDate && date <= endDate) {
        exceptions.push({ date: date, mealType: mealType, lineUserId: lineUserId });
      }
    }
    return {
      ok: true,
      currentUserId: mockStore.currentUserId,
      users: mockStore.users.slice(),
      exceptions: exceptions,
    };
  }

  async function mockSetMealStatus(date, mealType, needed) {
    await delay(250);
    if (MOCK_FORCE_ERROR) {
      throw new Error('モックエラー: 通信に失敗しました。');
    }
    const key = makeCellKey(date, mealType, mockStore.currentUserId);
    if (needed) {
      mockStore.exceptions.delete(key);
    } else {
      mockStore.exceptions.add(key);
    }
    return {
      ok: true,
      date: date,
      mealType: mealType,
      needed: needed,
      updatedAt: new Date().toISOString(),
    };
  }

  // ===========================================================================
  // 日付ユーティリティ（すべて JST 基準）
  // ===========================================================================

  function getTodayJstDateString() {
    const jstNow = new Date(Date.now() + JST_OFFSET_MS);
    return formatUtcDate(jstNow);
  }

  function getMondayDateString(dateStr) {
    const dt = parseDateToUtc(dateStr);
    const day = dt.getUTCDay(); // 0=日, 1=月, ..., 6=土
    const diffToMonday = day === 0 ? -6 : 1 - day;
    dt.setUTCDate(dt.getUTCDate() + diffToMonday);
    return formatUtcDate(dt);
  }

  function addDays(dateStr, deltaDays) {
    const dt = parseDateToUtc(dateStr);
    dt.setUTCDate(dt.getUTCDate() + deltaDays);
    return formatUtcDate(dt);
  }

  function getWeekDates(mondayStr) {
    const dates = [];
    for (let i = 0; i < 7; i++) {
      dates.push(addDays(mondayStr, i));
    }
    return dates;
  }

  function parseDateToUtc(dateStr) {
    const parts = dateStr.split('-');
    return new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])));
  }

  function parseDateParts(dateStr) {
    const dt = parseDateToUtc(dateStr);
    return {
      year: dt.getUTCFullYear(),
      month: dt.getUTCMonth() + 1,
      day: dt.getUTCDate(),
      weekday: dt.getUTCDay(),
    };
  }

  function formatUtcDate(dt) {
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    return y + '-' + m + '-' + d;
  }

  function formatShortDateWithWeekday(dateStr) {
    const p = parseDateParts(dateStr);
    return p.month + '/' + p.day + '(' + WEEKDAYS_JA[p.weekday] + ')';
  }

  function makeCellKey(dateStr, mealType, userId) {
    return dateStr + '|' + mealType + '|' + userId;
  }

  // 起動
  init();
})();
