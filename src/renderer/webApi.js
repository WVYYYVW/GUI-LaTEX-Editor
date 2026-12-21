// Web 版: デスクトップ版（Electron）の window.api と同じ形の API をブラウザの機能で用意する。
// デスクトップ版では preload.js が window.api を作るので、ここは何もしない。
//
// ブラウザでできないこと: LuaLaTeX で PDF を作る・TikZ の図をプレビューに出す・自動更新。
// PDF は「簡易PDF」（印刷 → PDF に保存）、.tex の書き出し、Overleaf への送信で作る（main.js 側）。

if (!window.api) window.api = createWebApi();

function createWebApi() {
  const SETTINGS_KEY = 'lpe-settings';
  const handles = new Map(); // 開いた・保存したファイルの名前 → FileSystemFileHandle（上書き保存に使う）
  let menuHandler = null;
  let dirty = false;

  const fsAccess = typeof window.showOpenFilePicker === 'function';
  const DOC_TYPES = [{ description: '問題集ファイル', accept: { 'application/json': ['.mpb', '.mathprob', '.json'] } }];

  /** ファイルを 1 つ選ぶ（File System Access API が無いブラウザでは <input type=file>） */
  async function pickFile(accept, types) {
    if (fsAccess && types) {
      try {
        const [h] = await window.showOpenFilePicker({ types, multiple: false });
        return { file: await h.getFile(), handle: h };
      } catch (err) {
        if (err?.name === 'AbortError') return null;
        throw err;
      }
    }
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = accept;
      input.addEventListener('change', () => resolve(input.files[0] ? { file: input.files[0], handle: null } : null), { once: true });
      input.addEventListener('cancel', () => resolve(null), { once: true });
      input.click();
    });
  }

  /** 名前を付けてダウンロード（保存先を選べないブラウザ用） */
  function download(name, blob) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }

  /** 保存（保存先を選べるブラウザではそのファイルに、選べなければダウンロード） */
  async function saveAs(suggestedName, blob, types) {
    if (typeof window.showSaveFilePicker === 'function') {
      try {
        const h = await window.showSaveFilePicker({ suggestedName, types });
        const w = await h.createWritable();
        await w.write(blob);
        await w.close();
        return { name: h.name, handle: h };
      } catch (err) {
        if (err?.name === 'AbortError') return null;
        throw err;
      }
    }
    download(suggestedName, blob);
    return { name: suggestedName, handle: null };
  }

  const safeName = (t) => String(t || '問題集').replace(/[\\/:*?"<>|]/g, '_').trim() || '問題集';
  const base = (p) => String(p || '').replace(/\.[^.]+$/, '');

  // ---------------- .docx（zip）から本文の XML を取り出す ----------------
  async function inflateRaw(bytes) {
    const ds = new DecompressionStream('deflate-raw');
    const out = new Response(new Blob([bytes]).stream().pipeThrough(ds));
    return new Uint8Array(await out.arrayBuffer());
  }
  async function readDocxXml(buf) {
    const b = new Uint8Array(buf);
    const v = new DataView(buf);
    let eocd = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) {
      if (v.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('zip 形式ではありません（.docx ではない可能性があります）');
    const count = v.getUint16(eocd + 10, true);
    let p = v.getUint32(eocd + 16, true);
    for (let k = 0; k < count; k++) {
      if (v.getUint32(p, true) !== 0x02014b50) throw new Error('zip の目次が壊れています');
      const method = v.getUint16(p + 10, true);
      const csize = v.getUint32(p + 20, true);
      const nameLen = v.getUint16(p + 28, true);
      const extraLen = v.getUint16(p + 30, true);
      const commentLen = v.getUint16(p + 32, true);
      const local = v.getUint32(p + 42, true);
      const name = new TextDecoder().decode(b.subarray(p + 46, p + 46 + nameLen));
      if (name === 'word/document.xml') {
        const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
        const data = b.subarray(start, start + csize);
        const raw = method === 8 ? await inflateRaw(data) : data;
        return new TextDecoder().decode(raw);
      }
      p += 46 + nameLen + extraLen + commentLen;
    }
    throw new Error('Word 文書（word/document.xml）が見つかりません');
  }

  const readAsDataUrl = (file) =>
    new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });

  // 保存していない変更があるときは、ページを閉じる前に確かめる
  window.addEventListener('beforeunload', (e) => {
    if (!dirty) return;
    e.preventDefault();
    e.returnValue = '';
  });

  // デスクトップ版のメニューのショートカット（ブラウザが使っていて取れないものは、メニューのボタンから）
  const KEYS = {
    o: 'open',
    s: 'save',
    'shift+s': 'save-as',
    'shift+b': 'compile-pdf',
    'shift+e': 'export-tex',
    'shift+v': 'smart-paste',
    e: 'math-editor',
    'shift+c': 'copy-word',
    'shift+l': 'toggle-list',
    'shift+p': 'toggle-preview',
    'shift+t': 'problem-table',
    ',': 'settings',
  };
  window.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const action = KEYS[`${e.shiftKey ? 'shift+' : ''}${e.key.toLowerCase()}`];
    if (!action || !menuHandler) return;
    // エディタの中の Ctrl/⌘+E は CodeMirror 側でも数式エディタを開くので、二重に開かない
    if (action === 'math-editor' && e.target.closest?.('.cm-editor')) return;
    if ((action === 'smart-paste' || action === 'copy-word') && e.target.closest?.('.cm-editor')) return;
    e.preventDefault();
    menuHandler(action);
  });

  return {
    platform: 'web',
    async openFile() {
      const r = await pickFile('.mpb,.mathprob,.json', DOC_TYPES);
      if (!r) return null;
      const data = JSON.parse(await r.file.text());
      if (r.handle) handles.set(r.file.name, r.handle);
      return { path: r.file.name, data };
    },
    async readFile() {
      throw new Error('Web 版ではファイルの場所から開けません。「開く」から選んでください');
    },
    async saveFile({ path, data, saveAs: as }) {
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const h = path && !as ? handles.get(path) : null;
      if (h) {
        try {
          const w = await h.createWritable();
          await w.write(blob);
          await w.close();
          return path;
        } catch {
          /* 書き込めなければ名前を付けて保存 */
        }
      }
      const name = path && !as ? path.replace(/\.mathprob$/i, '.mpb') : `${safeName(path ? base(path) : data?.meta?.title)}.mpb`;
      const r = await saveAs(name, blob, DOC_TYPES);
      if (!r) return null;
      if (r.handle) handles.set(r.name, r.handle);
      return r.name;
    },
    async exportTex({ source, projectPath, title }) {
      const name = `${safeName(projectPath ? base(projectPath) : title)}.tex`;
      const r = await saveAs(name, new Blob([source], { type: 'text/x-tex' }), [{ description: 'LaTeX', accept: { 'text/x-tex': ['.tex'] } }]);
      return r?.name ?? null;
    },
    async compilePdf() {
      return { ok: false, web: true, errors: [] };
    },
    async printPdf({ paper }) {
      // 用紙の大きさを印刷に伝えてから、ブラウザの印刷（「PDF に保存」を選ぶ）
      const style = document.createElement('style');
      style.textContent = `@page { size: ${paper.widthMm}mm ${paper.heightMm}mm; margin: ${paper.marginMm ?? 18}mm; }`;
      document.head.append(style);
      try {
        window.print();
      } finally {
        style.remove();
      }
      return null;
    },
    async getSettings() {
      try {
        return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      } catch {
        return {};
      }
    },
    async setSettings(s) {
      try {
        const cur = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
        localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...cur, ...s }));
      } catch {
        /* 覚えられなくても続ける */
      }
      return { engine: null };
    },
    async getEngine() {
      return null;
    },
    async chooseEngine() {
      return null;
    },
    async openDocx() {
      const r = await pickFile('.docx', [{ description: 'Word 文書', accept: { 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'] } }]);
      if (!r) return null;
      return { name: base(r.file.name), xml: await readDocxXml(await r.file.arrayBuffer()) };
    },
    async chooseImage() {
      // Web 版では画像を問題集ファイルの中に入れる（data: URL）。PDF 作成（.tex）では使えないので知らせる
      const r = await pickFile('image/png,image/jpeg', [{ description: '画像', accept: { 'image/png': ['.png'], 'image/jpeg': ['.jpg', '.jpeg'] } }]);
      if (!r) return null;
      if (r.file.size > 3 * 1024 * 1024) throw new Error('画像が大きすぎます（3MB まで）');
      return { file: await readAsDataUrl(r.file), embedded: true };
    },
    async readImage({ file }) {
      return typeof file === 'string' && file.startsWith('data:image/') ? file : null;
    },
    async renderTikz() {
      return { ok: false, error: 'web' };
    },
    async readClipboard() {
      let text = '';
      let html = '';
      try {
        const items = await navigator.clipboard.read();
        for (const it of items) {
          if (it.types.includes('text/html')) html = await (await it.getType('text/html')).text();
          if (it.types.includes('text/plain')) text = await (await it.getType('text/plain')).text();
        }
      } catch {
        try {
          text = await navigator.clipboard.readText();
        } catch {
          /* 許可されていなければ空（手で貼ってもらう） */
        }
      }
      return { text, html };
    },
    async writeClipboard({ text, html }) {
      const data = { 'text/plain': new Blob([text], { type: 'text/plain' }) };
      if (html) data['text/html'] = new Blob([html], { type: 'text/html' });
      try {
        await navigator.clipboard.write([new ClipboardItem(data)]);
      } catch {
        await navigator.clipboard.writeText(text);
      }
      return true;
    },
    async confirmDiscard() {
      return window.confirm('変更が保存されていません。保存せずに続けますか？') ? 'discard' : 'cancel';
    },
    setDirty(d) {
      dirty = !!d;
    },
    setTitle(t) {
      document.title = t;
    },
    setRepresentedFile() {},
    closeConfirmed() {},
    onMenu(cb) {
      menuHandler = cb;
    },
    /** Web 版のメニュー（ツールバーの「メニュー」）から呼ぶ */
    runMenu(action) {
      menuHandler?.(action);
    },
  };
}
