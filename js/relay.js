/* ============================================================
   直前リレー小説 (Relay Story) モジュール
   ============================================================ */

import { showError, clearError } from './errorDisplay.js';
import { withAutoRetry } from './retry.js';
import { notifyGenerationSuccess, notifyGenerationFailure } from './notifications.js';
import { requireAuth } from './turnstile.js';

export function initRelay() {
    const STORAGE_KEY = 'relay_story_state';
    const DEFAULT_MEMORY_TURNS = 3;
    const MEMORY_MIN = 2;
    const MEMORY_MAX = 4;
    // AIの出力の最大文字数（サーバー側と同じ値。履歴・表示・コピー内容の肥大化防止用）
    const MAX_AI_TEXT_LENGTH = 500;

    function clampMemoryTurns(val) {
        const n = parseInt(val, 10);
        if (Number.isNaN(n)) return DEFAULT_MEMORY_TURNS;
        return Math.max(MEMORY_MIN, Math.min(MEMORY_MAX, n));
    }

    // DOM要素
    const setupView = document.getElementById('relaySetupView');
    const storyView = document.getElementById('relayStoryView');
    const finishView = document.getElementById('relayFinishView');

    const settingInput = document.getElementById('relaySettingInput');
    const settingCount = document.getElementById('relaySettingCount');
    const startBtn = document.getElementById('relayStartBtn');
    const settingErrorDisplay = document.getElementById('relaySettingError');
    const memoryDisplay = document.getElementById('relayMemoryDisplay');

    const currentTurnEl = document.getElementById('relayCurrentTurn');
    const turnPhaseEl = document.getElementById('relayTurnPhase');
    const progressFill = document.getElementById('relayProgressFill');
    const resetBtn = document.getElementById('relayResetBtn');
    const activeSettingEl = document.getElementById('relayActiveSetting');
    const activeSettingText = document.getElementById('relayActiveSettingText');

    const storyLogs = document.getElementById('relayStoryLogs');
    const loadingIndicator = document.getElementById('relayLoadingIndicator');
    const errorDisplay = document.getElementById('relayErrorDisplay');

    const storyInput = document.getElementById('relayStoryInput');
    const inputCount = document.getElementById('relayInputCount');
    const submitBtn = document.getElementById('relaySubmitBtn');
    const inputArea = document.getElementById('relayInputArea');
    const completeActions = document.getElementById('relayCompleteActions');
    const goToFinishBtn = document.getElementById('relayGoToFinishBtn');

    const fullStoryEl = document.getElementById('relayFullStory');
    const copyBtn = document.getElementById('relayCopyBtn');
    const copyMarkdownBtn = document.getElementById('relayCopyMarkdownBtn');
    const restartBtn = document.getElementById('relayRestartBtn');
    const modelSelect = document.getElementById('modelSelect');
    const memorySelect = document.getElementById('relayMemorySelect');

    const generateTitleBtn = document.getElementById('relayGenerateTitleBtn');
    const titleResult = document.getElementById('relayTitleResult');
    const titleList = document.getElementById('relayTitleList');
    const titleError = document.getElementById('relayTitleError');

    if (!setupView || !storyView || !finishView) return;

    // 内部状態
    let state = {
        setting: '',
        turn: 1,
        history: [], // { role: 'user' | 'model', content: string, turn: number }
        isStarted: false,
        isFinished: false,
        isLoading: false,
        memoryTurns: DEFAULT_MEMORY_TURNS,
        isShowingFinish: false,
        selectedTitle: '', // タイトル生成で選択されたタイトル
        titleCandidates: [] // タイトル生成で得られた候補（開き直しても復元できるよう保存する）
    };

    // HTMLエスケープユーティリティ
    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    // ターンごとのフェーズ名
    function getPhaseName(turn) {
        if (turn >= 10) return '最終回（完結）';
        if (turn === 9) return '結末直前（布石）';
        if (turn >= 7) return '終盤（締め）';
        if (turn >= 5) return '中盤（大展開）';
        return '序盤（展開）';
    }

    // 状態をLocalStorageに保存
    function saveState() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        } catch (e) {
            console.warn('LocalStorageへの保存に失敗しました:', e);
        }
    }

    // 状態をLocalStorageから復元
    function loadState() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed.turn === 'number') {
                    state = Object.assign(state, parsed);
                    state.isLoading = false;
                    // タイトル候補は文字列の配列として復元する（旧データや壊れた値では空にする）
                    if (!Array.isArray(state.titleCandidates)) {
                        state.titleCandidates = [];
                    }
                    state.titleCandidates = state.titleCandidates.filter(t => typeof t === 'string' && t);
                    if (typeof state.selectedTitle !== 'string') {
                        state.selectedTitle = '';
                    }
                    const isStarted = Boolean(parsed.isStarted)
                        || (Array.isArray(parsed.history) && parsed.history.length > 0)
                        || Boolean(parsed.setting)
                        || parsed.turn > 1
                        || Boolean(parsed.isFinished);
                    state.isStarted = isStarted;
                    // リレー小説を開始していない場合のみ、リロード時にデフォルト（3ターン）に戻す
                    // （開始している場合はその物語で設定した記憶ターン数を維持し、物語リセット時に3へ戻す）
                    if (isStarted) {
                        state.memoryTurns = clampMemoryTurns(parsed.memoryTurns ?? DEFAULT_MEMORY_TURNS);
                    } else {
                        state.memoryTurns = DEFAULT_MEMORY_TURNS;
                    }
                    if (typeof parsed.isShowingFinish !== 'boolean') {
                        state.isShowingFinish = false;
                        // 旧データで isFinished が true なら、チャット画面を先に見せる仕様に合わせるため false のまま
                        // ただし直接コピー画面を見せたい場合はユーザー操作で遷移可能
                    }
                    return true;
                }
            }
        } catch (e) {
            console.warn('LocalStorageからの復元に失敗しました:', e);
        }
        return false;
    }

    // 全状態リセット（memoryTurns はデフォルトに戻す）
    function resetStory() {
        state = {
            setting: '',
            turn: 1,
            history: [],
            isStarted: false,
            isFinished: false,
            isLoading: false,
            memoryTurns: DEFAULT_MEMORY_TURNS,
            isShowingFinish: false,
            selectedTitle: '',
            titleCandidates: []
        };
        try {
            localStorage.removeItem(STORAGE_KEY);
        } catch (e) { }

        settingInput.value = '';
        settingCount.textContent = '0 / 100';
        storyInput.value = '';
        inputCount.textContent = '0 / 500';
        clearError(errorDisplay);
        syncMemoryUI();
        render();
    }

    function syncMemoryUI() {
        const mem = clampMemoryTurns(state.memoryTurns);
        state.memoryTurns = mem;
        if (memoryDisplay) {
            memoryDisplay.textContent = String(mem);
        }
        if (memorySelect) {
            memorySelect.value = String(mem);
            const isStarted = state.history.length > 0 || state.turn > 1 || state.isFinished;
            memorySelect.disabled = isStarted;
            if (isStarted) {
                memorySelect.title = '物語の進行中は変更できません。最初からやり直すと変更できます。';
            } else {
                memorySelect.title = '';
            }
        }
    }

    // 画面レンダリング
    // ※ エラーメッセージのクリアは呼び出し側（各操作の開始時点）で行う。
    //    ここで一律クリアすると、エラー発生後に呼ばれるrender()で
    //    表示直後のエラーメッセージが消えてしまうため行わない。
    function render() {
        syncMemoryUI();

        // 完結してコピー画面を表示中の場合
        if (state.isFinished && state.isShowingFinish) {
            setupView.classList.add('hidden');
            storyView.classList.add('hidden');
            finishView.classList.remove('hidden');
            renderFullStory();
            return;
        }

        // 完結したがまだチャット風画面に留まっている場合
        if (state.isFinished && !state.isShowingFinish) {
            setupView.classList.add('hidden');
            storyView.classList.remove('hidden');
            finishView.classList.add('hidden');

            currentTurnEl.textContent = '10';
            turnPhaseEl.textContent = getPhaseName(10);
            progressFill.style.width = '100%';

            if (state.setting) {
                activeSettingEl.classList.remove('hidden');
                activeSettingText.textContent = state.setting;
            } else {
                activeSettingEl.classList.add('hidden');
            }

            renderLogs();
            loadingIndicator.classList.add('hidden');
            if (inputArea) inputArea.classList.add('hidden');
            if (completeActions) completeActions.classList.remove('hidden');
            return;
        }

        // 進行中の場合
        if (state.isStarted || state.history.length > 0 || state.setting || state.turn > 1) {
            setupView.classList.add('hidden');
            storyView.classList.remove('hidden');
            finishView.classList.add('hidden');

            // ヘッダー情報
            currentTurnEl.textContent = state.turn;
            turnPhaseEl.textContent = getPhaseName(state.turn);
            const progressPercent = Math.min(100, Math.max(10, state.turn * 10));
            progressFill.style.width = `${progressPercent}%`;

            // 設定バッジ
            if (state.setting) {
                activeSettingEl.classList.remove('hidden');
                activeSettingText.textContent = state.setting;
            } else {
                activeSettingEl.classList.add('hidden');
            }

            // ログの描画
            renderLogs();

            // 執筆中表示
            loadingIndicator.classList.toggle('hidden', !state.isLoading);
            storyInput.disabled = state.isLoading;
            submitBtn.disabled = state.isLoading;
            if (inputArea) inputArea.classList.remove('hidden');
            if (completeActions) completeActions.classList.add('hidden');

            // プレースホルダーの更新
            if (state.turn === 1 && state.history.length === 0) {
                storyInput.placeholder = '物語の冒頭を書いてください（例: その街では、誰もが雨を忘れていた。）...';
            } else if (state.turn === 9) {
                storyInput.placeholder = '第9ターン（人間の最終ターン）です。結末に向けた最後の布石を書いてください...';
            } else if (state.turn === 7) {
                storyInput.placeholder = '第7ターンです。終盤に向けて事態を締めくくりへ導く展開を書いてください...';
            } else if (state.turn === 5) {
                storyInput.placeholder = '第5ターンです。中盤の山場に向けて物語を動かす展開を書いてください...';
            } else {
                storyInput.placeholder = `第${state.turn}ターンの続きを書いてください...`;
            }

            if (!state.isLoading) {
                storyInput.focus();
            }
            return;
        }

        // 初期設定画面
        setupView.classList.remove('hidden');
        storyView.classList.add('hidden');
        finishView.classList.add('hidden');
        if (inputArea) inputArea.classList.remove('hidden');
        if (completeActions) completeActions.classList.add('hidden');
    }

    // ログエリアのレンダリング
    function renderLogs() {
        const totalItems = state.history.length;
        const mem = clampMemoryTurns(state.memoryTurns);
        const contextStartIndex = Math.max(0, totalItems - mem);

        storyLogs.innerHTML = state.history.map((item, index) => {
            const isUser = item.role === 'user';
            const inContext = index >= contextStartIndex;
            const roleLabel = isUser ? 'あなた' : 'AI';
            const contextBadge = inContext ? '<span class="relay-context-badge">💡 AI記憶中</span>' : '';

            return `
                <div class="relay-log-item ${isUser ? 'user' : 'ai'} ${inContext ? 'in-context' : ''}">
                    <div class="relay-log-meta">
                        <span>【第${item.turn}ターン】${roleLabel}</span>
                        ${contextBadge}
                    </div>
                    <div class="relay-log-text">${escapeHtml(item.content)}</div>
                </div>
            `;
        }).join('');

        setTimeout(() => {
            storyLogs.scrollTop = storyLogs.scrollHeight;
        }, 50);
    }

    // タイトル生成エリアの描画（保存済み候補があれば復元し、生成ボタンは出さない）
    function renderTitleArea() {
        if (titleError) titleError.textContent = '';
        const candidates = Array.isArray(state.titleCandidates) ? state.titleCandidates : [];

        if (candidates.length === 0) {
            if (titleResult) titleResult.classList.add('hidden');
            if (titleList) titleList.innerHTML = '';
            if (generateTitleBtn) {
                generateTitleBtn.classList.remove('hidden');
                generateTitleBtn.textContent = '✨ AIにタイトルをつけてもらう';
                generateTitleBtn.disabled = false;
            }
            return;
        }

        if (titleList) {
            titleList.innerHTML = candidates.map(t =>
                `<button type="button" class="relay-title-candidate${t === state.selectedTitle ? ' selected' : ''}">${escapeHtml(t)}</button>`
            ).join('');

            titleList.querySelectorAll('.relay-title-candidate').forEach(btn => {
                btn.addEventListener('click', () => {
                    // 選択済みスタイルを切り替える
                    titleList.querySelectorAll('.relay-title-candidate').forEach(b => b.classList.remove('selected'));
                    btn.classList.add('selected');
                    state.selectedTitle = btn.textContent;
                    saveState();
                    // 完結画面の全文表示にも選択したタイトルを反映する
                    fullStoryEl.textContent = buildPlainText();
                });
            });
        }

        if (titleResult) titleResult.classList.remove('hidden');
        if (generateTitleBtn) {
            generateTitleBtn.classList.add('hidden');
        }
    }

    // 完結画面の全文レンダリング（テキスト形式で表示）
    function renderFullStory() {
        fullStoryEl.textContent = buildPlainText();
        renderTitleArea();
    }

    // プレーンテキスト形式で全文を生成
    function buildPlainText() {
        const storyParts = [];
        if (state.selectedTitle) {
            storyParts.push(`【タイトル】\n${state.selectedTitle}\n`);
        }
        if (state.setting) {
            storyParts.push(`【世界観・設定】\n${state.setting}\n`);
        }
        storyParts.push(`【AI記憶ターン数】\n${clampMemoryTurns(state.memoryTurns)}ターン\n`);

        const episodes = state.history.map(item => {
            const speaker = item.role === 'user' ? '人間' : 'AI';
            return `［第${item.turn}ターン - ${speaker}］\n${item.content}`;
        });

        storyParts.push(episodes.join('\n\n'));
        return storyParts.join('\n');
    }

    // Markdown形式で全文を生成
    function buildMarkdownText() {
        const lines = [];
        // 選択済みタイトルがあればそれを使い、なければ設定テキスト（先頭20文字）かデフォルトを使う
        const titleName = state.selectedTitle
            || (state.setting ? state.setting.slice(0, 20) : '直前リレー小説');
        lines.push(`# ${titleName}`);
        lines.push('');

        const metaItems = [];
        if (state.setting) {
            metaItems.push(`- 世界観・設定: ${state.setting}`);
        }
        metaItems.push(`- AI記憶ターン数: ${clampMemoryTurns(state.memoryTurns)}ターン`);
        lines.push(...metaItems);
        lines.push('');

        state.history.forEach(item => {
            const speaker = item.role === 'user' ? '人間' : 'AI';
            lines.push(`## 第${item.turn}ターン - ${speaker}`);
            lines.push('');
            lines.push(item.content);
            lines.push('');
        });

        return lines.join('\n').trimEnd();
    }

    // AIへの送信処理
    async function submitUserTurn() {
        if (state.isLoading) return;

        const text = storyInput.value.trim();
        if (!text) {
            showError(errorDisplay, '物語の続きを入力してください。');
            storyInput.focus();
            return;
        }

        clearError(errorDisplay);

        // 未認証の場合はここでポップアップを出し、完了を待つ（執筆中アニメーション表示前）
        const authed = await requireAuth();
        if (!authed) return;

        state.isLoading = true;

        state.history.push({
            role: 'user',
            content: text,
            turn: state.turn
        });

        state.turn += 1;

        storyInput.value = '';
        inputCount.textContent = '0 / 500';
        saveState();
        render();

        const selectedModel = (modelSelect && modelSelect.value) ? modelSelect.value : 'gemini-3.5-flash-lite';

        const loadingText = loadingIndicator ? loadingIndicator.querySelector('span') : null;
        if (loadingText) {
            loadingText.textContent = 'AIが物語の続きを執筆中...';
        }

        try {
            const mem = clampMemoryTurns(state.memoryTurns);
            const safeHistory = state.history.slice(-mem).map(h => ({
                role: h.role,
                content: h.content
            }));

            const data = await withAutoRetry(async () => {
                const RELAY_TIMEOUT_MS = 100000;
                const abortController = new AbortController();
                const timeoutId = setTimeout(() => {
                    abortController.abort();
                }, RELAY_TIMEOUT_MS);

                try {
                    const response = await fetch('/api/relay', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify({
                            model: selectedModel,
                            setting: state.setting,
                            turn: state.turn,
                            history: safeHistory,
                            keepTurns: mem
                        }),
                        signal: abortController.signal
                    });

                    let resData = {};
                    try {
                        resData = await response.json();
                    } catch {
                        if (!response.ok) {
                            const err = new Error(`通信エラーが発生しました (HTTP ${response.status})`);
                            err.status = response.status;
                            throw err;
                        }
                    }

                    if (!response.ok) {
                        const err = new Error(resData.error || `AIの応答取得に失敗しました (HTTP ${response.status})`);
                        err.status = response.status;
                        throw err;
                    }

                    return resData;
                } finally {
                    clearTimeout(timeoutId);
                }
            }, {
                maxRetries: 4,
                baseDelayMs: 1500,
                onRetry: (attempt, maxRetries) => {
                    if (loadingText) {
                        loadingText.textContent = `AIの応答取得を再試行中 (${attempt}/${maxRetries})...`;
                    }
                }
            });

            // サーバー側でもトリム済みだが、念のためクライアント側でも上限を超えないようにする
            const aiText = Array.from(String(data.text || '').trim()).slice(0, MAX_AI_TEXT_LENGTH).join('').trim();
            if (!aiText) {
                throw new Error('AIから有効なテキストが返却されませんでした。');
            }

            state.history.push({
                role: 'model',
                content: aiText,
                turn: state.turn
            });

            // PWAとしてインストールされている場合は成功通知を送信
            notifyGenerationSuccess('relay', {
                turn: state.turn,
                text: aiText
            });

            if (state.turn >= 10) {
                state.isFinished = true;
                state.isShowingFinish = false;
            } else {
                state.turn += 1;
            }

            state.isLoading = false;
            saveState();
            render();

        } catch (error) {
            console.error('[relay] 送信エラー:', error);
            state.isLoading = false;
            const lastEntry = state.history.pop();
            if (lastEntry && lastEntry.role === 'user') {
                storyInput.value = lastEntry.content;
                inputCount.textContent = `${lastEntry.content.length} / 500`;
                state.turn -= 1;
            }
            saveState();
            render();
            // バックグラウンド時は失敗通知を送信
            notifyGenerationFailure('relay');
            showError(errorDisplay, error, {
                timeoutMessage: 'AIの応答がタイムアウトしました。混雑している可能性があるため、再度試すか別のモデルをお試しください。'
            });
        } finally {
            if (loadingText) {
                loadingText.textContent = 'AIが物語の続きを執筆中...';
            }
        }
    }

    // イベントリスナー設定
    settingInput.addEventListener('input', () => {
        settingCount.textContent = `${settingInput.value.length} / 100`;
    });

    // 開始前に共通設定だけをサーバーでチェックする（不適切なら設定画面で直せるよう、画面遷移前に判定する）
    async function checkSettingBeforeStart(settingText) {
        const response = await fetch('/api/relay', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ checkOnly: true, setting: settingText })
        });

        let resData = {};
        try {
            resData = await response.json();
        } catch {
            if (!response.ok) {
                throw new Error(`通信エラーが発生しました (HTTP ${response.status})`);
            }
        }

        if (!response.ok) {
            throw new Error(resData.error || `設定の確認に失敗しました (HTTP ${response.status})`);
        }
    }

    startBtn.addEventListener('click', async () => {
        const settingText = settingInput.value.trim().slice(0, 100);
        clearError(settingErrorDisplay);

        // 共通設定がある場合は、開始前にチェックする（空欄ならチェックなしでそのまま開始）
        if (settingText) {
            startBtn.disabled = true;
            startBtn.textContent = '設定を確認しています...';
            try {
                // 未認証ならここでTurnstileポップアップを出し、完了を待つ
                const authed = await requireAuth();
                if (!authed) {
                    startBtn.disabled = false;
                    startBtn.textContent = '物語を始める';
                    return;
                }
                await checkSettingBeforeStart(settingText);
            } catch (error) {
                console.error('[relay] 共通設定の開始前チェックでエラー:', error);
                showError(settingErrorDisplay, error);
                startBtn.disabled = false;
                startBtn.textContent = '物語を始める';
                return;
            }
            startBtn.disabled = false;
            startBtn.textContent = '物語を始める';
        }

        if (memorySelect) {
            state.memoryTurns = clampMemoryTurns(memorySelect.value);
        }
        state.setting = settingText;
        state.turn = 1;
        state.history = [];
        state.isStarted = true;
        state.isFinished = false;
        state.isShowingFinish = false;
        state.isLoading = false;
        state.selectedTitle = '';
        state.titleCandidates = [];
        saveState();
        render();
    });

    storyInput.addEventListener('input', () => {
        inputCount.textContent = `${storyInput.value.length} / 500`;
    });

    storyInput.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            submitUserTurn();
        }
    });

    submitBtn.addEventListener('click', submitUserTurn);

    if (memorySelect) {
        memorySelect.addEventListener('change', () => {
            const isStarted = state.history.length > 0 || state.turn > 1 || state.isFinished;
            if (isStarted) {
                // 開始後は変更不可のため元に戻す
                memorySelect.value = String(clampMemoryTurns(state.memoryTurns));
                return;
            }
            state.memoryTurns = clampMemoryTurns(memorySelect.value);
            if (memoryDisplay) memoryDisplay.textContent = String(state.memoryTurns);
            saveState();
            render();
        });
    }

    if (goToFinishBtn) {
        goToFinishBtn.addEventListener('click', () => {
            state.isShowingFinish = true;
            saveState();
            render();
        });
    }

    const resetModal = document.getElementById('relayResetModal');
    const resetCancelBtn = document.getElementById('relayResetCancelBtn');
    const resetConfirmBtn = document.getElementById('relayResetConfirmBtn');

    function openResetModal() {
        if (!resetModal) {
            resetStory();
            return;
        }
        resetModal.classList.remove('hidden');
        if (resetCancelBtn) resetCancelBtn.focus();
    }

    function closeResetModal() {
        if (resetModal) resetModal.classList.add('hidden');
        if (resetBtn) resetBtn.focus();
    }

    resetBtn.addEventListener('click', openResetModal);

    if (resetCancelBtn) {
        resetCancelBtn.addEventListener('click', closeResetModal);
    }

    if (resetConfirmBtn) {
        resetConfirmBtn.addEventListener('click', () => {
            if (resetModal) resetModal.classList.add('hidden');
            resetStory();
            if (resetBtn) resetBtn.focus();
        });
    }

    if (resetModal) {
        resetModal.addEventListener('click', (e) => {
            if (e.target === resetModal) closeResetModal();
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !resetModal.classList.contains('hidden')) {
                closeResetModal();
            }
        });
    }

    restartBtn.addEventListener('click', () => {
        resetStory();
    });

    // タイトル生成用の抜粋を組み立てる
    // Groq移行時のトークン制限（返答含めて3,000〜4,000トークン）を見越し、物語部分は合計1,600文字を上限とする。
    // 全ターンをラベル付きの塊で残し、上限を超える場合だけ長いターンを切り詰める（先頭と末尾は厚め、中盤は薄め）。
    // 切り詰めたターンには「…」を付け、省略されていることがAI側にも分かるようにする。
    function buildTitleExcerpt() {
        const TOTAL_LIMIT = 1600;
        const EDGE_LIMIT = 300;
        const items = state.history;
        if (items.length === 0) return '';

        const totalLength = items.reduce((sum, item) => sum + String(item.content || '').length, 0);
        let limits;
        if (totalLength <= TOTAL_LIMIT || items.length <= 2) {
            limits = items.map(item => String(item.content || '').length);
        } else {
            const middleLimit = Math.max(50, Math.floor((TOTAL_LIMIT - EDGE_LIMIT * 2) / (items.length - 2)));
            limits = items.map((item, index) =>
                (index === 0 || index === items.length - 1) ? EDGE_LIMIT : middleLimit);
        }

        return items.map((item, index) => {
            const speaker = item.role === 'user' ? '人間' : 'AI';
            const content = String(item.content || '');
            const limit = limits[index];
            const text = content.length > limit ? `${content.slice(0, limit)}…` : content;
            return `［第${item.turn}ターン - ${speaker}］\n${text}`;
        }).join('\n\n');
    }

    // タイトル生成処理（生成は1回のみ。候補は保存され、開き直しても選択し直せる）
    if (generateTitleBtn) {
        generateTitleBtn.addEventListener('click', async () => {
            if (!state.isFinished || state.history.length === 0) return;
            if (Array.isArray(state.titleCandidates) && state.titleCandidates.length > 0) return;

            generateTitleBtn.disabled = true;
            generateTitleBtn.textContent = 'AIがタイトルを考えています...';
            if (titleError) titleError.textContent = '';
            if (titleResult) titleResult.classList.add('hidden');

            const excerpt = buildTitleExcerpt();

            const selectedModel = (modelSelect && modelSelect.value) ? modelSelect.value : 'gemini-3.5-flash-lite';

            try {
                const response = await fetch('/api/relay-title', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        model: selectedModel,
                        setting: state.setting,
                        excerpt
                    })
                });

                let resData = {};
                try {
                    resData = await response.json();
                } catch {
                    if (!response.ok) {
                        throw new Error(`通信エラーが発生しました (HTTP ${response.status})`);
                    }
                }

                if (!response.ok) {
                    throw new Error(resData.error || `タイトル生成に失敗しました (HTTP ${response.status})`);
                }

                const titles = resData.titles || [];
                if (titles.length === 0) {
                    throw new Error('タイトルが生成されませんでした。');
                }

                // 候補を保存して表示する（生成ボタンは消え、再生成はできない。開き直しても候補は復元される）
                state.titleCandidates = titles;
                state.selectedTitle = '';
                saveState();
                renderTitleArea();
                fullStoryEl.textContent = buildPlainText();

            } catch (error) {
                console.error('[relay-title] タイトル生成エラー:', error);
                if (titleError) titleError.textContent = error.message || 'タイトルの生成に失敗しました。';
                generateTitleBtn.textContent = '✨ AIにタイトルをつけてもらう';
                generateTitleBtn.disabled = false;
            }
        });
    }

    copyBtn.addEventListener('click', async () => {
        const textToCopy = buildPlainText();
        if (!textToCopy) return;

        try {
            await navigator.clipboard.writeText(textToCopy);
            const originalText = copyBtn.textContent;
            copyBtn.textContent = 'コピーしました！';
            copyBtn.disabled = true;
            setTimeout(() => {
                copyBtn.textContent = originalText;
                copyBtn.disabled = false;
            }, 2000);
        } catch (e) {
            console.error('コピー失敗:', e);
            alert('コピーに失敗しました。画面のテキストを手動で選択してコピーしてください。');
        }
    });

    if (copyMarkdownBtn) {
        copyMarkdownBtn.addEventListener('click', async () => {
            const textToCopy = buildMarkdownText();
            if (!textToCopy) return;

            try {
                await navigator.clipboard.writeText(textToCopy);
                const originalText = copyMarkdownBtn.textContent;
                copyMarkdownBtn.textContent = 'コピーしました！';
                copyMarkdownBtn.disabled = true;
                setTimeout(() => {
                    copyMarkdownBtn.textContent = originalText;
                    copyMarkdownBtn.disabled = false;
                }, 2000);
            } catch (e) {
                console.error('コピー失敗:', e);
                alert('コピーに失敗しました。画面のテキストを手動で選択してコピーしてください。');
            }
        });
    }

    // 初期化
    loadState();
    syncMemoryUI();
    render();
}
