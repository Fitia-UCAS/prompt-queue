import { RUN_ALARM } from './scheduler.mjs';
import { reason as logReason, classify as logClassify } from '../shared/logging.mjs';

export function createRunner({
  chrome,
  model: M,
  store: S,
  runs,
  connection,
  scheduler,
  fileMatch,
  domExport,
  clock: Date = globalThis.Date,
  sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))
}) {
  const ALARM = RUN_ALARM;
  const { getRun, log, save } = runs;
  const { status, matchTarget, rebind, tabState, diagnostic } = connection;
  const { enqueue, arm, requestTick } = scheduler;
  async function pause(run, reason) {
    await releaseNative(run);
    const raw = reason instanceof Error ? reason : String(reason ?? '');
    const text = raw instanceof Error ? raw.message : raw;
    const info =
      text === '已手动暂停' ? { code: 'USER_PAUSED', detail: text, cause: '' } : logClassify(raw);
    run.status = 'paused';
    run.reason = text;
    run.lastFailure = {
      code: info.code,
      detail: String(info.detail || '').slice(0, 300),
      cause: String(info.cause || '').slice(0, 300),
      stage: run.phase,
      module: 'runner',
      tabId: run.tabId,
      at: Date.now()
    };
    log(
      run,
      `Paused: ${logReason(raw)}`,
      text === '已手动暂停' ? 'info' : /^[A-Z][A-Z0-9_]+:/.test(text) ? 'error' : 'warn'
    );
    await save(run);
    chrome.tabs.sendMessage(run.tabId, { type: 'PF_CANCEL' }).catch(() => {});
    // An unexpected pause is exactly when the DOM and logs are needed; write both
    // next to each other so support needs one file instead of a screenshot.
    if (text !== '已手动暂停' && domExport && Date.now() - (run.lastDomDumpAt || 0) > 20000) {
      run.lastDomDumpAt = Date.now();
      const snapshot = await status(run.tabId).catch(() => null);
      let info = null;
      try {
        info = diagnostic(run, snapshot);
      } catch {}
      domExport
        .download(run.tabId, { reason: logReason(raw), logs: run.logs, diagnostic: info })
        .catch(() => {});
    }
    return run;
  }
  async function acquireNative(run) {
    const timeout = (message) =>
      sleep(4000).then(() => {
        throw new Error(message);
      });
    let response = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const request = chrome.tabs
        .sendMessage(run.tabId, { type: 'PC_ACQUIRE', payload: {} })
        .catch(() => null);
      request.catch(() => {});
      response = await Promise.race([
        request,
        timeout('PAGE_LOCK_TIMEOUT: 页面没有响应队列锁请求')
      ]);
      if (response?.result?.acquired) {
        run.nativeLock = true;
        return;
      }
      if (response) break;
      await sleep(500);
    }
    if (response?.result?.acquired) {
      run.nativeLock = true;
      return;
    }
    const state = await tabState(run.tabId).catch(() => ({ tab: null }));
    if (!state.tab)
      throw new Error(
        'TARGET_TAB_CLOSED: The bound tab no longer exists (tabId ' + run.tabId + ')'
      );
    throw new Error(
      'PAGE_LOCK_UNAVAILABLE: 页面没有授予队列锁，或其他队列正在运行；请刷新目标页面后恢复'
    );
  }
  async function releaseNative(run) {
    if (!run.nativeLock) return;
    run.nativeLock = false;
    const request = chrome.tabs
      .sendMessage(run.tabId, { type: 'PC_RELEASE', payload: {} })
      .catch(() => {});
    await Promise.race([request, sleep(3000)]).catch(() => {});
  }
  function adoptReceipt(run, snapshot) {
    const pending = run.pending;
    run.sentUserKey = snapshot.lastUser.key;
    run.beforeAssistantKey = pending.baselineAssistantKey;
    run.delivery = {
      text: pending.text,
      attachment: pending.attachment,
      attachments: pending.attachments || (pending.attachment ? [pending.attachment] : []),
      attachmentAliases: pending.attachmentAliases || [],
      attachmentAliasMap: pending.attachmentAliasMap || {},
      attachmentUploaded: !!pending.attachmentUploaded,
      baselineUserKey: pending.baselineUserKey,
      baselineAssistantKey: pending.baselineAssistantKey,
      baselineMessages: pending.baselineMessages,
      attemptedAt: pending.attemptedAt || Date.now(),
      url: pending.url
    };
    run.targetUrl = snapshot.url;
    run.phase = 'waiting';
    run.sentAt = Date.now();
    if (M.conversationPath(snapshot.url)) {
      run.allowNewChat = false;
      if (!M.sameChat(pending.url, snapshot.url) || pending.baselineMessages?.length)
        run.bindingFinalized = true;
    }
    if (pending.isRepeat) run.repeated++;
    log(
      run,
      pending.isRepeat
        ? `Continuation ${run.repeated} sent`
        : `Sending step ${run.index + 1}/${run.flow.steps.length}`
    );
    run.pending = null;
    run.quietSignature = '';
    run.quietSince = 0;
    run.waitDiagnostic = '';
  }
  function persistAttachmentUpload(run, upload, operationId) {
    const operation = upload?.operation;
    if (!operation?.id || operation.runId !== run.id) return false;
    if (operationId && operation.id !== operationId) return false;
    const current = run.lastAttachmentUpload;
    if (current && current.operation?.runId === run.id) {
      if (
        current.operation.id === operation.id &&
        (current.sampledAt || 0) > (upload.sampledAt || 0)
      )
        return false;
      if (
        current.operation.id !== operation.id &&
        (current.sampledAt || 0) >= (upload.sampledAt || 0)
      )
        return false;
    }
    const bounded = boundedUpload(upload);
    if (!bounded) return false;
    bounded.persistedAt = Date.now();
    run.lastAttachmentUpload = bounded;
    return true;
  }
  async function acceptReceipt(run, snapshot) {
    const operationId = run.pending?.id;
    persistAttachmentUpload(run, snapshot.upload, operationId);
    adoptReceipt(run, snapshot);
    await save(run);
    if (
      snapshot.reader?.source === 'conversation-history' &&
      snapshot.operation?.id === operationId
    ) {
      await chrome.tabs.sendMessage(run.tabId, { type: 'PF_CANCEL' }).catch(() => {});
      for (let index = 0; index < 10; index++) {
        const response = await chrome.tabs
          .sendMessage(run.tabId, { type: 'PF_STATUS' })
          .catch(() => null);
        if (!response?.snapshot?.operation) break;
        await sleep(100);
      }
    }
    return run;
  }
  function boundedUpload(upload) {
    if (!upload || typeof upload !== 'object') return null;
    try {
      const copy = JSON.parse(JSON.stringify(upload));
      if (Array.isArray(copy.cards)) copy.cards = copy.cards.slice(0, 6);
      if (Array.isArray(copy.observedNames)) copy.observedNames = copy.observedNames.slice(-4);
      if (Array.isArray(copy.attachmentAliases))
        copy.attachmentAliases = copy.attachmentAliases.slice(-4);
      return copy;
    } catch {
      return null;
    }
  }
  async function onDelivery(runId, operationId, result) {
    const run = await getRun();
    if (!run || run.id !== runId) return;
    const persisted = persistAttachmentUpload(run, result?.upload, operationId);
    if (run.pending?.id !== operationId || run.status === 'cancelled') {
      if (persisted) await save(run);
      return;
    }
    if (
      result?.snapshot &&
      matchTarget(run, result.snapshot) &&
      M.receipt(result.snapshot, run.pending)
    ) {
      await acceptReceipt(run, result.snapshot);
      return;
    }
    if (result?.attempted) {
      const snapshot = await status(run.tabId).catch(() => null);
      if (snapshot && matchTarget(run, snapshot) && M.receipt(snapshot, run.pending)) {
        await acceptReceipt(run, snapshot);
        return;
      }
    }
    if (result?.attempted === false) run.pending.attemptedAt = 0;
    if (run.status === 'paused') {
      if (!/^OPERATION_(?:CANCELLED|BUSY)/.test(result?.error || ''))
        run.reason = result?.error || run.reason;
      await save(run);
      return;
    }
    await pause(run, result?.error || '页面未确认发送结果，请核对对话后恢复');
  }
  // Approval belongs to one composer and one dispatch, never to the saved flow.
  function preparedDraft(snapshot, text, isRepeat = false) {
    return {
      original: snapshot.draft,
      text,
      isRepeat,
      documentId: snapshot.documentId,
      userKey: snapshot.lastUser?.key || ''
    };
  }
  async function dispatch(run, snapshot, repeatText) {
    // A tick that was abandoned by the scheduler watchdog may resume later; two
    // dispatches for the same step must never both reach the page.
    const stored = await getRun();
    if (
      !stored ||
      stored.id !== run.id ||
      stored.status !== 'running' ||
      stored.pending ||
      stored.phase !== 'ready'
    )
      return;
    run = stored;
    await acquireNative(run);
    if (snapshot.generating || !snapshot.hasComposer) {
      if (!run.waitComposerLogged) {
        run.waitComposerLogged = true;
        log(run, 'Waiting: the composer is not ready on the page');
        await save(run);
      }
      arm(run);
      return;
    }
    run.waitComposerLogged = false;
    const current = run.flow.steps[run.index],
      isRepeat = repeatText !== undefined,
      draft = run.preparedDraft;
    if (
      (snapshot.draft || '') !== (draft?.original || '') ||
      (draft &&
        (draft.documentId !== snapshot.documentId ||
          draft.userKey !== (snapshot.lastUser?.key || '') ||
          draft.isRepeat !== isRepeat))
    ) {
      await pause(run, '网页草稿或对话已变化，未发送。请核对后再恢复');
      return;
    }
    const pending = {
      id: M.id(),
      runId: run.id,
      url: run.targetUrl,
      text: draft ? draft.text : isRepeat ? repeatText : current.text,
      initialDraft: draft?.original || '',
      step: run.index + 1,
      attachment: isRepeat ? null : current.attachment,
      attachments: isRepeat
        ? []
        : current.attachments || (current.attachment ? [current.attachment] : []),
      attachmentAliases: !isRepeat ? run.resumeAttachmentAliases || [] : [],
      attachmentAliasMap: !isRepeat ? run.resumeAliasMap || {} : {},
      uploadedIds: [],
      reuseAttachment:
        !isRepeat && !!current.attachment && run.resumeAttachmentId === current.attachment.id,
      reuseAttachments:
        !isRepeat &&
        !!current.attachments?.length &&
        JSON.stringify(run.resumeAttachmentIds || []) ===
          JSON.stringify(current.attachments.map((ref) => ref.id)),
      baselineUserKey: snapshot.lastUser?.key || '',
      baselineAssistantKey: snapshot.assistant?.key || '',
      baselineMessages: snapshot.messages?.slice(-40),
      documentId: snapshot.documentId,
      isRepeat,
      createdAt: Date.now(),
      attemptedAt: 0
    };
    delete run.preparedDraft;
    delete run.resumeAttachmentId;
    delete run.resumeAttachmentAliases;
    delete run.resumeAttachmentIds;
    delete run.resumeAliasMap;
    run.pending = pending;
    run.uploadWaitReason = '';
    run.phase = pending.attachments.length ? 'uploading' : 'sending';
    log(
      run,
      pending.attachments.length
        ? `Uploading step ${run.index + 1}/${run.flow.steps.length}: ${pending.attachments.map((a) => a.name).join('、')}`
        : isRepeat
          ? 'Preparing continuation'
          : `Preparing step ${run.index + 1}/${run.flow.steps.length}`
    );
    await save(run);
    chrome.tabs
      .sendMessage(run.tabId, { type: 'PF_SEND', operation: pending })
      .then(
        (result) => enqueue(() => onDelivery(run.id, pending.id, result)),
        (error) =>
          enqueue(() =>
            onDelivery(run.id, pending.id, { ok: false, error: `网页连接中断：${error.message}` })
          )
      )
      .catch(() => {});
  }
  async function tick() {
    const run = await getRun();
    if (!run || run.status !== 'running') return;
    try {
      const snapshot = await status(run.tabId);
      const target = run.targetUrl;
      if (!matchTarget(run, snapshot)) return pause(run, '目标页已离开锁定对话');
      if (target !== run.targetUrl) await save(run);
      if (snapshot.error) return pause(run, snapshot.error);
      if (run.pending) {
        if (
          (run.pending.attachments?.length || run.pending.attachment) &&
          !run.pending.attemptedAt &&
          snapshot.upload?.elapsedMs > 3000 &&
          snapshot.upload.waitingFor !== 'ready' &&
          run.uploadWaitReason !== snapshot.upload.waitingFor
        ) {
          run.uploadWaitReason = snapshot.upload.waitingFor;
          log(run, 'Upload pending: ' + run.uploadWaitReason, 'info', 'prompt_chain.upload');
          await save(run);
        }
        if (M.receipt(snapshot, run.pending)) return acceptReceipt(run, snapshot);
        if (snapshot.documentId !== run.pending.documentId)
          return pause(run, '页面已刷新，上一项操作尚未确认，请核对草稿和对话');
        if (snapshot.operation?.id === run.pending.id) {
          arm(run);
          return;
        }
        if (Date.now() - run.pending.createdAt > 20000)
          return pause(run, '发送过程已中断，尚未确认送达，请核对后恢复');
        arm(run);
        return;
      }
      if (run.phase === 'ready') {
        if (snapshot.generating) {
          arm(run);
          return;
        }
        return dispatch(run, snapshot);
      }
      if (Date.now() - run.sentAt > 30 * 60 * 1000)
        return pause(run, '等待回答已超过 30 分钟，已暂停');
      const decision = M.replyDecision(run, snapshot);
      if (decision.type === 'pause') return pause(run, decision.reason);
      if (decision.type === 'wait') {
        let changed = false;
        if (Date.now() - run.sentAt >= 15000 && run.waitDiagnostic !== decision.reason) {
          run.waitDiagnostic = decision.reason;
          log(run, 'Waiting: ' + logReason(decision.reason));
          changed = true;
        }
        if (run.quietSignature !== decision.signature || run.quietSince !== decision.since) {
          run.quietSignature = decision.signature;
          run.quietSince = decision.since;
          changed = true;
        }
        if (changed) await save(run);
        else arm(run);
        return;
      }
      if (decision.type === 'repeat') return dispatch(run, snapshot, decision.text);
      log(run, `Completed step ${run.index + 1}/${run.flow.steps.length}`, 'success');
      run.index++;
      run.repeated = 0;
      run.phase = 'ready';
      run.quietSignature = '';
      run.quietSince = 0;
      if (run.index >= run.flow.steps.length) {
        await releaseNative(run);
        run.status = 'completed';
        run.phase = 'completed';
        run.reason = '全部步骤执行完成';
        log(run, 'Flow completed', 'success');
        await chrome.alarms.clear(ALARM);
      }
      await save(run);
      if (run.status === 'running') return dispatch(run, snapshot);
    } catch (error) {
      await pause(run, error);
    }
  }
  async function start(message) {
    const previous = await getRun();
    if (previous && M.ACTIVE.has(previous.status)) throw new Error('先停止或完成当前流程');
    let input = M.flow(message.flow);
    if (fileMatch?.canMatch(input)) {
      const directory = await S.getDirectory();
      if (directory) {
        const report = await fileMatch.match(input, directory.handle, S);
        if (report.matched) {
          await S.saveFlow(input);
        }
      }
    }
    const flow = M.validateFlow(input),
      tab = await chrome.tabs.get(message.tabId);
    if (!M.allowedUrl(tab.url)) throw new Error('请选择 ChatGPT、Gemini 或 DeepSeek 对话页');
    for (const step of flow.steps) {
      for (const ref of step.attachments || (step.attachment ? [step.attachment] : [])) {
        const file = await S.getFile(ref.id);
        if (
          !file ||
          file.size !== ref.size ||
          file.name !== ref.name ||
          file.bytes.byteLength !== file.size
        )
          throw new Error(`附件缺失或不完整：${ref.name}`);
      }
    }
    const snapshot = await connection.connect(tab.id);
    if (!M.sameChat(tab.url, snapshot.url)) throw new Error('连接期间对话已切换，请核对后重新运行');
    if (!snapshot.hasComposer) throw new Error('请先打开新聊天或具体对话');
    let draft;
    if (snapshot.draft) {
      const first = flow.steps[0];
      const prompt = M.norm(first.text);
      const append = prompt && prompt !== snapshot.draft;
      const answer = await chrome.tabs.sendMessage(tab.id, {
        type: 'PF_CONFIRM_DRAFT',
        documentId: snapshot.documentId,
        url: snapshot.url,
        draft: snapshot.draft,
        action: append
          ? '把第一步提示词接在当前草稿后面，一起发送'
          : prompt
            ? '草稿与第一步相同，只发送一次'
            : '将当前草稿作为第一步的文字发送',
        filenames: first.attachments.map((ref) => ref.name)
      });
      if (!answer?.approved)
        throw new Error('流程未启动，网页草稿已保留');
      draft = preparedDraft(snapshot, append ? snapshot.draft + '\n' + first.text : snapshot.draft);
    }
    const run = {
      id: M.id(),
      flow,
      preparedDraft: draft,
      tabId: tab.id,
      tabTitle: M.platforms.names[M.platforms.providerFor(tab.url)],
      targetUrl: snapshot.url,
      allowNewChat: !M.conversationPath(snapshot.url),
      status: 'running',
      phase: 'ready',
      index: 0,
      repeated: 0,
      logs: [],
      reason: '',
      pending: null,
      startedAt: Date.now()
    };
    log(run, `Conversation locked: ${M.platforms.names[M.platforms.providerFor(tab.url)]}`);
    await save(run);
    await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
    requestTick();
    return run;
  }
  async function resume(retry = false) {
    const run = await getRun();
    if (!run || run.status !== 'paused') throw new Error('没有暂停的流程');
    let snapshot;
    try {
      snapshot = await connection.connect(run.tabId);
    } catch (error) {
      if (!/^TARGET_TAB_/.test(error.message)) throw error;
    }
    if (!snapshot || !matchTarget(run, snapshot)) {
      const target = await rebind(run);
      if (!target.tab || target.tab.id === run.tabId)
        throw new Error(target.error || '请回到流程锁定的原对话');
      snapshot = await connection.connect(target.tab.id);
      if (!M.sameChat(run.targetUrl, snapshot.url)) throw new Error('请回到流程锁定的原对话');
      if (!M.conversationPath(run.targetUrl) && (snapshot.lastUser || snapshot.draft || snapshot.generating))
        throw new Error('这个页面已有消息或草稿，请先核对后再恢复');
      run.tabId = target.tab.id;
      run.tabTitle = M.platforms.names[M.platforms.providerFor(target.tab.url)] || run.tabTitle;
      log(run, `Rebound to reopened conversation (tab ${run.tabId})`);
    }
    if (snapshot.operation) throw new Error('页面正在结束上一个操作，请稍后再恢复');
    // A manual resume means the user checked the conversation; let a partial DOM
    // still accept the delivery when the newest user message matches exactly.
    if (run.delivery) {
      run.delivery.userConfirmed = true;
      await save(run);
    }
    if (run.pending && M.receipt(snapshot, run.pending)) {
      persistAttachmentUpload(run, snapshot.upload, run.pending.id);
      adoptReceipt(run, snapshot);
      retry = false;
    } else if (run.pending) {
      if (run.pending.attemptedAt) {
        const before = run.pending.baselineMessages;
        const recent = snapshot.messages || [];
        const unchanged =
          Array.isArray(before) &&
          JSON.stringify(
            (before.length ? recent.slice(-before.length) : recent).map(
              ({ key, role, fingerprint }) => ({ key, role, fingerprint })
            )
          ) ===
            JSON.stringify(
              before.map(({ key, role, fingerprint }) => ({ key, role, fingerprint }))
            );
        if (!unchanged || snapshot.generating)
          throw new Error(
            'SEND_RECEIPT_UNCONFIRMED: New conversation content was found; delivery could not be matched. No message was resent.'
          );
        if (!retry)
          throw new Error(
            'RESEND_CONFIRMATION_REQUIRED: No new message was found. Confirm before resending this step.'
          );
      }
      if (snapshot.generating) throw new Error('请等待当前回答完成');
      if (snapshot.draft) {
        const pending = run.pending;
        if (
          (snapshot.draft !== M.norm(pending.text) && snapshot.draft !== pending.initialDraft) ||
          (snapshot.lastUser?.key || '') !== pending.baselineUserKey ||
          (snapshot.assistant?.key || '') !== pending.baselineAssistantKey
        )
          throw new Error('草稿或对话与暂停时不同，未发送。请先保存或清空草稿');
        run.preparedDraft = preparedDraft(snapshot, pending.text, pending.isRepeat);
      }
      if (!run.pending.attemptedAt && (run.pending.attachments?.length || run.pending.attachment)) {
        const refs =
          run.pending.attachments || (run.pending.attachment ? [run.pending.attachment] : []);
        run.resumeAttachmentIds = refs.map((ref) => ref.id);
        run.resumeAliasMap = run.pending.attachmentAliasMap || {};
        run.resumeAttachmentId = refs[0]?.id || null;
        run.resumeAttachmentAliases = run.pending.attachmentAliases || [];
      }
      run.phase = run.pending.isRepeat ? 'waiting' : 'ready';
      run.pending = null;
    }
    if (!snapshot.draft) delete run.preparedDraft;
    if (retry && run.phase === 'waiting') {
      if (snapshot.draft || snapshot.generating) throw new Error('请先清空草稿并等待当前回答完成');
      run.phase = 'ready';
      run.repeated = 0;
    }
    if (run.phase === 'waiting') {
      run.sentAt = Date.now();
      run.quietSignature = '';
      run.quietSince = 0;
      run.waitDiagnostic = '';
    }
    run.status = 'running';
    run.reason = '';
    log(run, retry ? 'Retry requested by user' : 'Flow resumed');
    await save(run);
    await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
    requestTick();
    return run;
  }
  async function stop() {
    const run = await getRun();
    if (run) {
      await releaseNative(run);
      run.status = 'cancelled';
      run.reason = '已停止流程';
      log(run, 'Flow stopped');
      await save(run);
      chrome.tabs.sendMessage(run.tabId, { type: 'PF_CANCEL' }).catch(() => {});
    }
    await chrome.alarms.clear(ALARM);
  }
  return { start, resume, pause, stop, tick };
}
