(function (root) {
  'use strict';
  function sourceText(text) {
    return String(text || '')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n')
      .trim()
      .replace(/^\*\*---\*\*$/gm, '---')
      .replace(/^\*\*name:(?:&#x20;|\s)*\*\*_([^\n]+)_$/gm, 'name: $1')
      .replace(/^\*\*(#{1,6} [^\n]+)\*\*$/gm, '$1');
  }
  function sourceHint(text) {
    return /^---\nname:\s*([^\n]+)\n---(?:\n|$)/.exec(sourceText(text))?.[1]?.trim() || '';
  }
  const missingOf = (step) =>
    step.missingAttachments || (step.missingAttachment ? [step.missingAttachment] : []);
  const attachmentsOf = (step) => step.attachments || (step.attachment ? [step.attachment] : []);
  const canMatch = (flow) =>
    flow.steps.some((s) => missingOf(s).length || (!attachmentsOf(s).length && sourceHint(s.text)));
  async function directoryRead(action) {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(action),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('附件目录未响应，请重新选择附件目录')), 3000);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async function granted(directory) {
    try {
      return !!directory && (await directoryRead(() => directory.queryPermission({ mode: 'read' }))) === 'granted';
    } catch {
      return false;
    }
  }
  async function walk(handle, visit, path = '', depth = 0, state = { visited: 0 }) {
    if (depth > 20) throw new Error('目录层级过深');
    const iterator = handle.entries()[Symbol.asyncIterator]();
    for (;;) {
      const next = await directoryRead(() => iterator.next());
      if (next.done) break;
      const [name, entry] = next.value;
      if (++state.visited > 50000) throw new Error('目录文件过多，请选择更小的目录');
      if (entry.kind === 'directory') {
        if (!name.startsWith('.') && name !== 'node_modules')
          await walk(entry, visit, path + name + '/', depth + 1, state);
      } else await visit({ name, path: path + name, getFile: () => directoryRead(() => entry.getFile()) });
    }
  }
  async function findChat(directory, flow) {
    const names = flow.chatFilename ? [flow.chatFilename] :
      ['.md', '.markdown', '.txt'].map(ext => flow.title + ext);
    const matches = [];
    await walk(directory, entry => {
      if (names.some(name => name.toLowerCase() === entry.name.toLowerCase())) matches.push(entry);
    });
    if (matches.length !== 1) throw new Error(matches.length
      ? '目录中有多个同名聊天文件，请用「导入聊天」选择源文件'
      : '当前附件目录找不到聊天源文件，请用「导入聊天」选择源文件');
    return matches[0].getFile();
  }
  async function match(flow, directory, store) {
    const missing = flow.steps.filter((s) => missingOf(s).length),
      wanted = new Set(missing.flatMap((s) => missingOf(s).map((ref) => ref.name)));
    const inline = flow.steps.filter(
        (s) => !attachmentsOf(s).length && !missingOf(s).length && sourceHint(s.text)
      ),
      candidates = [];
    const stem = (name) =>
      name
        .replace(/\.(?:md|markdown|txt)$/i, '')
        .replace(/^\d+[-_. ]+/, '')
        .toLowerCase();
    const found = new Map();
    if (!missing.length && !inline.length) return { matched: 0, remaining: 0, ambiguous: [] };
    const collect = (entry) => {
      const name = entry.name;
      if (wanted.has(name)) {
        const list = found.get(name) || [];
        list.push(entry);
        found.set(name, list);
      }
      if (
        /\.(?:md|markdown|txt)$/i.test(name) &&
        inline.some((s) => stem(name) === stem(sourceHint(s.text)))
      )
        candidates.push(entry);
    };
    const live = await granted(directory);
    if (live) await walk(directory, collect);
    else {
      const cached = (await store.sourceFiles?.()) || [];
      for (const entry of cached) collect(entry);
      if (!cached.length)
        return {
          matched: 0,
          remaining: missing.reduce((n, s) => n + missingOf(s).length, 0),
          ambiguous: [],
          permissionRequired: !!directory
        };
    }
    const save = async (entry) =>
      entry.ref ||
      (store.cacheSourceFile
        ? store.cacheSourceFile(entry.path, await entry.getFile())
        : store.saveFile(await entry.getFile()));
    const saved = new Map(),
      ambiguous = [];
    let matched = 0;
    for (const s of missing) {
      const remaining = [];
      for (const ref of missingOf(s)) {
        const matches = found.get(ref.name) || [];
        if (matches.length > 1) {
          if (!ambiguous.includes(ref.name)) ambiguous.push(ref.name);
          remaining.push(ref);
          continue;
        }
        if (matches.length !== 1) {
          remaining.push(ref);
          continue;
        }
        if (!saved.has(ref.name)) saved.set(ref.name, await save(matches[0]));
        s.attachments = [...(s.attachments || []), { ...saved.get(ref.name) }];
        matched++;
      }
      s.missingAttachments = remaining;
      s.missingAttachment = remaining[0] || null;
      s.attachment = s.attachments?.[0] || null;
    }
    let converted = 0;
    for (const s of inline) {
      const matches = [];
      for (const candidate of candidates.filter((c) => stem(c.name) === stem(sourceHint(s.text)))) {
        const file = await candidate.getFile();
        if (sourceText(await file.text()) === sourceText(s.text)) matches.push(candidate);
      }
      if (matches.length > 1) {
        ambiguous.push(sourceHint(s.text));
        continue;
      }
      if (matches.length !== 1) continue;
      s.sourceText = s.text;
      s.attachment = await save(matches[0]);
      s.attachments = [s.attachment];
      s.text = '';
      s.title = s.attachment.name;
      s.autoTitle = true;
      converted++;
      matched++;
    }
    const remaining = missing.reduce((n, s) => n + missingOf(s).length, 0);
    return { matched, remaining, ambiguous, cached: live ? 0 : matched, permissionRequired: !live && remaining > 0 };
  }
  root.PromptFlowFileMatch = { match, findChat, canMatch, sourceText, sourceHint };
  if (typeof module !== 'undefined') module.exports = root.PromptFlowFileMatch;
})(globalThis);
