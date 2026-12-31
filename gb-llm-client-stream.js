(function () {
  'use strict';

  // BEGIN GENERATED AI WRITING STYLE (python app/build_ai_writing_style.py)
  const AI_WRITING_STYLE_PROMPT = "=== 文章表現の標準方針 ===\n依頼に合う自然な文章で、人物、行動、理由、結果を具体的に書いてください。\n通常の説明・提案・評価では「構造」「足場」「刺さる」「効く」「置く」を、抽象的な説明や比喩の便利語として使わないでください。活用形も同様です。\n単なる類語への置換で済ませず、何がどう変わるのかを書いてください。\n例: 「読者に刺さる展開」では、誰がどの出来事に共感するのかを説明する。\n例: 「伏線を置く」では、どの場面で何を示し、後でどう明らかになるかを書く。\nAIが新しく書く通常の文章ではemダッシュ（—、U+2014）を使わず、句点・読点・必要な括弧で文章を組み立ててください。別のダッシュへの一律置換はしないでください。長音符、マイナス、ハイフン、日本語のダッシュ全般の禁止には広げないでください。\n抽象的な評価、根拠のない称賛、決まり文句の導入や締めを避け、依頼への答えから書き始めてください。見出し・箇条書き・文章量は用途に合わせてください。\n引用、保持を求められた原文、固有名詞、必要な専門用語（データ構造、構造式など）、字義どおりの動作（机に本を置くなど）、対象語自体の説明、機械可読値は正確に保持してください。引用内の対象語やemダッシュも変更しないでください。\n例外は該当箇所だけに適用し、周囲の説明には標準方針を使ってください。自分で生成した文章を引用扱いにして回避しないでください。\n利用者が明示した表現指定は必要な箇所で優先し、作品や人物の話し方を尊重してください。標準方針を理由に意味、事実、参照先を変えないでください。\n返答を確定する前に、対象表現と不自然な言い換えを見直してください。\n\n=== 生成文章への適用 ===\n文章表現の標準方針はチャットの返答に加え、ノート、シナリオ、シート、ボード、スケジュール、フォーム（シートのフォームビューと独立フォーム）に新しく書く自然文にも適用します。\n生成計画やツール引数に含まれる新規タイトル・保存名、見出し、本文、台詞、説明、テキスト値、設問、表示ラベル、入力例、送信・完了メッセージも対象です。\n既存データの転記、引用、専門用語、指定された名前、ID、既存パス、リンク先、数式、日時、状態、型、Schemaのキーや列挙値は正確に保持してください。既存ファイルを文体改善のために巡回・改変せず、依頼された範囲の新しい文章だけに適用してください。\n保存ツールを呼ぶ前に生成する文章を見直し、保存後の文章を一括置換しないでください。追加の校正モデル呼び出しや自動再生成は行わないでください。\n文体指示は保存形式、権限、ツールの入力契約を変更しません。利用できるツールや作成可能な形式も追加しません。";
  // END GENERATED AI WRITING STYLE

  function _providerKey(provider) {
    return String(provider || '').trim().toLowerCase() || 'gemini';
  }

  function _friendlyProviderErrorMessage(value) {
    const text = String(value || '').trim();
    const lower = text.toLowerCase();
    if (
      lower.includes('invalid authentication') ||
      lower.includes('invalid api key') ||
      lower.includes('incorrect api key') ||
      lower.includes('api key is invalid') ||
      lower.includes('http 401') ||
      (lower.includes('401') && (lower.includes('auth') || lower.includes('unauthorized')))
    ) {
      return 'APIキーが無効、またはこのモデルを使う権限がありません。設定 > LLMで該当APIキーを保存し直し、モデルを選び直してから再送信してください。';
    }
    if (lower.includes('insufficient_quota') || lower.includes('exceeded your current quota')) {
      return 'OpenAI APIの利用枠または請求設定の上限に達しています。Meldex内の使用額表示とは別に、OpenAI Platform側のクレジット・請求設定・利用上限を確認してください。';
    }
    if (lower.includes('rate_limit') || lower.includes('rate limit')) {
      return 'AIサービス側の短時間の利用制限に達しました。少し時間を置いてから再送信してください。';
    }
    return text;
  }

  function _messageText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map(part => {
        if (!part || typeof part !== 'object') return '';
        if (part.type === 'text') return String(part.text || '');
        const name = _attachmentName(part);
        return `[${part.type === 'document' ? 'PDF' : '添付'}: ${name}]`;
      }).filter(Boolean).join('\n');
    }
    return String(content || '');
  }

  function _dataUrlParts(value) {
    const text = String(value || '');
    const match = /^data:([^;,]+)(;base64)?,(.*)$/i.exec(text);
    if (!match || !match[2]) return null;
    return {
      mimeType: match[1] || 'application/octet-stream',
      data: match[3] || '',
      dataUrl: text,
    };
  }

  function _attachmentDataUrl(part) {
    return String(part?.dataUrl || (String(part?.url || '').startsWith('data:') ? part.url : '') || '');
  }

  function _base64ByteLength(data) {
    return Math.max(0,Math.floor(data.length*3/4)-(data.endsWith('==')?2:data.endsWith('=')?1:0));
  }

  async function _hydrateClientAttachments(body,signal) {
    const cache=new Map();
    let bytes=0;
    const reserve=size=>{bytes+=size;if(size>32*1024*1024||bytes>64*1024*1024)throw new Error('添付ファイルが大きすぎます。1件32MB、合計64MB以下にしてください');};
    const current=()=>{if(signal?.aborted)throw new DOMException('操作を中止しました','AbortError');};
    const read=async part=>{
      current();
      if(!part||!['image','document'].includes(part.type))return part;
      const inline=_dataUrlParts(_attachmentDataUrl(part));
      if(inline){reserve(_base64ByteLength(inline.data));return part;}
      const path=String(part.path||'').replace(/\\/g,'/');
      const valid=part.type==='document'?/\.pdf$/i.test(path):/\.(?:png|jpe?g|gif|webp|bmp|svg)$/i.test(path);
      if(!path||!valid||/^(?:https?:|file:|data:|blob:|javascript:|\/\/)/i.test(path)
        ||path.split('/').some(item=>item==='.'||item==='..')
        ||!window.MeldexLlmTools?.isProtectedPath||window.MeldexLlmTools.isProtectedPath(path,{chatAttachment:true}))
        throw new Error('添付ファイルの保存先を確認できません。添付し直してください');
      if(!cache.has(path))cache.set(path,(async()=>{
        const base=typeof API_BASE==='string'?API_BASE:'/api';
        let blob;
        try {
          const response=await fetch(base+'/file-raw?path='+encodeURIComponent(path),{signal});
          if(!response.ok)throw new Error('attachment read failed');
          blob=await response.blob();
        } catch(error) {
          if(signal?.aborted||_isAbortError(error))throw new DOMException('操作を中止しました','AbortError');
          throw new Error('添付ファイルを読み込めません。保存先を確認して再試行してください');
        }
        current();
        if(blob.size>32*1024*1024)throw new Error('添付ファイルは1件32MB以下にしてください');
        const mime=String(part.mimeType||part.mime_type||blob.type||'');
        if(part.type==='document'?mime!=='application/pdf':!mime.startsWith('image/'))throw new Error('添付ファイルの種類を確認できません');
        return new Promise((resolve,reject)=>{
          const reader=new FileReader();
          const abort=()=>reader.abort();
          const finish=(fn,value)=>{signal?.removeEventListener('abort',abort);fn(value);};
          reader.onload=()=>finish(resolve,String(reader.result));
          reader.onerror=()=>finish(reject,new Error('添付ファイルを読み込めません'));
          reader.onabort=()=>finish(reject,new DOMException('操作を中止しました','AbortError'));
          signal?.addEventListener('abort',abort,{once:true});
          reader.readAsDataURL(blob.type===mime?blob:blob.slice(0,blob.size,mime));
        });
      })());
      const dataUrl=await cache.get(path);current();
      reserve(_base64ByteLength(_dataUrlParts(dataUrl).data));
      return {...part,dataUrl};
    };
    const messages=[];
    for(const message of body.messages||[]){
      if(!Array.isArray(message?.content)){messages.push(message);continue;}
      const content=[];
      for(const part of message.content)content.push(await read(part));
      messages.push({...message,content});
    }
    return {...body,messages};
  }

  function _attachmentName(part) {
    return part?.name || part?.path || part?.url || part?.mimeType || part?.mime || part?.type || 'attachment';
  }

  function _messageParts(content) {
    if (typeof content === 'string') return [{ type: 'text', text: content }];
    if (!Array.isArray(content)) return [{ type: 'text', text: String(content || '') }];
    return content
      .filter(part => part != null)
      .map(part => (typeof part === 'object' ? { ...part } : { type: 'text', text: String(part || '') }));
  }

  function _chatMessages(body) {
    return (Array.isArray(body?.messages) ? body.messages : [])
      .filter(message => message && (message.role === 'user' || message.role === 'assistant'))
      .map(message => ({ role: message.role, text: _messageText(message.content), parts: _messageParts(message.content) }))
      .filter(message => message.text || message.parts.some(part => _attachmentDataUrl(part)));
  }

  function _anthropicContent(parts, fallbackText) {
    const result = [];
    (parts || []).forEach(part => {
      if (!part || typeof part !== 'object') return;
      if (part.type === 'text') {
        const text = String(part.text || '');
        if (text) result.push({ type: 'text', text });
        return;
      }
      const data = _dataUrlParts(_attachmentDataUrl(part));
      if (!data) {
        result.push({ type: 'text', text: `[${part.type === 'document' ? 'PDF' : '添付'}: ${_attachmentName(part)}]` });
        return;
      }
      if (part.type === 'document' || data.mimeType === 'application/pdf') {
        result.push({ type: 'document', source: { type: 'base64', media_type: data.mimeType, data: data.data }, title: String(part.name || 'document') });
        return;
      }
      if (String(data.mimeType || '').startsWith('image/')) {
        result.push({ type: 'image', source: { type: 'base64', media_type: data.mimeType, data: data.data } });
      }
    });
    if (!result.length && fallbackText) result.push({ type: 'text', text: fallbackText });
    return result.length === 1 && result[0].type === 'text' ? result[0].text : result;
  }

  function _openAiChatContent(parts, fallbackText) {
    const result = [];
    (parts || []).forEach(part => {
      if (!part || typeof part !== 'object') return;
      if (part.type === 'text') {
        const text = String(part.text || '');
        if (text) result.push({ type: 'text', text });
        return;
      }
      const data = _dataUrlParts(_attachmentDataUrl(part));
      if (data && String(data.mimeType || '').startsWith('image/')) {
        result.push({ type: 'image_url', image_url: { url: data.dataUrl } });
        return;
      }
      if (data && (part.type === 'document' || data.mimeType === 'application/pdf')) {
        result.push({ type: 'file', file: { filename: String(part.name || 'document.pdf'), file_data: data.dataUrl } });
        return;
      }
      result.push({ type: 'text', text: `[${part.type === 'document' ? 'PDF' : '添付'}: ${_attachmentName(part)}]` });
    });
    if (!result.length && fallbackText) result.push({ type: 'text', text: fallbackText });
    return result.length === 1 && result[0].type === 'text' ? result[0].text : result;
  }

  function _openAiResponsesContent(parts, fallbackText) {
    const result = [];
    (parts || []).forEach(part => {
      if (!part || typeof part !== 'object') return;
      if (part.type === 'text') {
        const text = String(part.text || '');
        if (text) result.push({ type: 'input_text', text });
        return;
      }
      const data = _dataUrlParts(_attachmentDataUrl(part));
      if (data && String(data.mimeType || '').startsWith('image/')) {
        result.push({ type: 'input_image', image_url: data.dataUrl });
        return;
      }
      if (data && (part.type === 'document' || data.mimeType === 'application/pdf')) {
        result.push({ type: 'input_file', filename: String(part.name || 'document.pdf'), file_data: data.dataUrl });
        return;
      }
      result.push({ type: 'input_text', text: `[${part.type === 'document' ? 'PDF' : '添付'}: ${_attachmentName(part)}]` });
    });
    if (!result.length && fallbackText) result.push({ type: 'input_text', text: fallbackText });
    return result;
  }

  function _geminiParts(parts, fallbackText) {
    const result = [];
    (parts || []).forEach(part => {
      if (!part || typeof part !== 'object') return;
      if (part.type === 'text') {
        const text = String(part.text || '');
        if (text) result.push({ text });
        return;
      }
      const data = _dataUrlParts(_attachmentDataUrl(part));
      if (data) {
        result.push({ inlineData: { mimeType: data.mimeType, data: data.data } });
        return;
      }
      result.push({ text: `[${part.type === 'document' ? 'PDF' : '添付'}: ${_attachmentName(part)}]` });
    });
    if (!result.length && fallbackText) result.push({ text: fallbackText });
    return result;
  }

  function _generationNumber(body, key, fallback, min, max) {
    const value = Number(body?.[key]);
    if (!Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, value));
  }

  function _requestFlag(body, key, defaultValue) {
    if (!body || !(key in body)) return !!defaultValue;
    const value = body[key];
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      return !['', '0', 'false', 'no', 'off'].includes(value.trim().toLowerCase());
    }
    return !!value;
  }

  function _isAbortError(err) {
    return err?.name === 'AbortError' || String(err?.message || err || '').toLowerCase().includes('abort');
  }

  const CLIENT_USAGE_LOG_KEY = 'meldex-cloud-chat-usage-log';
  const CLIENT_BUDGET_KEY = 'meldex-cloud-chat-budget';
  const CLIENT_PRICE_PER_MILLION = {
    groq: {
      'openai/gpt-oss-20b': { input: 0.17, output: 0.36, cache_read: 0.17, cache_write: 0.17 },
      'openai/gpt-oss-120b': { input: 0.33, output: 0.71, cache_read: 0.33, cache_write: 0.33 },
    },
    muse: {
      'muse-spark-1.3': { input: 1.25, output: 4.25, cache_read: 0.15, cache_write: 1.25 },
      'muse-wonder-1.0': { input: 4.00, output: 20.00, cache_read: 0.20, cache_write: 4.00 },
      default: { input: 4.00, output: 20.00, cache_read: 0.20, cache_write: 4.00 },
    },
    qwen: {
      'qwen4-max': { input: 1.5, output: 4.5, cache_read: 0.075, cache_write: 1.5 },
      'qwen4-35b-a3b': { input: 0.20, output: 1.00, cache_read: 0.05, cache_write: 0.20 },
      default: { input: 0.50, output: 2.00, cache_read: 0.10, cache_write: 0.50 },
    },
    gemini: {
      'gemini-4-neon': { input: 3, output: 15, cache_read: 0.15, cache_write: 3 },
      'gemini-helium': { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 1.5 },
      'gemini-4-hydrogen': { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 1.5 },
      'gemini-4-carbon': { input: 4, output: 20, cache_read: 0.2, cache_write: 4 },
      'gemini-4-argon': { input: 4, output: 20, cache_read: 0.2, cache_write: 4 },
      // 未登録の同系統モデルは既定値で過小見積りしないよう、系統の通常料金で見積もる。
      'gemini-4': { input: 4, output: 20, cache_read: 0.2, cache_write: 4 },
      'gemini-3.8-flash': { input: 1.5, output: 7.5, cache_read: 0.15, cache_write: 1.5 },
      'gemini-3.7-flash': { input: 1.5, output: 7.5, cache_read: 0.15, cache_write: 1.5 },
      'gemini-3.6-flash': { input: 1.5, output: 7.5, cache_read: 0.15, cache_write: 1.5 },
      'gemini-3.5-flash-lite': { input: 0.3, output: 2.5, cache_read: 0.03, cache_write: 0.3 },
      'gemini-3.1-flash-lite': { input: 0.5, output: 1.5, cache_read: 0.05, cache_write: 0.5 },
      default: { input: 0.30, output: 2.50, cache_read: 0.05, cache_write: 0.30 },
      'gemini-3': { input: 2.00, output: 12.00, cache_read: 0.20, cache_write: 2.00 },
      'gemini-2.5-pro': { input: 1.25, output: 10.00, cache_read: 0.31, cache_write: 1.25 },
      'gemini-2.5-flash-lite': { input: 0.10, output: 0.40, cache_read: 0.01, cache_write: 0.10 },
      'gemini-2.5-flash': { input: 0.30, output: 2.50, cache_read: 0.05, cache_write: 0.30 },
    },
    anthropic: {
      'claude-haiku-5-5': { input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625 },
      'claude-fable-5-2': { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
      'claude-fable-5-1': { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
      'claude-fable': { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
      'claude-opus-5-6': { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
      'claude-sonnet-5-6': { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
      'claude-opus-5-5': { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
      'claude-sonnet-5-5': { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
      default: { input: 3.00, output: 15.00, cache_read: 0.30, cache_write: 3.75 },
      'claude-haiku': { input: 1.00, output: 5.00, cache_read: 0.10, cache_write: 1.25 },
      'claude-sonnet': { input: 3.00, output: 15.00, cache_read: 0.30, cache_write: 3.75 },
      'claude-opus': { input: 5.00, output: 25.00, cache_read: 0.50, cache_write: 6.25 },
    },
    openai: {
      'gpt-6.3-astra': { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
      'gpt-6.2-astra': { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
      'gpt-6.2-sol': { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
      'gpt-6-astra': { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
      'gpt-6.1-terra': { input: 1, output: 5, cache_read: 0.05, cache_write: 1.25 },
      'gpt-6.1-sol': { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
      'gpt-6-luna': { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
      'gpt-6': { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
      default: { input: 0.75, output: 4.50, cache_read: 0.10, cache_write: 0.75 },
      'gpt-5.5': { input: 5.00, output: 30.00, cache_read: 0.50, cache_write: 5.00 },
      'gpt-5.4-mini': { input: 0.75, output: 4.50, cache_read: 0.10, cache_write: 0.75 },
      'gpt-5.4-nano': { input: 0.15, output: 0.90, cache_read: 0.03, cache_write: 0.15 },
      'gpt-5.4': { input: 2.50, output: 15.00, cache_read: 0.25, cache_write: 2.50 },
    },
  };

  function _priceRate(provider, model) {
    const table = CLIENT_PRICE_PER_MILLION[_providerKey(provider)] || {};
    const modelId = String(model || '').toLowerCase();
    for (const [prefix, rate] of Object.entries(table)) {
      if (prefix !== 'default' && modelId.startsWith(prefix)) return rate;
    }
    return table.default || { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  }

  function _usageTokens(usage) {
    const promptDetails = usage?.prompt_tokens_details || usage?.input_tokens_details || {};
    const cacheRead = Number(
      usage?.cache_read_tokens
      || usage?.cached_tokens
      || promptDetails.cached_tokens
      || usage?.cachedContentTokenCount
      || 0
    ) || 0;
    return {
      input: Number(usage?.input_tokens || usage?.prompt_tokens || usage?.promptTokenCount || 0) || 0,
      output: Number(usage?.output_tokens || usage?.completion_tokens || usage?.candidatesTokenCount || 0) || 0,
      cache_read: cacheRead,
      cache_write: Number(usage?.cache_write_tokens || 0) || 0,
    };
  }

  function _estimateCostUsd(provider, model, usage) {
    const tokens = _usageTokens(usage || {});
    const rate = _priceRate(provider, model);
    const longContext = _providerKey(provider) === 'openai' && String(model || '').toLowerCase().startsWith('gpt-6') && tokens.input > 272000;
    return Math.round((
      tokens.input * rate.input * (longContext ? 2 : 1)
      + tokens.output * rate.output * (longContext ? 1.5 : 1)
      + tokens.cache_read * rate.cache_read * (longContext ? 2 : 1)
      + tokens.cache_write * rate.cache_write * (longContext ? 2 : 1)
    ) / 1_000_000 * 100_000_000) / 100_000_000;
  }

  function _loadClientBudgetSettings() {
    try {
      const parsed = JSON.parse(localStorage.getItem(CLIENT_BUDGET_KEY) || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function _loadClientUsageLog() {
    try {
      const parsed = JSON.parse(localStorage.getItem(CLIENT_USAGE_LOG_KEY) || '[]');
      return Array.isArray(parsed) ? parsed.filter(item => item && typeof item === 'object') : [];
    } catch {
      return [];
    }
  }

  function _saveClientUsageLog(log) {
    try {
      localStorage.setItem(CLIENT_USAGE_LOG_KEY, JSON.stringify((log || []).slice(-2000)));
    } catch {}
  }

  function _usageTotals(log, sessionId) {
    const now = Date.now();
    const dayStart = now - 24 * 60 * 60 * 1000;
    const monthStart = now - 30 * 24 * 60 * 60 * 1000;
    const empty = { cost_usd: 0, input_tokens: 0, output_tokens: 0 };
    const sum = (items) => items.reduce((acc, item) => ({
      cost_usd: acc.cost_usd + Number(item.estimated_cost_usd || 0),
      input_tokens: acc.input_tokens + Number(item.input_tokens || 0),
      output_tokens: acc.output_tokens + Number(item.output_tokens || 0),
    }), { ...empty });
    return {
      day: sum(log.filter(item => Number(item.timestamp || 0) >= dayStart)),
      month: sum(log.filter(item => Number(item.timestamp || 0) >= monthStart)),
      session: sum(log.filter(item => sessionId && item.session_id === sessionId)),
    };
  }

  function _estimatedInputTokens(body) {
    const text = _chatMessages(body).map(message => message.text || '').join('\n')
      + (body?._meldexToolTurns?.length ? JSON.stringify(body._meldexToolTurns) : '');
    let attachmentTokens=0;
    for(const message of _chatMessages(body))for(const part of message.parts){
      if(!['image','document'].includes(part?.type))continue;
      const data=_dataUrlParts(_attachmentDataUrl(part));
      const size=data?_base64ByteLength(data.data):0;
      attachmentTokens+=part.type==='image'?Math.max(2048,Math.min(200000,Math.ceil(size/256)))
        :Math.max(1024,Math.min(5000000,Math.ceil(size/4)));
    }
    return Math.max(1, Math.ceil(text.length / 4))+attachmentTokens;
  }

  function _assertClientBudget(body, provider, model) {
    const settings = _loadClientBudgetSettings();
    const sessionId = String(body?.session_id || '');
    const projectedUsage = {
      input_tokens: _estimatedInputTokens(body),
      output_tokens: Math.floor(_generationNumber(body, 'max_tokens', 8192, 1024, 32768)),
    };
    const projectedCost = _estimateCostUsd(provider, model, projectedUsage);
    const totals = _usageTotals(_loadClientUsageLog(), sessionId);
    const checks = [
      ['daily', 'day', 'daily_budget_usd', 'daily_mode', '日次'],
      ['monthly', 'month', 'monthly_budget_usd', 'monthly_mode', '月次'],
      ['session', 'session', 'session_budget_usd', 'session_mode', 'セッション'],
    ];
    for (const [, totalKey, budgetKey, modeKey, label] of checks) {
      const budget = Number(settings[budgetKey] || 0);
      const mode = String(settings[modeKey] || 'hard');
      if (!budget || mode === 'off') continue;
      const next = Number(totals[totalKey]?.cost_usd || 0) + projectedCost;
      if (next >= budget && mode === 'hard') {
        const err = new Error(`${label}予算 $${budget.toFixed(2)} に達するため、LLM送信を停止しました`);
        err.meldexCode = 'chat_budget_exceeded';
        throw err;
      }
    }
  }

  function _recordClientUsage({ provider, model, usage, sessionId, source }) {
    const tokens = _usageTokens(usage || {});
    if (!tokens.input && !tokens.output && !tokens.cache_read && !tokens.cache_write) return null;
    const record = {
      timestamp: Date.now(),
      provider: _providerKey(provider),
      model: String(model || ''),
      session_id: String(sessionId || ''),
      source: String(source || 'cloud-client'),
      input_tokens: tokens.input,
      output_tokens: tokens.output,
      cache_read_tokens: tokens.cache_read,
      cache_write_tokens: tokens.cache_write,
      estimated_cost_usd: _estimateCostUsd(provider, model, usage),
    };
    const log = _loadClientUsageLog();
    log.push(record);
    _saveClientUsageLog(log);
    return record;
  }

  function clientBudgetStatus(sessionId = '') {
    const settings = _loadClientBudgetSettings();
    const totals = _usageTotals(_loadClientUsageLog(), String(sessionId || ''));
    return { settings, totals, cloud: true };
  }

  function resetClientUsage() {
    _saveClientUsageLog([]);
    return { ok: true, cloud: true };
  }

  // 思考の深さの内部値。off/low/medium/high/xhigh/max/ultracode の7値
  // （ultracodeはclaude_code CLI限定の概念のため、このAPI直叩き経路には基本現れない）。
  // 旧3段階UI（オフ/標準/最大）からの移行のため standard は medium として扱う。
  const REASONING_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultracode'];

  function _reasoningLevel(body) {
    const raw = String(body?.reasoning_level || 'off').trim().toLowerCase();
    const value = raw === 'standard' ? 'medium' : raw;
    if (value === 'minimal' && body.model === 'gemini-helium') return value;
    return REASONING_LEVELS.includes(value) ? value : 'off';
  }

  // Anthropic旧世代（budget_tokens方式）向けの思考トークン予算。
  const ANTHROPIC_LEGACY_THINKING_BUDGET_BY_LEVEL = {
    low: 1024, medium: 2048, high: 4096, xhigh: 8192, max: 16384, ultracode: 16384,
  };
  // Gemini向けの思考トークン予算。Anthropicとは別テーブル（調整可能）。
  const GEMINI_THINKING_BUDGET_BY_LEVEL = {
    low: 1024, medium: 4000, high: 8000, xhigh: 12000, max: 16384, ultracode: 16384,
  };
  // OpenAI(reasoning_effort/reasoning.effort)向け。4段階のみのためmax/ultracodeはxhighへ丸める。
  const OPENAI_REASONING_EFFORT_BY_LEVEL = {
    low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh', ultracode: 'xhigh',
  };
  // adaptive thinking世代（output_config.effort）向け。
  const ANTHROPIC_ADAPTIVE_EFFORT_BY_LEVEL = {
    low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max', ultracode: 'max',
  };

  function _reasoningBudget(level) {
    return ANTHROPIC_LEGACY_THINKING_BUDGET_BY_LEVEL[level] ?? 2048;
  }

  function _geminiThinkingBudget(level) {
    return GEMINI_THINKING_BUDGET_BY_LEVEL[level] ?? 4000;
  }

  function _openAiReasoningEffort(level) {
    return OPENAI_REASONING_EFFORT_BY_LEVEL[level] || 'medium';
  }

  function _anthropicThinkingLimits(level, maxTokens) {
    const adjustedMax = Math.max(2048, Math.floor(Number(maxTokens) || 8192));
    const budget = Math.min(_reasoningBudget(level), adjustedMax - 1024);
    return {
      maxTokens: adjustedMax,
      budgetTokens: Math.max(1024, budget),
    };
  }

  // Claudeモデルの思考設定方式は世代で異なる（meldex_chat_stream_support.pyの
  // _anthropic_thinking_generation と対で管理すること）。
  // - "adaptiveFull": budget_tokensが400エラーになる世代。thinkingは{type:'adaptive'}のみを送り、
  //   深さはoutput_config.effortで指定する（disabledは送らない）。この世代はtemperature/top_p/
  //   top_kも既定値以外だと400になるため常に省略する。
  // - "adaptiveNoXhigh": 上と同じadaptive方式だがeffort='xhigh'は未対応（highへクランプ）。
  // - どちらにも一致しないモデルは従来のbudget_tokens方式を使う。
  const ANTHROPIC_ADAPTIVE_THINKING_MODEL_PREFIXES_FULL = ['claude-fable-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-sonnet-5', 'claude-haiku-5'];
  const ANTHROPIC_ADAPTIVE_THINKING_MODEL_PREFIXES_NO_XHIGH = ['claude-opus-4-6', 'claude-sonnet-4-6'];

  function _anthropicThinkingGeneration(model) {
    const name = String(model || '').trim().toLowerCase();
    if (ANTHROPIC_ADAPTIVE_THINKING_MODEL_PREFIXES_FULL.some(prefix => name.startsWith(prefix))) return 'adaptiveFull';
    if (ANTHROPIC_ADAPTIVE_THINKING_MODEL_PREFIXES_NO_XHIGH.some(prefix => name.startsWith(prefix))) return 'adaptiveNoXhigh';
    return 'legacyBudget';
  }

  function _anthropicSupportsSamplingParams(model) {
    return _anthropicThinkingGeneration(model) !== 'adaptiveFull';
  }

  function _anthropicReasoningEffort(level, generation) {
    let effort = ANTHROPIC_ADAPTIVE_EFFORT_BY_LEVEL[level] || 'medium';
    if (generation === 'adaptiveNoXhigh' && effort === 'xhigh') effort = 'high';
    return effort;
  }

  function _cloneChatMessage(message) {
    if (!message || typeof message !== 'object') return message;
    const clone = { ...message };
    if (Array.isArray(message.content)) {
      clone.content = message.content.map(part => (part && typeof part === 'object') ? { ...part } : part);
    }
    return clone;
  }

  function _fallbackCompressionSummary(messages) {
    const userLines = [];
    const assistantLines = [];
    (messages || []).forEach(message => {
      const text = _messageText(message?.content || '').trim().replace(/\s+/g, ' ');
      if (!text) return;
      if (message?.role === 'user' && userLines.length < 12) userLines.push('- ' + text.slice(0, 160));
      else if (message?.role === 'assistant' && assistantLines.length < 8) assistantLines.push('- ' + text.slice(0, 160));
    });
    const parts = ['これまでの会話の要約:'];
    if (userLines.length) parts.push('ユーザーの主な依頼:', ...userLines);
    if (assistantLines.length) parts.push('アシスタントの主な回答:', ...assistantLines);
    parts.push('以後の応答では、この要約と直近の会話を優先して文脈を引き継ぐ。');
    return parts.join('\n');
  }

  function _prepareClientStreamBody(body, send) {
    const system = String(body?.system_prompt || '');
    const source = {
      ...(body || {}),
      system_prompt: system.includes(AI_WRITING_STYLE_PROMPT)
        ? system
        : [system, AI_WRITING_STYLE_PROMPT].filter(Boolean).join('\n\n'),
    };
    const messages = Array.isArray(source.messages) ? source.messages : [];
    if (!_requestFlag(source, 'allow_auto_compress', false) || messages.length <= 50) return source;
    const keepCount = Math.max(4, Math.min(16, messages.length - 1));
    const oldMessages = messages.slice(0, messages.length - keepCount).map(message => ({
      ..._cloneChatMessage(message),
      compressed: true,
    }));
    const tailMessages = messages.slice(messages.length - keepCount).map(message => _cloneChatMessage(message));
    const summaryMessage = {
      role: 'assistant',
      content: _fallbackCompressionSummary(oldMessages),
      msg_id: 'summary_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      compressed_summary: true,
      original_message_count: oldMessages.length,
      original_messages: oldMessages,
    };
    send({
      type: 'compression',
      summary_message: summaryMessage,
      original_count: oldMessages.length,
      kept_count: tailMessages.length,
    });
    return { ...source, messages: [summaryMessage, ...tailMessages] };
  }

  function _sseResponse(start) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        const send = payload => controller.enqueue(encoder.encode('data: ' + JSON.stringify(payload) + '\n\n'));
        let errored = false;
        try {
          await start(send);
          send({ type: 'done' });
        } catch (err) {
          if (_isAbortError(err)) {
            errored = true;
            controller.error(err);
            return;
          }
          send({ type: 'error', error: _friendlyProviderErrorMessage(err?.message || String(err)) });
        } finally {
          if (!errored) controller.close();
        }
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      },
    });
  }

  async function _providerError(response) {
    let text = '';
    try {
      const data = await response.clone().json();
      text = data?.error?.message || data?.detail || data?.message || '';
    } catch {
      try { text = await response.text(); } catch {}
    }
    return _friendlyProviderErrorMessage(`HTTP ${response.status}${text ? ': ' + text : ''}`);
  }

  function _providerStreamError(data, eventType) {
    const type = String(data?.type || eventType || '').toLowerCase();
    const err = data?.error || data?.response?.error || data?.last_error || null;
    const message = err?.message || data?.message || data?.detail || data?.reason || '';
    if (type === 'error' || type.endsWith('.failed') || type.endsWith('.incomplete')) {
      return _friendlyProviderErrorMessage(message || type || 'ストリームエラー');
    }
    if (err && (err.message || err.type || err.code)) {
      return _friendlyProviderErrorMessage(err.message || err.type || err.code);
    }
    return '';
  }

  async function _readSse(response, onData) {
    if (!response.ok) throw new Error(await _providerError(response));
    if (!response.body) throw new Error('ストリームを開始できませんでした');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let eventType = '';
    let dataLines = [];
    const dispatch = () => {
      if (!dataLines.length) {
        eventType = '';
        return;
      }
      const dataText = dataLines.join('\n').trim();
      const currentEvent = eventType;
      eventType = '';
      dataLines = [];
      if (!dataText || dataText === '[DONE]') return;
      let data = null;
      try { data = JSON.parse(dataText); } catch { return; }
      const errorMessage = _providerStreamError(data, currentEvent);
      if (errorMessage) throw new Error(errorMessage);
      onData(data);
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trimEnd();
        if (!line) {
          dispatch();
          continue;
        }
        if (line.startsWith('event:')) {
          eventType = line.slice(6).trim();
          continue;
        }
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
    }
    if (buffer.trim()) {
      const line = buffer.trimEnd();
      if (line.startsWith('event:')) eventType = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    dispatch();
  }

  function _defaultModel(provider, model) {
    if (model) return model;
    if (provider === 'anthropic') return 'claude-sonnet-5-5';
    if (provider === 'openai') return 'gpt-6-luna';
    return 'gemini-3.8-flash';
  }

  async function _streamAnthropic(body, apiKey, send, signal) {
    const model = _defaultModel('anthropic', body.model);
    const maxTokens = Math.floor(_generationNumber(body, 'max_tokens', 8192, 1024, 32768));
    const reasoningLevel = _reasoningLevel(body);
    const thinkingGeneration = _anthropicThinkingGeneration(model);
    const payload = {
      model,
      system: String(body.system_prompt || ''),
      messages: _chatMessages(body).map(message => ({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: _anthropicContent(message.parts, message.text),
      })),
      max_tokens: maxTokens,
      stream: true,
    };
    if (reasoningLevel !== 'off') {
      if (thinkingGeneration === 'legacyBudget') {
        const limits = _anthropicThinkingLimits(reasoningLevel, maxTokens);
        payload.max_tokens = limits.maxTokens;
        payload.thinking = { type: 'enabled', budget_tokens: limits.budgetTokens };
      } else {
        // adaptive thinking世代。budget_tokensは400エラーになるため使わない。disabledも送らない
        // （fable-5はthinkingを送らなくても常時ONのため、オフ選択時はこのifに入らず省略する）。
        payload.thinking = { type: 'adaptive' };
        payload.output_config = { effort: _anthropicReasoningEffort(reasoningLevel, thinkingGeneration) };
      }
    } else if (_anthropicSupportsSamplingParams(model)) {
      payload.temperature = _generationNumber(body, 'temperature', 0.7, 0, 1);
      if (Number.isFinite(Number(body.top_p))) payload.top_p = _generationNumber(body, 'top_p', 1, 0, 1);
    }
    window.MeldexLlmTools?.history(payload,'anthropic',body._meldexToolTurns);
    const tools = window.MeldexLlmTools?.declarations('anthropic') || [];
    if (_requestFlag(body, 'allow_web_search', true)) {
      tools.push({ type: 'web_search_20250305', name: 'web_search', max_uses: 5 });
    }
    if (_requestFlag(body, 'allow_code_execution', false)) {
      tools.push({ type: 'code_execution_20250522', name: 'code_execution' });
    }
    if (tools.length) payload.tools = tools;
    const blocks=new Map();let completed=false,stopReason=null,usage={};
    const handleData = data => {
      if(data.type==='message_stop')completed=true;
      if(data.type==='message_delta'&&data.delta?.stop_reason)stopReason=data.delta.stop_reason;
      if(data.type==='message_start'&&data.message?.usage){usage={...usage,...data.message.usage};send({type:'usage',usage});}
      if(data.type==='content_block_start')blocks.set(data.index,{...data.content_block});
      if(data.type==='content_block_delta'){
        const block=blocks.get(data.index),delta=data.delta||{};
        if(block){
          if(delta.partial_json)block._json=(block._json||'')+delta.partial_json;
          if(delta.thinking)block.thinking=(block.thinking||'')+delta.thinking;
          if(delta.signature)block.signature=(block.signature||'')+delta.signature;
          if(delta.text)block.text=(block.text||'')+delta.text;
        }
      }
      if (data.type === 'content_block_start' && data.content_block?.type === 'server_tool_use') {
        send({ type: 'code_exec_start', language: 'python', code: String(data.content_block.input || data.content_block.code || '') });
      }
      if (data.type === 'content_block_start' && data.content_block?.type === 'tool_use') {
        // Named calls are executed only after the provider confirms completion.
      }
      if (data.type === 'content_block_start' && data.content_block?.type === 'code_execution_tool_result') {
        const result = data.content_block || {};
        const text = result.content || result.stdout || result.result || '';
        if (text) send({ type: 'code_exec_stdout', content: String(text) });
        send({ type: 'code_exec_done', exit_code: Number(result.exit_code || 0) || 0 });
      }
      if (data.type === 'content_block_delta' && data.delta?.text) send({ type: 'text_delta', content: data.delta.text });
      if (data.type === 'content_block_delta' && data.delta?.partial_json && _requestFlag(body, 'allow_code_execution', false)) {
        send({ type: 'code_exec_stdout', content: String(data.delta.partial_json) });
      }
      if (data.type === 'content_block_delta' && (data.delta?.thinking || data.delta?.summary)) {
        send({ type: 'thinking_delta', content: String(data.delta.thinking || data.delta.summary) });
      }
      if (data.type === 'message_delta' && data.usage) { usage={...usage,...data.usage};send({ type:'usage',usage }); }
    };
    const request = async () => {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        signal,
        body: JSON.stringify(payload),
      });
      await _readSse(res, handleData);
      const assistant=[...blocks.entries()].sort((a,b)=>a[0]-b[0]).map(([,value])=>{
        const block={...value};if(block._json)block.input=JSON.parse(block._json);delete block._json;return block;
      });
      const calls=assistant.filter(block=>block.type==='tool_use').map(block=>({id:block.id,name:block.name,arguments:block.input}));
      if(calls.length){
        if(!completed||stopReason!=='tool_use')throw new Error('道具を実行する前に応答が切断されました');
        send({type:'meldex_tool_turn',format:'anthropic',assistant,calls});
      }
      if (!completed) throw new Error('Anthropicの応答が完了前に切断されました。接続を確認して再送信してください。');
    };
    let lastError = null;
    for (let retry = 0; retry < 4; retry += 1) {
      try {
        await request();
        return;
      } catch (err) {
        lastError = err;
        const text = String(err?.message || err).toLowerCase();
        if (payload.tools?.some(tool => tool.type === 'code_execution_20250522') && text.includes('code')) {
          payload.tools = payload.tools.filter(tool => tool.type !== 'code_execution_20250522');
          if (!payload.tools.length) delete payload.tools;
          send({ type: 'internal_notice', content: 'このClaudeモデルはコード実行に未対応のため、コード実行なしで続行します。' });
          continue;
        }
        if (payload.tools?.some(tool => tool.type === 'web_search_20250305') && (text.includes('web_search') || text.includes('tool'))) {
          payload.tools = payload.tools.filter(tool => tool.type !== 'web_search_20250305');
          if (!payload.tools.length) delete payload.tools;
          send({ type: 'internal_notice', content: 'このClaudeモデルはWeb検索に未対応のため、検索なしで続行します。' });
          continue;
        }
        if (payload.thinking && (text.includes('thinking') || text.includes('budget') || text.includes('temperature') || text.includes('output_config'))) {
          delete payload.thinking;
          delete payload.output_config;
          if (_anthropicSupportsSamplingParams(model)) {
            payload.temperature = _generationNumber(body, 'temperature', 0.7, 0, 1);
            if (Number.isFinite(Number(body.top_p))) payload.top_p = _generationNumber(body, 'top_p', 1, 0, 1);
          }
          send({ type: 'internal_notice', content: 'このClaudeモデルは思考設定に未対応のため、思考設定なしで続行します。' });
          continue;
        }
        throw err;
      }
    }
    if (lastError) throw lastError;
  }

  function _openAiResponsesInput(body) {
    return _chatMessages(body).map(message => ({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: _openAiResponsesContent(message.parts, message.text),
    }));
  }

  function _collectOpenAiAnnotations(data) {
    const result = [];
    const add = value => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) {
        value.forEach(add);
        return;
      }
      result.push(value);
    };
    add(data?.annotation);
    add(data?.annotations);
    add(data?.item?.annotations);
    add(data?.output?.annotations);
    (data?.item?.content || []).forEach(part => add(part?.annotations));
    (data?.output?.content || []).forEach(part => add(part?.annotations));
    (data?.response?.output || []).forEach(item => (item?.content || []).forEach(part => add(part?.annotations)));
    return result;
  }

  function _sendOpenAiAnnotationCitations(data, send, seen) {
    _collectOpenAiAnnotations(data).forEach(annotation => {
      const citation = annotation.url_citation || annotation;
      const url = citation.url || citation.uri || '';
      if (!url || seen.has(url)) return;
      seen.add(url);
      send({ type: 'citation', citation: { url, title: citation.title || url, provider: 'openai' } });
    });
  }

  async function _streamOpenAi(body, apiKey, send, signal) {
    const model = _defaultModel('openai', body.model);
    const messages = [];
    const system = String(body.system_prompt || '').trim();
    if (system) messages.push({ role: 'system', content: system });
    _chatMessages(body).forEach(message => {
      messages.push({ role: message.role === 'assistant' ? 'assistant' : 'user', content: _openAiChatContent(message.parts, message.text) });
    });
    const payload = {
      model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      temperature: _generationNumber(body, 'temperature', 0.7, 0, 2),
      max_tokens: Math.floor(_generationNumber(body, 'max_tokens', 8192, 1024, 32768)),
    };
    payload.tools = window.MeldexLlmTools?.declarations('chat') || [];
    window.MeldexLlmTools?.history(payload,'chat',body._meldexToolTurns);
    if (Number.isFinite(Number(body.top_p))) payload.top_p = _generationNumber(body, 'top_p', 1, 0, 1);
    const reasoningLevel = _reasoningLevel(body);
    if (reasoningLevel !== 'off') payload.reasoning_effort = _openAiReasoningEffort(reasoningLevel);
    const toolCalls=new Map();let finishReason=null,assistantText="";
    let sawResponseEvent = false;
    const request = async () => {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + apiKey,
        },
        signal,
        body: JSON.stringify(payload),
      });
      await _readSse(res, data => {
        sawResponseEvent = true;
        const choice=data.choices?.[0];if(choice?.finish_reason)finishReason=choice.finish_reason;
        if(choice?.delta?.content)assistantText+=choice.delta.content;
        for(const delta of choice?.delta?.tool_calls||[]){
          const call=toolCalls.get(delta.index)||{id:'',name:'',arguments:''};
          if(delta.id)call.id+=delta.id;
          if(delta.function?.name)call.name+=delta.function.name;
          if(delta.function?.arguments)call.arguments+=delta.function.arguments;
          toolCalls.set(delta.index,call);
        }
        const delta = data.choices?.[0]?.delta?.content;
        if (delta) send({ type: 'text_delta', content: delta });
        if(data.choices?.[0]?.delta?.reasoning_content)send({type:'thinking_delta',content:data.choices[0].delta.reasoning_content});
        if (data.usage) send({ type: 'usage', usage: data.usage });
      });
      if(toolCalls.size){
        if(finishReason!=='tool_calls')throw new Error('道具を実行する前に応答が切断されました');
        send({type:'meldex_tool_turn',format:'chat',text:assistantText,calls:[...toolCalls.values()]});
      }
      if (!finishReason) throw new Error('OpenAIの応答が完了前に切断されました。接続を確認して再送信してください。');
    };
    let lastError = null;
    for (let retry = 0; retry < 6; retry += 1) {
      try {
        await request();
        return;
      } catch (err) {
        lastError = err;
        const text = String(err?.message || err).toLowerCase();
        if (sawResponseEvent) throw err;
        let changed = false;
        if (payload.reasoning_effort && (text.includes('reasoning') || text.includes('effort'))) {
          delete payload.reasoning_effort;
          send({ type: 'internal_notice', content: 'このOpenAIモデルは思考設定に未対応のため、思考設定なしで続行します。' });
          changed = true;
        } else if (payload.max_tokens && text.includes('max_tokens')) {
          payload.max_completion_tokens = payload.max_tokens;
          delete payload.max_tokens;
          send({ type: 'internal_notice', content: 'このOpenAIモデルのトークン上限指定に合わせて再送信します。' });
          changed = true;
        } else if (payload.max_completion_tokens && text.includes('max_completion_tokens')) {
          delete payload.max_completion_tokens;
          changed = true;
        } else if (payload.stream_options && text.includes('stream_options')) {
          delete payload.stream_options;
          changed = true;
        } else if (Object.prototype.hasOwnProperty.call(payload, 'temperature') && text.includes('temperature')) {
          delete payload.temperature;
          changed = true;
        } else if (Object.prototype.hasOwnProperty.call(payload, 'top_p') && text.includes('top_p')) {
          delete payload.top_p;
          changed = true;
        }
        if (changed) continue;
        throw err;
      }
    }
    if (lastError) throw lastError;
  }

  async function _streamOpenAiResponses(body, apiKey, send, signal) {
    const model = _defaultModel('openai', body.model);
    const tools = window.MeldexLlmTools?.declarations('responses') || [];
    if (_requestFlag(body, 'allow_code_execution', false)) {
      tools.push({ type: 'code_interpreter', container: { type: 'auto' } });
    }
    if (_requestFlag(body, 'allow_web_search', true)) tools.push({ type: 'web_search_preview' });
    const payload = {
      model,
      instructions: String(body.system_prompt || ''),
      input: _openAiResponsesInput(body),
      stream: true,
      max_output_tokens: Math.floor(_generationNumber(body, 'max_tokens', 8192, 1024, 32768)),
    };
    window.MeldexLlmTools?.history(payload,'responses',body._meldexToolTurns);
    payload.include = ['reasoning.encrypted_content'];
    if (tools.length) payload.tools = tools;
    if (Number.isFinite(Number(body.temperature))) payload.temperature = _generationNumber(body, 'temperature', 0.7, 0, 2);
    if (Number.isFinite(Number(body.top_p))) payload.top_p = _generationNumber(body, 'top_p', 1, 0, 1);
    const reasoningLevel = _reasoningLevel(body);
    if (reasoningLevel !== 'off') payload.reasoning = { effort: _openAiReasoningEffort(reasoningLevel) };
    if (model.startsWith('gpt-6')) {
      let effort = reasoningLevel === 'off' ? 'none' : _openAiReasoningEffort(reasoningLevel);
      if (effort === 'none' && [
        'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra',
        'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra',
      ].some(prefix => model.startsWith(prefix))) effort = 'low';
      if (['max', 'ultracode'].includes(reasoningLevel)) effort = 'max';
      payload.reasoning = { effort };
      payload.store = false;
      if (effort !== 'none') { delete payload.temperature; delete payload.top_p; }
    }
    const toolCalls=new Map();let assistant=[],completed=false;
    let emittedCodeStart = false;
    const seenCitations = new Set();
    let sawResponseEvent = false;
    const request = async () => {
      let sawEvent = false;
      const res = await fetch('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + apiKey,
        },
        signal,
        body: JSON.stringify(payload),
      });
      await _readSse(res, data => {
        sawEvent = true;
        sawResponseEvent = true;
        const type = String(data?.type || '');
        if(type==='response.output_item.done'&&data.item?.type==='function_call')toolCalls.set(data.item.call_id,{...data.item});
        if(type==='response.completed'){
          completed=data.response?.status==='completed';
          assistant=Array.isArray(data.response?.output)?data.response.output:[];
          for(const item of assistant)if(item.type==='function_call')toolCalls.set(item.call_id,{...item});
        }
        if(type==='response.reasoning_summary_text.delta'&&data.delta)send({type:'thinking_delta',content:String(data.delta)});
        if (type === 'response.failed' || type === 'error') throw new Error('OpenAI Responses API error: ' + JSON.stringify(data.error || data.response?.error || data));
        _sendOpenAiAnnotationCitations(data, send, seenCitations);
        if (type === 'response.output_text.delta' && data.delta) {
          send({ type: 'text_delta', content: String(data.delta) });
          return;
        }
        if (type === 'response.web_search_call.in_progress') send({ type: 'tool_start', name: 'web_search' });
        if (type.includes('code_interpreter')) {
          const delta = data.delta;
          const code = typeof delta === 'string' ? delta : (delta?.code || delta?.input || '');
          if (code && !emittedCodeStart) {
            emittedCodeStart = true;
            send({ type: 'code_exec_start', language: 'python', code: String(code) });
          }
          const outputs = Array.isArray(data.outputs) ? data.outputs : (data.output ? [data.output] : []);
          outputs.forEach(output => {
            if (!output || typeof output !== 'object') return;
            const text = output.text || output.logs || '';
            if (text) send({ type: 'code_exec_stdout', content: String(text) });
            const imageUrl = output.image_url || output.url || '';
            if (imageUrl) send({ type: 'code_exec_image', url: imageUrl, name: output.name || 'image.png' });
          });
        }
        if (type === 'response.completed') {
          if (emittedCodeStart) send({ type: 'code_exec_done', exit_code: 0 });
          const usage = data.usage || data.response?.usage || null;
          if (usage) send({ type: 'usage', usage });
        }
      });
      if(toolCalls.size){
        if(!completed)throw new Error('道具を実行する前に応答が切断されました');
        if([...toolCalls.values()].some(item=>item.status&&item.status!=='completed'))throw new Error('道具の引数が未完了です');
        const calls=[...toolCalls.values()].map(item=>({id:item.call_id,name:item.name,arguments:item.arguments}));
        send({type:'meldex_tool_turn',format:'responses',assistant,calls});
      }
      if (!completed) throw new Error('OpenAIの応答が完了前に切断されました。接続を確認して再送信してください。');
      return sawEvent;
    };
    let lastError = null;
    for (let retry = 0; retry < 6; retry += 1) {
      try {
        await request();
        return;
      } catch (err) {
        lastError = err;
        const text = String(err?.message || err).toLowerCase();
        let changed = false;
        if (sawResponseEvent) throw err;
        if (payload.tools?.some(tool => tool.type === 'code_interpreter') && (text.includes('code_interpreter') || text.includes('code'))) {
          payload.tools = payload.tools.filter(tool => tool.type !== 'code_interpreter');
          if (!payload.tools.length) delete payload.tools;
          send({ type: 'internal_notice', content: 'このOpenAIモデルはコード実行に未対応のため、コード実行なしで続行します。' });
          changed = true;
        } else if (payload.tools?.some(tool => tool.type === 'web_search_preview') && (text.includes('web_search') || text.includes('tool'))) {
          payload.tools = payload.tools.filter(tool => tool.type !== 'web_search_preview');
          if (!payload.tools.length) delete payload.tools;
          send({ type: 'internal_notice', content: 'このOpenAIモデルはWeb検索に未対応のため、検索なしで続行します。' });
          changed = true;
        } else if (payload.reasoning && (text.includes('reasoning') || text.includes('effort'))) {
          delete payload.reasoning;
          send({ type: 'internal_notice', content: 'このOpenAIモデルは思考設定に未対応のため、思考設定なしで続行します。' });
          changed = true;
        } else if (Object.prototype.hasOwnProperty.call(payload, 'temperature') && text.includes('temperature')) {
          delete payload.temperature;
          changed = true;
        } else if (Object.prototype.hasOwnProperty.call(payload, 'top_p') && text.includes('top_p')) {
          delete payload.top_p;
          changed = true;
        } else if (payload.max_output_tokens && text.includes('max_output_tokens')) {
          delete payload.max_output_tokens;
          changed = true;
        }
        if (changed) continue;
        if (model.startsWith('gpt-6')) throw err;
        send({ type: 'internal_notice', content: 'OpenAI Responses APIのネイティブ機能が利用できないため、通常チャットで続行します。' });
        return _streamOpenAi({ ...body, allow_code_execution: false, allow_web_search: false }, apiKey, send, signal);
      }
    }
    if (lastError) throw lastError;
  }

  async function _streamGemini(body, apiKey, send, signal) {
    const model = _defaultModel('gemini', body.model);
    const contents = _chatMessages(body).map(message => ({
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: _geminiParts(message.parts, message.text),
    }));
    const payload = {
      contents,
      generationConfig: {
        temperature: _generationNumber(body, 'temperature', 0.7, 0, 2),
        maxOutputTokens: Math.floor(_generationNumber(body, 'max_tokens', 8192, 1024, 32768)),
      },
    };
    const system = String(body.system_prompt || '').trim();
    if (system) payload.systemInstruction = { parts: [{ text: system }] };
    if (Number.isFinite(Number(body.top_p))) payload.generationConfig.topP = _generationNumber(body, 'top_p', 1, 0, 1);
    if (model.startsWith('gemini-4') || model === 'gemini-helium') {
      delete payload.generationConfig.temperature;
      delete payload.generationConfig.topP;
    }
    window.MeldexLlmTools?.history(payload,'gemini',body._meldexToolTurns);
    const tools = window.MeldexLlmTools?.declarations('gemini') || [];
    if (_requestFlag(body, 'allow_web_search', true)) tools.push({ google_search: {} });
    if (_requestFlag(body, 'allow_code_execution', false)) tools.push({ code_execution: {} });
    if (tools.length) payload.tools = tools;
    const reasoningLevel = _reasoningLevel(body);
    if (reasoningLevel !== 'off') {
      if (/^gemini-[34]/.test(model) || model === 'gemini-helium') {
        let level = ['low', 'medium', 'high'].includes(reasoningLevel) ? reasoningLevel : 'high';
        if (reasoningLevel === 'xhigh' && ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-helium'].includes(model)) level = 'XHIGH';
        if (reasoningLevel === 'minimal' && model === 'gemini-helium') level = 'minimal';
        if (model.includes('pro') && level === 'medium') level = 'high';
        payload.generationConfig.thinkingConfig = { thinkingLevel: level };
      } else {
        payload.generationConfig.thinkingConfig = { thinkingBudget: _geminiThinkingBudget(reasoningLevel) };
      }
    }
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model)
      + ':streamGenerateContent?alt=sse&key=' + encodeURIComponent(apiKey);
    const assistantParts=[];let completed=false,finishReason='';
    const handleData = data => {
      if(data.candidates?.[0]?.finishReason)finishReason=String(data.candidates[0].finishReason);
      if(data.candidates?.[0]?.finishReason==='STOP')completed=true;
      const parts = data.candidates?.[0]?.content?.parts || [];
      assistantParts.push(...parts);
      parts.forEach(part => {
        const executable = part?.executableCode || part?.executable_code;
        if (executable?.code) {
          send({ type: 'code_exec_start', language: String(executable.language || 'python').toLowerCase(), code: String(executable.code) });
        }
        const result = part?.codeExecutionResult || part?.code_execution_result;
        if (result) {
          if (result.output) send({ type: 'code_exec_stdout', content: String(result.output) });
          const outcome = String(result.outcome || '').toLowerCase();
          send({ type: 'code_exec_done', exit_code: !outcome || outcome === 'ok' || outcome === 'outcome_ok' ? 0 : 1 });
        }
      });
      parts.filter(part=>part.thought&&part.text).forEach(part=>send({type:'thinking_delta',content:String(part.text)}));
      const text = parts.filter(part=>!part.thought).map(part => part?.text || '').join('');
      if (text) send({ type: 'text_delta', content: text });
      const grounding = data.candidates?.[0]?.groundingMetadata || data.candidates?.[0]?.grounding_metadata;
      (grounding?.groundingChunks || grounding?.grounding_chunks || []).forEach(chunk => {
        const web = chunk?.web || chunk?.retrievedContext || chunk?.retrieved_context || {};
        if (web.uri) send({ type: 'citation', citation: { url: web.uri, title: web.title || web.uri, provider: 'gemini' } });
      });
      if (data.usageMetadata) send({ type: 'usage', usage: data.usageMetadata });
    };
    const request = async () => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify(payload),
      });
      await _readSse(res, handleData);
      const calls=assistantParts.filter(part=>part.functionCall).map((part,index)=>({id:part.functionCall.id||'gemini-'+(body._meldexToolTurns?.length||0)+'-'+index,providerId:part.functionCall.id,
        name:part.functionCall.name,arguments:part.functionCall.args}));
      if(calls.length){
        if(!completed)throw new Error('道具を実行する前に応答が切断されました');
        send({type:'meldex_tool_turn',format:'gemini',assistant:{role:'model',parts:assistantParts},calls});
      }
      if (!finishReason) throw new Error('Geminiの応答が完了前に切断されました。接続を確認して再送信してください。');
    };
    let lastError = null;
    for (let retry = 0; retry < 4; retry += 1) {
      try {
        await request();
        return;
      } catch (err) {
        lastError = err;
        const text = String(err?.message || err).toLowerCase();
        if (payload.tools?.some(tool => tool.code_execution) && (text.includes('code_execution') || text.includes('codeexecution'))) {
          payload.tools = payload.tools.filter(tool => !tool.code_execution);
          if (!payload.tools.length) delete payload.tools;
          send({ type: 'internal_notice', content: 'このGeminiモデルはコード実行に未対応のため、コード実行なしで続行します。' });
          continue;
        }
        if (payload.tools?.some(tool => tool.google_search) && (text.includes('google_search') || text.includes('tool'))) {
          payload.tools = payload.tools.filter(tool => !tool.google_search);
          if (!payload.tools.length) delete payload.tools;
          send({ type: 'internal_notice', content: 'このGeminiモデルはWeb検索に未対応のため、検索なしで続行します。' });
          continue;
        }
        if (payload.generationConfig?.thinkingConfig && (text.includes('thinking') || text.includes('budget'))) {
          delete payload.generationConfig.thinkingConfig;
          send({ type: 'internal_notice', content: 'このGeminiモデルは思考設定に未対応のため、思考設定なしで続行します。' });
          continue;
        }
        throw err;
      }
    }
    if (lastError) throw lastError;
  }

  const TEXT_PROVIDER_CONFIG = {
    groq: { label: 'Groq', endpoint: 'https://api.groq.com/openai/v1/chat/completions', maxCompletionTokens: true },
    openrouter: { label: 'OpenRouter', endpoint: 'https://openrouter.ai/api/v1/chat/completions' },
    muse: { label: 'Meta Muse', endpoint: 'https://api.meta.ai/v1/chat/completions' },
    qwen: { label: 'Qwen', endpoint: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions' },
  };

  async function _streamTextProvider(provider, model, body, apiKey, send, signal) {
    const spec = TEXT_PROVIDER_CONFIG[provider] || TEXT_PROVIDER_CONFIG.openrouter;
    const label = spec.label;
    if ((body.messages || []).some(message => _messageParts(message?.content).some(part => part.type !== 'text'))) {
      throw new Error(`${label}はテキスト専用です。添付のないチャットで送信してください。`);
    }
    const messages = _chatMessages(body);
    const endpoint = spec.endpoint;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: body.system_prompt },
          ...messages.map(({ role, text }) => ({ role, content: text })),
        ],
        stream: true,
        ...(spec.maxCompletionTokens ? { max_completion_tokens: Math.floor(_generationNumber(body, 'max_tokens', 8192, 1024, 32768)) } : {}),
      }),
      credentials: 'omit',
      redirect: 'error',
      signal,
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error(`${label}の接続が無効です。設定 → AI → AIキーを確認してください。`);
    }
    if (response.status === 429) {
      throw new Error(`${label}の利用上限に達しました。時間をおいてお試しください。`);
    }
    if (!response.ok) throw new Error(`${label}の応答を取得できませんでした（HTTP ${response.status}）。`);
    let finishReason;
    try {
      await _readSse(response, data => {
        const choice = data.choices?.[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (choice?.delta?.content) send({ type: 'text_delta', content: choice.delta.content });
        const usage = data.usage || data.x_groq?.usage;
        if (usage) send({ type: 'usage', usage });
      });
    } catch (error) {
      if (_isAbortError(error)) throw error;
      throw new Error(`${label}からの応答を最後まで受信できませんでした。接続を確認して再送信してください。`);
    }
    if (!finishReason || finishReason === 'error') {
      throw new Error(`${label}からの応答が完了前に終了しました。`);
    }
  }

  async function streamChatAsResponse(body, options = {}) {
    if(options.signal?.aborted)throw new DOMException('操作を中止しました','AbortError');
    const requestedProvider = _providerKey(body?.provider);
    const isTextProvider = Object.hasOwn(TEXT_PROVIDER_CONFIG, requestedProvider);
    const augmentedBody = isTextProvider ? body
      : await window.MeldexKnowledgePromptBuilder?.augmentChatBody?.(body || {}).catch(() => body) || body;
    const provider = _providerKey(augmentedBody?.provider);
    const apiKey = await window.MeldexLlmKeys?.getForProvider?.(provider);
    if (!apiKey) {
      return new Response(JSON.stringify({ detail: 'APIキーが未設定です。設定ダイアログのLLMタブで、この端末用のAPIキーを保存してください。' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return _sseResponse(async send => {
      let requestBody = _prepareClientStreamBody(augmentedBody, send);
      const model = provider === 'openrouter' ? 'openrouter/free'
        : provider === 'groq' ? (Object.hasOwn(CLIENT_PRICE_PER_MILLION.groq, requestBody.model)
          ? requestBody.model : 'openai/gpt-oss-20b')
        : provider === 'muse' ? (requestBody.model === 'muse-wonder-1.0' ? 'muse-wonder-1.0' : 'muse-spark-1.3')
        : provider === 'qwen' ? (requestBody.model === 'qwen4-max' ? 'qwen4-max' : 'qwen4-35b-a3b')
          : _defaultModel(provider, requestBody.model);
      _assertClientBudget(requestBody, provider, model);
      if (!isTextProvider) requestBody=await _hydrateClientAttachments(requestBody,options.signal);
      let latestUsage = null;
      const trackedSend = payload => {
        if (payload?.type === 'usage' && payload.usage) latestUsage = {...latestUsage,...payload.usage};
        send(payload);
      };
      const recordUsage = () => {
        const record = _recordClientUsage({
          provider,
          model,
          usage: latestUsage,
          sessionId: requestBody.session_id,
          source: 'cloud-client',
        });
        if (record) trackedSend({ type: 'usage_recorded', usage: record });
      };
      if (isTextProvider) {
        try { await _streamTextProvider(provider, model, requestBody, apiKey, trackedSend, options.signal); }
        finally { recordUsage(); }
        return;
      }
      const tools=window.MeldexLlmTools?.create(requestBody,trackedSend,options.signal);
      const turns=[];
      for(let iteration=0;iteration<16;iteration++){
        const roundBody={...requestBody,_meldexToolTurns:turns};
        _assertClientBudget(roundBody,provider,model);
        let turn=null;latestUsage=null;
        const roundSend=event=>{
          if(event?.type==='meldex_tool_turn'){if(turn)throw new Error('道具の応答が重複しています');turn=event;}
          else trackedSend(event);
        };
        try {
        if(provider==='anthropic')await _streamAnthropic(roundBody,apiKey,roundSend,options.signal);
        else if(provider==='openai'){
          if(model.startsWith('gpt-6')||_requestFlag(roundBody,'allow_code_execution',false)||_requestFlag(roundBody,'allow_web_search',true))
            await _streamOpenAiResponses(roundBody,apiKey,roundSend,options.signal);
          else await _streamOpenAi(roundBody,apiKey,roundSend,options.signal);
        }else await _streamGemini(roundBody,apiKey,roundSend,options.signal);
        } finally { recordUsage(); }
        if(!turn?.calls?.length)return;
        if(!tools)throw new Error('道具の実行機能を読み込めません。再読込してください');
        if(turn.calls.length>32)throw new Error('一度に実行できる道具の数を超えました');
        const ids=new Set(),results=[];
        for(const call of turn.calls){
          if(!call.id||ids.has(call.id))throw new Error('道具の識別情報が不正です');ids.add(call.id);
          trackedSend({type:'tool_start',name:call.name});
          const content=await tools.execute(call.name,call.arguments);
          results.push({id:call.id,name:call.name,content});
          trackedSend({type:'tool_result',name:call.name,result:content});
        }
        turns.push({...turn,results});
      }
      throw new Error('道具の往復回数の上限に達しました。続きを実行する場合は送信し直してください');
    });
  }

  window.MeldexLlmClient = {
    clientBudgetStatus,
    resetClientUsage,
    streamChatAsResponse,
  };
})();
