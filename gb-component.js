// アプリの面（メインのパネル・サブパネル・トピック内）を取り付けた時に、ツールバーなどの見た目を完成させる共通の入口。
// ツールバーのアイコンは空の置き場として作られ、後から描き入れる作りのものがある（シナリオ・スケジュール）。
// 以前は「どこかで画面全体をなぞる処理が走る」ことに頼っていたため、サブパネルのように
// なぞった後で面が作られる順番だと、空のボタンのまま残っていた（2026-12-18）。
// ここは対象の面の中だけを見て、まだ空の置き場がある時だけ描き入れる（描き入れ済みのボタンは書き換えない）。
window.GBSurfaceChrome = window.GBSurfaceChrome || (function () {
  const pending = new WeakSet();
  function fill(root) {
    if (!root?.isConnected || typeof replaceIcons !== 'function') return;
    if (root.querySelector('.ico:empty, .tb-app-icon:empty')) replaceIcons(root);
  }
  function ensure(root) {
    if (!root?.querySelector) return;
    fill(root);
    // 取り付けの直後に中身を組み立てる面のため、次の描画の後にもう一度だけ確かめる。
    if (pending.has(root)) return;
    pending.add(root);
    const again = () => { pending.delete(root); fill(root); };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(again, 0));
    else setTimeout(again, 0);
  }
  return { ensure };
})();

/* ==============================
   gb-component.js: ToolComponent基底クラス + コンポーネントレジストリ（v5.0）
   ============================== */

// === ToolComponent 基底クラス ===
class ToolComponent {
  constructor(paneId, tabId) {
    this.paneId = paneId;
    this.tabId = tabId;
    this.el = null;        // ルートDOM要素
    this.state = {};       // ツール固有の状態
    this._mounted = false;
    this._active = false;
    this._displayBeforeDeactivate = null;
  }

  // --- ライフサイクル ---

  /** DOM要素を生成して返す（サブクラスでオーバーライド） */
  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-tool-component';
    return this.el;
  }

  /** containerにDOM要素を追加 */
  mount(container) {
    if (!this.el) this.create();
    if (window.GBPaneKeepAlive) GBPaneKeepAlive.move(container, this.el);
    else container.appendChild(this.el);
    this._mounted = true;
    window.GBSurfaceChrome?.ensure(this.el);
  }

  /** タブがアクティブになった時（描画更新等）*/
  activate() {
    this._active = true;
    if (this.el) {
      // 非表示から戻す時だけ display を書き換える。生成時に付けた display:flex 等を
      // 初回の表示や二重の activate() で消すと、本文の高さが内容なりに伸びて
      // パネル内のスクロールが効かなくなる（右レールのテーマ等で実際に起きた）。
      if (this._displayBeforeDeactivate != null) this.el.style.display = this._displayBeforeDeactivate;
      else if (this.el.style.display === 'none') this.el.style.display = '';
      this._displayBeforeDeactivate = null;
      window.GBSurfaceChrome?.ensure(this.el);
    }
  }

  /** タブが非アクティブになった時（リソース解放等）*/
  deactivate() {
    this._active = false;
    if (this.el) {
      if (this.el.style.display !== 'none') this._displayBeforeDeactivate = this.el.style.display;
      this.el.style.display = 'none';
    }
  }

  /** containerからDOM要素を除去 */
  unmount() {
    if (this.el && this.el.parentNode) {
      this.el.parentNode.removeChild(this.el);
    }
    this._mounted = false;
  }

  /** イベントリスナー除去、メモリ解放 */
  destroy() {
    this.unmount();
    this.el = null;
    this.state = {};
    this._displayBeforeDeactivate = null;
  }

  // --- 状態管理 ---

  /** 永続化用の状態を返す */
  getState() {
    return { ...this.state };
  }

  /** 状態を復元する */
  restoreState(savedState) {
    if (savedState) this.state = { ...savedState };
  }

  // --- 詳細パネル連携 ---

  /** アクティブ時に詳細ペインに表示する内容を返す（HTMLまたはDOM要素） */
  getDetailContent() {
    return null;
  }

  // --- キーボードショートカット ---

  /** キーイベントハンドラ（trueを返すと伝搬停止）*/
  handleKeyDown(e) {
    return false;
  }
}

// === LegacyWrapperComponent ===
// 既存のDOM要素をペインコンテンツとしてラップするコンポーネント
// Phase B移行期に使用し、各ツールのコンポーネント化完了後に除去
class LegacyWrapperComponent extends ToolComponent {
  constructor(paneId, tabId, legacyEl) {
    super(paneId, tabId);
    this._legacyEl = legacyEl; // ラップ対象のDOM要素
    this._legacyDisplayBeforeDeactivate = null;
  }

  create() {
    this.el = document.createElement('div');
    this.el.className = 'gb-tool-legacy-wrapper';
    this.el.style.cssText = 'display:flex;flex-direction:column;flex:1;overflow:hidden;';
    if (this._legacyEl) {
      this.el.appendChild(this._legacyEl);
    }
    return this.el;
  }

  activate() {
    super.activate();
    if (this._legacyEl) {
      this._legacyEl.style.display = this._legacyDisplayBeforeDeactivate == null ? '' : this._legacyDisplayBeforeDeactivate;
      this._legacyDisplayBeforeDeactivate = null;
    }
  }

  deactivate() {
    super.deactivate();
    if (this._legacyEl) {
      if (this._legacyEl.style.display !== 'none') this._legacyDisplayBeforeDeactivate = this._legacyEl.style.display;
      this._legacyEl.style.display = 'none';
    }
  }

  destroy() {
    // レガシー要素は破棄しない（元の位置に戻す可能性）
    if (this._legacyEl && this._legacyEl.parentNode === this.el) {
      this.el.removeChild(this._legacyEl);
    }
    super.destroy();
  }
}

// === コンポーネントレジストリ ===
const TOOL_REGISTRY = {};
const TOOL_CAPABILITY_OVERRIDES = {};

// レジストリにコンポーネントクラスを登録
function registerToolComponent(type, config) {
  TOOL_REGISTRY[type] = {
    cls: config.cls,
    icon: config.icon || 'page',
    label: config.label || type,
    multi: config.multi !== false, // デフォルトtrue
    // Audit-P2 H-7: 表示状態の固定（view_lock）が必要なツールか
    requiresViewLock: !!config.requiresViewLock,
    embeddable: !!(TOOL_CAPABILITY_OVERRIDES[type]?.embeddable ?? config.embeddable),
  };
}

// 埋め込み等の能力は型付きキーで登録し、コンポーネント本体の複製判定を避ける。
function registerToolCapability(type, capability, enabled) {
  if (capability !== 'embeddable') throw new Error('unsupported ToolComponent capability: ' + capability);
  if (!TOOL_CAPABILITY_OVERRIDES[type]) TOOL_CAPABILITY_OVERRIDES[type] = {};
  TOOL_CAPABILITY_OVERRIDES[type][capability] = !!enabled;
  if (TOOL_REGISTRY[type]) TOOL_REGISTRY[type][capability] = !!enabled;
}

function getToolCapability(type, capability) {
  if (capability !== 'embeddable') return false;
  return !!(TOOL_REGISTRY[type] && TOOL_REGISTRY[type][capability]);
}

// ViewLock 判定用ヘルパー（gb-view-lock.js から呼び出せるようグローバル公開）
function getToolRequiresViewLock(type) {
  return !!(TOOL_REGISTRY[type] && TOOL_REGISTRY[type].requiresViewLock);
}

// タイプからコンポーネントインスタンスを生成
function createToolComponent(type, paneId, tabId, options) {
  const reg = TOOL_REGISTRY[type];
  if (reg && reg.cls) {
    return new reg.cls(paneId, tabId, options);
  }
  // レジストリに未登録の場合はレガシーラッパーを返す
  return null;
}

// === コンポーネントインスタンス管理 ===
const _componentInstances = {}; // tabId → ToolComponent instance

function getComponentInstance(tabId) {
  return _componentInstances[tabId] || null;
}

function setComponentInstance(tabId, instance) {
  _componentInstances[tabId] = instance;
}

function removeComponentInstance(tabId, options = {}) {
  const inst = _componentInstances[tabId];
  if (inst) {
    const destroyed = inst.destroy(options);
    if (destroyed === false) return false;
    delete _componentInstances[tabId];
  }
  return true;
}

// 保存を持つコンポーネントを破棄する全画面共通境界。複数タブは全件の
// 保存または回復用下書きの保管を確認してから破棄し、途中失敗で一部だけ消さない。
async function flushComponentInstancesBeforeRemoval(tabIds) {
  const ids = [...new Set((Array.isArray(tabIds) ? tabIds : [tabIds]).filter(Boolean))];
  for (const tabId of ids) {
    const inst = _componentInstances[tabId];
    if (!inst || typeof inst.flush !== 'function') continue;
    let flushed = false;
    try {
      const prepare = typeof inst.prepareForClose === 'function' ? inst.prepareForClose : inst.flush;
      flushed = (await prepare.call(inst)) !== false;
    }
    catch (_) { flushed = false; }
    if (!flushed) {
      if (typeof showStatus === 'function') {
        showStatus('保存を確認できなかったため、画面を閉じたり置換したりしませんでした', true);
      }
      return false;
    }
  }
  return true;
}

// 登録だけを外して部品を返す。破棄は呼出元が保存を確認してから行う。
function detachComponentInstance(tabId) {
  const inst = _componentInstances[tabId] || null;
  if (inst) delete _componentInstances[tabId];
  return inst;
}

// 登録から外した部品の未保存分を保存してから破棄する。保存できない時は破棄せず知らせる。
async function flushDetachedComponentInstance(inst) {
  if (!inst) return true;
  let flushed = true;
  if (typeof inst.flush === 'function') {
    try {
      const prepare = typeof inst.prepareForClose === 'function' ? inst.prepareForClose : inst.flush;
      flushed = (await prepare.call(inst)) !== false;
    } catch (_) { flushed = false; }
  }
  if (!flushed) {
    if (typeof showStatus === 'function') showStatus('前に開いていた画面の保存を確認できませんでした', true);
    return false;
  }
  try { inst.destroy({ skipFlush: true }); } catch (err) { console.warn('[component] destroy failed', err); }
  return true;
}

async function removeComponentInstanceSafely(tabId) {
  if (!await flushComponentInstancesBeforeRemoval([tabId])) return false;
  return removeComponentInstance(tabId, { skipFlush: true });
}

// 全インスタンスを走査
function forEachComponent(fn) {
  for (const tabId in _componentInstances) {
    fn(_componentInstances[tabId], tabId);
  }
}
