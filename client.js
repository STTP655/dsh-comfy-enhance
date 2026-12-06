window.__ModuleLoader__.load({
  id: 'dsh-comfy-enhance',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useLayoutEffect } = React
    // ------------------------------------------------------------- UI scale
    // Every surface reads one small scale; new styles pick a step from it instead
    // of inventing a value. Type: 10 (secondary) / 11 (body) / 12 (title).
    // Radius: 6 (control) / 8 (row) / 10 (card) / 999 (pill). Space: 4 / 6 / 8 / 12.
    // Colour: --dsw-alias-* tokens only; white on a brand fill is
    // var(--dshcomfy-on-brand, #ffffff). Red is reserved for destructive actions.
    /**
     * Raw fetch / DOM errors are English internals ("fetch failed", "HTTP 500").
     * Say what happened in the user's words; unknown messages pass through.
     */
    function describeError(error) {
      const raw = String((error && error.message) || error || '').trim()
      if (!raw) return '未知错误'
      if (/failed to fetch|fetch failed|networkerror|load failed/i.test(raw)) {
        return '连不上 ComfyUI：确认它已启动，端口与目录都对'
      }
      if (/^HTTP 404\b/.test(raw)) return '插件后端没有这个接口（404）'
      if (/^HTTP 5\d\d\b/.test(raw)) return '插件后端出错（' + raw + '）'
      if (/^HTTP 4\d\d\b/.test(raw)) return '请求被拒绝（' + raw + '）'
      if (/JSON|Unexpected token/i.test(raw)) return '后端返回的不是合法 JSON'
      return raw
    }
    /** Close on Escape while a dialog is open; the backdrop click already exists. */
    function useEscape(open, onClose) {
      const closeRef = useRef(onClose)
      closeRef.current = onClose
      useEffect(() => {
        if (!open) return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          if (typeof closeRef.current === 'function') closeRef.current()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open])
    }
    // Portals let the full-screen viewer escape the sidebar's zoom container.
    let createPortal = null
    try {
      const ReactDOM = require('react-dom')
      createPortal = ReactDOM && typeof ReactDOM.createPortal === 'function' ? ReactDOM.createPortal : null
    } catch {
      createPortal = null
    }

    // ------------------------------------------------------------- module prefs

    const PREF_KEY = 'dsh.comfy-status.modules'

    /**
     * Browser-local preferences for this bundle. Both the plugin page and the
     * surfaces themselves read one source, so a change takes effect at once.
     *
     * `clearedBefore` is the album's own watermark: renders at or before it are
     * hidden from the grid. It never touches ComfyUI's history or the output
     * files, so anything generated past it keeps appearing.
     */
    /** Default MOSS DiT trio; the model panel lets the user change it. */
    const DEFAULT_CANVAS_MODELS = {
      unet: 'moss-image-sft-dit-int8-convrot.safetensors',
      clip: 'moss-image-sft-qwen35-int8-convrot.safetensors',
      vae: 'moss-image-sft-vae.safetensors',
      // Each entry: { name, strength }; empty list = no LoRA at all.
      loras: [],
      // Applies to the quick-generate KSampler only.
      sampling: {
        steps: 16,
        cfg: 1,
        sampler: 'euler',
        scheduler: 'simple',
        seed: Math.floor(Math.random() * 1e15),
        // 'random': a fresh seed on every quick generate; 'fixed': use the field.
        seedMode: 'fixed',
      },
    }

    /** Merge stored model prefs over the defaults, migrating older shapes. */
    function normalizeModels(raw) {
      const source = raw && typeof raw === 'object' ? raw : {}
      const merged = Object.assign({}, DEFAULT_CANVAS_MODELS, source)
      if (!Array.isArray(merged.loras)) {
        // Migrate the old single-LoRA preference into the list form.
        merged.loras =
          typeof source.lora === 'string' && source.lora.trim()
            ? [
                {
                  name: source.lora.trim(),
                  strength: typeof source.loraStrength === 'number' ? source.loraStrength : 1,
                },
              ]
            : []
      }
      delete merged.lora
      delete merged.loraStrength
      if (!merged.sampling || typeof merged.sampling !== 'object') {
        merged.sampling = Object.assign({}, DEFAULT_CANVAS_MODELS.sampling)
      } else if (typeof merged.sampling.seed !== 'number') {
        // Older preferences predate the seed field.
        merged.sampling = Object.assign({}, DEFAULT_CANVAS_MODELS.sampling, merged.sampling)
      } else if (merged.sampling.seedMode !== 'random' && merged.sampling.seedMode !== 'fixed') {
        merged.sampling = Object.assign({}, merged.sampling, { seedMode: 'fixed' })
      }
      return merged
    }

    const pluginPrefs = (() => {
      let state = {
        status: true,
        album: true,
        canvas: true,
        clearedBefore: 0,
        sound: true,
        comfyPath: '',
        remoteEndpoint: 'https://api.quickrouter.ai/v1',
        remoteApiKey: '',
        remoteApiKeyOpenai: '',
        remoteApiKeyMinimax: '',
        remoteModel: 'gpt-image-2.5-flare-c',
        remoteSaveDir: '',
        remotePrompt: '',
        remoteMode: 't2i',
        remoteProvider: 'openai',
        remoteSize: '1024x1024',
        remoteQuality: 'auto',
        remoteBackground: 'auto',
        remoteFormat: 'png',
        remoteCount: 1,
        remoteAspect: '1:1',
        remoteSizeAspect: 'free',
        remoteSizeMode: 'preset',
        remoteSizeW: '',
        remoteSizeH: '',
        remoteOptimizer: false,
        workspaceView: 'chooser',
        t2iPrompt: '',
        t2iNegative: '',
        t2iModels: {},
        t2iClipType: 'flux',
        t2iSize: { width: 1024, height: 1024 },
        // Submitted size = t2iSize × this factor; the inputs below keep the base
        // box so the same framing can be re-run at another resolution.
        t2iScale: 1,
        // Quality prefixes pinned in front of every prompt this panel submits.
        t2iPinPositive: '',
        t2iPinNegative: '',
        t2iPinEnabled: true,
        t2iSampling: { steps: 20, cfg: 1, sampler: 'euler', scheduler: 'simple', seed: 0, seedMode: 'fixed' },
        t2iMeta: {},
        t2iPromptStyle: 'tags',
        promptWriteSystemTags: '',
        promptWriteSystemNatural: '',
        // Empty provider+model means "whatever DSH has selected": a hard-coded id
        // only resolves on the provider that happens to advertise it.
        promptWriteProvider: '',
        promptWriteModel: '',
        promptWriteEffort: 'high',
        promptWriteHistory: [],
        editorPositiveHeight: 96,
        editorNegativeHeight: 96,
        viewerPanelWidth: 360,
        albumTheme: 'auto',
        albumDir: '',
        recentDirs: [],
        zoomSummaryHeight: 54,
        zoomDescHeight: 68,
        zoomPanelWidth: 260,
        workspacePanelWidth: 0,
        canvasRuler: false,
        canvasFile: '',
        workspaceCanvasRuler: false,
        workspaceTheme: 'auto',
        workspaceFile: '',
        workspacePolishEffort: '',
        canvasWorkspace: true,
        canvasModels: Object.assign({}, DEFAULT_CANVAS_MODELS),
        workspaceCanvasModels: Object.assign({}, DEFAULT_CANVAS_MODELS),
      }
      try {
        const raw = localStorage.getItem(PREF_KEY)
        if (raw) {
          const parsed = JSON.parse(raw)
          if (parsed && typeof parsed === 'object') {
            state = {
              status: parsed.status !== false,
              album: parsed.album !== false,
              canvas: parsed.canvas !== false,
              clearedBefore: typeof parsed.clearedBefore === 'number' ? parsed.clearedBefore : 0,
              sound: parsed.sound !== false,
              comfyPath: typeof parsed.comfyPath === 'string' ? parsed.comfyPath : '',
              remoteEndpoint:
                typeof parsed.remoteEndpoint === 'string' ? parsed.remoteEndpoint : 'https://api.quickrouter.ai/v1',
              remoteApiKey: typeof parsed.remoteApiKey === 'string' ? parsed.remoteApiKey : '',
              remoteApiKeyOpenai:
                typeof parsed.remoteApiKeyOpenai === 'string'
                  ? parsed.remoteApiKeyOpenai
                  : typeof parsed.remoteApiKey === 'string'
                    ? parsed.remoteApiKey
                    : '',
              remoteApiKeyMinimax: typeof parsed.remoteApiKeyMinimax === 'string' ? parsed.remoteApiKeyMinimax : '',
              remoteModel: typeof parsed.remoteModel === 'string' ? parsed.remoteModel : 'gpt-image-2.5-flare-c',
              remoteSaveDir: typeof parsed.remoteSaveDir === 'string' ? parsed.remoteSaveDir : '',
              remotePrompt: typeof parsed.remotePrompt === 'string' ? parsed.remotePrompt : '',
              remoteMode: parsed.remoteMode === 'edit' ? 'edit' : 't2i',
              remoteProvider: parsed.remoteProvider === 'minimax' ? 'minimax' : 'openai',
              remoteSize: typeof parsed.remoteSize === 'string' ? parsed.remoteSize : '1024x1024',
              remoteQuality: typeof parsed.remoteQuality === 'string' ? parsed.remoteQuality : 'auto',
              remoteBackground: typeof parsed.remoteBackground === 'string' ? parsed.remoteBackground : 'auto',
              remoteFormat: typeof parsed.remoteFormat === 'string' ? parsed.remoteFormat : 'png',
              remoteCount: typeof parsed.remoteCount === 'number' ? parsed.remoteCount : 1,
              remoteAspect: typeof parsed.remoteAspect === 'string' ? parsed.remoteAspect : '1:1',
              remoteSizeAspect: typeof parsed.remoteSizeAspect === 'string' ? parsed.remoteSizeAspect : 'free',
              remoteSizeMode: parsed.remoteSizeMode === 'custom' ? 'custom' : 'preset',
              remoteSizeW: typeof parsed.remoteSizeW === 'string' ? parsed.remoteSizeW : '',
              remoteSizeH: typeof parsed.remoteSizeH === 'string' ? parsed.remoteSizeH : '',
              remoteOptimizer: Boolean(parsed.remoteOptimizer),
              workspaceView: ['chooser', 'local', 'online', 'text2img', 'comic'].includes(parsed.workspaceView)
                ? parsed.workspaceView
                : 'chooser',
              t2iPrompt: typeof parsed.t2iPrompt === 'string' ? parsed.t2iPrompt : '',
              t2iNegative: typeof parsed.t2iNegative === 'string' ? parsed.t2iNegative : '',
              t2iModels: parsed.t2iModels && typeof parsed.t2iModels === 'object' ? parsed.t2iModels : {},
              t2iClipType: typeof parsed.t2iClipType === 'string' ? parsed.t2iClipType : 'flux',
              t2iSize:
                parsed.t2iSize && typeof parsed.t2iSize === 'object' && Number.isFinite(Number(parsed.t2iSize.width))
                  ? { width: Number(parsed.t2iSize.width), height: Number(parsed.t2iSize.height) || 1024 }
                  : { width: 1024, height: 1024 },
              t2iScale:
                Number.isFinite(Number(parsed.t2iScale)) && Number(parsed.t2iScale) > 0
                  ? Math.min(4, Math.max(0.25, Number(parsed.t2iScale)))
                  : 1,
              t2iPinPositive: typeof parsed.t2iPinPositive === 'string' ? parsed.t2iPinPositive : '',
              t2iPinNegative: typeof parsed.t2iPinNegative === 'string' ? parsed.t2iPinNegative : '',
              t2iPinEnabled: parsed.t2iPinEnabled !== false,
              t2iSampling:
                parsed.t2iSampling && typeof parsed.t2iSampling === 'object'
                  ? parsed.t2iSampling
                  : { steps: 20, cfg: 1, sampler: 'euler', scheduler: 'simple', seed: 0 },
              t2iMeta: parsed.t2iMeta && typeof parsed.t2iMeta === 'object' ? parsed.t2iMeta : {},
              t2iPromptStyle: parsed.t2iPromptStyle === 'natural' ? 'natural' : 'tags',
              promptWriteSystemTags: typeof parsed.promptWriteSystemTags === 'string' ? parsed.promptWriteSystemTags : '',
              promptWriteSystemNatural:
                typeof parsed.promptWriteSystemNatural === 'string' ? parsed.promptWriteSystemNatural : '',
              promptWriteProvider:
                typeof parsed.promptWriteProvider === 'string' ? parsed.promptWriteProvider : '',
              promptWriteModel: typeof parsed.promptWriteModel === 'string' ? parsed.promptWriteModel : '',
              promptWriteEffort: ['off', 'low', 'high', 'max'].includes(parsed.promptWriteEffort)
                ? parsed.promptWriteEffort
                : 'high',
              promptWriteHistory: Array.isArray(parsed.promptWriteHistory) ? parsed.promptWriteHistory : [],
              editorPositiveHeight:
                typeof parsed.editorPositiveHeight === 'number' ? parsed.editorPositiveHeight : 96,
              editorNegativeHeight:
                typeof parsed.editorNegativeHeight === 'number' ? parsed.editorNegativeHeight : 96,
              viewerPanelWidth:
                typeof parsed.viewerPanelWidth === 'number' ? parsed.viewerPanelWidth : 360,
              albumTheme: ['auto', 'dark', 'light'].includes(parsed.albumTheme) ? parsed.albumTheme : 'auto',
              albumDir: typeof parsed.albumDir === 'string' ? parsed.albumDir : '',
              recentDirs: Array.isArray(parsed.recentDirs)
                ? parsed.recentDirs.filter((value) => typeof value === 'string' && value).slice(0, 8)
                : [],
              zoomSummaryHeight:
                typeof parsed.zoomSummaryHeight === 'number' ? parsed.zoomSummaryHeight : 54,
              zoomDescHeight:
                typeof parsed.zoomDescHeight === 'number' ? parsed.zoomDescHeight : 68,
              zoomPanelWidth:
                typeof parsed.zoomPanelWidth === 'number' ? parsed.zoomPanelWidth : 260,
              workspacePanelWidth:
                typeof parsed.workspacePanelWidth === 'number' ? parsed.workspacePanelWidth : 0,
              canvasRuler: parsed.canvasRuler === true,
              canvasFile: typeof parsed.canvasFile === 'string' ? parsed.canvasFile : '',
              workspaceCanvasRuler: parsed.workspaceCanvasRuler === true,
              workspaceTheme: ['auto', 'dark', 'light'].includes(parsed.workspaceTheme)
                ? parsed.workspaceTheme
                : 'auto',
              workspaceFile: typeof parsed.workspaceFile === 'string' ? parsed.workspaceFile : '',
              workspacePolishEffort:
                typeof parsed.workspacePolishEffort === 'string' ? parsed.workspacePolishEffort : '',
              canvasWorkspace: parsed.canvasWorkspace !== false,
              canvasModels: normalizeModels(parsed.canvasModels),
              workspaceCanvasModels: normalizeModels(parsed.workspaceCanvasModels),
            }
            // 白名单之外的键原样保留：以后新增的偏好不会因为忘了登记而在刷新后丢失。
            for (const key of Object.keys(parsed)) {
              if (!(key in state)) state[key] = parsed[key]
            }
            // 面板以前默认深色；现在默认跟随 DSH 主题。那个默认值写进过存储，
            // 它不是用户的选择，所以一次性重置一次；之后用户手动选的一律保留。
            if (parsed.surfaceThemeMigrated !== true) {
              state.albumTheme = 'auto'
              state.workspaceTheme = 'auto'
              state.surfaceThemeMigrated = true
            }
          }
        }
      } catch {
        // Private mode or a corrupted value: the defaults stand.
      }
      const listeners = new Set()
      return {
        get: () => state,
        set(key, value) {
          state = { ...state, [key]: value }
          try {
            localStorage.setItem(PREF_KEY, JSON.stringify(state))
          } catch {
            // Storage may be unavailable; the in-memory value still applies.
          }
          for (const listener of [...listeners]) listener()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    })()

    /**
     * The surfaces draw in fixed CSS px, which reads small on a 2K panel running
     * at 100% OS scaling. Scale them up on wide screens, but never on top of a
     * high devicePixelRatio — the OS already scaled everything there.
     */
    /** Ask the Host to start the local ComfyUI install. */
    async function launchLocalComfy() {
      try {
        const res = await fetch('/plugin/comfy-status/launch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ dir: pluginPrefs.get().comfyPath || '' }),
        })
        const data = await res.json().catch(() => null)
        return data || { ok: false, error: '启动请求失败' }
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error) }
      }
    }

    /** Ask the Host to stop the running ComfyUI (frees the port for a restart). */
    async function stopLocalComfy() {
      try {
        const res = await fetch('/plugin/comfy-status/stop', { method: 'POST' })
        return (await res.json().catch(() => null)) || { ok: false, error: '停止请求失败' }
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error) }
      }
    }

    // ------------------------------------------------------- directory picker

    let pickerStyleReady = false

    /** Picker styles: hover and selection states cannot be expressed inline. */
    function ensurePickerStyle() {
      if (pickerStyleReady) return
      pickerStyleReady = true
      if (typeof document === 'undefined' || !document.head) return
      const style = document.createElement('style')
      style.dataset.dshComfyPicker = '1'
      style.textContent = [
        '.dshComfyPick{display:flex;flex-direction:column;width:720px;max-width:calc(100vw - 32px);height:520px;max-height:calc(100vh - 72px);border-radius:14px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);box-shadow:0 24px 70px rgba(0,0,0,.32);overflow:hidden;animation:dshPageIn 200ms cubic-bezier(.22,1,.36,1) both}',
        '.dshComfyPickHead{flex:none;display:flex;align-items:center;gap:8px;padding:11px 14px;border-bottom:1px solid var(--dsw-alias-border-l2)}',
        '.dshComfyPickTitle{font-size:13px;font-weight:600}',
        '.dshComfyPickX{width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;padding:0;border:0;border-radius:50%;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;cursor:pointer}',
        '.dshComfyPickBody{flex:1;min-height:0;display:flex}',
        '.dshComfyPickRail{flex:none;width:178px;min-height:0;overflow-y:auto;padding:8px;border-right:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}',
        '.dshComfyPickRailTitle{padding:7px 6px 3px;font-size:10px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-secondary)}',
        '.dshComfyPickRailRow{display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;padding:5px 7px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:11px;text-align:left;cursor:pointer}',
        '.dshComfyPickRailRow:hover{background:var(--dsw-alias-bg-layer-2)}',
        '.dshComfyPickRailRow span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dshComfyPickMain{flex:1;min-width:0;display:flex;flex-direction:column}',
        '.dshComfyPickBar{flex:none;display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
        '.dshComfyPickBtn{flex:none;display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:11px;cursor:pointer}',
        '.dshComfyPickBtn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}',
        '.dshComfyPickBtn:disabled{opacity:.42;cursor:default}',
        '.dshComfyPickBtnPrimary{border-color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-state-business-primary);color:var(--dshcomfy-on-brand, #ffffff);font-weight:600}',
        '.dshComfyPickBtnPrimary:hover:not(:disabled){border-color:#2563eb;background:#2563eb}',
        '.dshComfyPickInput{flex:1;min-width:0;box-sizing:border-box;padding:5px 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:11px;outline:none}',
        '.dshComfyPickInput:focus{border-color:var(--dsw-alias-state-business-primary)}',
        '.dshComfyPickCrumbs{flex:1;min-width:0;display:flex;align-items:center;gap:1px;overflow:hidden}',
        '.dshComfyPickCrumb{max-width:132px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:2px 5px;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer}',
        '.dshComfyPickCrumb:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
        '.dshComfyPickCrumb[data-last="1"]{color:var(--dsw-alias-label-primary);font-weight:600}',
        '.dshComfyPickSep{flex:none;color:var(--dsw-alias-label-secondary);opacity:.55}',
        '.dshComfyPickRun{flex:none;height:2px;background:linear-gradient(90deg,transparent,var(--dsw-alias-state-business-primary),transparent);background-size:45% 100%;background-repeat:no-repeat;animation:dshComfyPickRun 900ms linear infinite}',
        '@keyframes dshComfyPickRun{from{background-position:-50% 0}to{background-position:150% 0}}',
        '.dshComfyPickFilter{flex:none;display:flex;align-items:center;gap:6px;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
        '.dshComfyPickList{flex:1;min-height:0;overflow-y:auto;padding:6px;outline:none;transition:opacity .12s ease}',
        '.dshComfyPickList[data-busy="1"]{opacity:.45}',
        '.dshComfyPickRow{display:flex;align-items:center;gap:7px;width:100%;box-sizing:border-box;padding:6px 8px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;text-align:left;cursor:pointer}',
        '.dshComfyPickRow:hover{background:var(--dsw-alias-bg-layer-2)}',
        '.dshComfyPickRow[data-on="1"]{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 16%, transparent)}',
        '.dshComfyPickRow[data-on="1"]:hover{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 22%, transparent)}',
        '.dshComfyPickRow[data-hidden="1"]{opacity:.55}',
        '.dshComfyPickName{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dshComfyPickNote{padding:7px 12px;font-size:11px;line-height:1.6;color:var(--dsw-alias-label-secondary);border-bottom:1px solid var(--dsw-alias-border-l1)}',
        '.dshComfyPickNote[data-error="1"]{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-state-error-primary)}',
        '.dshComfyPickEmpty{padding:22px 14px;font-size:11px;line-height:1.8;color:var(--dsw-alias-label-secondary);text-align:center}',
        '.dshComfyPickFoot{flex:none;display:flex;align-items:center;gap:8px;padding:9px 12px;border-top:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}',
        '.dshComfyPickWhere{flex:1;min-width:0;font-size:10px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dshComfyPickWhere b{font-weight:600;color:var(--dsw-alias-label-primary)}',
        '.dshComfyPickRowBtn{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary);opacity:0;cursor:pointer;transition:opacity .1s ease}',
        '.dshComfyPickRow:hover .dshComfyPickRowBtn,.dshComfyPickRowBtn:focus-visible{opacity:.8}',
        '.dshComfyPickRowBtn:hover{opacity:1;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
        '.dshComfyPickRow[data-editing="1"]{background:var(--dsw-alias-bg-layer-2)}',
        '.dshComfyPickRenameInput{flex:1;min-width:0;padding:3px 7px;font-size:12px}',
      ].join('')
      document.head.appendChild(style)
    }

    /** Crumbs rebuilt from a path, for a host that reports only `path`. */
    function crumbsOfPath(value) {
      const path = String(value || '')
      if (!path) return []
      if (path.slice(0, 2) === '\\\\') {
        const parts = path.slice(2).split('\\').filter(Boolean)
        if (parts.length < 2) return [{ name: path, path }]
        const root = '\\\\' + parts[0] + '\\' + parts[1]
        const rows = [{ name: parts[1], path: root }]
        let acc = root
        for (const part of parts.slice(2)) {
          acc = acc.replace(/[\\/]+$/, '') + '\\' + part
          rows.push({ name: part, path: acc })
        }
        return rows
      }
      const rows = []
      let current = path
      for (let depth = 0; depth < 64; depth += 1) {
        if (/^[A-Za-z]:[\\/]?$/.test(current)) {
          rows.unshift({ name: current.replace(/[\\/]/, ''), path: current.replace(/[\\/]?$/, '') + '\\' })
          break
        }
        const parent = current.replace(/[\\/][^\\/]*$/, '')
        if (!parent) {
          rows.unshift({ name: current, path: current })
          break
        }
        const name = current.slice(parent.length).replace(/^[\\/]+/, '')
        rows.unshift({ name: name || parent, path: current })
        current = parent
        if (/^[A-Za-z]:$/.test(current)) {
          rows.unshift({ name: current, path: current + '\\' })
          break
        }
      }
      return rows
    }

    /** Fold the current route shape (and the older one) into one listing. */
    function normalizeListing(payload) {
      const toEntry = (item) => {
        const name = String((item && item.name) || '')
        return {
          name,
          path: String((item && item.path) || ''),
          hidden: Boolean(item && item.hidden) || /^[.$]/.test(name),
          drive: /^[A-Za-z]:\\?$/.test(String((item && item.path) || '')),
        }
      }
      const dirs = Array.isArray(payload.dirs) ? payload.dirs : []
      const rawEntries = Array.isArray(payload.entries) ? payload.entries : dirs
      const drives = (Array.isArray(payload.drives) ? payload.drives : []).map(toEntry)
      const entries = rawEntries.map(toEntry)
      const crumbs = Array.isArray(payload.crumbs) && payload.crumbs.length
        ? payload.crumbs.map(toEntry)
        : crumbsOfPath(payload.path)
      return {
        path: String(payload.path || ''),
        home: String(payload.home || ''),
        dirs: entries.length ? entries : drives,
        drives,
        crumbs,
        special: (Array.isArray(payload.special) ? payload.special : []).map((item) => ({
          id: String((item && item.id) || ''),
          name: String((item && item.name) || ''),
          path: String((item && item.path) || ''),
        })).filter((item) => item.path),
        truncated: Boolean(payload.truncated),
        canCreate: Boolean(payload.caps && payload.caps.mkdir),
        canRename: Boolean(payload.caps && (payload.caps.rename || payload.caps.mkdir)),
      }
    }

    /** In-page directory browser: quick places, breadcrumbs, filter, keyboard. */
    function DirectoryPicker(props) {
      ensureWorkbenchStyle()
      ensurePickerStyle()
      const open = Boolean(props && props.open)
      const title = (props && props.title) || '选择目录'
      const [cwd, setCwd] = useState('')
      const [listing, setListing] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [pathInput, setPathInput] = useState('')
      const [selected, setSelected] = useState('')
      const [showHidden, setShowHidden] = useState(false)
      const [query, setQuery] = useState('')
      const [creating, setCreating] = useState(false)
      const [newName, setNewName] = useState('')
      const [renaming, setRenaming] = useState('')
      const [renameValue, setRenameValue] = useState('')
      const [tick, setTick] = useState(0)
      const [recent, setRecent] = useState([])
      const listRef = useRef(null)
      const closeRef = useRef(null)
      // Rename commits on blur too; keep one edit to one call.
      const renameGuard = useRef('')
      closeRef.current = props && typeof props.onClose === 'function' ? props.onClose : null

      const readRecent = () => {
        const stored = pluginPrefs.get().recentDirs
        return Array.isArray(stored) ? stored.filter((item) => typeof item === 'string' && item).slice(0, 8) : []
      }

      useEffect(() => {
        if (!open) return
        const start = String((props && props.startPath) || '')
        setCwd(start)
        setPathInput(start)
        setListing(null)
        setSelected('')
        setQuery('')
        setError('')
        setNotice('')
        setCreating(false)
        setNewName('')
        setRenaming('')
        setRenameValue('')
        renameGuard.current = ''
        setShowHidden(false)
        setRecent(readRecent())
      }, [open])

      useEffect(() => {
        if (!open) return undefined
        let alive = true
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        setBusy(true)
        setError('')
        const params = new URLSearchParams()
        if (cwd) params.set('path', cwd)
        const query = params.toString()
        fetch('/plugin/comfy-status/browse' + (query ? '?' + query : ''), {
          cache: 'no-store',
          signal: controller ? controller.signal : undefined,
        })
          .then((res) => res.json())
          .then((payload) => {
            if (!alive) return
            if (!payload || !payload.ok) throw new Error((payload && payload.error) || '读取失败')
            const next = normalizeListing(payload)
            setListing(next)
            setCwd(next.path)
            setPathInput(next.path)
            if (payload.redirected && payload.redirected.from) setNotice('这个路径不存在，已跳到最近存在的上级')
          })
          .catch((err) => {
            if (!alive || (err && err.name === 'AbortError')) return
            setListing(null)
            setError(describeError(err))
          })
          .finally(() => {
            if (alive) setBusy(false)
          })
        return () => {
          alive = false
          if (controller) controller.abort()
        }
      }, [open, cwd, tick])

      useEffect(() => {
        if (!open) return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          if (creating) return
          if (renaming) {
            setRenaming('')
            setRenameValue('')
            return
          }
          if (closeRef.current) closeRef.current()
        }
        window.addEventListener('keydown', onKey, true)
        const previous = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        const timer = setTimeout(() => {
          if (listRef.current && listRef.current.focus) listRef.current.focus()
        }, 40)
        return () => {
          window.removeEventListener('keydown', onKey, true)
          document.body.style.overflow = previous
          clearTimeout(timer)
        }
      }, [open, creating, renaming])

      useEffect(() => {
        if (!open || !selected || !listRef.current) return
        const row = listRef.current.querySelector('[data-on="1"]')
        if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' })
      }, [open, selected])

      if (!open) return null

      const rows = listing ? listing.dirs : []
      const lowered = query.trim().toLowerCase()
      const shown = rows.filter((entry) => (showHidden || !entry.hidden) && (!lowered || entry.name.toLowerCase().includes(lowered)))
      const hiddenCount = rows.filter((entry) => entry.hidden).length
      const crumbs = listing ? listing.crumbs : []
      const parentCrumb = crumbs.length > 1 ? crumbs[crumbs.length - 2] : null
      // A selection filtered out of the list must not become the picked path.
      const selectedEntry = shown.find((entry) => entry.path === selected)
      const confirmPath = (selectedEntry && selectedEntry.path) || (listing ? listing.path : cwd)
      const canCreate = Boolean(listing && listing.canCreate && cwd)
      const canRename = Boolean(listing && listing.canRename && cwd)

      const close = () => {
        if (closeRef.current) closeRef.current()
      }
      const go = (value) => {
        const next = String(value || '').trim()
        if (!next) return
        setSelected('')
        setQuery('')
        setNotice('')
        setCwd(next)
      }
      const goRoot = () => {
        setSelected('')
        setQuery('')
        setNotice('')
        setCwd('')
        setTick((value) => value + 1)
      }
      const confirm = () => {
        if (!confirmPath) return
        const stored = [confirmPath].concat(readRecent().filter((item) => item !== confirmPath)).slice(0, 8)
        pluginPrefs.set('recentDirs', stored)
        setRecent(stored)
        if (props && typeof props.onPick === 'function') props.onPick(confirmPath)
      }
      const moveCursor = (delta) => {
        if (!shown.length) return
        const index = shown.findIndex((entry) => entry.path === selected)
        const next = index < 0
          ? (delta > 0 ? 0 : shown.length - 1)
          : Math.max(0, Math.min(shown.length - 1, index + delta))
        setSelected(shown[next].path)
      }
      const onListKeyDown = (event) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          moveCursor(1)
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          moveCursor(-1)
        } else if (event.key === 'Home') {
          event.preventDefault()
          if (shown.length) setSelected(shown[0].path)
        } else if (event.key === 'End') {
          event.preventDefault()
          if (shown.length) setSelected(shown[shown.length - 1].path)
        } else if (event.key === 'Enter') {
          event.preventDefault()
          if (selected) go(selected)
        } else if (event.key === 'F2') {
          event.preventDefault()
          if (selectedEntry) startRename(selectedEntry)
        } else if (event.key === 'Backspace') {
          event.preventDefault()
          if (parentCrumb) go(parentCrumb.path)
        }
      }
      const createFolder = async () => {
        const name = newName.trim()
        const parent = cwd
        if (!name || !parent || busy) return
        setBusy(true)
        setError('')
        try {
          const res = await fetch('/plugin/comfy-status/browse/mkdir', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: parent, name }),
          })
          const payload = await res.json().catch(() => null)
          if (!payload || !payload.ok) throw new Error((payload && payload.error) || '新建文件夹失败')
          setCreating(false)
          setNewName('')
          setSelected('')
          setQuery('')
          setNotice('已新建：' + name)
          setTick((value) => value + 1)
          setBusy(false)
        } catch (err) {
          setBusy(false)
          setError(describeError(err))
        }
      }
      const startRename = (entry) => {
        if (!entry || entry.drive || !canRename) return
        renameGuard.current = ''
        setSelected(entry.path)
        setRenaming(entry.path)
        setRenameValue(entry.name)
      }
      const cancelRename = () => {
        setRenaming('')
        setRenameValue('')
      }
      const commitRename = async () => {
        const source = renaming
        const name = renameValue.trim()
        if (!source || renameGuard.current === source) return
        const current = shown.find((entry) => entry.path === source)
        if (!name || (current && current.name === name)) {
          renameGuard.current = source
          cancelRename()
          return
        }
        renameGuard.current = source
        setBusy(true)
        setError('')
        try {
          const res = await fetch('/plugin/comfy-status/browse/rename', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: source, name }),
          })
          const payload = await res.json().catch(() => null)
          if (!payload || !payload.ok) throw new Error((payload && payload.error) || '重命名失败')
          cancelRename()
          setSelected('')
          setNotice('已重命名为：' + name)
          setTick((value) => value + 1)
        } catch (err) {
          renameGuard.current = ''
          cancelRename()
          setError(describeError(err))
        } finally {
          setBusy(false)
        }
      }

      const crumbNodes = []
      const visibleCrumbs = crumbs.length > 5 ? [crumbs[0], null].concat(crumbs.slice(-2)) : crumbs
      visibleCrumbs.forEach((crumb, index) => {
        if (crumb === null) {
          const jump = crumbs[crumbs.length - 3]
          crumbNodes.push(
            h('button', {
              key: 'gap',
              type: 'button',
              className: 'dshComfyPickCrumb',
              title: jump ? jump.path : '',
              onClick: () => jump && go(jump.path),
            }, '…'),
          )
          return
        }
        crumbNodes.push(
          h('button', {
            key: crumb.path + index,
            type: 'button',
            className: 'dshComfyPickCrumb',
            'data-last': index === visibleCrumbs.length - 1 ? '1' : null,
            title: crumb.path,
            onClick: () => go(crumb.path),
          }, crumb.name),
        )
        if (index < visibleCrumbs.length - 1) crumbNodes.push(h(Icon, { key: 's' + index, name: 'chevron-right', size: 11, style: { opacity: 0.45 } }))
      })

      const railNodes = []
      const specials = listing ? listing.special : []
      const recents = recent.filter((item) => !specials.some((special) => special.path === item))
      if (specials.length || recents.length) {
        railNodes.push(h('div', { key: 't1', className: 'dshComfyPickRailTitle' }, '快捷访问'))
        specials.forEach((item) => {
          railNodes.push(
            h('button', {
              key: 'sp' + item.path,
              type: 'button',
              className: 'dshComfyPickRailRow',
              title: item.path,
              onClick: () => go(item.path),
            }, h(Icon, { name: item.id === 'home' ? 'home' : 'folder', size: 12 }), h('span', null, item.name)),
          )
        })
        recents.forEach((item) => {
          railNodes.push(
            h('button', {
              key: 'rc' + item,
              type: 'button',
              className: 'dshComfyPickRailRow',
              title: item,
              onClick: () => go(item),
            }, h(Icon, { name: 'clock', size: 12 }), h('span', null, item.split(/[\\/]/).filter(Boolean).pop() || item)),
          )
        })
      }
      const drives = listing ? listing.drives : []
      if (drives.length) {
        railNodes.push(h('div', { key: 't2', className: 'dshComfyPickRailTitle' }, '驱动器'))
        drives.forEach((drive) => {
          railNodes.push(
            h('button', {
              key: 'dr' + drive.path,
              type: 'button',
              className: 'dshComfyPickRailRow',
              title: drive.path,
              onClick: () => go(drive.path),
            }, h(Icon, { name: 'hard-drive', size: 12 }), h('span', null, drive.name)),
          )
        })
      }

      const rowNodes = shown.map((entry) => {
        const editing = renaming === entry.path
        return h('div', {
          key: entry.path,
          className: 'dshComfyPickRow',
          'data-on': entry.path === selected ? '1' : null,
          'data-hidden': entry.hidden ? '1' : null,
          'data-editing': editing ? '1' : null,
          role: 'option',
          'aria-selected': entry.path === selected ? 'true' : 'false',
          title: entry.path,
          onClick: () => {
            if (!editing) setSelected(entry.path)
          },
          onDoubleClick: () => {
            if (!editing) go(entry.path)
          },
        },
          h(Icon, { name: entry.drive ? 'hard-drive' : 'folder', size: 14 }),
          editing
            ? h('input', {
                className: 'dshComfyPickInput dshComfyPickRenameInput',
                value: renameValue,
                autoFocus: true,
                spellCheck: false,
                onClick: (event) => event.stopPropagation(),
                onDoubleClick: (event) => event.stopPropagation(),
                onChange: (event) => setRenameValue(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    event.stopPropagation()
                    commitRename()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    cancelRename()
                  }
                },
                onBlur: () => {
                  if (renaming) commitRename()
                },
              })
            : h('span', { className: 'dshComfyPickName' }, entry.name),
          editing || !canRename || entry.drive
            ? null
            : h('button', {
                type: 'button',
                className: 'dshComfyPickRowBtn',
                title: '重命名（F2）',
                onClick: (event) => {
                  event.stopPropagation()
                  startRename(entry)
                },
              }, h(Icon, { name: 'pencil', size: 11 })),
        )
      })

      const emptyNode = h('div', { className: 'dshComfyPickEmpty' },
        lowered
          ? '没有匹配「' + query.trim() + '」的子文件夹'
          : listing && listing.path
            ? '这个文件夹里没有子文件夹，可以直接点「使用此目录」'
            : '这里没有可列的驱动器')

      return h('div', {
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 1300,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'rgba(0,0,0,.42)',
          backdropFilter: 'blur(2px)',
        },
        onClick: (event) => {
          if (event.target === event.currentTarget) close()
        },
      },
        h('div', {
          className: 'dshComfyPick',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': title,
          onClick: (event) => event.stopPropagation(),
        },
          h('div', { className: 'dshComfyPickHead' },
            h(Icon, { name: 'folder', size: 15 }),
            h('span', { className: 'dshComfyPickTitle' }, title),
            h('span', { style: { flex: 1 } }),
            busy ? h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } }, '读取中…') : null,
            h('button', { type: 'button', className: 'dshComfyPickX', title: '关闭（Esc）', onClick: close }, '×'),
          ),
          h('div', { className: 'dshComfyPickBody' },
            railNodes.length ? h('div', { className: 'dshComfyPickRail' }, railNodes) : null,
            h('div', { className: 'dshComfyPickMain' },
              h('div', { className: 'dshComfyPickBar' },
                h('button', {
                  type: 'button',
                  className: 'dshComfyPickBtn',
                  disabled: !parentCrumb,
                  title: '上级（Backspace）',
                  onClick: () => parentCrumb && go(parentCrumb.path),
                }, h(Icon, { name: 'arrow-up', size: 12 })),
                h('div', { className: 'dshComfyPickCrumbs' },
                  crumbs.length ? crumbNodes : h('span', { style: { fontSize: 11 } }, '此电脑'),
                ),
                h('button', {
                  type: 'button',
                  className: 'dshComfyPickBtn',
                  title: '刷新',
                  onClick: () => setTick((value) => value + 1),
                }, h(Icon, { name: 'refresh', size: 12 })),
              ),
              busy ? h('div', { className: 'dshComfyPickRun' }) : null,
              h('div', { className: 'dshComfyPickFilter' },
                h('input', {
                  className: 'dshComfyPickInput',
                  value: pathInput,
                  placeholder: '路径（回车跳转，支持直接粘贴）',
                  spellCheck: false,
                  onChange: (event) => setPathInput(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      go(pathInput)
                    }
                  },
                }),
              ),
              h('div', { className: 'dshComfyPickFilter' },
                h(Icon, { name: 'search', size: 12, style: { opacity: 0.6 } }),
                h('input', {
                  className: 'dshComfyPickInput',
                  value: query,
                  placeholder: '在当前文件夹里筛选',
                  spellCheck: false,
                  onChange: (event) => setQuery(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      if (query) setQuery('')
                    } else if (event.key === 'ArrowDown') {
                      event.preventDefault()
                      if (listRef.current) listRef.current.focus()
                    }
                  },
                }),
                hiddenCount
                  ? h('button', {
                      type: 'button',
                      className: 'dshComfyPickBtn',
                      title: showHidden ? '收起隐藏文件夹' : '显示隐藏文件夹',
                      onClick: () => setShowHidden(!showHidden),
                    }, showHidden ? '收起隐藏项' : '显示隐藏项 ' + hiddenCount)
                  : null,
              ),
              notice ? h('div', { className: 'dshComfyPickNote' }, notice) : null,
              error
                ? h('div', { className: 'dshComfyPickNote', 'data-error': '1' },
                    h('span', { style: { flex: 1, minWidth: 0 } }, error),
                    h('button', { type: 'button', className: 'dshComfyPickBtn', onClick: () => setTick((value) => value + 1) }, '重试'),
                    h('button', { type: 'button', className: 'dshComfyPickBtn', onClick: goRoot }, '回到此电脑'),
                  )
                : null,
              h('div', {
                ref: listRef,
                className: 'dshComfyPickList',
                'data-busy': busy ? '1' : null,
                tabIndex: 0,
                role: 'listbox',
                'aria-label': '文件夹',
                onKeyDown: onListKeyDown,
              },
                rowNodes.length ? rowNodes : (busy || error ? null : emptyNode),
              ),
              listing && listing.truncated
                ? h('div', { className: 'dshComfyPickNote' }, '这一层文件夹太多，只列出前 ' + listing.dirs.length + ' 项；用上面的筛选框缩小范围')
                : null,
              h('div', { className: 'dshComfyPickFoot' },
                creating
                  ? [
                      h(Icon, { key: 'i', name: 'plus', size: 13 }),
                      h('input', {
                        key: 'n',
                        autoFocus: true,
                        className: 'dshComfyPickInput',
                        value: newName,
                        placeholder: '新文件夹名（回车创建，Esc 取消）',
                        spellCheck: false,
                        onChange: (event) => setNewName(event.target.value),
                        onKeyDown: (event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            createFolder()
                          } else if (event.key === 'Escape') {
                            event.preventDefault()
                            event.stopPropagation()
                            setCreating(false)
                            setNewName('')
                          }
                        },
                      }),
                      h('button', { key: 'ok', type: 'button', className: 'dshComfyPickBtn', disabled: !newName.trim() || busy, onClick: createFolder }, '创建'),
                      h('button', { key: 'no', type: 'button', className: 'dshComfyPickBtn', onClick: () => { setCreating(false); setNewName('') } }, '取消'),
                    ]
                  : [
                      h('div', { key: 'w', className: 'dshComfyPickWhere', title: confirmPath },
                        '将使用 ', h('b', null, confirmPath || '（先选一个文件夹）'),
                      ),
                      h('button', {
                        key: 'new',
                        type: 'button',
                        className: 'dshComfyPickBtn',
                        disabled: !canCreate,
                        title: canCreate ? '在当前文件夹里新建文件夹' : '宿主还在跑旧版本：重启 DSH 后可用',
                        onClick: () => { setCreating(true); setNewName('') },
                      }, h(Icon, { name: 'plus', size: 12 }), '新建'),
                      selectedEntry && canRename && !selectedEntry.drive
                        ? h('button', {
                            key: 'rn',
                            type: 'button',
                            className: 'dshComfyPickBtn',
                            title: '重命名选中项（F2）',
                            onClick: () => startRename(selectedEntry),
                          }, '重命名')
                        : null,
                      h('button', { key: 'c', type: 'button', className: 'dshComfyPickBtn', onClick: close }, '取消'),
                      h('button', {
                        key: 'p',
                        type: 'button',
                        className: 'dshComfyPickBtn dshComfyPickBtnPrimary',
                        disabled: !confirmPath || (Boolean(error) && !listing),
                        onClick: confirm,
                      }, '使用此目录'),
                    ],
              ),
            ),
          ),
        ),
      )
    }


    // ------------------------------------------------------ job clock + sizing

    let jobStyleReady = false

    /**
     * One sheet for the shared "running" language: the job clock, the busy
     * primary button (warm flow) and the size chips.
     */
    function ensureJobStyle() {
      if (jobStyleReady) return
      jobStyleReady = true
      if (typeof document === 'undefined' || !document.head) return
      const style = document.createElement('style')
      style.dataset.dshComfyJob = '1'
      style.textContent = [
        '.dshComfyJobClock{display:inline-flex;align-items:center;gap:6px;min-width:0}',
        '.dshComfyJobClockDot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-state-error-primary);animation:dshComfyJobPulse 1.1s ease-in-out infinite}',
        '.dshComfyJobClockText{font-size:11px;font-weight:600;color:var(--dsw-alias-state-error-primary);white-space:nowrap}',
        '.dshComfyJobClockTime{font-size:10px;color:rgba(255,107,107,.85);font-variant-numeric:tabular-nums;white-space:nowrap}',
        '.dshComfyJobClock[data-tone="onButton"] .dshComfyJobClockDot{background:#fff}',
        '.dshComfyJobClock[data-tone="onButton"] .dshComfyJobClockText{color:#fff;text-shadow:0 1px 2px rgba(0,0,0,.2)}',
        '.dshComfyJobClock[data-tone="onButton"] .dshComfyJobClockTime{color:rgba(255,255,255,.94);text-shadow:0 1px 2px rgba(0,0,0,.2)}',
        '.dshComfyChip{appearance:none;flex:none;padding:3px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:inherit;font-size:10px;cursor:pointer;transition:background .12s ease,color .12s ease,border-color .12s ease}',
        '.dshComfyChip:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
        '.dshComfyChip[data-on="1"]{border-color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 16%, transparent);color:var(--dsw-alias-label-primary);font-weight:600}',
        '.dshComfyGenBtn{position:relative;overflow:hidden;isolation:isolate;box-shadow:none;border:0}',
        '.dshComfyGenBtn>*{position:relative;z-index:2}',
        '.dshComfyGenBtn::before{content:"";position:absolute;inset:0;z-index:0;border-radius:inherit;background:linear-gradient(100deg,#ff4d4d,#ff8a3d 38%,#ffc078 52%,#ff8a3d 66%,#ff4d4d);background-size:200% 100%;opacity:0;transition:opacity .22s ease;pointer-events:none}',
        '.dshComfyGenBtn::after{content:"";position:absolute;inset:0;z-index:1;border-radius:inherit;background:linear-gradient(100deg,transparent 38%,rgba(255,255,255,.26) 50%,transparent 62%);background-size:220% 100%;background-position:-70% 50%;opacity:0;transition:opacity .22s ease;pointer-events:none}',
        '.dshComfyGenBtn:hover:not(:disabled){box-shadow:0 6px 18px color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, transparent)}',
        '.dshComfyGenBtn:active:not(:disabled){box-shadow:0 2px 6px color-mix(in srgb, var(--dsw-alias-state-business-primary) 22%, transparent)}',
        '.dshComfyGenBtn:focus{outline:none}',
        '.dshComfyGenBtn:focus-visible{outline:none;box-shadow:inset 0 0 0 2px rgba(255,255,255,.72),0 2px 10px color-mix(in srgb, var(--dsw-alias-state-business-primary) 28%, transparent)}',
        '.dshComfyGenBtn[data-busy="1"]{background:#ff6a3d;box-shadow:0 6px 18px rgba(255,106,61,.3)}',
        '.dshComfyGenBtn[data-busy="1"]:focus-visible{box-shadow:inset 0 0 0 2px rgba(255,255,255,.8)}',
        '.dshComfyGenBtn[data-busy="1"]::before{opacity:1;animation:dshComfyBusyFill 6s linear infinite}',
        '.dshComfyGenBtn[data-busy="1"]::after{opacity:1;animation:dshComfyBusySweep 1.8s ease-in-out infinite}',
        '@keyframes dshComfyBusyFill{from{background-position:0% 50%}to{background-position:100% 50%}}',
        '@keyframes dshComfyBusySweep{0%{background-position:-70% 50%}100%{background-position:170% 50%}}',
        '@media (prefers-reduced-motion:reduce){.dshComfyGenBtn[data-busy="1"]::before{animation:none;opacity:1;background-position:30% 50%}.dshComfyGenBtn[data-busy="1"]::after{animation:none;opacity:.45;background-position:50% 50%}.dshComfyJobClockDot{animation:none;opacity:.9}}',
      ].join('')
      document.head.appendChild(style)
    }

    /** Pulsing dot + label + elapsed seconds. Ticks on its own so panels do not re-render. */
    function JobClock(props) {
      const since = Number(props && props.since) || 0
      const tone = (props && props.tone) || 'inline'
      const [now, setNow] = useState(() => Date.now())
      useEffect(() => {
        if (!since) return undefined
        setNow(Date.now())
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [since])
      const seconds = since ? Math.max(0, Math.floor((now - since) / 1000)) : 0
      const detail = props && props.detail
      return h('span', { className: 'dshComfyJobClock', 'data-tone': tone },
        h('span', { className: 'dshComfyJobClockDot' }),
        h('span', { className: 'dshComfyJobClockText' }, (props && props.label) || '正在生成'),
        since ? h('span', { className: 'dshComfyJobClockTime' }, seconds + 's') : null,
        detail ? h('span', { className: 'dshComfyJobClockTime' }, detail) : null,
      )
    }

    /** Aspect presets for the online size editor; `free` keeps both sides independent. */
    const SIZE_ASPECTS = [
      ['free', '自由'],
      ['1:1', '1:1'],
      ['4:3', '4:3'],
      ['3:2', '3:2'],
      ['16:9', '16:9'],
      ['21:9', '21:9'],
      ['3:4', '3:4'],
      ['2:3', '2:3'],
      ['9:16', '9:16'],
    ]
    const SIZE_ASPECT_VALUES = {
      '1:1': 1,
      '4:3': 4 / 3,
      '3:2': 3 / 2,
      '16:9': 16 / 9,
      '21:9': 21 / 9,
      '3:4': 3 / 4,
      '2:3': 2 / 3,
      '9:16': 9 / 16,
    }
    const SIZE_MIN = 256
    const SIZE_MAX = 4096

    /** Every side is a multiple of 16 inside [256, 4096]. */
    function snapSide(value) {
      const number = Math.round(Number(value) / 16) * 16
      if (!Number.isFinite(number) || number <= 0) return SIZE_MIN
      return Math.min(SIZE_MAX, Math.max(SIZE_MIN, number))
    }

    /** Derive the partner side from the one just edited (`side` is 'w' or 'h'). */
    function fitSide(width, height, aspect, side) {
      const widthNumber = Number(width)
      const heightNumber = Number(height)
      if (!aspect) return { width: widthNumber, height: heightNumber }
      if (side === 'w') return { width: widthNumber, height: snapSide(widthNumber / aspect) }
      return { width: snapSide(heightNumber * aspect), height: heightNumber }
    }

    /** Pick a ratio: the longer side stays put so the picture keeps its scale. */
    function sizeForAspect(width, height, aspect) {
      const long = Math.max(snapSide(width), snapSide(height))
      if (aspect >= 1) return { width: long, height: snapSide(long / aspect) }
      return { width: snapSide(long * aspect), height: long }
    }

    /** Empty string when the pair is usable, otherwise the reason. */
    function describeSize(width, height) {
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return '自定义尺寸无效'
      }
      if (width % 16 !== 0 || height % 16 !== 0) return '宽和高都要是 16 的倍数'
      if (width < SIZE_MIN || height < SIZE_MIN) return '宽和高都不能小于 ' + SIZE_MIN
      if (width > SIZE_MAX || height > SIZE_MAX) return '宽和高都不能大于 ' + SIZE_MAX
      const ratio = width / height
      if (ratio < 1 / 3 || ratio > 3) return '宽高比需要在 1:3 到 3:1 之间'
      return ''
    }

    /** Big "start ComfyUI" control with a folder-picker gear beside it. */
    function LaunchComfyButton(props) {
      const compact = Boolean(props && props.compact)
      // Settings page: one button that carries both states, driven by whether the
      // engine actually answers rather than by the last click.
      const toggle = Boolean(props && props.toggle)
      const [online, setOnline] = useState(false)
      const [busy, setBusy] = useState(false)
      const [stopping, setStopping] = useState(false)
      const [picking, setPicking] = useState(false)
      const [pickerOpen, setPickerOpen] = useState(false)
      const [message, setMessage] = useState('')
      const readOnline = () =>
        fetch('/plugin/comfy-status/snapshot', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            const up = Boolean(data && data.up)
            setOnline(up)
            return up
          })
          .catch(() => false)
      useEffect(() => {
        if (!toggle) return undefined
        let alive = true
        const tick = () => {
          if (alive) readOnline()
        }
        tick()
        const timer = setInterval(tick, 5000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [toggle])
      const run = async () => {
        if (busy) return
        setBusy(true)
        setMessage('')
        const result = await launchLocalComfy()
        if (result && result.ok) {
          setMessage(result.message || '已请求启动')
          // ComfyUI takes a few seconds to answer after the process starts: hold
          // "正在启动…" until the snapshot says up, instead of flipping at once.
          if (toggle) {
            for (let attempt = 0; attempt < 25; attempt += 1) {
              await new Promise((resolve) => setTimeout(resolve, 1000))
              if (await readOnline()) break
            }
          }
        } else {
          setMessage((result && result.error) || '启动失败')
        }
        setBusy(false)
      }
      const stop = async () => {
        if (stopping) return
        setStopping(true)
        setMessage('')
        const result = await stopLocalComfy()
        if (result && result.ok) {
          setMessage(result.message || '已停止')
          if (toggle) setOnline(false)
        } else {
          setMessage((result && result.error) || '停止失败')
        }
        setStopping(false)
      }
      const chooseDir = () => {
        setPickerOpen(true)
      }
      if (toggle) {
        const working = busy || stopping
        const label = busy ? '正在启动…' : stopping ? '正在停止…' : online ? '停止 ComfyUI' : '启动 ComfyUI'
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, marginTop: 16 } },
          h(
            'button',
            {
              type: 'button',
              disabled: working,
              onClick: online ? stop : run,
              title: online ? '停止 ComfyUI' : '启动 ComfyUI',
              className: 'dshComfyLift',
              style: {
                minWidth: 190,
                padding: '10px 30px',
                borderRadius: 10,
                border: '1px solid ' + (online ? '#dc2626' : 'var(--dsw-alias-state-business-primary)'),
                background: online ? '#dc2626' : 'var(--dsw-alias-state-business-primary)',
                color: 'var(--dshcomfy-on-brand, #ffffff)',
                fontSize: 14,
                fontWeight: 600,
                fontFamily: 'inherit',
                cursor: working ? 'default' : 'pointer',
                opacity: working ? 0.75 : 1,
                // The glow follows the state: red when the click would stop.
                '--dshComfyGlow': online ? 'rgba(220, 38, 38, 0.42)' : 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent)',
              },
            },
            label,
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'center' } },
            h(
              'button',
              {
                type: 'button',
                disabled: picking,
                onClick: chooseDir,
                title: '选择 ComfyUI 目录',
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  padding: '4px 9px',
                  borderRadius: 7,
                  border: '1px solid var(--dsw-alias-border-l2)',
                  background: 'var(--dsw-alias-bg-layer-1)',
                  color: 'var(--dsw-alias-label-secondary)',
                  fontSize: 11,
                  fontFamily: 'inherit',
                  cursor: 'pointer',
                },
              },
              h(Icon, { name: 'settings', size: 13 }),
              '选择目录',
            ),
            message
              ? h(
                  'span',
                  {
                    style: {
                      fontSize: 10,
                      color: 'var(--dsw-alias-label-secondary)',
                      maxWidth: 280,
                      wordBreak: 'break-all',
                    },
                  },
                  message,
                )
              : null,
          ),
          h(DirectoryPicker, {
            open: pickerOpen,
            title: '选择 ComfyUI 安装目录',
            startPath: pluginPrefs.get().comfyPath || '',
            onPick: (path) => {
              pluginPrefs.set('comfyPath', path)
              setPickerOpen(false)
              setMessage('已选择：' + path)
            },
            onClose: () => setPickerOpen(false),
          }),
        )
      }
      if (compact) {
        return h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 6 } },
          h(
            'button',
            {
              type: 'button',
              disabled: busy,
              onClick: run,
              className: 'dshComfyLift',
              style: {
                padding: '2px 7px',
                borderRadius: 6,
                border: '1px solid var(--dsw-alias-state-business-primary)',
                background: 'var(--dsw-alias-state-business-primary)',
                color: 'var(--dshcomfy-on-brand, #ffffff)',
                fontSize: 10,
                fontFamily: 'inherit',
                cursor: 'pointer',
                '--dshComfyGlow': 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 40%, transparent)',
              },
            },
            busy ? '启动中…' : '启动 ComfyUI',
          ),
          h(
            'button',
            {
              type: 'button',
              disabled: picking,
              onClick: chooseDir,
              title: '选择 ComfyUI 目录',
              style: {
                padding: '2px 6px',
                borderRadius: 6,
                border: '1px solid var(--dsw-alias-border-l2)',
                background: 'transparent',
                color: 'var(--dsw-alias-label-secondary)',
                fontSize: 10,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
              },
            },
            h(Icon, { name: 'settings', size: 11 }),
          ),
          message ? h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } }, message) : null,
          h(DirectoryPicker, {
            open: pickerOpen,
            title: '选择 ComfyUI 安装目录',
            startPath: pluginPrefs.get().comfyPath || '',
            onPick: (path) => {
              pluginPrefs.set('comfyPath', path)
              setPickerOpen(false)
              setMessage('已选择：' + path)
            },
            onClose: () => setPickerOpen(false),
          }),
        )
      }
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, marginTop: 16 } },
        h(
          'button',
          {
            type: 'button',
            disabled: busy,
            onClick: run,
            className: 'dshComfyLift',
            style: {
              padding: '10px 30px',
              borderRadius: 10,
              border: '1px solid var(--dsw-alias-state-business-primary)',
              background: 'var(--dsw-alias-state-business-primary)',
              color: 'var(--dshcomfy-on-brand, #ffffff)',
              fontSize: 14,
              fontWeight: 600,
              fontFamily: 'inherit',
              cursor: 'pointer',
              '--dshComfyGlow': 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent)',
            },
          },
          busy ? '正在启动…' : '启动 ComfyUI',
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'center' } },
          h(
            'button',
            {
              type: 'button',
              disabled: picking,
              onClick: chooseDir,
              title: '选择 ComfyUI 目录',
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '4px 9px',
                borderRadius: 7,
                border: '1px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-layer-1)',
                color: 'var(--dsw-alias-label-secondary)',
                fontSize: 11,
                fontFamily: 'inherit',
                cursor: 'pointer',
              },
            },
            h(Icon, { name: 'settings', size: 13 }),
            '选择目录',
          ),
          message
            ? h(
                'span',
                {
                  style: {
                    fontSize: 10,
                    color: 'var(--dsw-alias-label-secondary)',
                    maxWidth: 280,
                    wordBreak: 'break-all',
                  },
                },
                message,
              )
            : null,
        ),
        h(DirectoryPicker, {
          open: pickerOpen,
          title: '选择 ComfyUI 安装目录',
          startPath: pluginPrefs.get().comfyPath || '',
          onPick: (path) => {
            pluginPrefs.set('comfyPath', path)
            setPickerOpen(false)
            setMessage('已选择：' + path)
          },
          onClose: () => setPickerOpen(false),
        }),
      )
    }

    const UI_SCALE = (() => {
      try {
        const screenWidth = (window.screen && window.screen.width) || window.innerWidth || 0
        const dpr = window.devicePixelRatio || 1
        let scale = 1
        if (screenWidth >= 2400) scale = 1.16
        else if (screenWidth >= 1900) scale = 1.08
        if (dpr >= 1.5) scale = Math.min(scale, 1.03)
        return Math.round(scale * 100) / 100
      } catch {
        return 1
      }
    })()

    /**
     * Lucide icon paths (24×24, stroke 2). Stored as data so the plugin keeps no
     * icon dependency and every glyph shares the same geometry and stroke.
     */
    const LUCIDE = {
      x: [
        ['path', { d: 'M18 6 6 18' }],
        ['path', { d: 'm6 6 12 12' }],
      ],
      info: [
        ['circle', { cx: 12, cy: 12, r: 10 }],
        ['path', { d: 'M12 16v-4' }],
        ['path', { d: 'M12 8h.01' }],
      ],
      'external-link': [
        ['path', { d: 'M15 3h6v6' }],
        ['path', { d: 'M10 14 21 3' }],
        ['path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }],
      ],
      bell: [
        ['path', { d: 'M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9' }],
        ['path', { d: 'M10.3 21a1.94 1.94 0 0 0 3.4 0' }],
      ],
      'bell-off': [
        ['path', { d: 'M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5' }],
        ['path', { d: 'M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7' }],
        ['path', { d: 'M10.3 21a1.94 1.94 0 0 0 3.4 0' }],
        ['path', { d: 'm2 2 20 20' }],
      ],
      maximize: [
        ['path', { d: 'M8 3H5a2 2 0 0 0-2 2v3' }],
        ['path', { d: 'M21 8V5a2 2 0 0 0-2-2h-3' }],
        ['path', { d: 'M3 16v3a2 2 0 0 0 2 2h3' }],
        ['path', { d: 'M16 21h3a2 2 0 0 0 2-2v-3' }],
      ],
      'layout-grid': [
        ['rect', { width: 7, height: 7, x: 3, y: 3, rx: 1 }],
        ['rect', { width: 7, height: 7, x: 14, y: 3, rx: 1 }],
        ['rect', { width: 7, height: 7, x: 14, y: 14, rx: 1 }],
        ['rect', { width: 7, height: 7, x: 3, y: 14, rx: 1 }],
      ],
      'columns-2': [
        ['rect', { width: 18, height: 18, x: 3, y: 3, rx: 2 }],
        ['path', { d: 'M12 3v18' }],
      ],
      cpu: [
        ['rect', { width: 16, height: 16, x: 4, y: 4, rx: 2 }],
        ['rect', { width: 6, height: 6, x: 9, y: 9, rx: 1 }],
        ['path', { d: 'M15 2v2' }],
        ['path', { d: 'M15 20v2' }],
        ['path', { d: 'M2 15h2' }],
        ['path', { d: 'M2 9h2' }],
        ['path', { d: 'M20 15h2' }],
        ['path', { d: 'M20 9h2' }],
        ['path', { d: 'M9 2v2' }],
        ['path', { d: 'M9 20v2' }],
      ],
      scan: [
        ['path', { d: 'M3 7V5a2 2 0 0 1 2-2h2' }],
        ['path', { d: 'M17 3h2a2 2 0 0 1 2 2v2' }],
        ['path', { d: 'M21 17v2a2 2 0 0 1-2 2h-2' }],
        ['path', { d: 'M7 21H5a2 2 0 0 1-2-2v-2' }],
      ],
      ruler: [
        ['path', { d: 'M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.41 2.41 0 0 1 0-3.4l2.6-2.6a2.41 2.41 0 0 1 3.4 0Z' }],
        ['path', { d: 'm14.5 12.5 2-2' }],
        ['path', { d: 'm11.5 9.5 2-2' }],
        ['path', { d: 'm8.5 6.5 2-2' }],
        ['path', { d: 'm17.5 15.5 2-2' }],
      ],
      sun: [
        ['circle', { cx: 12, cy: 12, r: 4 }],
        ['path', { d: 'M12 2v2' }],
        ['path', { d: 'M12 20v2' }],
        ['path', { d: 'm4.93 4.93 1.41 1.41' }],
        ['path', { d: 'm17.66 17.66 1.41 1.41' }],
        ['path', { d: 'M2 12h2' }],
        ['path', { d: 'M20 12h2' }],
        ['path', { d: 'm6.34 17.66-1.41 1.41' }],
        ['path', { d: 'm19.07 4.93-1.41 1.41' }],
      ],
      settings: [
        [
          'path',
          {
            d: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z',
          },
        ],
        ['circle', { cx: 12, cy: 12, r: 3 }],
      ],
      folder: [
        [
          'path',
          {
            d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z',
          },
        ],
      ],
      sparkles: [
        ['path', { d: 'm12 3-1.9 5.8a2 2 0 0 1-1.287 1.288L3 12l5.8 1.9a2 2 0 0 1 1.288 1.287L12 21l1.9-5.8a2 2 0 0 1 1.287-1.288L21 12l-5.8-1.9a2 2 0 0 1-1.288-1.287Z' }],
        ['path', { d: 'M5 3v4' }],
        ['path', { d: 'M19 17v4' }],
        ['path', { d: 'M3 5h4' }],
        ['path', { d: 'M17 19h4' }],
      ],
      moon: [['path', { d: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z' }]],
      eye: [
        ['path', { d: 'M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0' }],
        ['circle', { cx: 12, cy: 12, r: 3 }],
      ],
      'eye-off': [
        ['path', { d: 'M10.73 5.08a10.74 10.74 0 0 1 11.21 6.57 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-1.44 2.49' }],
        ['path', { d: 'M14.08 14.16a3 3 0 0 1-4.24-4.24' }],
        ['path', { d: 'M17.48 17.5a10.75 10.75 0 0 1-15.42-5.15 1 1 0 0 1 0-.7 10.75 10.75 0 0 1 4.45-5.14' }],
        ['path', { d: 'm2 2 20 20' }],
      ],
      'move-diagonal': [
        ['path', { d: 'M13 5h6v6' }],
        ['path', { d: 'M11 19H5v-6' }],
        ['path', { d: 'M19 5 5 19' }],
      ],
      'sliders-horizontal': [
        ['line', { x1: 21, x2: 14, y1: 4, y2: 4 }],
        ['line', { x1: 10, x2: 3, y1: 4, y2: 4 }],
        ['line', { x1: 21, x2: 12, y1: 12, y2: 12 }],
        ['line', { x1: 8, x2: 3, y1: 12, y2: 12 }],
        ['line', { x1: 21, x2: 16, y1: 20, y2: 20 }],
        ['line', { x1: 12, x2: 3, y1: 20, y2: 20 }],
        ['line', { x1: 14, x2: 14, y1: 2, y2: 6 }],
        ['line', { x1: 8, x2: 8, y1: 10, y2: 14 }],
        ['line', { x1: 16, x2: 16, y1: 18, y2: 22 }],
      ],
      shuffle: [
        ['path', { d: 'M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22' }],
        ['path', { d: 'm18 2 4 4-4 4' }],
        ['path', { d: 'M2 6h1.9c1.5 0 2.9.9 3.6 2.2' }],
        ['path', { d: 'M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8' }],
        ['path', { d: 'm18 14 4 4-4 4' }],
      ],
      pin: [
        ['path', { d: 'M12 17v5' }],
        ['path', { d: 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z' }],
      ],
      'chevron-left': [['path', { d: 'm15 18-6-6 6-6' }]],
      'arrow-up': [
        ['path', { d: 'M12 19V5' }],
        ['path', { d: 'm5 12 7-7 7 7' }],
      ],
      'chevron-right': [['path', { d: 'm9 18 6-6-6-6' }]],
      plus: [
        ['path', { d: 'M5 12h14' }],
        ['path', { d: 'M12 5v14' }],
      ],
      search: [
        ['circle', { cx: 11, cy: 11, r: 8 }],
        ['path', { d: 'm21 21-4.3-4.3' }],
      ],
      home: [
        ['path', { d: 'm3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }],
        ['path', { d: 'M9 22V12h6v10' }],
      ],
      clock: [
        ['circle', { cx: 12, cy: 12, r: 10 }],
        ['path', { d: 'M12 6v6l4 2' }],
      ],
      'hard-drive': [
        ['path', { d: 'M22 12H2' }],
        ['path', { d: 'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z' }],
        ['path', { d: 'M6 16h.01' }],
        ['path', { d: 'M10 16h.01' }],
      ],
      refresh: [
        ['path', { d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }],
        ['path', { d: 'M21 3v5h-5' }],
        ['path', { d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }],
        ['path', { d: 'M8 16H3v5' }],
      ],
      pencil: [
        ['path', { d: 'M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z' }],
        ['path', { d: 'm15 5 4 4' }],
      ],
      images: [
        ['path', { d: 'M18 22H4a2 2 0 0 1-2-2V6' }],
        ['path', { d: 'm22 13-1.296-1.296a2.41 2.41 0 0 0-3.408 0L11 18' }],
        ['circle', { cx: 12, cy: 8, r: 2 }],
        ['rect', { width: 16, height: 16, x: 6, y: 2, rx: 2 }],
      ],
      'arrow-right': [
        ['path', { d: 'M5 12h14' }],
        ['path', { d: 'm12 5 7 7-7 7' }],
      ],
      cloud: [
        ['path', { d: 'M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z' }],
      ],
      'book-open': [
        ['path', { d: 'M12 7v14' }],
        ['path', { d: 'M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z' }],
      ],
      check: [['path', { d: 'M20 6 9 17l-5-5' }]],
      'chevron-down': [['path', { d: 'm6 9 6 6 6-6' }]],
      'rotate-ccw': [
        ['path', { d: 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }],
        ['path', { d: 'M3 3v5h5' }],
      ],
      'grip-vertical': [
        ['circle', { cx: 9, cy: 12, r: 1 }],
        ['circle', { cx: 9, cy: 5, r: 1 }],
        ['circle', { cx: 9, cy: 19, r: 1 }],
        ['circle', { cx: 15, cy: 12, r: 1 }],
        ['circle', { cx: 15, cy: 5, r: 1 }],
        ['circle', { cx: 15, cy: 19, r: 1 }],
      ],
      'trash-2': [
        ['path', { d: 'M10 11v6' }],
        ['path', { d: 'M14 11v6' }],
        ['path', { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6' }],
        ['path', { d: 'M3 6h18' }],
        ['path', { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }],
      ],
      'arrow-left': [
        ['path', { d: 'm12 19-7-7 7-7' }],
        ['path', { d: 'M19 12H5' }],
      ],
      copy: [
        ['rect', { width: 14, height: 14, x: 8, y: 8, rx: 2, ry: 2 }],
        ['path', { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' }],
      ],
      image: [
        ['rect', { width: 18, height: 18, x: 3, y: 3, rx: 2, ry: 2 }],
        ['circle', { cx: 9, cy: 9, r: 2 }],
        ['path', { d: 'm21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21' }],
      ],
      'zoom-in': [
        ['circle', { cx: 11, cy: 11, r: 8 }],
        ['line', { x1: 21, x2: 16.65, y1: 21, y2: 16.65 }],
        ['line', { x1: 11, x2: 11, y1: 8, y2: 14 }],
        ['line', { x1: 8, x2: 14, y1: 11, y2: 11 }],
      ],
      'zoom-out': [
        ['circle', { cx: 11, cy: 11, r: 8 }],
        ['line', { x1: 21, x2: 16.65, y1: 21, y2: 16.65 }],
        ['line', { x1: 8, x2: 14, y1: 11, y2: 11 }],
      ],
      'maximize-2': [
        ['polyline', { points: '15 3 21 3 21 9' }],
        ['polyline', { points: '9 21 3 21 3 15' }],
        ['line', { x1: 21, x2: 14, y1: 3, y2: 10 }],
        ['line', { x1: 3, x2: 10, y1: 21, y2: 14 }],
      ],
    }

    function lucideParts(name) {
      return (LUCIDE[name] || []).map((part, index) => h(part[0], Object.assign({ key: index }, part[1])))
    }

    /** One Lucide glyph. Every icon in the plugin goes through here. */
    function Icon(props) {
      const size = props.size || 14
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: props.stroke || 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          style: Object.assign({ display: 'block' }, props.style || null),
        },
        ...lucideParts(props.name),
      )
    }

    function usePref(key) {
      const [value, setValue] = useState(pluginPrefs.get()[key])
      useEffect(() => pluginPrefs.subscribe(() => setValue(pluginPrefs.get()[key])), [])
      return [value, (next) => pluginPrefs.set(key, next)]
    }

    // ------------------------------------------------------- DSH model catalog

    /**
     * 0..4 LoRA entries as { name, strength }, the shape the host rebuilds the
     * chain from: UNET → lora… → sampler, in this order.
     */
    function normalizeLoraList(raw) {
      return (Array.isArray(raw) ? raw : [])
        .filter((entry) => entry && typeof entry.name === 'string' && entry.name.trim())
        .map((entry) => ({
          name: entry.name.trim(),
          strength: Number.isFinite(Number(entry.strength)) ? Number(entry.strength) : 1,
        }))
        .slice(0, 4)
    }

    /** One pickable route: provider and model ids never travel alone. */
    function routeKey(provider, model) {
      return String(provider || '') + '\u0000' + String(model || '')
    }

    /**
     * Join the pinned quality prefix with the text being submitted.
     *
     * The prefix goes first (that is the order these models were trained on),
     * the two sides are trimmed, and stray commas at either seam are dropped so
     * the result never reads `,,` or ends with a dangling comma.
     * @param pin - pinned prefix text.
     * @param text - the prompt/negative the user wrote.
     * @param enabled - whether the pin is currently switched on.
     * @returns the text to submit.
     */
    function mergePinnedText(pin, text, enabled) {
      const body = String(text || '').trim().replace(/^[,，\s]+/, '')
      const head = enabled
        ? String(pin || '').trim().replace(/^[,，\s]+/, '').replace(/[,，\s]+$/, '')
        : ''
      if (!head) return body
      if (!body) return head
      return head + ', ' + body
    }

    function parseRouteKey(value) {
      const raw = String(value || '')
      const index = raw.indexOf('\u0000')
      if (index < 0) return { provider: '', model: raw }
      return { provider: raw.slice(0, index), model: raw.slice(index + 1) }
    }

    /**
     * The models DSH itself can route to, shared by every picker in this bundle.
     * One request fills it; the host keeps its own short-lived cache behind the
     * route, so reopening a menu costs one cached round trip at most.
     */
    const llmCatalogStore = (() => {
      let state = { catalog: null, error: '', busy: false }
      const listeners = new Set()
      const set = (patch) => {
        state = Object.assign({}, state, patch)
        for (const listener of [...listeners]) listener()
      }
      const load = (refresh) => {
        if (state.busy) return Promise.resolve(state.catalog)
        set({ busy: true, error: '' })
        return fetch('/plugin/comfy-canvas/models' + (refresh ? '?refresh=1' : ''), { cache: 'no-store' })
          .then((res) =>
            res.json().then((data) => {
              if (!data || !data.ok) throw new Error((data && data.error) || 'HTTP ' + res.status)
              return data
            }),
          )
          .then((data) => {
            const catalog = {
              groups: Array.isArray(data.groups) ? data.groups : [],
              failures: Array.isArray(data.failures) ? data.failures : [],
              default: data.default && typeof data.default === 'object' ? data.default : null,
            }
            set({ catalog, busy: false, error: '' })
            return catalog
          })
          .catch((error) => {
            set({ busy: false, error: String((error && error.message) || error) })
            return null
          })
      }
      return {
        get: () => state,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        load,
        // First mount fetches; later mounts read what is already here.
        ensure: () => (state.catalog === null && !state.busy ? load(false) : Promise.resolve(state.catalog)),
      }
    })()

    function useLlmCatalog() {
      const [state, setState] = useState(llmCatalogStore.get())
      useEffect(() => llmCatalogStore.subscribe(() => setState(llmCatalogStore.get())), [])
      return state
    }

    /** The catalog model behind one selected pair, if it is still advertised. */
    function catalogModelOf(catalog, provider, model) {
      if (!catalog || !model) return null
      for (const group of catalog.groups || []) {
        if (provider && group.id !== provider) continue
        const hit = (group.models || []).find((entry) => entry.id === model)
        if (hit) return hit
      }
      return null
    }

    const SNAPSHOT = '/plugin/comfy-status/snapshot'
    const POLL_MS = 2000
    const GIB = 1073741824

    const TONE = {
      idle: 'var(--dsw-alias-state-success-primary)',
      busy: 'var(--dsw-alias-state-business-primary)',
      down: 'var(--dsw-alias-state-idle-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
    }

    function fmtGiB(bytes) {
      const n = Number(bytes) || 0
      return n <= 0 ? '0' : (n / GIB).toFixed(1)
    }

    function fmtDuration(ms) {
      const total = Math.round((Number(ms) || 0) / 100) / 10
      if (total <= 0) return '—'
      if (total < 60) return total.toFixed(1) + 's'
      const min = Math.floor(total / 60)
      return min + 'm' + Math.round(total - min * 60) + 's'
    }

    function useSnapshot() {
      const [snap, setSnap] = useState(null)
      const [error, setError] = useState(null)

      useEffect(() => {
        let alive = true
        let timer = null
        const tick = async () => {
          try {
            const res = await fetch(SNAPSHOT, { cache: 'no-store' })
            if (!res.ok) throw new Error('HTTP ' + res.status)
            const data = await res.json()
            if (!alive) return
            setSnap(data)
            setError(null)
          } catch (e) {
            if (!alive) return
            setError(describeError(e))
          } finally {
            if (alive) timer = setTimeout(tick, POLL_MS)
          }
        }
        tick()
        return () => {
          alive = false
          if (timer) clearTimeout(timer)
        }
      }, [])

      return [snap, error]
    }

    function dotStyle(tone, busy) {
      return {
        width: 7,
        height: 7,
        borderRadius: '50%',
        flex: 'none',
        background: tone,
        boxShadow: busy ? '0 0 0 3px color-mix(in srgb, ' + tone + ' 22%, transparent)' : 'none',
        animation: busy ? 'dsh-comfy-status-pulse 1.4s ease-in-out infinite' : 'none',
      }
    }

    const CARD = {
      zoom: UI_SCALE,
      display: 'flex',
      flexDirection: 'column',
      gap: 4,
      width: '100%',
      boxSizing: 'border-box',
      padding: '9px 12px',
      borderRadius: 12,
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 11,
      lineHeight: 1.3,
      userSelect: 'none',
    }
    const ROW = { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }
    const SUB = { color: 'var(--dsw-alias-label-secondary)', fontSize: 10 }
    const NUM = { fontVariantNumeric: 'tabular-nums', fontFeatureSettings: '"tnum"' }
    const ELLIPSIS = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }

    function PulseKeyframes() {
      return h(
        'style',
        null,
        '@keyframes dsh-comfy-status-pulse{0%,100%{opacity:1}50%{opacity:.4}}' +
          '@keyframes dsh-comfy-status-job{0%{transform:translateX(-110%)}100%{transform:translateX(360%)}}' +
          '@media (prefers-reduced-motion:reduce){@keyframes dsh-comfy-status-pulse{0%,100%{opacity:.85}50%{opacity:.5}}}',
      )
    }

    /** Running-job banner in the sidebar card, matching the viewer's one. */
    const STATUS_JOB = {
      display: 'flex',
      flexDirection: 'column',
      gap: 6,
      padding: '7px 9px',
      borderRadius: 9,
      border: '1px solid rgba(255, 90, 90, 0.24)',
      background: 'rgba(255, 86, 86, 0.08)',
    }
    const STATUS_JOB_DOT = {
      width: 6,
      height: 6,
      flex: 'none',
      borderRadius: '50%',
      background: 'var(--dsw-alias-state-error-primary)',
      animation: 'dsh-comfy-status-pulse 1.1s ease-in-out infinite',
    }
    const STATUS_JOB_TEXT = { fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-state-error-primary)' }
    const STATUS_JOB_ELAPSED = {
      fontSize: 10,
      color: 'rgba(255, 107, 107, 0.8)',
      fontVariantNumeric: 'tabular-nums',
      fontFeatureSettings: '"tnum"',
    }
    const STATUS_JOB_TRACK = {
      height: 3,
      borderRadius: 99,
      background: 'var(--dsw-alias-bg-layer-2)',
      overflow: 'hidden',
    }
    const STATUS_JOB_BAR = {
      width: '35%',
      height: '100%',
      borderRadius: 99,
      background: 'linear-gradient(90deg, var(--dsw-alias-state-error-primary), var(--dsw-alias-state-warn-primary))',
      animation: 'dsh-comfy-status-job 1.15s ease-in-out infinite',
    }

    /** One editable draft handed from a canvas to the conversation composer. */
    const draftStore = (() => {
      let state = { open: false, sessionId: '', title: '', text: '', mode: 'final', note: '' }
      const listeners = new Set()
      return {
        get: () => state,
        set(next) {
          state = Object.assign({}, state, next)
          for (const listener of listeners) listener()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    })()

    /**
     * Canvas draft over the composer: the layout lands here as editable text with
     * a note box and a final/submit mode, and only the confirmed payload reaches
     * the agent (via the composer's own submit).
     */
    function DraftCard(props) {
      const [draft, setDraft] = useState(draftStore.get())
      useEffect(() => draftStore.subscribe(() => setDraft(draftStore.get())), [])
      // Keep the card mounted through its exit animation, like the model dialog.
      const [visible, setVisible] = useState(draft.open)
      const [closing, setClosing] = useState(false)
      const [hoverClose, setHoverClose] = useState(false)
      const cardRef = useRef(null)
      const animRef = useRef(null)
      const [hoverCancel, setHoverCancel] = useState(false)
      const [hoverSubmit, setHoverSubmit] = useState(false)
      const visibleRef = useRef(draft.open)
      useEffect(() => {
        if (draft.open) {
          visibleRef.current = true
          setVisible(true)
          setClosing(false)
          return undefined
        }
        if (!visibleRef.current) return undefined
        setClosing(true)
        const timer = setTimeout(() => {
          visibleRef.current = false
          setVisible(false)
          setClosing(false)
        }, 280)
        return () => clearTimeout(timer)
      }, [draft.open])
      // CSS grid-rows transition (0fr ↔ 1fr) instead of per-frame height writes:
      // the browser animates the layout itself, so the transcript above is not
      // reflowed through JS on every frame (see the flow-motion fold approach).
      const [entered, setEntered] = useState(false)
      useEffect(() => {
        if (!draft.open) {
          setEntered(false)
          return undefined
        }
        // Two frames: the first paints the collapsed state, the second starts the
        // transition, so the browser actually animates the entrance.
        let second = 0
        const first = requestAnimationFrame(() => {
          second = requestAnimationFrame(() => setEntered(true))
        })
        return () => {
          cancelAnimationFrame(first)
          cancelAnimationFrame(second)
        }
      }, [draft.open])
      if (!visible) return null
      if (draft.sessionId && props && props.sessionId && draft.sessionId !== props.sessionId) return null
      const actions = props && props.inputActions ? props.inputActions : null
      const close = () => draftStore.set({ open: false })
      const submit = () => {
        if (!actions) {
          draftStore.set({ note: '当前面板没有可用的会话输入通道' })
          return
        }
        const text = String(draft.text || '').trim()
        if (!text) return
        const note = String(draft.note || '').trim()
        const payload =
          draft.mode === 'final'
            ? text + (note ? '\n\n备注：' + note : '')
            : '这是一份待修改的草稿（不是终稿）：\n\n' + text + (note ? '\n\n修改要求：' + note : '')
        try {
          actions.setDraft(payload)
          actions.persistDraft()
          actions.submit()
          draftStore.set({ open: false })
        } catch (error) {
          draftStore.set({ note: String((error && error.message) || error) })
        }
      }
      const btn = {
        padding: '4px 10px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 11,
        fontFamily: 'inherit',
        cursor: 'pointer',
      }
      const field = {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 12,
        fontFamily: 'inherit',
        lineHeight: 1.5,
        resize: 'vertical',
      }
      // Height auto ↔ 0 through interpolate-size (Chrome 129+): the browser
      // interpolates the `auto` keyword, so no per-frame JS is needed, and the
      // card keeps its own overflow/box-shadow instead of being clipped by an
      // outer hidden container.
      // The card floats above the composer on its own layer: the wrapper is zero
      // height, so opening it never pushes the transcript around. The negative
      // margin cancels the composer stack's flex gap, which otherwise counts a
      // zero-height entry and lifts the transcript by that gap.
      return h(
        'div',
        {
          style: {
            position: 'relative',
            height: 0,
            marginBottom: 'calc(-1 * var(--dsh-composer-stack-gap, 6px))',
            zIndex: 20,
          },
        },
        h(
          'div',
          {
            style: {
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 'calc(100% + 8px)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              maxWidth: 'var(--dsh-composer-card-max-width)',
              margin: '0 auto',
              boxSizing: 'border-box',
              padding: 12,
              borderRadius: 'var(--dsw-radius-panel)',
              border: '1px solid var(--dsw-alias-border-l2)',
              background: 'color-mix(in srgb, var(--dsw-alias-bg-layer-2) 84%, transparent)',
              backdropFilter: 'blur(18px) saturate(1.3)',
              boxShadow: '0 18px 48px rgba(0, 0, 0, 0.18), 0 2px 8px rgba(0, 0, 0, 0.08)',
              maxHeight: '50vh',
              overflowY: 'auto',
              overflowX: 'hidden',
              transformOrigin: 'center bottom',
              willChange: 'opacity, transform',
              opacity: closing ? 0 : entered ? 1 : 0,
              transform: entered && !closing ? 'translateY(0) scale(1)' : 'translateY(10px) scale(0.96)',
              transition: 'opacity 200ms ease, transform 300ms cubic-bezier(0.22, 1, 0.36, 1)',
            },
          },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          h('span', { style: { fontSize: 12, fontWeight: 600 } }, (draft.title || '草稿') + ' · 可编辑'),
          h('span', { style: { flex: 1 } }),
          // Drawn as SVG instead of a styled element: a <circle> is a真 circle no
          // matter what the app's global button/div styles do, and the x strokes
          // are centered by construction.
          h(
            'svg',
            {
              width: 24,
              height: 24,
              viewBox: '0 0 24 24',
              role: 'button',
              tabIndex: 0,
              title: '关闭草稿',
              onClick: close,
              onMouseEnter: () => setHoverClose(true),
              onMouseLeave: () => setHoverClose(false),
              onKeyDown: (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  close()
                }
              },
              style: {
                flex: 'none',
                display: 'block',
                cursor: 'pointer',
                transform: hoverClose ? 'scale(1.06)' : 'none',
                transition: 'transform .16s ease, filter .16s ease',
                filter: hoverClose ? 'drop-shadow(0 4px 8px rgba(239, 68, 68, 0.45))' : 'none',
              },
            },
            h('circle', {
              cx: 12,
              cy: 12,
              r: 11,
              fill: hoverClose ? '#dc2626' : '#ef4444',
              style: { transition: 'fill .16s ease' },
            }),
            h('path', {
              d: 'M9 9l6 6M15 9l-6 6',
              stroke: '#ffffff',
              strokeWidth: 1.8,
              strokeLinecap: 'round',
            }),
          ),
        ),
        h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '正文（可直接改）'),
        h('textarea', {
          value: draft.text,
          rows: 7,
          style: field,
          onChange: (event) => draftStore.set({ text: event.target.value }),
        }),
        h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '这份是？'),
        h(
          'div',
          { style: { display: 'flex', gap: 14 } },
          [
            ['final', '提交终稿（已改好）'],
            ['advice', '只提修改意见'],
          ].map(([value, label]) =>
            h(
              'label',
              {
                key: value,
                style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, cursor: 'pointer' },
              },
              h('input', {
                type: 'radio',
                name: 'dsh-comfy-draft-mode',
                checked: draft.mode === value,
                onChange: () => draftStore.set({ mode: value }),
              }),
              label,
            ),
          ),
        ),
        h(
          'div',
          { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
          '备注（可选）：改了哪里 / 想调整的方向',
        ),
        h('input', {
          value: draft.note,
          placeholder: '例如：把第 2 个框的 caption 改成室内夜景',
          style: Object.assign({}, field, { resize: 'none' }),
          onChange: (event) => draftStore.set({ note: event.target.value }),
        }),
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 2 } },
          h(
            'button',
            {
              type: 'button',
              style: Object.assign({}, btn, {
                padding: '7px 16px',
                fontSize: 12,
                transition:
                  'background .18s cubic-bezier(.22,1,.36,1), box-shadow .18s cubic-bezier(.22,1,.36,1), transform .18s cubic-bezier(.22,1,.36,1)',
                transform: hoverCancel ? 'translateY(-1px)' : 'none',
                boxShadow: hoverCancel ? '0 6px 18px rgba(0, 0, 0, 0.12)' : 'none',
              }),
              onMouseEnter: () => setHoverCancel(true),
              onMouseLeave: () => setHoverCancel(false),
              onClick: close,
            },
            '取消',
          ),
          h(
            'button',
            {
              type: 'button',
              style: Object.assign({}, btn, {
                padding: '7px 18px',
                fontSize: 12,
                background: 'var(--dsw-alias-state-business-primary)',
                borderColor: 'var(--dsw-alias-state-business-primary)',
                color: 'var(--dshcomfy-on-brand, #ffffff)',
                fontWeight: 600,
                transition:
                  'background .18s cubic-bezier(.22,1,.36,1), box-shadow .18s cubic-bezier(.22,1,.36,1), transform .18s cubic-bezier(.22,1,.36,1)',
                transform: hoverSubmit ? 'translateY(-1px)' : 'none',
                boxShadow: hoverSubmit ? '0 8px 22px color-mix(in srgb, var(--dsw-alias-state-business-primary) 38%, transparent)' : 'none',
              }),
              onMouseEnter: () => setHoverSubmit(true),
              onMouseLeave: () => setHoverSubmit(false),
              onClick: submit,
            },
            '提交',
          ),
        ),
        ),
      )
    }

    function ComfyStatus(props) {
      const wide = !(props && props.wide === false)
      const [snap, error] = useSnapshot()

      const up = Boolean(snap && snap.up)
      const queue = (snap && snap.queue) || {}
      const running = queue.running || 0
      const pending = queue.pending || 0
      const queuedJob = up && (running > 0 || pending > 0)

      // The banner counts from the first poll that saw the queue busy; ComfyUI
      // has a start time of its own, but it costs a second request per tick.
      const [busySince, setBusySince] = useState(null)
      const [now, setNow] = useState(0)
      const [done, setDone] = useState(null)
      const busyRef = useRef(null)
      useEffect(() => {
        if (!queuedJob) {
          const since = busyRef.current
          busyRef.current = null
          if (since) {
            setDone({ seconds: Math.max(1, Math.round((Date.now() - since) / 1000)), at: Date.now() })
          }
          setBusySince(null)
          return undefined
        }
        const since = Date.now()
        busyRef.current = since
        setBusySince((value) => (value === null ? since : value))
        setNow(Date.now())
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [queuedJob])

      // These jobs can finish in a few seconds — shorter than a poll interval —
      // so the finished state stays on screen briefly instead of vanishing.
      useEffect(() => {
        if (!done) return undefined
        const timer = setTimeout(() => setDone(null), 6000)
        return () => clearTimeout(timer)
      }, [done])

      const elapsed = busySince ? Math.max(0, Math.floor((now - busySince) / 1000)) : 0

      const busy = up && running > 0
      const device = up ? (snap && snap.device) || null : null
      const last = up ? (snap && snap.last) || null : null
      const version = (snap && snap.version) || ''

      const total = device ? device.vramTotal || 0 : 0
      const free = device ? device.vramFree || 0 : 0
      const used = Math.max(0, total - free)
      const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0

      const tone = !up ? TONE.down : busy ? TONE.busy : TONE.idle
      // ComfyUI keeps models resident while idle, so a high idle reading is normal
      // and must not read as a warning. Only pressure during a running job tints.
      const vramTone = pct >= 92 ? TONE.error : busy && pct >= 78 ? TONE.warn : 'var(--dsw-alias-state-business-primary)'

      const stateText = !up ? '未连接' : busy ? '运行中' : pending > 0 ? '排队中' : '空闲'

      const tipLines = ['ComfyUI' + (up && version ? ' ' + version : '')]
      if (up) {
        tipLines.push('队列  运行 ' + running + ' · 等待 ' + pending)
        if (device) tipLines.push('显存  ' + fmtGiB(used) + ' / ' + fmtGiB(total) + ' GB (' + pct + '%)')
        if (last) {
          const name = last.images && last.images.length > 0 ? last.images[0].filename : last.promptId.slice(0, 8)
          tipLines.push('上次  ' + fmtDuration(last.durationMs) + ' · ' + name)
        }
      } else {
        tipLines.push(snap ? '端口未响应：' + (snap.url || '') : '正在连接…')
        if (error) tipLines.push(error)
        else if (snap && snap.error) tipLines.push(snap.error)
      }
      const tip = tipLines.join('\n')

      if (!wide) {
        const railLabel = !up ? '×' : String(running + pending)
        return h(
          'div',
          {
            title: tip,
            style: {
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 2,
              width: '100%',
              padding: '4px 0',
              cursor: 'default',
            },
          },
          h(PulseKeyframes),
          h(Icon, {
            name: 'cpu',
            size: 15,
            style: {
              color: tone,
              animation: busy ? 'dsh-comfy-status-pulse 1.4s ease-in-out infinite' : 'none',
            },
          }),
          h(
            'span',
            {
              style: Object.assign({}, SUB, NUM, {
                fontSize: 10,
                lineHeight: 1.15,
                fontWeight: 500,
                color: queuedJob ? 'var(--dsw-alias-state-error-primary)' : up ? 'var(--dsw-alias-label-secondary)' : TONE.down,
              }),
            },
            railLabel,
          ),
          queuedJob
            ? h(
                'div',
                {
                  style: {
                    width: 18,
                    height: 2,
                    borderRadius: 1,
                    background: 'var(--dsw-alias-bg-layer-2)',
                    overflow: 'hidden',
                  },
                },
                h('div', {
                  style: {
                    width: '45%',
                    height: '100%',
                    background: 'var(--dsw-alias-state-error-primary)',
                    animation: 'dsh-comfy-status-job 1.15s ease-in-out infinite',
                  },
                }),
              )
            : null,
        )
      }

      return h(
        'div',
        { title: tip, style: CARD },
        h(PulseKeyframes),
        h(
          'div',
          { style: Object.assign({}, ROW, { gap: 6 }) },
          h('span', { style: dotStyle(tone, busy) }),
          h('span', { style: { fontWeight: 600, fontSize: 12, letterSpacing: '.1px' } }, 'ComfyUI'),
          up && version ? h('span', { style: Object.assign({}, SUB, NUM) }, version) : null,
          h('span', { style: { flex: 1 } }),
          h('span', { style: Object.assign({}, SUB, { fontSize: 11 }) }, stateText),
        ),
        up
          ? queuedJob
            ? h(
                'div',
                { style: STATUS_JOB },
                h(
                  'div',
                  { style: Object.assign({}, ROW, { gap: 6 }) },
                  h('span', { style: STATUS_JOB_DOT }),
                  h('span', { style: STATUS_JOB_TEXT }, running > 0 ? '正在生成' : '排队中'),
                  h('span', { style: STATUS_JOB_ELAPSED }, elapsed + 's'),
                  h('span', { style: { flex: 1 } }),
                  h(
                    'span',
                    { style: Object.assign({}, SUB, NUM) },
                    '运行 ' + running + ' / 等待 ' + pending,
                  ),
                ),
                h('div', { style: STATUS_JOB_TRACK }, h('div', { style: STATUS_JOB_BAR })),
              )
            : done
              ? h(
                  'div',
                  { style: Object.assign({}, ROW, { gap: 6 }) },
                  h('span', {
                    style: {
                      width: 6,
                      height: 6,
                      flex: 'none',
                      borderRadius: '50%',
                      background: 'var(--dsw-alias-state-success-primary)',
                    },
                  }),
                  h(
                    'span',
                    {
                      style: {
                        fontSize: 11,
                        fontWeight: 600,
                        color: 'var(--dsw-alias-state-success-primary)',
                      },
                    },
                    '生成完成',
                  ),
                  h('span', { style: Object.assign({}, SUB, NUM) }, done.seconds + 's'),
                  h('span', { style: { flex: 1 } }),
                  h('span', { style: Object.assign({}, SUB, NUM) }, '运行 0 / 等待 0'),
                )
              : h(
                  'div',
                  { style: Object.assign({}, ROW, { gap: 10 }) },
                  h(
                    'span',
                    { style: Object.assign({}, SUB, NUM) },
                    '运行 ',
                    h(
                      'span',
                      {
                        style: {
                          color: running > 0 ? 'var(--dsw-alias-label-primary)' : 'inherit',
                          fontWeight: running > 0 ? 600 : 400,
                        },
                      },
                      String(running),
                    ),
                  ),
                  h(
                    'span',
                    { style: Object.assign({}, SUB, NUM) },
                    '等待 ',
                    h(
                      'span',
                      { style: { color: pending > 0 ? 'var(--dsw-alias-label-primary)' : 'inherit' } },
                      String(pending),
                    ),
                  ),
                )
          : null,
        up && device
          ? h(
              'div',
              { style: Object.assign({}, ROW, { gap: 6 }) },
              h('span', { style: Object.assign({}, SUB, { flex: 'none' }) }, '显存'),
              h(
                'div',
                {
                  style: {
                    flex: 1,
                    height: 4,
                    borderRadius: 2,
                    background: 'var(--dsw-alias-bg-layer-2)',
                    overflow: 'hidden',
                    minWidth: 24,
                  },
                },
                h('div', {
                  style: {
                    width: pct + '%',
                    height: '100%',
                    borderRadius: 2,
                    background: vramTone,
                    transition: 'width .35s ease',
                  },
                }),
              ),
              h(
                'span',
                { style: Object.assign({}, SUB, NUM, { flex: 'none', fontSize: 10 }) },
                fmtGiB(used) + '/' + fmtGiB(total) + 'G',
              ),
            )
          : null,
        up && last
          ? h(
              'div',
              { style: Object.assign({}, SUB, NUM, ELLIPSIS, { fontSize: 10 }) },
              '上次 ' + fmtDuration(last.durationMs) + ' · ' +
                (last.images && last.images.length > 0 ? last.images[0].filename : last.promptId.slice(0, 8)),
            )
          : null,
        up
          ? null
          : h(
              'div',
              null,
              h(
                'div',
                { style: Object.assign({}, SUB, ELLIPSIS, { fontSize: 10 }) },
                snap ? '端口未响应 ' + (snap.url || '').replace(/^https?:\/\//, '') : '正在连接…',
              ),
              h(LaunchComfyButton, { marginTop: 6, compact: true }),
            ),
      )
    }

    // ---------------------------------------------------------------- album tab

    const TAB_ID = 'dsh-comfy-status'
    const TAB_KIND = 'comfy-album'
    const ALBUM_ENDPOINT = '/plugin/comfy-status/album'
    const ALBUM_POLL_MS = 15000

    const ALBUM_SHELL = {
      zoom: UI_SCALE,
      position: 'relative',
      display: 'flex',
      flexDirection: 'column',
      height: '100%',
      minHeight: 0,
      fontSize: 12,
      color: 'var(--dsw-alias-label-primary)',
    }
    const ALBUM_HEAD = {
      flex: 'none',
      display: 'flex',
      alignItems: 'center',
      // Same box as the canvas tab's header, so the two panes line up when the
      // user switches between them.
      gap: 10,
      // The header carries a title, a count and up to six actions: wrap on a
      // narrow pane instead of pushing the last buttons out of reach.
      flexWrap: 'wrap',
      rowGap: 6,
      padding: '12px 14px',
      borderBottom: '1px solid var(--dsw-alias-border-l2)',
    }
    const ALBUM_GRID = {
      flex: 'none',
      maxHeight: 208,
      overflowY: 'auto',
      overflowX: 'hidden',
      margin: '10px 12px 0',
      padding: 10,
      borderRadius: 12,
      border: '1px solid var(--dsw-alias-border-l2)',
      boxShadow: '0 1px 2px rgba(0, 0, 0, 0.04)',
    }
    /** One day's thumbnails inside the gallery. */
    const DAY_GRID = {
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fill, minmax(104px, 1fr))',
      gap: 8,
    }
    /** Flat layout: every image in one dense grid (no day groups). */
    const FLAT_GRID = {
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))',
      gap: 8,
      padding: 10,
      alignContent: 'start',
    }
    const DAY_RAIL_GRID = {
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fill, minmax(90px, 1fr))',
      gap: 6,
    }
    const DAY_HEADER = {
      display: 'flex',
      alignItems: 'baseline',
      gap: 6,
      fontSize: 10,
      fontWeight: 600,
      color: 'var(--dsw-alias-label-secondary)',
      marginBottom: 6,
    }
    const DAY_COUNT = {
      fontWeight: 400,
      color: 'var(--dsw-alias-label-secondary)',
    }
    const DAY_GROUP = { marginTop: 12 }
    const ALBUM_IMG = { width: '100%', height: '100%', objectFit: 'cover', borderRadius: 6, display: 'block' }
    const ALBUM_DETAIL = { flex: 1, minHeight: 0, overflowY: 'auto', padding: 12 }
    const ALBUM_EMPTY = {
      padding: '28px 12px',
      textAlign: 'center',
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: 12,
    }

    // A resizable right pane can be far wider than the stacked layout assumes.
    // Past this width the thumbnails move into a rail and the detail takes the rest.
    const WIDE_BREAKPOINT = 700
    const CONTENT_ROW = { display: 'flex', flex: 1, minHeight: 0 }
    const CONTENT_COLUMN = { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }
    const GRID_RAIL = {
      flex: 'none',
      width: 236,
      overflowY: 'auto',
      overflowX: 'hidden',
      padding: 8,
      borderRight: '1px solid var(--dsw-alias-border-l2)',
    }
    const DETAIL_PANE = {
      flex: 1,
      minWidth: 0,
      minHeight: 0,
      overflowY: 'auto',
      padding: 14,
    }
    // Keeps the detail column readable instead of stretching a label and its
    // value to opposite edges of a very wide pane.
    const DETAIL_MAX_WIDTH = 760
    const MODEL_CHIP = {
      display: 'inline-block',
      maxWidth: '100%',
      padding: '2px 7px',
      borderRadius: 999,
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: 10,
      lineHeight: 1.4,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }
    const PROMPT_BOX = {
      margin: 0,
      padding: '8px 10px',
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-2)',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 11,
      lineHeight: 1.55,
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
      maxHeight: 190,
      overflowY: 'auto',
      fontFamily: 'inherit',
    }

    /** Bordered surface used to group one block of details. */
    const INFO_CARD = {
      borderRadius: 10,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-1)',
      padding: '9px 11px',
      // Light mode paints every surface #fff, so the border alone is the only
      // boundary; a whisper of shadow lifts the card off the page there and
      // disappears against dark backgrounds.
      boxShadow: '0 1px 2px rgba(0, 0, 0, 0.04)',
    }
    /** A second block inside a CARD, separated by a rule rather than a gap. */
    const CARD_SECTION = {
      borderTop: '1px solid var(--dsw-alias-border-l1)',
      marginTop: 9,
      paddingTop: 9,
    }
    const CARD_LABEL = {
      fontSize: 10,
      fontWeight: 600,
      color: 'var(--dsw-alias-label-secondary)',
      marginBottom: 5,
    }
    const EMPTY_GROUP = {
      fontSize: 11,
      color: 'var(--dsw-alias-label-secondary)',
    }
    const PAIR_GRID = {
      display: 'grid',
      gridTemplateColumns: '1fr 1fr',
      columnGap: 18,
      rowGap: 3,
      fontSize: 11,
    }

    function fmtClock(ms) {
      const value = Number(ms) || 0
      if (value <= 0) return ''
      const date = new Date(value)
      const pad = (n) => String(n).padStart(2, '0')
      return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    /** Full date and time, for the viewer's metadata strip. */
    function fmtDateTime(ms) {
      const value = Number(ms) || 0
      if (value <= 0) return ''
      const date = new Date(value)
      const pad = (n) => String(n).padStart(2, '0')
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
        + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    function dayKeyOf(ms) {
      const date = new Date(ms)
      const pad = (n) => String(n).padStart(2, '0')
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    }

    /** "今天" / "昨天" / "3 天前" / "10 月 28 日" — relative while it stays useful. */
    function dayLabelOf(ms) {
      const date = new Date(ms)
      const now = new Date()
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
      const startOfThat = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
      const days = Math.round((startOfToday - startOfThat) / 86400000)
      if (days <= 0) return '今天'
      if (days === 1) return '昨天'
      if (days < 7) return days + ' 天前'
      return date.getMonth() + 1 + ' 月 ' + date.getDate() + ' 日'
    }

    /** Newest-first items folded into one bucket per calendar day. */
    function groupByDay(items) {
      const groups = []
      const index = new Map()
      for (const item of items) {
        const key = dayKeyOf(item.startedAt || 0)
        let group = index.get(key)
        if (!group) {
          group = { key, label: dayLabelOf(item.startedAt || 0), items: [] }
          index.set(key, group)
          groups.push(group)
        }
        group.items.push(item)
      }
      return groups
    }

    function AlbumIcon(props) {
      return h(Icon, {
        name: 'layout-grid',
        size: (props && props.size) || 16,
        style: { flex: 'none' },
      })
    }

    /** Two panels side by side: "compare this one with another". */
    function CompareIcon(props) {
      return h(Icon, { name: 'columns-2', size: (props && props.size) || 12 })
    }

    /** Sun or crescent, depending on which theme the album is showing. */
    /**
     * Lucide sun/moon, stacked on top of each other so the swap can animate:
     * the leaving glyph spins out and fades while the entering one spins in.
     */
    function ThemeIcon(props) {
      const night = Boolean(props.night)
      return h(
        'span',
        { className: 'dshComfyAlbum-theme', 'aria-hidden': true },
        h(
          'svg',
          {
            className: 'dshComfyAlbum-theme-sun',
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 2,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'data-on': night ? 'false' : 'true',
          },
          ...lucideParts('sun'),
        ),
        h(
          'svg',
          {
            className: 'dshComfyAlbum-theme-moon',
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 2,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'data-on': night ? 'true' : 'false',
          },
          ...lucideParts('moon'),
        ),
      )
    }

    /** Is the host app itself dark right now? Read, don't guess. */
    function readDshNight() {
      try {
        const cs = getComputedStyle(document.body)
        if (cs.colorScheme) return /dark/i.test(cs.colorScheme)
        const hit = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(cs.backgroundColor || '')
        if (hit) return (Number(hit[1]) + Number(hit[2]) + Number(hit[3])) / 3 < 110
      } catch {
        // Fall through to the system preference.
      }
      return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
    }

    /** Live view of the host theme, so 'auto' follows it instead of freezing. */
    function useDshNight() {
      const [night, setNight] = useState(readDshNight)
      useEffect(() => {
        const sync = () => setNight(readDshNight())
        const timer = setInterval(sync, 1200)
        const media = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)')
        if (media && media.addEventListener) media.addEventListener('change', sync)
        const observer = new MutationObserver(sync)
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
        if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] })
        return () => {
          clearInterval(timer)
          if (media && media.removeEventListener) media.removeEventListener('change', sync)
          observer.disconnect()
        }
      }, [])
      return night
    }

    /**
     * Surface theme preference: 'auto' follows the host, 'dark'/'light' override it.
     * A click walks auto → the opposite of what is showing → the other → auto, so
     * following the host again stays reachable.
     */
    function useSurfaceTheme(prefKey) {
      const [stored, setStored] = usePref(prefKey)
      const dshNight = useDshNight()
      const mode = stored === 'dark' || stored === 'light' ? stored : 'auto'
      const night = mode === 'auto' ? dshNight : mode === 'dark'
      const cycle = () => {
        if (mode === 'auto') setStored(dshNight ? 'light' : 'dark')
        else if (mode === 'dark') setStored('light')
        else setStored('auto')
      }
      return { night, mode, cycle }
    }

    /** Icon-only theme switch, same box as the other square header buttons. */
    function SurfaceThemeButton(props) {
      const night = Boolean(props.night)
      const mode = props.mode || 'auto'
      const label = mode === 'auto' ? '跟随 DSH 主题' : night ? '深色' : '浅色'
      // Drawn and styled inline: this button also renders on the panels that never
      // mount the album/canvas stylesheets, where a class-based icon came out as
      // an empty grey box.
      return h(
        'button',
        {
          type: 'button',
          title: mode === 'auto' ? '当前跟随 DSH 主题（点击改为手动）' : '当前手动：' + label + '（点击继续切换）',
          'aria-label': '切换深浅主题',
          onClick: props.onClick,
          style: {
            flexShrink: 0,
            alignSelf: 'stretch',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: props.size || 25,
            padding: 0,
            boxSizing: 'border-box',
            borderRadius: 7,
            border: '1px solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-bg-layer-1)',
            color: 'var(--dsw-alias-label-secondary)',
            cursor: 'pointer',
          },
        },
        h(
          'svg',
          {
            width: 13,
            height: 13,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 2,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': true,
            style: { display: 'block' },
          },
          ...lucideParts(night ? 'moon' : 'sun'),
        ),
      )
    }

    /**
     * Theme surfaces shared by the album page and the canvas page. Only the token
     * values are redefined here; every inner style keeps reading the same names.
     */
    const SURFACE_DARK_CSS =
      '.dshComfySurface-dark{color-scheme:dark;color:var(--dsw-alias-label-primary);--dsw-alias-label-primary:#e9e9ec;--dsw-alias-label-secondary:#9b9ba3;--dsw-alias-bg-base:#141416;--dsw-alias-bg-layer-1:#1b1b1e;--dsw-alias-bg-layer-2:#232327;--dsw-alias-bg-overlay:#0f0f11;--dsw-alias-border-l1:rgba(255,255,255,.07);--dsw-alias-border-l2:rgba(255,255,255,.12);--dsw-alias-state-error-primary:#ff8a8a;--dsw-alias-state-success-primary:#6fd08c;--dsw-alias-state-warn-primary:#f0c060;--dsw-alias-state-idle-primary:#7a7a82;--dsw-specific-sidebar-fill:#1a1a1d;--dshcomfy-on-brand:#ffffff;background:#141416}'
    const SURFACE_LIGHT_CSS =
      '.dshComfySurface-light{color-scheme:light;--dsw-alias-label-primary:#1e1e22;--dsw-alias-label-secondary:#6b6b74;--dsw-alias-bg-base:#ffffff;--dsw-alias-bg-layer-1:#f5f5f7;--dsw-alias-bg-layer-2:#ececef;--dsw-alias-bg-overlay:#fafafb;--dsw-alias-border-l1:rgba(0,0,0,.07);--dsw-alias-border-l2:rgba(0,0,0,.12);--dsw-alias-state-error-primary:#c0392b;--dsw-alias-state-success-primary:#2e9e57;--dsw-alias-state-warn-primary:#b07d1a;--dsw-alias-state-idle-primary:#8a8a92;--dsw-specific-sidebar-fill:#f0f0f3;--dshcomfy-on-brand:#ffffff;background:#ffffff;color:#1e1e22}'

    /** Theme switch glyph sizing; both style sheets need it, the canvas lacks it otherwise. */
    const THEME_ICON_CSS =
      '.dshComfyAlbum-theme{position:relative;display:inline-block;width:12px;height:12px;vertical-align:middle}' +
      '.dshComfyAlbum-theme svg{position:absolute;inset:0;width:12px;height:12px;transition:opacity .2s ease,transform .32s cubic-bezier(0.23,1,0.32,1)}' +
      '.dshComfyAlbum-theme-sun[data-on="false"]{opacity:0;transform:rotate(-60deg) scale(.5)}' +
      '.dshComfyAlbum-theme-moon[data-on="false"]{opacity:0;transform:rotate(60deg) scale(.5)}' +
      '@media (prefers-reduced-motion:reduce){.dshComfyAlbum-theme svg{transition:none!important}}'

    function AlbumStyles() {
      ensureBaseStyle()
      return h(
        'style',
        null,
        [
          '.dshComfyAlbum-btn{appearance:none;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:1.4;padding:2px 8px;min-height:24px;border-radius:6px;cursor:pointer;white-space:nowrap}',
          SURFACE_LIGHT_CSS,
          SURFACE_DARK_CSS,
          '.dshComfyDesk{background-color:var(--dsw-alias-bg-layer-1);background-image:radial-gradient(circle,rgba(0,0,0,.09) 1px,transparent 1.2px);background-size:16px 16px}',
          '.dshComfySurface-dark .dshComfyDesk{background-image:radial-gradient(circle,rgba(255,255,255,.1) 1px,transparent 1.2px)}',
          '.dshCanvasBoard{background-color:#ffffff;background-image:linear-gradient(rgba(0,0,0,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(0,0,0,.035) 1px,transparent 1px);background-size:6.25% 6.25%;border-radius:6px;box-shadow:0 1px 2px rgba(0,0,0,.05),0 12px 32px rgba(0,0,0,.08)}',
          '.dshComfySurface-dark .dshCanvasBoard{background-color:var(--dsw-alias-bg-layer-2);background-image:none}',
          // Switching themes cross-fades the token-driven colors instead of
          // hard-cutting the whole page. The rules live in ensureBaseStyle() now;
          // keeping a copy here gave them class-level specificity, which outranked
          // component transitions (the AI button's lift) whenever this sheet was up.
          THEME_ICON_CSS,
          '.dshComfyAlbum-btn:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
          '.dshComfyAlbum-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
          // The album header follows the canvas tab's bar: same box, same radius,
          // and a square icon button for the theme switch.
          '.dshComfyAlbum-head .dshComfyAlbum-btn{padding:4px 11px;border-radius:7px;border-color:var(--dsw-alias-border-l2);line-height:1.5;transition:transform 160ms cubic-bezier(0.23,1,0.32,1)}',
          '.dshComfyAlbum-head .dshComfyAlbum-btn[data-dark="true"]{border-color:rgba(255,255,255,.14)}',
          '.dshComfyAlbum-head .dshComfyAlbum-btn[data-square="true"]{width:25px;padding:0;align-self:stretch;box-sizing:border-box;justify-content:center}',
          // Same press feedback as the canvas bar.
          '.dshComfyAlbum-head .dshComfyAlbum-btn:active:not(:disabled){transform:scale(.97) translateY(1px)}',
          '.dshComfyAlbum-head .dshComfyAlbum-btn:hover:not(:disabled){filter:brightness(1.06)}',
          '@media (prefers-reduced-motion:reduce){.dshComfyAlbum-head .dshComfyAlbum-btn{transition:none}.dshComfyAlbum-head .dshComfyAlbum-btn:active:not(:disabled){transform:none}}',
          '.dshComfyAlbum-btn[data-dark="true"]{border-color:rgba(255,255,255,.14);background:rgba(255,255,255,.06);color:rgba(255,255,255,.72)}',
          '.dshComfyAlbum-btn[data-dark="true"]:hover{background:rgba(255,255,255,.13);color:#fff}',
          '.dshComfyAlbum-btn[data-dark="true"][data-on="true"]{background:rgba(255,255,255,.18);color:#fff}',
          '.dshComfyAlbum-btn[data-dark="true"][data-tone="primary"]{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dshcomfy-on-brand)}',
          '.dshComfyAlbum-btn[data-dark="true"][data-tone="primary"]:disabled{opacity:.45}',
          // The viewer's one primary action: solid host blue, no warm gradient.
          '.dshComfyViewer-generate{appearance:none;width:100%;box-sizing:border-box;margin-top:12px;padding:10px 12px;border:1px solid var(--dsw-alias-state-business-primary);border-radius:10px;background:var(--dsw-alias-state-business-primary);color:var(--dshcomfy-on-brand, #ffffff);font:inherit;font-size:12px;font-weight:600;line-height:1.4;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.25);transition:transform .16s ease,box-shadow .16s ease,filter .16s ease}',
          '.dshComfyViewer-generate:hover:not(:disabled){transform:translateY(-1px);filter:brightness(1.07);box-shadow:0 8px 20px rgba(0,0,0,.28)}',
          '.dshComfyViewer-generate:active:not(:disabled){transform:translateY(0);filter:brightness(.98)}',
          '.dshComfyViewer-generate:disabled{opacity:.5;cursor:default;box-shadow:none}',
          '@media (prefers-reduced-motion:reduce){.dshComfyViewer-generate:hover:not(:disabled){transform:none}}',
          '.dshComfyViewer-icon{display:inline-flex;align-items:center;justify-content:center;height:24px;padding:0 7px;text-decoration:none}',
          // One box for the whole viewer bar: icon buttons were pinned to 24px
          // while the text buttons next to them were sized by line-height (~21.4),
          // so the row sat 2.6px out of true. Both get the same fixed height now.
          '.dshComfyViewer-bar .dshComfyAlbum-btn{display:inline-flex;align-items:center;justify-content:center;height:24px;padding:0 9px;box-sizing:border-box}',
          '.dshComfyViewer-bar .dshComfyAlbum-btn.dshComfyViewer-icon{width:24px;padding:0}',
          '.dshComfyViewer-resize:hover{background:rgba(255,255,255,.1)}',
          // The self-drawn dropdown lives in the canvas styles too; the album
          // viewer uses it as well, so its rules have to be present here.
          '.dshCanvasPicker{appearance:none;display:flex;align-items:center;width:100%;box-sizing:border-box;font:inherit;font-size:11px;padding:4px 7px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;text-align:left}',
          '.dshCanvasPicker:hover{background:var(--dsw-alias-bg-layer-2)}',
          '.dshCanvasPicker[data-dark="true"]{border-color:rgba(255,255,255,.12);background:rgba(255,255,255,.06);color:rgba(255,255,255,.9)}',
          '.dshCanvasPicker[data-dark="true"]:hover{background:rgba(255,255,255,.11)}',
          '.dshCanvasOption{appearance:none;display:block;width:100%;box-sizing:border-box;text-align:left;font:inherit;font-size:11px;padding:5px 8px;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
          '.dshCanvasOption:hover{background:var(--dsw-alias-bg-layer-2)}',
          '.dshCanvasOption:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
          '.dshCanvasOption[data-on="true"]{background:var(--dsw-alias-state-business-primary);color:var(--dshcomfy-on-brand, #ffffff)}',
          '.dshCanvasOption[data-dark="true"]{color:rgba(255,255,255,.88)}',
          '.dshCanvasOption[data-dark="true"]:hover{background:rgba(255,255,255,.1)}',
          '.dshCanvasOption[data-dark="true"][data-on="true"]{background:var(--dsw-alias-state-business-primary);color:var(--dshcomfy-on-brand, #ffffff)}',
          '@keyframes dshComfyViewerIn{from{opacity:0;transform:scale(.96)}to{opacity:1;transform:scale(1)}}',
          '@keyframes dshComfyViewerOut{from{opacity:1;transform:scale(1)}to{opacity:0;transform:scale(.97)}}',
          '@keyframes dshComfyViewerFadeIn{from{opacity:0}to{opacity:1}}',
          '@keyframes dshComfyViewerFadeOut{from{opacity:1}to{opacity:0}}',
          '@keyframes dshComfyJobSlide{0%{transform:translateX(-110%)}100%{transform:translateX(360%)}}',
          '@keyframes dshComfyJobPulse{0%,100%{opacity:.45}50%{opacity:1}}',
          '.dshComfyAlbum-thumb{appearance:none;padding:0;margin:0;border:0;border-radius:8px;background:var(--dsw-alias-bg-layer-2);cursor:pointer;overflow:hidden;display:block;width:100%;height:92px;line-height:0}',
          '.dshComfyAlbum-thumb:hover{opacity:.86}',
          '.dshComfyAlbum-thumb:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
          '.dshComfyAlbum-cell{position:relative;min-width:0}',
          '.dshComfyAlbum-compare{position:absolute;right:5px;top:5px;width:24px;height:24px;display:flex;align-items:center;justify-content:center;padding:0;border:0;border-radius:6px;cursor:pointer;background:rgba(0,0,0,.55);color:#fff;opacity:0;transition:opacity .15s ease;backdrop-filter:blur(4px)}',
          '.dshComfyAlbum-cell:hover .dshComfyAlbum-compare{opacity:1}',
          '.dshComfyAlbum-compare[data-on="true"]{opacity:1;background:var(--dsw-alias-state-business-primary);color:var(--dshcomfy-on-brand)}',
          '.dshComfyAlbum-compare:focus-visible{opacity:1;outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
          '.dshComfyAlbum-gallery{background:var(--dsw-specific-sidebar-fill);background:light-dark(var(--dsw-alias-bg-overlay),var(--dsw-alias-bg-layer-2))}',
          '@keyframes dshAlbumSwapIn{from{opacity:0;transform:translateX(8px)}to{opacity:1;transform:none}}',
          '.dshComfyAlbum-swap{animation:dshAlbumSwapIn .18s ease-out both}',
          '.dshComfyAlbum-zoom{position:absolute;right:8px;bottom:8px;width:28px;height:28px;display:flex;align-items:center;justify-content:center;padding:0;border:0;border-radius:8px;cursor:pointer;background:rgba(0,0,0,.55);color:#fff;backdrop-filter:blur(4px)}',
          '.dshComfyAlbum-zoom:hover{background:rgba(0,0,0,.78)}',
          '.dshComfyAlbum-zoom:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}',
        ].join(''),
      )
    }

    const RUNNING_BOX = {
      flex: 'none',
      position: 'relative',
      overflow: 'hidden',
      margin: 0,
      padding: '8px 11px 9px 13px',
      borderRadius: 10,
      border: '1px solid rgba(255, 90, 90, 0.26)',
      background: 'var(--dsw-alias-bg-layer-1)',
      boxShadow: '0 10px 28px rgba(0, 0, 0, 0.28)',
    }

    /** The job panel floats over the stage instead of taking a row in the flow. */
    const RUNNING_FLOAT = {
      position: 'absolute',
      top: 12,
      left: 12,
      zIndex: 6,
      width: 280,
      maxWidth: 'calc(100% - 24px)',
      maxHeight: 'calc(100% - 24px)',
      overflowY: 'auto',
    }

    /** Same idea for the canvas sidebar, whose board is much narrower. */
    const RUNNING_FLOAT_SIDEBAR = {
      position: 'absolute',
      top: 8,
      left: 8,
      zIndex: 6,
      width: 214,
      maxWidth: 'calc(100% - 16px)',
      maxHeight: 'calc(100% - 16px)',
      overflowY: 'auto',
    }

    function useAlbum() {
      const [album, setAlbum] = useState(null)
      const [error, setError] = useState(null)
      const [nonce, setNonce] = useState(0)

      useEffect(() => {
        let alive = true
        let pollTimer = null
        let refreshTimer = null
        const load = async () => {
          try {
            const res = await fetch(ALBUM_ENDPOINT, { cache: 'no-store' })
            if (!res.ok) throw new Error('HTTP ' + res.status)
            const data = await res.json()
            if (!alive) return
            setAlbum(data)
            setError(null)
            // While something is actually running, keep the banner honest even if
            // a live event is missed; an idle gallery does not poll.
            if (data && Array.isArray(data.running) && data.running.length > 0) {
              if (pollTimer) clearTimeout(pollTimer)
              pollTimer = setTimeout(load, 3000)
            }
          } catch (e) {
            if (!alive) return
            setError(describeError(e))
          }
        }
        // ComfyUI may still be writing history when the completion event lands,
        // and the Host caches /album for two seconds: one delayed pass makes
        // sure the new card actually appears.
        const refreshSoon = () => {
          if (!alive) return
          load()
          if (refreshTimer) clearTimeout(refreshTimer)
          refreshTimer = setTimeout(() => {
            refreshTimer = null
            if (alive) load()
          }, 2500)
        }
        load()
        const unsubscribeEvents = comfyEvents.subscribe((event) => {
          const type = event && event.type
          if (type === 'execution_success' || type === 'executed') {
            refreshSoon()
          }
        })
        return () => {
          alive = false
          if (pollTimer) clearTimeout(pollTimer)
          if (refreshTimer) clearTimeout(refreshTimer)
          unsubscribeEvents()
        }
      }, [nonce])

      return [album, error, () => setNonce((n) => n + 1)]
    }

    function PromptBlock(props) {
      const value = props.value
      const [showRaw, setShowRaw] = useState(false)
      const [copied, setCopied] = useState(false)
      if (!value) return null

      const text = showRaw && value.raw ? value.raw : value.text
      const accent = props.accent || 'var(--dsw-alias-border-l2)'
      const dark = Boolean(props.dark)
      const buttonTone = dark ? { 'data-dark': 'true' } : null

      const copy = async () => {
        try {
          await navigator.clipboard.writeText(text)
          setCopied(true)
          setTimeout(() => setCopied(false), 1200)
        } catch {
          // Clipboard permission refused; the text is still selectable.
        }
      }

      return h(
        'div',
        { style: { marginTop: dark ? 12 : 14, position: 'relative', paddingLeft: 9 } },
        h('span', {
          style: {
            position: 'absolute',
            left: 0,
            top: 2,
            bottom: 2,
            width: 2,
            borderRadius: 1,
            background: accent,
          },
        }),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 5 } },
          h(
            'span',
            {
              style: {
                fontSize: 11,
                fontWeight: 600,
                color: dark ? 'rgba(255, 255, 255, 0.55)' : 'var(--dsw-alias-label-secondary)',
              },
            },
            props.title,
          ),
          h('span', { style: { flex: 1 } }),
          value.structured
            ? h('button', Object.assign({ className: 'dshComfyAlbum-btn' }, buttonTone, {
                onClick: () => setShowRaw(!showRaw),
              }), showRaw ? '显示正文' : '原始 JSON')
            : null,
          h('button', Object.assign({ className: 'dshComfyAlbum-btn' }, buttonTone, { onClick: copy }), copied ? '已复制' : '复制'),
        ),
        h('pre', { style: dark ? Object.assign({}, PROMPT_BOX, PROMPT_BOX_DARK) : PROMPT_BOX }, text),
      )
    }

    /** One pair inside the sampler grid; an absent value keeps its cell so the grid stays aligned. */
    function Pair(props) {
      const empty = props.value === null || props.value === undefined || props.value === ''
      if (empty) return h('div')
      return h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', gap: 8, minWidth: 0 } },
        h('span', { style: { color: 'var(--dsw-alias-label-secondary)', flex: 'none' } }, props.label),
        h('span', { style: Object.assign({}, NUM, ELLIPSIS) }, String(props.value)),
      )
    }

    function RunningBlock(props) {
      const job = props.job
      const meta = (job && job.meta) || {}
      const [expanded, setExpanded] = useState(false)
      // ComfyUI's queue timestamp is in seconds and inconsistent across builds,
      // so count from the first render of this job instead of mixing units.
      const [startedAt, setStartedAt] = useState(() => Date.now())
      const [now, setNow] = useState(() => Date.now())

      useEffect(() => {
        setStartedAt(Date.now())
        setNow(Date.now())
      }, [job && job.id])

      useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [])

      const [progress, setProgress] = useState(null)
      useEffect(() => {
        setProgress(null)
      }, [job && job.id])
      useEffect(() => {
        const unsubscribe = comfyEvents.subscribe((event) => {
          if (!event || event.type !== 'progress') return
          const data = event.data || {}
          if (!job || !job.id || data.prompt_id !== job.id) return
          const value = Number(data.value)
          const max = Number(data.max)
          if (Number.isFinite(value) && Number.isFinite(max) && max > 0) {
            setProgress({ value: Math.max(0, Math.round(value)), max: Math.max(1, Math.round(max)) })
          }
        })
        return unsubscribe
      }, [job && job.id])

      const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000))
      const head = meta.positive && meta.positive.text ? meta.positive.text.replace(/\s+/g, ' ').trim() : ''

      const sampler = meta.sampler
      const samplerLine = sampler
        ? [sampler.steps !== null ? sampler.steps + ' 步' : '', sampler.cfg !== null ? 'CFG ' + sampler.cfg : '', sampler.seed !== null ? 'seed ' + sampler.seed : '']
            .filter(Boolean)
            .join(' · ') + (progress ? ' · 进度 ' + progress.value + '/' + progress.max : '')
        : ''

      return h(
        'div',
        { style: RUNNING_BOX },
        h('span', {
          style: {
            position: 'absolute',
            left: 0,
            top: 0,
            bottom: 0,
            width: 2,
            background: 'var(--dsw-alias-state-error-primary)',
          },
        }),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          h('span', {
            style: {
              width: 7,
              height: 7,
              borderRadius: '50%',
              flex: 'none',
              background: 'var(--dsw-alias-state-error-primary)',
              animation: 'dshComfyJobPulse 1.1s ease-in-out infinite',
            },
          }),
          h('span', { style: { fontWeight: 600, fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' } }, '正在生成'),
          h(
            'span',
            {
              style: Object.assign({}, NUM, {
                fontSize: 11,
                color: 'rgba(255, 107, 107, 0.85)',
                whiteSpace: 'nowrap',
              }),
            },
            elapsed + 's',
          ),
          h('span', { style: { flex: 1 } }),
          h('button', { className: 'dshComfyAlbum-btn', onClick: () => setExpanded(!expanded) }, expanded ? '收起' : '查看提示词'),
        ),
        samplerLine
          ? h(
              'div',
              {
                style: Object.assign({}, SUB, NUM, {
                  fontSize: 10,
                  marginTop: 4,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }),
              },
              samplerLine,
            )
          : null,
        h(
          'div',
          {
            style: {
              height: 3,
              marginTop: 7,
              borderRadius: 99,
              background: 'var(--dsw-alias-bg-layer-2)',
              overflow: 'hidden',
            },
          },
          h('div', {
            style: {
              width: progress ? (progress.value / progress.max) * 100 + '%' : '38%',
              height: '100%',
              borderRadius: 99,
              background: 'linear-gradient(90deg, var(--dsw-alias-state-error-primary), var(--dsw-alias-state-warn-primary))',
              transition: 'width .3s ease',
              ...(progress ? {} : { animation: 'dshComfyJobSlide 1.15s ease-in-out infinite' }),
            },
          }),
        ),
        !expanded && head
          ? h('div', { style: Object.assign({}, SUB, ELLIPSIS, { marginTop: 5, fontSize: 11 }) }, head)
          : null,
        h(
          'div',
          {
            style: {
              display: 'grid',
              gridTemplateRows: expanded ? '1fr' : '0fr',
              opacity: expanded ? 1 : 0,
              // grid rows animate without a hardcoded height: the row collapses
              // to 0fr and the inner box clips, so the prompt can be any length.
              transition: 'grid-template-rows 220ms cubic-bezier(0.32, 0.72, 0, 1), opacity 160ms ease',
            },
          },
          h(
            'div',
            { style: { minHeight: 0, overflow: 'hidden' } },
            h(
              'div',
              { style: { maxHeight: '30vh', overflowY: 'auto' } },
              h(PromptBlock, { title: '正向提示词', value: meta.positive }),
              h(PromptBlock, { title: '负向提示词', value: meta.negative }),
            ),
          ),
        ),
      )
    }

    const VIEWER_BACKDROP = {
      position: 'fixed',
      inset: 0,
      zIndex: 1000,
      display: 'flex',
      alignItems: 'stretch',
      justifyContent: 'center',
      padding: 24,
      background: 'rgba(0, 0, 0, 0.86)',
      cursor: 'zoom-out',
    }
    /** Holds the stage and everything that floats over it. */
    const VIEWER_MAIN = {
      position: 'relative',
      flex: 1,
      minWidth: 0,
      minHeight: 0,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
    }
    /** Wraps the stage so the entrance/exit motion never fights the zoom transform. */
    const VIEWER_ANIM = {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: '100%',
      height: '100%',
      willChange: 'transform, opacity',
    }
    const VIEWER_IMAGE = {
      maxWidth: '100%',
      maxHeight: '100%',
      objectFit: 'contain',
      borderRadius: 8,
      display: 'block',
      cursor: 'default',
      boxShadow: '0 18px 60px rgba(0, 0, 0, 0.5)',
    }
    const VIEWER_BAR = {
      position: 'absolute',
      // 6 logical px lower than the old bottom:16, divided by UI_SCALE so a wide
      // 2K panel (which scales the whole surface up) keeps the same visual offset.
      bottom: 16 - 6 / UI_SCALE,
      left: '50%',
      transform: 'translateX(-50%)',
      display: 'flex',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: '6px 10px',
      maxWidth: '92%',
      // 最小宽度跟内容无关：图片窄的时候信息栏不会缩成一条，缩略图也不会被挤掉
      minWidth: 'min(460px, calc(100% - 16px))',
      boxSizing: 'border-box',
      justifyContent: 'center',
      padding: '7px 12px',
      borderRadius: 12,
      border: '1px solid rgba(255, 255, 255, 0.08)',
      background: 'rgba(0, 0, 0, 0.55)',
      backdropFilter: 'blur(10px)',
      WebkitBackdropFilter: 'blur(10px)',
      color: '#ffffff',
      cursor: 'default',
    }
    /** One fact in the bottom strip: a quiet label beside its value. */
    const VIEWER_FACT = { display: 'flex', alignItems: 'baseline', gap: 5, whiteSpace: 'nowrap' }
    /** A run of strip controls that must wrap as one unit, never splitting a button off alone. */
    const VIEWER_BAR_GROUP = { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'nowrap' }
    const VIEWER_FACT_LABEL = { fontSize: 10, color: 'rgba(255, 255, 255, 0.66)' }
    const VIEWER_FACT_VALUE = { fontSize: 11, color: 'rgba(255, 255, 255, 0.92)', ...NUM }

    /** Right-hand column: the prompts and the parameters that produced this image. */
    const VIEWER_PANEL = {
      width: '100%',
      height: '100%',
      display: 'flex',
      flexDirection: 'column',
      minHeight: 0,
      borderRadius: 14,
      border: '1px solid rgba(255, 255, 255, 0.1)',
      background: 'rgba(30, 30, 34, 0.82)',
      backdropFilter: 'blur(14px)',
      WebkitBackdropFilter: 'blur(14px)',
      color: 'rgba(255, 255, 255, 0.9)',
      cursor: 'default',
      overflow: 'hidden',
    }
    /** Drag strip on the panel's left edge; invisible until hovered. */
    const VIEWER_RESIZE_HANDLE = {
      position: 'absolute',
      left: 0,
      top: 0,
      bottom: 0,
      width: 7,
      zIndex: 3,
      cursor: 'col-resize',
      background: 'transparent',
      transition: 'background .15s ease',
    }
    const VIEWER_PANEL_HEAD = {
      flex: 'none',
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      padding: '10px 12px',
      borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
    }
    const VIEWER_PANEL_BODY = {
      flex: 1,
      minHeight: 0,
      overflowY: 'auto',
      padding: '0 12px 14px',
    }
    const VIEWER_PANEL_EMPTY = { fontSize: 11, color: 'rgba(255, 255, 255, 0.6)', padding: '12px 0' }
    const VIEWER_BLOCK = { marginTop: 14 }
    const VIEWER_BLOCK_TITLE = {
      fontSize: 10,
      fontWeight: 600,
      color: 'rgba(255, 255, 255, 0.66)',
      marginBottom: 6,
    }
    const VIEWER_PARAM_GRID = {
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
      columnGap: 16,
      rowGap: 4,
      fontSize: 11,
    }
    const VIEWER_PARAM = { display: 'flex', justifyContent: 'space-between', gap: 10, minWidth: 0 }
    const VIEWER_PARAM_LABEL = { color: 'rgba(255, 255, 255, 0.66)', flex: 'none' }
    const VIEWER_PARAM_VALUE = { color: 'rgba(255, 255, 255, 0.9)', ...NUM, ...ELLIPSIS }
    const VIEWER_MODEL_ROW = { display: 'flex', alignItems: 'baseline', gap: 8, padding: '2px 0' }
    const VIEWER_MODEL_ROLE = { flex: 'none', width: 62, color: 'rgba(255, 255, 255, 0.66)', fontSize: 10 }
    const VIEWER_MODEL_NAME = { color: 'rgba(255, 255, 255, 0.9)', fontSize: 11, ...ELLIPSIS }
    const VIEWER_MODEL_STRENGTH = {
      flex: 'none',
      fontSize: 10,
      color: 'rgba(255, 255, 255, 0.82)',
      fontVariantNumeric: 'tabular-nums',
    }
    const VIEWER_FILE = { fontSize: 10, color: 'rgba(255, 255, 255, 0.6)', ...ELLIPSIS, marginBottom: 2 }
    /** Prompt editing surface inside the viewer's side column. */
    const VIEWER_EDIT_AREA = {
      width: '100%',
      boxSizing: 'border-box',
      minHeight: 64,
      maxHeight: 420,
      resize: 'vertical',
      padding: '7px 9px',
      borderRadius: 8,
      border: '1px solid rgba(255, 255, 255, 0.1)',
      background: 'rgba(255, 255, 255, 0.05)',
      color: 'rgba(255, 255, 255, 0.9)',
      fontSize: 11,
      lineHeight: 1.5,
      fontFamily: 'inherit',
      }
    const VIEWER_EDIT_ROW = { display: 'flex', alignItems: 'center', gap: 6, marginTop: 10 }
    const VIEWER_EDIT_LABEL = { fontSize: 10, color: 'rgba(255, 255, 255, 0.66)', flex: 'none' }
    const VIEWER_EDIT_NUM = {
      width: 62,
      boxSizing: 'border-box',
      padding: '4px 6px',
      borderRadius: 6,
      border: '1px solid rgba(255, 255, 255, 0.1)',
      background: 'rgba(255, 255, 255, 0.05)',
      color: 'rgba(255, 255, 255, 0.9)',
      fontSize: 11,
      fontFamily: 'inherit',
      }
    /** Keep a dragged editor height inside what the column can actually show. */
    function clampEditorHeight(value) {
      const n = Number(value)
      if (!Number.isFinite(n)) return 96
      return Math.min(420, Math.max(64, Math.round(n)))
    }

    /** Keep the info column wide enough to read, narrow enough to leave the picture room. */
    function clampPanelWidth(value) {
      const n = Number(value)
      if (!Number.isFinite(n)) return 360
      return Math.min(720, Math.max(260, Math.round(n)))
    }
    const VIEWER_EDIT_STATUS = { marginTop: 8, fontSize: 11, lineHeight: 1.5 }
    const VIEWER_EDIT_HINT = { marginTop: 6, fontSize: 10, lineHeight: 1.5, color: 'rgba(255, 255, 255, 0.62)' }
    /** Running-job banner: warm red, pinned above the scroll area so it stays visible. */
    const VIEWER_JOB_BOX = {
      flex: 'none',
      padding: '9px 12px 10px',
      borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
      background: 'rgba(255, 86, 86, 0.09)',
    }
    const VIEWER_JOB_HEAD = { display: 'flex', alignItems: 'center', gap: 8 }
    const VIEWER_JOB_DOT = {
      width: 7,
      height: 7,
      flex: 'none',
      borderRadius: '50%',
      background: 'var(--dsw-alias-state-error-primary)',
      boxShadow: '0 0 0 3px rgba(255, 90, 90, 0.2)',
      animation: 'dshComfyJobPulse 1.1s ease-in-out infinite',
    }
    const VIEWER_JOB_TEXT = { fontSize: 11, fontWeight: 600, color: '#ff9a9a' }
    const VIEWER_JOB_ELAPSED = {
      fontSize: 11,
      color: 'rgba(255, 179, 179, 0.85)',
      fontVariantNumeric: 'tabular-nums',
    }
    const VIEWER_JOB_TRACK = {
      height: 4,
      marginTop: 8,
      borderRadius: 99,
      background: 'rgba(255, 255, 255, 0.08)',
      overflow: 'hidden',
    }
    const VIEWER_JOB_BAR = {
      width: '35%',
      height: '100%',
      borderRadius: 99,
      background: 'linear-gradient(90deg, var(--dsw-alias-state-error-primary), var(--dsw-alias-state-warn-primary))',
      animation: 'dshComfyJobSlide 1.15s ease-in-out infinite',
    }
    const VIEWER_JOB_CANCEL = {
      color: '#ffb3b3',
      borderColor: 'rgba(255, 120, 120, 0.45)',
    }
    const VIEWER_STAGE = {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: '100%',
      height: '100%',
      boxSizing: 'border-box',
      // Reserve room for the floating info strip: the image never sits under it.
      paddingBottom: 56,
      overflow: 'hidden',
    }
    const VIEWER_NAV = {
      position: 'absolute',
      top: '50%',
      transform: 'translateY(-50%)',
      width: 36,
      height: 56,
      border: 0,
      borderRadius: 10,
      background: 'rgba(0, 0, 0, 0.42)',
      color: '#ffffff',
      fontSize: 22,
      lineHeight: 1,
      cursor: 'pointer',
      zIndex: 2,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
    }
    const VIEWER_THUMBS = { display: 'flex', alignItems: 'center', gap: 3, flex: 'none' }
    const VIEWER_THUMB = {
      width: 28,
      height: 28,
      objectFit: 'cover',
      borderRadius: 4,
      // Longhands on purpose: the selected state overrides only the colour, and a
      // `border` shorthand here made React skip that update on rerender.
      borderWidth: 1,
      borderStyle: 'solid',
      borderColor: 'rgba(255, 255, 255, 0.25)',
      opacity: 0.65,
      cursor: 'pointer',
    }
    /** The prompt surface once it sits on the dark viewer instead of the page. */
    const PROMPT_BOX_DARK = {
      border: '1px solid rgba(255, 255, 255, 0.1)',
      background: 'rgba(255, 255, 255, 0.06)',
      color: 'rgba(255, 255, 255, 0.88)',
      maxHeight: 220,
    }

    /**
     * Bounds the pan so the zoomed image never leaves the stage: the visible
     * overflow is the only room it has to move. At 1x the overflow is zero, so
     * the offset stays centred.
     */
    function clampViewerOffset(offset, scale, stageRect, image) {
      // offset and stageRect are visual pixels (pointer space); offsetWidth is
      // layout pixels, which the plugin-wide zoom has already scaled on screen.
      const maxX = Math.max(0, (image.offsetWidth * UI_SCALE * scale - stageRect.width) / 2)
      const maxY = Math.max(0, (image.offsetHeight * UI_SCALE * scale - stageRect.height) / 2)
      return {
        x: Math.min(maxX, Math.max(-maxX, offset.x)),
        y: Math.min(maxY, Math.max(-maxY, offset.y)),
      }
    }

    /** "Expand this image" — Lucide maximize. */
    function ZoomIcon(props) {
      return h(Icon, { name: 'maximize', size: (props && props.size) || 14 })
    }

    /**
     * Right-hand column of the viewer: what was written, and what made the
     * picture. The short facts stay on the strip over the image; this holds the
     * text, which needs room a floating strip cannot give it.
     */
    /**
     * ComfyUI execution events relayed by the Host over SSE.
     *
     * One shared EventSource for the whole plugin: subscribers receive every
     * frame and filter by prompt id. The browser reconnects on its own (SSE
     * `retry`), so no polling loop is needed.
     */
    const comfyEvents = (() => {
      let source = null
      let retryTimer = null
      const listeners = new Set()
      const connect = () => {
        if (source) return
        try {
          source = new EventSource('/plugin/comfy-status/events')
        } catch {
          source = null
          return
        }
        source.onmessage = (event) => {
          try {
            const payload = JSON.parse(event.data)
            for (const listener of [...listeners]) listener(payload)
          } catch {
            // Malformed frames are ignored.
          }
        }
        source.onerror = () => {
          if (source) {
            source.close()
            source = null
          }
          if (retryTimer === null) {
            retryTimer = window.setTimeout(() => {
              retryTimer = null
              if (listeners.size > 0) connect()
            }, 3000)
          }
        }
      }
      return {
        subscribe(listener) {
          listeners.add(listener)
          connect()
          return () => listeners.delete(listener)
        },
      }
    })()

    /**
     * One shared tracker for the job the user started from the album.
     *
     * It lives at module scope on purpose. A completion chime has to survive the
     * viewer being closed — and an AudioContext owned by a component gets closed
     * exactly when that component unmounts, which is why the chime came and went.
     */
    const jobStore = (() => {
      let state = null
      let ctx = null
      const listeners = new Set()

      const notify = () => {
        for (const listener of [...listeners]) listener()
      }

      const ensureAudio = () => {
        try {
          const Ctx = window.AudioContext || window.webkitAudioContext
          if (!Ctx) return null
          if (!ctx) ctx = new Ctx()
          if (ctx.state === 'suspended') ctx.resume()
          return ctx
        } catch {
          return null
        }
      }

      const ding = () => {
        const audio = ensureAudio()
        if (!audio) return
        try {
          const now = audio.currentTime
          const gain = audio.createGain()
          gain.gain.setValueAtTime(0.0001, now)
          gain.gain.exponentialRampToValueAtTime(0.2, now + 0.02)
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.55)
          const osc = audio.createOscillator()
          osc.type = 'sine'
          osc.frequency.setValueAtTime(880, now)
          osc.frequency.setValueAtTime(1318, now + 0.09)
          osc.connect(gain)
          gain.connect(audio.destination)
          osc.start(now)
          osc.stop(now + 0.6)
        } catch {
          // An audio device that refuses to play is not worth failing the job over.
        }
      }

      const set = (next) => {
        state = next
        notify()
      }

      /** Output captured from `executed` until `execution_success` names the job. */
      let pendingOutput = null
      let watchdog = null

      const clearWatchdog = () => {
        if (watchdog) {
          clearTimeout(watchdog)
          watchdog = null
        }
      }

      /**
       * Safety net: if an SSE frame is missed (or the live channel is down),
       * reconcile against ComfyUI's queue/album so the strip never sticks in
       * "排队中" after the job is actually over.
       */
      let fallbackTimer = null
      const stopFallback = () => {
        if (fallbackTimer) {
          clearInterval(fallbackTimer)
          fallbackTimer = null
        }
      }
      const startFallback = () => {
        stopFallback()
        fallbackTimer = setInterval(async () => {
          const current = state
          if (!current || !current.id) return
          if (current.status === 'done' || current.status === 'error') {
            stopFallback()
            return
          }
          try {
            const snapRes = await fetch(SNAPSHOT, { cache: 'no-store' })
            const snap = await snapRes.json()
            const queue = (snap && snap.queue) || {}
            const runningIds = Array.isArray(queue.runningIds) ? queue.runningIds : []
            const pendingIds = Array.isArray(queue.pendingIds) ? queue.pendingIds : []
            if (runningIds.indexOf(current.id) >= 0) {
              if (current.status !== 'running') set({ ...current, status: 'running', message: '正在生成…' })
              return
            }
            if (pendingIds.indexOf(current.id) >= 0) {
              if (current.status !== 'queued') set({ ...current, status: 'queued', message: '排队中…' })
              return
            }
            const albumRes = await fetch(ALBUM_ENDPOINT, { cache: 'no-store' })
            const album = await albumRes.json()
            const item = (album.items || []).find((entry) => entry.id === current.id)
            if (!item) return
            if (item.completed) {
              const first = Array.isArray(item.images) && item.images.length > 0 ? item.images[0] : null
              settle({
                status: 'done',
                message: '生成完成，已加入相册',
                id: current.id,
                at: current.at,
                origin: current.origin,
                imageUrl: first ? first.url : '',
                filename: first ? first.filename : '',
              })
              if (pluginPrefs.get().sound !== false) ding()
            } else if (item.status === 'error') {
              settle({ status: 'error', message: 'ComfyUI 执行失败', id: current.id, at: current.at, origin: current.origin })
            }
          } catch {
            // Retry on the next tick.
          }
        }, 5000)
      }

      const settle = (next) => {
        clearWatchdog()
        stopFallback()
        set(next)
      }

      const onEvent = (event) => {
        const current = state
        if (!current || !current.id) return
        const type = event && event.type
        const data = (event && event.data) || {}
        if (type === 'executed') {
          if (data.prompt_id !== current.id) return
          const images = data.output && Array.isArray(data.output.images) ? data.output.images : []
          if (images.length === 0) return
          const image = images.find((entry) => entry && entry.type === 'output') || images[0]
          if (!image || !image.filename) return
          pendingOutput = {
            url:
              '/plugin/comfy-status/view?filename=' +
              encodeURIComponent(image.filename) +
              '&subfolder=' +
              encodeURIComponent(image.subfolder || '') +
              '&type=' +
              encodeURIComponent(image.type || 'output'),
            filename: image.filename,
          }
          return
        }
        if (type === 'execution_start' && data.prompt_id === current.id) {
          if (current.status !== 'running') set({ ...current, status: 'running', message: '正在生成…' })
          return
        }
        if (type === 'progress' && data.prompt_id === current.id) {
          const value = Number(data.value)
          const max = Number(data.max)
          if (Number.isFinite(value) && Number.isFinite(max) && max > 0) {
            set({
              ...current,
              status: 'running',
              message: '正在生成…',
              progress: { value: Math.max(0, Math.round(value)), max: Math.max(1, Math.round(max)) },
            })
          }
          return
        }
        if (type === 'executing' && data.node !== null && data.prompt_id === current.id) {
          if (current.status !== 'running') set({ ...current, status: 'running', message: '正在生成…' })
          return
        }
        if (type === 'execution_success' && data.prompt_id === current.id) {
          settle({
            status: 'done',
            message: '生成完成，已加入相册',
            id: current.id,
            at: current.at,
            origin: current.origin,
            imageUrl: pendingOutput ? pendingOutput.url : '',
            filename: pendingOutput ? pendingOutput.filename : '',
          })
          pendingOutput = null
          if (pluginPrefs.get().sound !== false) ding()
          return
        }
        if (type === 'execution_error' && data.prompt_id === current.id) {
          pendingOutput = null
          settle({ status: 'error', message: 'ComfyUI 执行失败', id: current.id, at: current.at, origin: current.origin })
        }
      }

      comfyEvents.subscribe(onEvent)

      return {
        get: () => state,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        start(promptId, origin) {
          pendingOutput = null
          // Unlock the audio context inside the user gesture (the click that
          // submitted the job), so the later completion chime is allowed to play.
          ensureAudio()
          clearWatchdog()
          set({
            status: 'queued',
            message: '已交给 ComfyUI，等待生成…',
            id: promptId,
            at: Date.now(),
            origin: origin || 'album',
          })
          // A failed job may never emit success or error; stop waiting eventually.
          watchdog = setTimeout(() => {
            watchdog = null
            const current = state
            if (current && current.id === promptId && (current.status === 'queued' || current.status === 'running')) {
              set({
                status: 'error',
                message: '超时未检测到结果，请查看 ComfyUI 控制台',
                id: current.id,
                at: current.at,
                origin: current.origin,
              })
            }
          }, 600000)
          startFallback()
        },
        fail(message) {
          set({ status: 'error', message })
        },
        ensureAudio,
      }
    })()

    /** Parse the model's JSON reply into per-box items (tolerant of code fences). */
    function parsePolishJsonText(text) {
      let raw = String(text || '').trim()
      const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw)
      if (fence) raw = fence[1].trim()
      try {
        const parsed = JSON.parse(raw)
        const items = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.items) ? parsed.items : null
        if (!items) return null
        return items
          .map((item) => ({
            id: item && item.id !== undefined ? String(item.id) : '',
            text: item && typeof item.text === 'string' ? item.text : '',
          }))
          .filter((item) => item.text)
      } catch {
        return null
      }
    }

    /**
     * Pull the polished copy out of a free-form reply: prefer the JSON contract,
     * otherwise strip titles, prefaces, English alternates and trailing offers.
     */
    function extractPolishText(raw) {
      const text = String(raw || '').trim()
      try {
        const parsed = JSON.parse(text)
        if (typeof parsed === 'string') return parsed.trim()
        if (parsed && typeof parsed.text === 'string') return parsed.text.trim()
      } catch {
        // Not JSON: fall through to heuristic cleanup.
      }
      let body = text
      const fence = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(body)
      if (fence) body = fence[1].trim()
      const lines = body.split('\n')
      const kept = []
      let started = false
      for (const line of lines) {
        const trimmed = line.trim()
        if (!started) {
          if (!trimmed) continue
          if (/^\*\*.+\*\*$/.test(trimmed) || /^#{1,6}\s/.test(trimmed) || /^【.+】$/.test(trimmed)) continue
          if (/^(润色后|润色结果|中文版?|英文|caption|result|以下|这是)/i.test(trimmed)) continue
          started = true
        }
        if (/^如果|^若是|^需要的话|^另外|^注[：:]|^提示[：:]|^如果你需要|^English|^\*\*英文/i.test(trimmed)) break
        kept.push(line)
      }
      return kept.join('\n').trim() || body
    }

    function formatTokenUsage(usage) {
      if (!usage) return ''
      const input = Number(usage.inputTokens) || 0
      const output = Number(usage.outputTokens) || 0
      const total = Number(usage.totalTokens) || input + output
      return 'token 输入 ' + input + ' / 输出 ' + output + ' / 合计 ' + total
    }

    /**
     * AI polish runs at module scope: switching away from the workspace unmounts
     * the panel, but the stream and its progress must survive so returning shows
     * the live state instead of a silent restart.
     */
    const polishStore = (() => {
      let state = {
        status: 'idle',
        stream: '',
        result: null,
        message: '',
        usage: null,
        history: [],
        skillLength: null,
        ranAs: null,
      }
      const listeners = new Set()
      const notify = () => {
        for (const listener of [...listeners]) listener()
      }
      const set = (patch) => {
        state = { ...state, ...patch }
        notify()
      }
      let controller = null

      const start = async (options) => {
        const { mode, instruction, targets, summary, history, effort, provider, model, key } = options
        const text = String(instruction || '').trim()
        if (!text) {
          set({ message: '先写润色要求' })
          return
        }
        if (!Array.isArray(targets) || targets.length === 0) {
          set({ message: mode === 'single' ? '先选中一个框' : '画布上还没有框' })
          return
        }
        if (state.status === 'running') return
        if (controller) {
          try {
            controller.abort()
          } catch {
            // Previous request was already gone.
          }
          controller = null
        }
        set({ status: 'running', stream: '', result: null, message: '润色中…', usage: null, ranAs: null })
        const abort = new AbortController()
        controller = abort
        try {
          const res = await fetch('/plugin/comfy-canvas/polish', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              mode,
              instruction: text,
              summary,
              targets,
              history,
              effort: effort || undefined,
              provider: provider || undefined,
              model: model || undefined,
            }),
            signal: abort.signal,
          })
          if (!res.ok || !res.body) {
            const data = await res.json().catch(() => null)
            throw new Error((data && data.error) || 'HTTP ' + res.status)
          }
          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          let streamed = ''
          let usage = null
          let failure = ''
          let skillLength = null
          const handleLine = (line) => {
            let event = null
            try {
              event = JSON.parse(line)
            } catch {
              return
            }
            if (!event) return
            if (event.type === 'delta' && typeof event.text === 'string') {
              streamed += event.text
              set({ stream: streamed })
            } else if (event.type === 'model' && event.provider && event.model) {
              set({ ranAs: String(event.provider) + ' / ' + String(event.model) })
            } else if (event.type === 'usage' && event.usage) {
              usage = event.usage
            } else if (event.type === 'done') {
              if (event.usage) usage = event.usage
              if (Number.isFinite(event.skillLength)) skillLength = Number(event.skillLength)
            } else if (event.type === 'error') {
              failure = String(event.error || '润色失败')
            }
          }
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let newline = buffer.indexOf('\n')
            while (newline >= 0) {
              const line = buffer.slice(0, newline).trim()
              buffer = buffer.slice(newline + 1)
              if (line) handleLine(line)
              newline = buffer.indexOf('\n')
            }
          }
          if (buffer.trim()) handleLine(buffer.trim())
          if (failure) throw new Error(failure)
          const finalText = streamed.trim()
          if (!finalText) throw new Error('模型没有返回内容')
          let result = null
          let message = '润色完成'
          if (mode === 'all') {
            const parsed = parsePolishBoardJson(finalText)
            if (parsed && parsed.items.length > 0) {
              result = { items: parsed.items, summary: parsed.summary }
              message = '润色完成：' + parsed.items.length + ' 个框' + (parsed.summary ? ' + 整图描述' : '')
            } else {
              result = { text: finalText }
              // An un-restarted host still answers in the single-box format.
              message = '模型没有按「画板 + 整图」格式返回：刚改完代码的话，重启 DSH 后再试'
            }
          } else if (mode === 'board') {
            const parsed = parsePolishJsonText(finalText)
            if (parsed && parsed.length > 0) {
              result = { items: parsed }
              message = '润色完成：' + parsed.length + ' 个框'
            } else {
              result = { text: finalText }
              message = '模型返回的不是合法 JSON，已原样展示'
            }
          } else {
            result = { text: extractPolishText(finalText) }
          }
          const nextHistory = [
            ...(Array.isArray(history) ? history : []),
            { role: 'user', text },
            { role: 'assistant', text: finalText, tokens: usage },
          ]
          if (key) {
            try {
              localStorage.setItem(key, JSON.stringify({ messages: nextHistory }))
            } catch {
              // Storage full: history still lives in memory.
            }
          }
          set({
            status: 'done',
            stream: '',
            result,
            usage,
            message: message + (usage ? ' · ' + formatTokenUsage(usage) : ''),
            history: nextHistory,
            skillLength,
          })
        } catch (error) {
          if (abort.signal.aborted) {
            set({ status: 'idle', stream: '', message: '已取消' })
          } else {
            set({ status: 'error', stream: '', message: '润色失败：' + String((error && error.message) || error) })
          }
        } finally {
          if (controller === abort) controller = null
        }
      }

      const setMessage = (message) => {
        set({ message })
      }

      const clear = (key) => {
        try {
          if (key) localStorage.removeItem(key)
        } catch {
          // Nothing stored.
        }
        set({ status: 'idle', stream: '', result: null, message: '对话已清除', usage: null, history: [] })
      }

      const setHistory = (history) => {
        set({ history: Array.isArray(history) ? history : [] })
      }

      return {
        get: () => state,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        start,
        clear,
        setMessage,
        setHistory,
      }
    })()

    /** Ask ComfyUI to drop the tracked job: queue delete when pending, interrupt when running. */
    async function cancelTrackedJob() {
      const job = jobStore.get()
      if (!job || !job.id) return
      try {
        const res = await fetch('/plugin/comfy-status/cancel', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ promptId: job.id }),
        })
        if (res.ok) jobStore.fail('已终止')
      } catch {
        // The queue poll notices the disappearance on its own.
      }
    }

    function ViewerInfoPanel(props) {
      const meta = props.meta || {}
      const sampler = meta.sampler || null
      const models = meta.models || []
      const hasPrompts = Boolean(meta.positive || meta.negative)
      const params = []
      if (sampler) {
        if (sampler.name) params.push(['采样器', sampler.name])
        if (sampler.scheduler) params.push(['调度', sampler.scheduler])
        if (sampler.steps !== null && sampler.steps !== undefined) params.push(['步数', String(sampler.steps)])
        if (sampler.cfg !== null && sampler.cfg !== undefined) params.push(['CFG', String(sampler.cfg)])
        if (sampler.seed !== null && sampler.seed !== undefined) params.push(['种子', String(sampler.seed)])
        if (sampler.denoise !== null && sampler.denoise !== undefined) params.push(['降噪', String(sampler.denoise)])
      }

      const [editing, setEditing] = useState(false)
      const [initialPositive, setInitialPositive] = useState('')
      const [initialNegative, setInitialNegative] = useState('')
      const [seedMode, setSeedMode] = useState('keep')
      const [job, setJob] = useState(() => jobStore.get())
      const [cancelling, setCancelling] = useState(false)
      const [clock, setClock] = useState(0)
      const [soundOn, setSoundOn] = usePref('sound')
      const [positiveHeight, setPositiveHeight] = usePref('editorPositiveHeight')
      const [negativeHeight, setNegativeHeight] = usePref('editorNegativeHeight')
      const [samplerValue, setSamplerValue] = useState('')
      const [schedulerValue, setSchedulerValue] = useState('')
      const [stepsValue, setStepsValue] = useState('')
      const [cfgValue, setCfgValue] = useState('')
      const [paramOptions, setParamOptions] = useState(null)
      const positiveRef = useRef(null)
      const negativeRef = useRef(null)

      const canEdit = Boolean(props.promptId) && hasPrompts
      const busy = job !== null && (job.status === 'sending' || job.status === 'queued' || job.status === 'running')
      const active = job !== null && (job.status === 'queued' || job.status === 'running')

      // The tracker is shared, so the viewer mirrors it instead of owning it.
      useEffect(() => jobStore.subscribe(() => setJob(jobStore.get())), [])

      // Paging to another picture must not leave one prompt's draft pointed at
      // another record's node ids.
      useEffect(() => {
        setEditing(false)
      }, [props.promptId])

      // Seconds since the job was accepted, ticking while the banner is up.
      useEffect(() => {
        if (!active) return undefined
        setClock(Date.now())
        const timer = setInterval(() => setClock(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [active])

      /** Store the height the user just dragged the editor to. */
      const rememberHeight = (ref, setter) => {
        const node = ref.current
        if (!node) return
        const height = Math.round(node.offsetHeight)
        if (Number.isFinite(height)) setter(clampEditorHeight(height))
      }

      const startEdit = () => {
        setInitialPositive(meta.positive ? meta.positive.raw || meta.positive.text : '')
        setInitialNegative(meta.negative ? meta.negative.raw || meta.negative.text : '')
        const sampler = meta.sampler || {}
        setSamplerValue(sampler.name || '')
        setSchedulerValue(sampler.scheduler || '')
        setStepsValue(sampler.steps !== null && sampler.steps !== undefined ? String(sampler.steps) : '')
        setCfgValue(sampler.cfg !== null && sampler.cfg !== undefined ? String(sampler.cfg) : '')
        setEditing(true)
      }

      // The sampler and scheduler lists come from ComfyUI itself, so a custom
      // node pack never offers a value the server would reject.
      useEffect(() => {
        if (!editing || paramOptions) return undefined
        let alive = true
        fetch('/plugin/comfy-status/sampler-options', { cache: 'no-store' })
          .then((res) => (res.ok ? res.json() : null))
          .then((data) => {
            if (alive && data && Array.isArray(data.samplers)) setParamOptions(data)
          })
          .catch(() => {
            // The dropdowns fall back to the record's current value.
          })
        return () => {
          alive = false
        }
      }, [editing, paramOptions])

      const send = async () => {
        if (!props.promptId || busy) return
        // Unlock audio while the click is still a user gesture; the chime itself
        // fires much later, from the tracker's timer.
        jobStore.ensureAudio()
        try {
          const res = await fetch('/plugin/comfy-status/regenerate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              promptId: props.promptId,
              positive: positiveRef.current ? positiveRef.current.value : initialPositive,
              negative: negativeRef.current ? negativeRef.current.value : initialNegative,
              seed: seedMode,
              sampler: samplerValue,
              scheduler: schedulerValue,
              steps: Number(stepsValue) || undefined,
              cfg: Number(cfgValue) || undefined,
            }),
          })
          const data = await res.json().catch(() => null)
          if (!res.ok || !data || !data.ok) {
            throw new Error((data && data.error) || 'HTTP ' + res.status)
          }
          jobStore.start(data.promptId)
        } catch (error) {
          const message = String((error && error.message) || error)
          jobStore.fail(
            message === 'not found' || /HTTP 404/.test(message)
              ? '插件 Host 还没重载：toggle 一次 bundle 再试'
              : message,
          )
        }
      }

      const cancel = async () => {
        if (!job || !job.id || cancelling) return
        const target = job
        setCancelling(true)
        try {
          const res = await fetch('/plugin/comfy-status/cancel', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ promptId: target.id }),
          })
          const data = await res.json().catch(() => null)
          if (!res.ok || !data || !data.ok) {
            throw new Error((data && data.error) || 'HTTP ' + res.status)
          }
          jobStore.fail(
            data.removed && data.removed.length > 0 ? '已终止这次生成' : '任务已结束，无需终止',
          )
        } catch (error) {
          const message = String((error && error.message) || error)
          jobStore.fail(
            message === 'not found' || /HTTP 404/.test(message)
              ? '插件 Host 还没重载：toggle 一次 bundle 再试'
              : '终止失败：' + message,
          )
        } finally {
          setCancelling(false)
        }
      }

      const elapsed = job && job.at && clock ? Math.max(0, Math.floor((clock - job.at) / 1000)) : 0

      // The current value is prepended when the engine list is unavailable or
      // does not contain it, so the control never renders blank.
      const buildChoices = (values, current) => {
        const list = (Array.isArray(values) ? values : []).map((value) => ({ value, label: value }))
        if (current && !list.some((option) => option.value === current)) {
          list.unshift({ value: current, label: current })
        }
        return list
      }
      const samplerChoices = buildChoices(paramOptions && paramOptions.samplers, samplerValue)
      const schedulerChoices = buildChoices(paramOptions && paramOptions.schedulers, schedulerValue)

      const statusColor =
        job && job.status === 'error'
          ? '#ff9a9a'
          : job && job.status === 'done'
            ? '#8fe3a0'
            : 'rgba(255, 255, 255, 0.7)'

      return h(
        'aside',
        {
          style: VIEWER_PANEL,
          'aria-label': '生成信息',
          onClick: (event) => event.stopPropagation(),
        },
        h(
          'div',
          { style: VIEWER_PANEL_HEAD, className: 'dshComfyViewer-bar' },
          h('span', { style: { fontSize: 12, fontWeight: 600 } }, '生成信息'),
          h('span', { style: { flex: 1 } }),
          canEdit
            ? h(
                'button',
                {
                  className: 'dshComfyAlbum-btn',
                  'data-dark': 'true',
                  onClick: editing
                    ? () => {
                        setEditing(false)
                      }
                    : startEdit,
                  title: editing ? '退出编辑' : '改提示词并重新生成',
                },
                editing ? '退出' : '编辑',
              )
            : null,
          h(
            'button',
            {
              className: 'dshComfyAlbum-btn dshComfyViewer-icon',
              'data-dark': 'true',
              onClick: () => setSoundOn(!soundOn),
              title: soundOn ? '完成提示音：开' : '完成提示音：关',
              'aria-label': soundOn ? '关闭完成提示音' : '开启完成提示音',
            },
            h(SoundGlyph, { on: soundOn }),
          ),
          h(
            'button',
            Object.assign(
              { className: 'dshComfyAlbum-btn', 'data-dark': 'true', title: '收起信息栏（i）' },
              { onClick: props.onClose },
            ),
            '收起',
          ),
        ),
        active
          ? h(
              'div',
              { style: VIEWER_JOB_BOX },
              h(
                'div',
                { style: VIEWER_JOB_HEAD },
                h('span', { style: VIEWER_JOB_DOT }),
                h(
                  'span',
                  { style: VIEWER_JOB_TEXT },
                  cancelling ? '正在终止…' : job.status === 'running' ? '正在生成…' : '排队中…',
                ),
                h('span', { style: VIEWER_JOB_ELAPSED }, elapsed + 's'),
                h('span', { style: { flex: 1 } }),
                h(
                  'button',
                  {
                    className: 'dshComfyAlbum-btn',
                    'data-dark': 'true',
                    style: VIEWER_JOB_CANCEL,
                    disabled: cancelling,
                    onClick: cancel,
                    title: '停止这次生成',
                  },
                  cancelling ? '终止中…' : '终止',
                ),
              ),
              h('div', { style: VIEWER_JOB_TRACK }, h('div', { style: VIEWER_JOB_BAR })),
            )
          : null,
        h(
          'div',
          { style: VIEWER_PANEL_BODY },
          h('div', { style: VIEWER_FILE, title: props.filename }, props.filename),
          editing
            ? h(
                'div',
                null,
                h('div', { style: VIEWER_BLOCK_TITLE }, '正向提示词'),
                h('textarea', {
                  ref: positiveRef,
                  defaultValue: initialPositive,
                  style: Object.assign({}, VIEWER_EDIT_AREA, { height: clampEditorHeight(positiveHeight) }),
                  onMouseUp: () => rememberHeight(positiveRef, setPositiveHeight),
                  onTouchEnd: () => rememberHeight(positiveRef, setPositiveHeight),
                  spellCheck: false,
                }),
                h('div', { style: Object.assign({}, VIEWER_BLOCK_TITLE, { marginTop: 10 }) }, '负向提示词'),
                h('textarea', {
                  ref: negativeRef,
                  defaultValue: initialNegative,
                  style: Object.assign({}, VIEWER_EDIT_AREA, { height: clampEditorHeight(negativeHeight) }),
                  onMouseUp: () => rememberHeight(negativeRef, setNegativeHeight),
                  onTouchEnd: () => rememberHeight(negativeRef, setNegativeHeight),
                  spellCheck: false,
                }),
                h(
                  'div',
                  { style: VIEWER_EDIT_ROW },
                  h('span', { style: VIEWER_EDIT_LABEL }, '种子'),
                  h(
                    'button',
                    {
                      className: 'dshComfyAlbum-btn',
                      'data-dark': 'true',
                      'data-on': seedMode === 'keep' ? 'true' : 'false',
                      onClick: () => setSeedMode('keep'),
                    },
                    '沿用',
                  ),
                  h(
                    'button',
                    {
                      className: 'dshComfyAlbum-btn',
                      'data-dark': 'true',
                      'data-on': seedMode === 'random' ? 'true' : 'false',
                      onClick: () => setSeedMode('random'),
                    },
                    '随机',
                  ),
                ),
                h(
                  'div',
                  { style: VIEWER_EDIT_ROW },
                  h('span', { style: VIEWER_EDIT_LABEL }, '采样器'),
                  h(Dropdown, {
                    options: samplerChoices,
                    value: samplerValue,
                    onPick: setSamplerValue,
                    title: '采样器',
                    dark: true,
                  }),
                  h('span', { style: Object.assign({}, VIEWER_EDIT_LABEL, { marginLeft: 4 }) }, '调度'),
                  h(Dropdown, {
                    options: schedulerChoices,
                    value: schedulerValue,
                    onPick: setSchedulerValue,
                    title: '调度',
                    dark: true,
                  }),
                ),
                h(
                  'div',
                  { style: VIEWER_EDIT_ROW },
                  h('span', { style: VIEWER_EDIT_LABEL }, '步数'),
                  h('input', {
                    type: 'number',
                    min: 1,
                    max: 200,
                    value: stepsValue,
                    style: VIEWER_EDIT_NUM,
                    onChange: (event) => setStepsValue(event.target.value),
                  }),
                  h('span', { style: VIEWER_EDIT_LABEL }, 'CFG'),
                  h('input', {
                    type: 'number',
                    min: 0,
                    step: 0.1,
                    value: cfgValue,
                    style: VIEWER_EDIT_NUM,
                    onChange: (event) => setCfgValue(event.target.value),
                  }),
                  h('span', { style: { flex: 1 } }),
                ),
                h(
                  'button',
                  {
                    className: 'dshComfyViewer-generate',
                    disabled: busy,
                    onClick: send,
                    title: '把改过的提示词直接交给 ComfyUI',
                  },
                  busy ? '正在生成…' : '生成',
                ),
                job && !active
                  ? h('div', { style: Object.assign({}, VIEWER_EDIT_STATUS, { color: statusColor }) }, job.message)
                  : null,
                h('div', { style: VIEWER_EDIT_HINT }, '生成会直接提交到 ComfyUI，结果出现在相册里。'),
              )
            : hasPrompts
              ? [
                  h(PromptBlock, {
                    key: 'prompt-positive',
                    title: '正向提示词',
                    value: meta.positive,
                    accent: 'var(--dsw-alias-state-business-primary)',
                    dark: true,
                  }),
                  h(PromptBlock, {
                    key: 'prompt-negative',
                    title: '负向提示词',
                    value: meta.negative,
                    accent: 'rgba(255, 255, 255, 0.22)',
                    dark: true,
                  }),
                ]
              : h('div', { style: VIEWER_PANEL_EMPTY }, '这条记录没有提示词'),
          models.length > 0
            ? h(
                'div',
                { style: VIEWER_BLOCK },
                h('div', { style: VIEWER_BLOCK_TITLE }, '模型'),
                ...models.map((model) =>
                  h(
                    'div',
                    { key: model.role + '\u0000' + model.name, style: VIEWER_MODEL_ROW },
                    h('span', { style: VIEWER_MODEL_ROLE }, model.role),
                    h('span', { style: VIEWER_MODEL_NAME, title: model.name }, model.name),
                    typeof model.strength === 'number'
                      ? h(
                          'span',
                          {
                            style: VIEWER_MODEL_STRENGTH,
                            title:
                              typeof model.strengthClip === 'number'
                                ? '模型强度 ' + model.strength + '，CLIP 强度 ' + model.strengthClip
                                : '强度 ' + model.strength,
                          },
                          model.strength +
                            (typeof model.strengthClip === 'number' ? ' / ' + model.strengthClip : ''),
                        )
                      : null,
                  ),
                ),
              )
            : null,
          params.length > 0
            ? h(
                'div',
                { style: VIEWER_BLOCK },
                h('div', { style: VIEWER_BLOCK_TITLE }, '采样'),
                h(
                  'div',
                  { style: VIEWER_PARAM_GRID },
                  ...params.map((pair) =>
                    h(
                      'div',
                      { key: pair[0], style: VIEWER_PARAM },
                      h('span', { style: VIEWER_PARAM_LABEL }, pair[0]),
                      h('span', { style: VIEWER_PARAM_VALUE, title: pair[1] }, pair[1]),
                    ),
                  ),
                ),
              )
            : null,
        ),
      )
    }

    /** Small glyphs for the viewer's icon-only actions, so the strip fits on one line. */
    function ViewerGlyph(props) {
      const kind = props.kind
      if (kind === 'close') return h(Icon, { name: 'x', size: 11 })
      if (kind === 'info') return h(Icon, { name: 'info', size: 13 })
      return h(Icon, { name: 'external-link', size: 12 })
    }

    /** Bell glyph; the slash appears while the completion sound is muted. */
    function SoundGlyph(props) {
      return h(Icon, { name: props.on ? 'bell' : 'bell-off', size: 13 })
    }

    /** Full-viewport image viewer; Escape or a backdrop click closes it. */
    function ImageViewer(props) {
      const embedded = Boolean(props.embedded)
      const light = props.theme === 'light'
      const skin = light
        ? {
            root: {
              background: '#f6f7f9',
              color: '#1f2937',
              borderRadius: 12,
            },
            bar: {
              background: '#ffffff',
              border: '1px solid #e5e7eb',
              color: '#1f2937',
              backdropFilter: 'none',
              WebkitBackdropFilter: 'none',
              boxShadow: '0 6px 20px rgba(15, 23, 42, 0.12)',
            },
            factLabel: { color: '#6b7280' },
            factValue: { color: '#111827' },
            nav: {
              background: 'rgba(255, 255, 255, 0.6)',
              color: '#1f2937',
              border: '1px solid rgba(255, 255, 255, 0.55)',
              backdropFilter: 'blur(8px)',
              WebkitBackdropFilter: 'blur(8px)',
              boxShadow: '0 4px 14px rgba(15, 23, 42, 0.10)',
            },
            thumb: { borderWidth: 1, borderStyle: 'solid', borderColor: '#e5e7eb' },
          }
        : null
      const images = props.images && props.images.length ? props.images : [{ url: props.src, filename: props.filename }]
      const [index, setIndex] = useState(props.startIndex || 0)
      const [scale, setScale] = useState(1)
      const [offset, setOffset] = useState({ x: 0, y: 0 })
      const [dragging, setDragging] = useState(false)
      const [showInfo, setShowInfo] = useState(true)
      const [promptOpen, setPromptOpen] = useState(false)
      // Kept mounted through its exit animation, like the viewer itself.
      const [promptClosing, setPromptClosing] = useState(false)
      const promptTimer = useRef(null)
      // Parameters read from the file on demand, keyed by filename.
      const [promptMetaCache, setPromptMetaCache] = useState({})
      const [promptBusy, setPromptBusy] = useState(false)
      const [promptError, setPromptError] = useState('')
      const [natural, setNatural] = useState(null)
      const [closing, setClosing] = useState(false)
      const [panelWidth, setPanelWidthPref] = usePref('viewerPanelWidth')
      const [livePanelWidth, setLivePanelWidth] = useState(null)
      // Read once: the preference does not change mid-gesture.
      const [reducedMotion] = useState(
        () =>
          typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      )
      const stageRef = useRef(null)
      const imgRef = useRef(null)
      const dragRef = useRef(null)
      const closingRef = useRef(false)
      const closeTimer = useRef(null)
      const panelDragRef = useRef(null)
      const livePanelRef = useRef(null)
      const panelHandlersRef = useRef(null)
      // Mirror of the zoom pair, so the wheel and pointer handlers read the live
      // value instead of a stale render closure.
      const viewRef = useRef({ scale: 1, offset: { x: 0, y: 0 } })
      const onClose = props.onClose

      // The viewer unmounts only after the exit animation, so the timer must not
      // outlive the component.
      useEffect(
        () => () => {
          if (closeTimer.current) clearTimeout(closeTimer.current)
        },
        [],
      )

      // A width drag listens on window; drop those listeners with the viewer.
      useEffect(
        () => () => {
          const handlers = panelHandlersRef.current
          if (!handlers) return
          window.removeEventListener('pointermove', handlers.move)
          window.removeEventListener('pointerup', handlers.up)
          window.removeEventListener('pointercancel', handlers.up)
        },
        [],
      )

      const requestClose = () => {
        // An embedded viewer has nothing to close: fading its stage out left an
        // empty pane that no thumbnail could bring back, because the panel, not
        // the viewer, owns what is shown. Escape resets the zoom instead.
        if (embedded) {
          const view = viewRef.current
          if (view.scale !== 1 || view.offset.x !== 0 || view.offset.y !== 0) resetView()
          return
        }
        if (closingRef.current) return
        closingRef.current = true
        setClosing(true)
        closeTimer.current = setTimeout(() => {
          if (onClose) onClose()
        }, 170)
      }

      // Between pointerdown and pointerup the live width wins; the stored one is
      // written once the drag ends, so a drag does not hammer localStorage.
      const panelPx = clampPanelWidth(livePanelWidth === null ? panelWidth : livePanelWidth)

      const onPanelHandleMove = (event) => {
        const drag = panelDragRef.current
        if (!drag) return
        const limit = Math.max(260, Math.min(720, window.innerWidth - 320))
        const next = Math.min(limit, Math.max(260, drag.startWidth - (event.clientX - drag.startX)))
        livePanelRef.current = next
        setLivePanelWidth(next)
      }

      const onPanelHandleUp = () => {
        if (!panelDragRef.current) return
        panelDragRef.current = null
        window.removeEventListener('pointermove', onPanelHandleMove)
        window.removeEventListener('pointerup', onPanelHandleUp)
        window.removeEventListener('pointercancel', onPanelHandleUp)
        if (livePanelRef.current !== null) setPanelWidthPref(clampPanelWidth(livePanelRef.current))
        livePanelRef.current = null
        setLivePanelWidth(null)
      }

      const onPanelHandleDown = (event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        panelDragRef.current = { startX: event.clientX, startWidth: panelPx }
        livePanelRef.current = panelPx
        setLivePanelWidth(panelPx)
        panelHandlersRef.current = { move: onPanelHandleMove, up: onPanelHandleUp }
        window.addEventListener('pointermove', onPanelHandleMove)
        window.addEventListener('pointerup', onPanelHandleUp)
        window.addEventListener('pointercancel', onPanelHandleUp)
      }

      const fadeAnimation = closing
        ? 'dshComfyViewerFadeOut 160ms ease-out both'
        : 'dshComfyViewerFadeIn 200ms ease-out both'
      const stageAnimation = reducedMotion
        ? 'none'
        : closing
          ? 'dshComfyViewerOut 160ms ease-out both'
          : 'dshComfyViewerIn 240ms cubic-bezier(0.23, 1, 0.32, 1) both'
      const current = images[index] || images[0]
      // A sliding window of five thumbnails that keeps the current picture in
      // the middle: without it the strip freezes on the newest five and paging
      // past them leaves the strip pointing at nothing.
      const recent = (() => {
        const size = Math.min(images.length, 5)
        const start = Math.max(0, Math.min(index - Math.floor(size / 2), images.length - size))
        return images.slice(start, start + size).map((image, at) => ({ image, at: start + at }))
      })()

      const meta = current.meta || {}
      // The viewer is often handed bare {url, filename} (the text2img panel), so
      // the prompt dialog reads the parameters embedded in the file when the
      // caller did not already hand them over.
      const currentPromptMeta = meta.positive || meta.negative
        ? meta
        : (current.filename && promptMetaCache[current.filename]) || {}
      const openPrompts = () => {
        setPromptClosing(false)
        setPromptOpen(true)
        setPromptError('')
        if (meta.positive || meta.negative) return
        const filename = current.filename || ''
        if (!filename || promptMetaCache[filename]) return
        setPromptBusy(true)
        const endpoint = current.path
          ? '/plugin/comfy-status/output-meta?path=' + encodeURIComponent(current.path)
          : '/plugin/comfy-status/output-meta?filename=' + encodeURIComponent(filename) +
            (current.subfolder ? '&sub=' + encodeURIComponent(current.subfolder) : '')
        fetch(endpoint, { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!data || !data.ok) throw new Error((data && data.error) || '读取失败')
            setPromptMetaCache((prev) => Object.assign({}, prev, { [filename]: data.meta || {} }))
          })
          .catch((error) => setPromptError(String((error && error.message) || error)))
          .finally(() => setPromptBusy(false))
      }
      const hasPanel = Boolean(
        meta.positive || meta.negative || (meta.models && meta.models.length) || meta.sampler,
      )
      // Exit runs before unmounting, so the dialog fades out instead of vanishing.
      const closePrompts = () => {
        if (promptClosing) return
        setPromptClosing(true)
        if (promptTimer.current) clearTimeout(promptTimer.current)
        promptTimer.current = setTimeout(() => {
          setPromptClosing(false)
          setPromptOpen(false)
        }, 130)
      }
      useEffect(() => () => {
        if (promptTimer.current) clearTimeout(promptTimer.current)
      }, [])
      const resolution = natural && natural.width
        ? natural.width + ' × ' + natural.height
        : current.width && current.height
          ? current.width + ' × ' + current.height
          : meta.size && meta.size.width
            ? meta.size.width + ' × ' + meta.size.height
            : ''
      const timeText = fmtDateTime(current.startedAt)
      const durationText = fmtDuration(current.durationMs)

      const applyView = (nextScale, nextOffset) => {
        viewRef.current = { scale: nextScale, offset: nextOffset }
        setScale(nextScale)
        setOffset(nextOffset)
      }

      const resetView = () => applyView(1, { x: 0, y: 0 })

      const go = (delta) => {
        if (images.length < 2) return
        setIndex((value) => (value + delta + images.length) % images.length)
        // In compare mode the zoom is the point: flipping to the other picture
        // keeps the same magnification and pan so details line up.
        if (!props.compare) resetView()
        setNatural(null)
      }

      useEffect(() => {
        const onKey = (event) => {
          if (event.isComposing) return
          if (event.key === 'Escape') requestClose()
          const target = event.target
          const editing =
            target &&
            (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
          if (editing) return
          if (event.key === 'ArrowLeft') go(-1)
          if (event.key === 'ArrowRight') go(1)
          if (event.key === 'i' || event.key === 'I') setShowInfo((value) => !value)
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
        // go only calls state setters and reads images.length.
      }, [images.length])

      // React's onWheel is passive, so preventDefault needs a native listener.
      useEffect(() => {
        const node = stageRef.current
        if (!node) return undefined
        const onWheel = (event) => {
          event.preventDefault()
          const img = imgRef.current
          const view = viewRef.current
          const next = Math.min(5, Math.max(1, view.scale + (event.deltaY < 0 ? 0.2 : -0.2)))
          if (next === view.scale) return
          if (next === 1 || !img) {
            applyView(1, { x: 0, y: 0 })
            return
          }
          // Pin the point under the cursor: the new offset has to compensate for
          // the scale ratio around the cursor's distance from the stage centre.
          const rect = node.getBoundingClientRect()
          const vx = event.clientX - (rect.left + rect.width / 2)
          const vy = event.clientY - (rect.top + rect.height / 2)
          const ratio = next / view.scale
          const anchor = {
            x: vx - ratio * (vx - view.offset.x),
            y: vy - ratio * (vy - view.offset.y),
          }
          applyView(next, clampViewerOffset(anchor, next, rect, img))
        }
        node.addEventListener('wheel', onWheel, { passive: false })
        return () => node.removeEventListener('wheel', onWheel)
        // Re-attach per image: the animated stage is keyed on the picture, so a
        // page switch replaces the node and the old listener goes with it.
      }, [current.url])

      // Panning only exists once the image is zoomed in; at 1x the pointer goes
      // through untouched so a plain click still closes the viewer.
      const onImagePointerDown = (event) => {
        if (event.button !== 0 || viewRef.current.scale <= 1) return
        event.preventDefault()
        event.stopPropagation()
        const img = event.currentTarget
        if (img.setPointerCapture) img.setPointerCapture(event.pointerId)
        dragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          origin: viewRef.current.offset,
        }
        setDragging(true)
      }

      const onImagePointerMove = (event) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        const node = stageRef.current
        const img = imgRef.current
        if (!node || !img) return
        const view = viewRef.current
        const next = {
          x: drag.origin.x + event.clientX - drag.startX,
          y: drag.origin.y + event.clientY - drag.startY,
        }
        applyView(view.scale, clampViewerOffset(next, view.scale, node.getBoundingClientRect(), img))
      }

      const endDrag = (event) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        const img = event.currentTarget
        if (img.hasPointerCapture && img.hasPointerCapture(event.pointerId)) {
          img.releasePointerCapture(event.pointerId)
        }
        dragRef.current = null
        setDragging(false)
      }

      const viewer = h(
        'div',
        {
          style: embedded
            ? Object.assign(
                {
                  position: 'relative',
                  flex: 1,
                  minWidth: 0,
                  minHeight: 0,
                  display: 'flex',
                  alignItems: 'stretch',
                  justifyContent: 'center',
                  overflow: 'hidden',
                },
                skin && skin.root,
              )
            : Object.assign({}, VIEWER_BACKDROP, { animation: fadeAnimation }),
          onClick: embedded ? undefined : requestClose,
          role: 'presentation',
        },
        // The viewer is portaled to <body> and can be opened from surfaces that do
        // not render the album tab (e.g. the online workstation), so it brings its
        // own copy of the album styles (safe to duplicate).
        h(AlbumStyles),
        h(
          'div',
          { style: VIEWER_MAIN },
          images.length > 1
            ? h(
                'button',
                {
                  type: 'button',
                  style: Object.assign({}, VIEWER_NAV, skin && skin.nav, { left: 16 }),
                  'aria-label': '上一张',
                  onClick: (event) => {
                    event.stopPropagation()
                    go(-1)
                  },
                },
                '‹',
              )
            : null,
          images.length > 1
            ? h(
                'button',
                {
                  type: 'button',
                  style: Object.assign({}, VIEWER_NAV, skin && skin.nav, { right: 16 }),
                  'aria-label': '下一张',
                  onClick: (event) => {
                    event.stopPropagation()
                    go(1)
                  },
                },
                '›',
              )
            : null,
          h(
            'div',
            // Keyed on the picture: the entrance animation is a CSS one-shot, and
            // without a remount only some paging paths appeared to animate. Tying
            // the key to the image makes every switch — arrow key, nav button,
            // thumbnail — run the same one.
            {
              key: current.url,
              style: Object.assign({}, VIEWER_ANIM, { animation: stageAnimation }),
            },
            h(
              'div',
              { ref: stageRef, style: VIEWER_STAGE },
              h('img', {
                ref: imgRef,
                src: current.url,
                alt: current.filename,
                draggable: false,
                style: Object.assign({}, VIEWER_IMAGE, {
                  transform:
                    'translate3d(' +
                    offset.x / UI_SCALE +
                    'px, ' +
                    offset.y / UI_SCALE +
                    'px, 0) scale(' +
                    scale +
                    ')',
                  transition: dragging ? 'none' : 'transform 120ms ease',
                  cursor: scale > 1 ? (dragging ? 'grabbing' : 'grab') : 'default',
                  touchAction: 'none',
                  userSelect: 'none',
                }),
                onClick: (event) => event.stopPropagation(),
                onPointerDown: onImagePointerDown,
                onPointerMove: onImagePointerMove,
                onPointerUp: endDrag,
                onPointerCancel: endDrag,
                onDragStart: (event) => event.preventDefault(),
                onLoad: (event) =>
                  setNatural({
                    width: event.currentTarget.naturalWidth,
                    height: event.currentTarget.naturalHeight,
                  }),
              }),
            ),
          ),
          h(
            'div',
            { style: Object.assign({}, VIEWER_BAR, skin && skin.bar), onClick: (event) => event.stopPropagation() },
            h(
              'div',
              { style: VIEWER_BAR_GROUP, className: 'dshComfyViewer-bar' },
              resolution
                ? h(
                    'span',
                    { style: VIEWER_FACT },
                    h('span', { style: Object.assign({}, VIEWER_FACT_LABEL, skin && skin.factLabel) }, '分辨率'),
                    h('span', { style: Object.assign({}, VIEWER_FACT_VALUE, skin && skin.factValue) }, resolution),
                  )
                : null,
              timeText
                ? h(
                    'span',
                    { style: VIEWER_FACT },
                    h('span', { style: Object.assign({}, VIEWER_FACT_LABEL, skin && skin.factLabel) }, '生成'),
                    h('span', { style: Object.assign({}, VIEWER_FACT_VALUE, skin && skin.factValue) }, timeText),
                  )
                : null,
              durationText !== '—'
                ? h(
                    'span',
                    { style: VIEWER_FACT },
                    h('span', { style: Object.assign({}, VIEWER_FACT_LABEL, skin && skin.factLabel) }, '耗时'),
                    h('span', { style: Object.assign({}, VIEWER_FACT_VALUE, skin && skin.factValue) }, durationText),
                  )
                : null,
              h(
                'span',
                { style: VIEWER_FACT },
                h('span', { style: Object.assign({}, VIEWER_FACT_LABEL, skin && skin.factLabel) }, '缩放'),
                h('span', { style: Object.assign({}, VIEWER_FACT_VALUE, skin && skin.factValue) }, scale.toFixed(1) + '×'),
              ),
              images.length > 1
                ? h(
                    'span',
                    {
                      style: {
                        fontSize: 10,
                        color: light ? '#6b7280' : 'rgba(255, 255, 255, 0.66)',
                        fontVariantNumeric: 'tabular-nums',
                        whiteSpace: 'nowrap',
                      },
                    },
                    index + 1 + ' / ' + images.length,
                  )
                : null,
            ),
            recent.length > 1
              ? h(
                  'div',
                  { style: VIEWER_THUMBS },
                  ...recent.map((entry) =>
                    h('img', {
                      key: entry.at,
                      src: entry.image.url,
                      alt: entry.image.filename,
                      title: entry.image.filename,
                      onClick: () => {
                        setIndex(entry.at)
                        if (!props.compare) resetView()
                        setNatural(null)
                      },
                      style: Object.assign(
                        {},
                        VIEWER_THUMB,
                        skin && skin.thumb,
                        entry.at === index
                          ? { opacity: 1, borderColor: light ? 'var(--dsw-alias-state-business-primary)' : 'rgba(255, 255, 255, 0.9)' }
                          : null,
                      ),
                    }),
                  ),
                )
              : null,
            h(
              'div',
              { style: VIEWER_BAR_GROUP, className: 'dshComfyViewer-bar' },
              h('button', { className: 'dshComfyAlbum-btn', 'data-dark': light ? undefined : 'true', onClick: resetView }, '还原'),
              props.promptButton
                ? h(
                    'button',
                    {
                      className: 'dshComfyAlbum-btn',
                      'data-dark': light ? undefined : 'true',
                      title: '查看这张图的正向 / 负向提示词',
                      onClick: openPrompts,
                    },
                    '提示词',
                  )
                : null,
              h(
                'a',
                {
                  className: 'dshComfyAlbum-btn dshComfyViewer-icon',
                  'data-dark': light ? undefined : 'true',
                  href: current.url,
                  target: '_blank',
                  rel: 'noreferrer',
                  title: '新标签打开',
                  'aria-label': '新标签打开',
                },
                h(ViewerGlyph, { kind: 'open' }),
              ),
              hasPanel
                ? h(
                    'button',
                    {
                      className: 'dshComfyAlbum-btn dshComfyViewer-icon',
                      'data-dark': light ? undefined : 'true',
                      onClick: () => setShowInfo(!showInfo),
                      title: showInfo ? '收起信息栏（i）' : '展开信息栏（i）',
                      'aria-label': showInfo ? '收起信息栏' : '展开信息栏',
                    },
                    h(ViewerGlyph, { kind: 'info' }),
                  )
                : null,
              embedded
                ? null
                : h(
                    'button',
                    {
                      className: 'dshComfyAlbum-btn dshComfyViewer-icon',
                      'data-dark': light ? undefined : 'true',
                      onClick: requestClose,
                      title: '关闭（Esc）',
                      'aria-label': '关闭',
                    },
                    h(ViewerGlyph, { kind: 'close' }),
                  ),
            ),
          ),
        ),
        hasPanel
          ? h(
              'div',
              {
                style: {
                  position: 'relative',
                  flex: 'none',
                  // A flex child defaults to min-width:auto, which would keep the
                  // collapsed pane at its content width instead of 0.
                  minWidth: 0,
                  width: showInfo ? panelPx / UI_SCALE : 0,
                  marginLeft: showInfo ? 16 : 0,
                  overflow: 'hidden',
                  // While dragging, the width follows the pointer directly; the
                  // transition only exists for the collapse/expand animation.
                  transition:
                    livePanelWidth !== null || reducedMotion
                      ? 'none'
                      : 'width 260ms cubic-bezier(0.32, 0.72, 0, 1), margin-left 260ms cubic-bezier(0.32, 0.72, 0, 1)',
                },
              },
              h(
                'div',
                {
                  style: {
                    width: panelPx / UI_SCALE,
                    height: '100%',
                    transform: showInfo ? 'translateX(0)' : 'translateX(100%)',
                    opacity: showInfo ? 1 : 0,
                    transition: reducedMotion
                      ? 'opacity 160ms ease'
                      : 'transform 260ms cubic-bezier(0.32, 0.72, 0, 1), opacity 180ms ease',
                  },
                },
                h(ViewerInfoPanel, {
                  meta,
                  filename: current.filename,
                  promptId: current.itemId,
                  onClose: () => setShowInfo(false),
                }),
              ),
              showInfo
                ? h('div', {
                    className: 'dshComfyViewer-resize',
                    style: VIEWER_RESIZE_HANDLE,
                    onPointerDown: onPanelHandleDown,
                    onClick: (event) => event.stopPropagation(),
                    title: '拖动调整宽度',
                  })
                : null,
            )
          : null,
        promptOpen || promptClosing
          ? h(
              'div',
              {
                style: {
                  position: 'fixed',
                  inset: 0,
                  zIndex: 1300,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: 'rgba(0, 0, 0, 0.55)',
                  backdropFilter: 'blur(2px)',
                  animation: promptClosing
                    ? 'dshComfyOverlayOut 120ms ease-out both'
                    : 'dshComfyOverlayIn 160ms ease-out both',
                },
                onClick: (event) => {
                  if (event.target === event.currentTarget) closePrompts()
                },
              },
              h(
                'div',
                {
                  style: {
                    width: 620,
                    maxWidth: 'calc(100vw - 40px)',
                    maxHeight: '78vh',
                    display: 'flex',
                    flexDirection: 'column',
                    borderRadius: 14,
                    border: '1px solid var(--dsw-alias-border-l2)',
                    background: 'var(--dsw-alias-bg-base)',
                    color: 'var(--dsw-alias-label-primary)',
                    boxShadow: '0 24px 70px rgba(0, 0, 0, 0.42)',
                    overflow: 'hidden',
                    animation: promptClosing
                      ? 'dshComfyPanelOut 120ms ease-out both'
                      : 'dshComfyPanelIn 180ms cubic-bezier(.23, 1, .32, 1) both',
                  },
                },
                h(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '10px 14px',
                      borderBottom: '1px solid var(--dsw-alias-border-l2)',
                    },
                  },
                  h('span', { style: { fontSize: 12, fontWeight: 600 } }, '提示词'),
                  h(
                    'span',
                    {
                      style: {
                        minWidth: 0,
                        fontSize: 10,
                        color: 'var(--dsw-alias-label-secondary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      },
                    },
                    current.filename || '',
                  ),
                  h('span', { style: { flex: 1 } }),
                  h(
                    'button',
                    { className: 'dshComfyAlbum-btn', onClick: closePrompts },
                    '关闭',
                  ),
                ),
                h(
                  'div',
                  { style: { padding: '2px 14px 16px', overflowY: 'auto', minHeight: 0 } },
                  promptBusy
                    ? h(
                        'div',
                        { style: { marginTop: 12, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                        '读取图片参数中…',
                      )
                    : null,
                  promptError
                    ? h(
                        'div',
                        { style: { marginTop: 12, fontSize: 11, color: 'var(--dsw-alias-state-error-primary)' } },
                        promptError,
                      )
                    : null,
                  !promptBusy && !promptError && !currentPromptMeta.positive && !currentPromptMeta.negative
                    ? h(
                        'div',
                        { style: { marginTop: 12, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                        '这张图里没有记录提示词',
                      )
                    : null,
                  h(PromptBlock, { title: '正向提示词', value: currentPromptMeta.positive }),
                  h(PromptBlock, { title: '负向提示词', value: currentPromptMeta.negative }),
                ),
              ),
            )
          : null,
      )
      if (embedded) return viewer
      return createPortal && typeof document !== 'undefined'
        ? createPortal(viewer, document.body)
        : viewer
    }

    /** Facts laid over the bottom of the preview, on a gradient that guarantees contrast on any image. */
    const IMAGE_HUD = {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      display: 'flex',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 10,
      rowGap: 2,
      padding: '18px 44px 9px 11px',
      borderRadius: '0 0 10px 10px',
      background: 'linear-gradient(to top, rgba(0, 0, 0, 0.66), rgba(0, 0, 0, 0))',
      color: '#fff',
      fontSize: 11,
      lineHeight: 1.4,
      // The gradient must never swallow a click meant for the image itself.
      pointerEvents: 'none',
      textShadow: '0 1px 2px rgba(0, 0, 0, 0.45)',
    }

    /** The facts, models and sampler of one output — stacked, or sharing columns on a wide pane. */
    function InfoCard(props) {
      const item = props.item
      const wide = Boolean(props.wide)
      const meta = item.meta || {}
      const sampler = meta.sampler || null
      const models = meta.models || []
      const hasSampler = sampler !== null && (sampler.name || sampler.steps !== null)

      if (models.length === 0 && !hasSampler) return null

      // Same rows as the full-screen viewer: role on the left, file name in the
      // middle, LoRA strength on the right.
      const modelRows =
        models.length > 0
          ? h(
              'div',
              null,
              ...models.map((model) =>
                h(
                  'div',
                  {
                    key: model.role + '\u0000' + model.name,
                    style: { display: 'flex', alignItems: 'baseline', gap: 8, padding: '2px 0' },
                  },
                  h(
                    'span',
                    {
                      style: {
                        flex: 'none',
                        width: 52,
                        fontSize: 10,
                        color: 'var(--dsw-alias-label-secondary)',
                      },
                    },
                    model.role,
                  ),
                  h(
                    'span',
                    { style: Object.assign({}, ELLIPSIS, { flex: 1, fontSize: 11 }), title: model.name },
                    model.name,
                  ),
                  typeof model.strength === 'number'
                    ? h(
                        'span',
                        {
                          style: {
                            flex: 'none',
                            fontSize: 10,
                            color: 'var(--dsw-alias-label-secondary)',
                            fontVariantNumeric: 'tabular-nums',
                          },
                          title:
                            typeof model.strengthClip === 'number'
                              ? '模型强度 ' + model.strength + '，CLIP 强度 ' + model.strengthClip
                              : '强度 ' + model.strength,
                        },
                        model.strength +
                          (typeof model.strengthClip === 'number' ? ' / ' + model.strengthClip : ''),
                      )
                    : null,
                ),
              ),
            )
          : null

      const sampling = hasSampler
        ? h(
            'div',
            { style: PAIR_GRID },
            h(Pair, { label: '采样器', value: sampler.name }),
            h(Pair, { label: '调度', value: sampler.scheduler }),
            h(Pair, { label: '步数', value: sampler.steps }),
            h(Pair, { label: 'CFG', value: sampler.cfg }),
            h(Pair, { label: '种子', value: sampler.seed }),
          )
        : null

      if (!wide) {
        return h(
          'div',
          { style: Object.assign({}, INFO_CARD, { marginTop: 12 }) },
          modelRows ? h('div', null, h('div', { style: CARD_LABEL }, '模型'), modelRows) : null,
          sampling
            ? h(
                'div',
                { style: modelRows ? CARD_SECTION : null },
                h('div', { style: CARD_LABEL }, '采样'),
                sampling,
              )
            : null,
        )
      }

      // Wide: two columns share one card, so a handful of very short values stops
      // costing a full row each.
      return h(
        'div',
        {
          style: Object.assign({}, INFO_CARD, {
            marginTop: 12,
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.3fr)',
          }),
        },
        h(
          'div',
          { style: { minWidth: 0 } },
          h('div', { style: CARD_LABEL }, '模型'),
          modelRows || h('div', { style: EMPTY_GROUP }, '未记录'),
        ),
        h(
          'div',
          { style: { minWidth: 0, paddingLeft: 13, borderLeft: '1px solid var(--dsw-alias-border-l1)' } },
          h('div', { style: CARD_LABEL }, '采样'),
          sampling || h('div', { style: EMPTY_GROUP }, '未记录'),
        ),
      )
    }

    function AlbumDetail(props) {
      const item = props.item
      const image = item.images[0]
      const meta = item.meta || {}
      const [zoomed, setZoomed] = useState(false)
      // A wide pane can afford a taller preview without pushing the details away.
      const wide = Boolean(props.wide)

      const sizeText = image.width && image.height ? image.width + ' × ' + image.height : ''
      const durationText = fmtDuration(item.durationMs)
      const clockText = fmtClock(item.startedAt)

      return h(
        'div',
        null,
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'center' } },
          h(
            'div',
            { style: { position: 'relative', display: 'inline-block', maxWidth: '100%', lineHeight: 0 } },
            h('img', {
              src: image.url,
              alt: image.filename,
              style: {
                display: 'block',
                maxWidth: '100%',
                maxHeight: wide ? '44vh' : '30vh',
                width: 'auto',
                height: 'auto',
                borderRadius: 10,
                border: '1px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-layer-2)',
              },
            }),
            h(
              'div',
              { style: IMAGE_HUD },
              sizeText ? h('span', null, sizeText) : null,
              durationText && durationText !== '—' ? h('span', null, durationText) : null,
              clockText ? h('span', null, clockText) : null,
            ),
            h(
              'button',
              {
                className: 'dshComfyAlbum-zoom',
                title: '查看大图',
                'aria-label': '查看大图',
                onClick: () => setZoomed(true),
              },
              h(ZoomIcon, { size: 13 }),
            ),
          ),
        ),
        zoomed
          ? (() => {
              // Compare mode narrows the viewer to the two picked pictures, so
              // paging and the arrow keys flip between them instead of walking
              // the whole gallery.
              const compare = Array.isArray(props.compare) ? props.compare : null
              const usingCompare = Boolean(
                compare && compare.some((entry) => entry && entry.url === image.url),
              )
              const pool = usingCompare
                ? compare
                : props.gallery && props.gallery.length
                  ? props.gallery
                  : [image]
              return h(ImageViewer, {
                images: pool,
                startIndex: Math.max(0, pool.findIndex((entry) => entry && entry.url === image.url)),
                filename: image.filename,
                compare: usingCompare,
                onClose: () => setZoomed(false),
              })
            })()
          : null,
        h(PromptBlock, {
          title: '正向提示词',
          value: meta.positive,
          accent: 'var(--dsw-alias-state-business-primary)',
        }),
        h(PromptBlock, {
          title: '负向提示词',
          value: meta.negative,
          accent: 'var(--dsw-alias-border-l2)',
        }),
        // Same order as the full-screen viewer: prompts first, then models and
        // sampler facts.
        h(InfoCard, { item, wide }),
      )
    }

    /**
     * Track the pane's own width. Media queries report the viewport, which says
     * nothing about a right sidebar the user drags independently of the window.
     */
    function usePaneWidth() {
      const ref = useRef(null)
      const [width, setWidth] = useState(0)

      useEffect(() => {
        const element = ref.current
        if (!element) return
        const observer = new ResizeObserver((entries) => {
          for (const entry of entries) setWidth(entry.contentRect.width)
        })
        observer.observe(element)
        setWidth(element.getBoundingClientRect().width)
        return () => observer.disconnect()
      }, [])

      return [ref, width]
    }

    function AlbumTab() {
      const [album, error, reload] = useAlbum()
      const [picked, setPicked] = useState(null)
      const [shellRef, paneWidth] = usePaneWidth()
      const [clearedBefore, setClearedBefore] = usePref('clearedBefore')
      const [confirming, setConfirming] = useState(false)
      const albumSurfaceTheme = useSurfaceTheme('albumTheme')
      const nightTheme = albumSurfaceTheme.night
      const [albumDir, setAlbumDir] = usePref('albumDir')
      // 只显示本地生图的保存目录（目录来源下的一个过滤开关）
      const [onlySaveDirRaw, setOnlySaveDir] = usePref('albumOnlySaveDir')
      const onlySaveDir = Boolean(onlySaveDirRaw)
      const [t2iSaveDir] = usePref('t2iSaveSubdir')
      const saveDirSub = String(t2iSaveDir || '').trim()
      const [source, setSource] = useState('album')
      const [layout, setLayout] = useState('default')
      const [dirFiles, setDirFiles] = useState(null)
      const [dirPath, setDirPath] = useState('')
      const [dirBusy, setDirBusy] = useState(false)
      const [dirError, setDirError] = useState('')
      const [dirNonce, setDirNonce] = useState(0)
      const [dirPick, setDirPick] = useState(0)
      const [dirViewer, setDirViewer] = useState(false)
      const [dirMetas, setDirMetas] = useState({})
      const [dirPickerOpen, setDirPickerOpen] = useState(false)
      // Compare mode: pick one picture, then another, and the viewer pages only
      // between those two.
      const [compareA, setCompareA] = useState(null)
      const [compareB, setCompareB] = useState(null)
      const comparing = Boolean(compareA && compareB)
      const wide = paneWidth >= WIDE_BREAKPOINT

      // A clear only hides what already existed at that moment; the next render
      // still lands past the watermark and shows up.
      const items = (album && album.items) || []
      const visible = items.filter((item) => (item.startedAt || 0) > clearedBefore)
      const running = (album && album.running) || []
      const groups = groupByDay(visible)
      // Directory source items, shaped like album items so the same UI renders them.
      const dirItems = (dirFiles || []).map((file) => ({
        id: 'dir:' + file.name,
        images: [
          {
            url: file.url,
            filename: file.name,
            thumb: file.thumb || file.url,
            path: file.path,
            meta: dirMetas[file.name] || {},
          },
        ],
        startedAt: file.mtime,
        completed: true,
        meta: dirMetas[file.name] || {},
      }))
      const shownItems = source === 'dir' ? dirItems : visible
      const shownGroups = source === 'dir' ? groupByDay(dirItems) : groups
      /** List rows use the preview; only the viewer loads the original file. */
      const thumbOfUrl = (image) =>
        image && image.thumb
          ? image.thumb
          : image && typeof image.url === 'string' && image.url.indexOf('/view?') >= 0
            ? image.url + '&preview=webp'
            : image
              ? image.url
              : ''
      const selected = shownItems.find((item) => item.id === picked) || shownItems[0] || null
      // One flat strip of every image, newest first: feeds viewer paging and the
      // recent thumbnails at its bottom. Each entry carries its owning job so the
      // viewer can show the prompt without a second lookup.
      const galleryImages = []
      for (const item of shownItems) {
        for (const image of item.images || []) {
          galleryImages.push({
            ...image,
            itemId: item.id,
            startedAt: item.startedAt,
            durationMs: item.durationMs,
            meta: item.meta,
          })
        }
      }
      const galleryByUrl = new Map(galleryImages.map((image) => [image.url, image]))

      useEffect(() => {
        if (!confirming) return undefined
        const timer = setTimeout(() => setConfirming(false), 4000)
        return () => clearTimeout(timer)
      }, [confirming])

      // Directory source: lists ComfyUI's output folder (or a custom gallery)
      // with ComfyUI's webp thumbnails so the list stays cheap.
      useEffect(() => {
        if (source !== 'dir') return undefined
        let alive = true
        setDirBusy(true)
        setDirError('')
        // 开关开着且确实配了保存目录时，只看那个子目录；否则按原来的目录规则。
        const useSaveDir = onlySaveDir && Boolean(saveDirSub)
        const listUrl = useSaveDir
          ? '/plugin/comfy-status/outputs?sub=' + encodeURIComponent(saveDirSub)
          : '/plugin/comfy-status/outputs?dir=' + encodeURIComponent(albumDir || '')
        fetch(listUrl, { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!alive) return
            if (!data || !data.ok) throw new Error((data && data.error) || '读取失败')
            setDirFiles(Array.isArray(data.files) ? data.files : [])
            setDirPath(data.dir || '')
            setDirMetas({})
          })
          .catch((err) => {
            if (!alive) return
            setDirFiles([])
            setDirError(String((err && err.message) || err))
          })
          .finally(() => {
            if (alive) setDirBusy(false)
          })
        return () => {
          alive = false
        }
      }, [source, albumDir, dirNonce, onlySaveDir, saveDirSub])

      // Directory pictures embed their parameters in the PNG; read them on demand
      // so the details panel matches what the album shows.
      useEffect(() => {
        if (source !== 'dir') return undefined
        const image = selected && selected.images ? selected.images[0] : null
        if (!image || !image.filename || dirMetas[image.filename]) return undefined
        let alive = true
        const endpoint = image.path
          ? '/plugin/comfy-status/output-meta?path=' + encodeURIComponent(image.path)
          : '/plugin/comfy-status/output-meta?filename=' + encodeURIComponent(image.filename) +
            (image.subfolder ? '&sub=' + encodeURIComponent(image.subfolder) : '')
        fetch(endpoint, { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!alive || !data || !data.ok) return
            setDirMetas((prev) => ({ ...prev, [image.filename]: data.meta || {} }))
          })
          .catch(() => {
            // No embedded parameters: the details stay empty.
          })
        return () => {
          alive = false
        }
      }, [source, selected, dirMetas])

      const pickAlbumDir = () => {
        setDirPickerOpen(true)
      }

      const openDirImage = (index) => {
        setDirPick(index)
        setDirViewer(true)
        const item = shownItems[index]
        const image = item && item.images ? item.images[0] : null
        if (!image || !image.filename || !image.path || dirMetas[image.filename]) return
        fetch('/plugin/comfy-status/output-meta?path=' + encodeURIComponent(image.path), { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (data && data.ok) setDirMetas((prev) => ({ ...prev, [image.filename]: data.meta || {} }))
          })
          .catch(() => {})
      }

      const requestClear = () => {
        if (!confirming) {
          setConfirming(true)
          return
        }
        setConfirming(false)
        setClearedBefore(Date.now())
      }

      const imageCompared = (image) =>
        Boolean((compareA && compareA.url === image.url) || (compareB && compareB.url === image.url))

      const toggleCompare = (image) => {
        if (comparing) {
          setCompareA(null)
          setCompareB(null)
          return
        }
        if (!compareA) {
          setCompareA(image)
          return
        }
        if (compareA.url === image.url) {
          setCompareA(null)
          return
        }
        setCompareB(image)
      }

      const thumbOf = (item) => {
        const image = galleryByUrl.get(item.images[0].url) || item.images[0]
        const compared = imageCompared(image)
        return h(
          'div',
          { key: item.id, className: 'dshComfyAlbum-cell' },
          h(
            'button',
            {
              className: 'dshComfyAlbum-thumb',
              title: image.filename,
              onClick: () => setPicked(item.id),
              style:
                selected && selected.id === item.id
                  ? { outline: '2px solid var(--dsw-alias-state-business-primary)', outlineOffset: 1 }
                  : null,
            },
            h('img', { src: thumbOfUrl(image), loading: 'lazy', decoding: 'async', alt: image.filename, style: ALBUM_IMG }),
          ),
          h(
            'button',
            {
              className: 'dshComfyAlbum-compare',
              'data-on': compared ? 'true' : 'false',
              title: comparing ? '结束对比' : compared ? '取消选择' : '加入对比',
              onClick: (event) => {
                event.stopPropagation()
                toggleCompare(image)
              },
            },
            h(CompareIcon, { size: 12 }),
          ),
        )
      }

      const gallery = h(
        'div',
        { className: 'dshComfyAlbum-gallery', style: wide ? GRID_RAIL : ALBUM_GRID },
        ...shownGroups.map((group, index) =>
          h(
            'div',
            { key: group.key, style: index === 0 ? null : DAY_GROUP },
            h(
              'div',
              { style: DAY_HEADER },
              h('span', null, group.label),
              h('span', { style: DAY_COUNT }, group.items.length + ' 张'),
            ),
            h('div', { style: wide ? DAY_RAIL_GRID : DAY_GRID }, ...group.items.map(thumbOf)),
          ),
        ),
      )

      // Flat layout: one dense grid of every image, thumbnails only until opened.
      const flatGrid = h(
        'div',
        {
          key: 'flat-' + source,
          className: 'dshComfyAlbum-swap',
          style: Object.assign({}, FLAT_GRID, { flex: 1, minHeight: 0, overflowY: 'auto' }),
        },
        ...shownItems.map((item, index) =>
          h(
            'button',
            {
              key: item.id,
              className: 'dshComfyAlbum-thumb',
              title: item.images[0].filename,
              style: {
                width: '100%',
                height: 120,
                padding: 0,
                border: 0,
                borderRadius: 8,
                overflow: 'hidden',
                cursor: 'pointer',
                background: 'var(--dsw-alias-bg-layer-1)',
              },
              onClick: () => openDirImage(index),
            },
            h('img', {
              src: thumbOfUrl(item.images[0]),
              loading: 'lazy',
              decoding: 'async',
              alt: item.images[0].filename,
              style: { width: '100%', height: '100%', objectFit: 'cover', display: 'block' },
            }),
          ),
        ),
      )

      const detailPane = h(
        'div',
        {
          style: Object.assign({}, wide ? DETAIL_PANE : ALBUM_DETAIL, { position: 'relative' }),
        },
        source === 'album' && running.length > 0
          ? h('div', { style: RUNNING_FLOAT }, h(RunningBlock, { job: running[0] }))
          : null,
        selected
          ? h(
              'div',
              { style: wide ? { maxWidth: DETAIL_MAX_WIDTH } : null },
              h(AlbumDetail, {
                item: selected,
                wide,
                gallery: galleryImages,
                compare: comparing ? [compareA, compareB] : null,
              }),
            )
          : null,
      )

      const defaultView = h(
        'div',
        { key: 'default-' + source, className: 'dshComfyAlbum-swap', style: wide ? CONTENT_ROW : CONTENT_COLUMN },
        gallery,
        detailPane,
      )

      let content
      if (source === 'dir') {
        content = dirBusy
          ? h('div', { style: ALBUM_EMPTY }, '加载中…')
          : dirError
            ? h('div', { style: ALBUM_EMPTY }, dirError)
            : dirItems.length === 0
              ? h(
                  'div',
                  { style: ALBUM_EMPTY },
                  onlySaveDir && saveDirSub
                    ? '保存目录 ' + saveDirSub + ' 里还没有图片'
                    : '这个目录里没有图片',
                )
              : layout === 'flat'
                ? flatGrid
                : defaultView
      } else if (error) content = h('div', { style: ALBUM_EMPTY }, '无法连接插件后端：' + error)
      else if (!album) content = h('div', { style: ALBUM_EMPTY }, '正在加载…')
      else if (album.up === false)
        content = h(
          'div',
          { style: ALBUM_EMPTY },
          'ComfyUI 未连接',
          h(LaunchComfyButton, { marginTop: 8 }),
        )
      else if (items.length === 0) content = h('div', { style: ALBUM_EMPTY }, '还没有输出图')
      else if (visible.length === 0)
        content = h(
          'div',
          { style: ALBUM_EMPTY },
          '相册已清空，新生成的图会自动出现。',
          h(
            'div',
            { style: { marginTop: 10 } },
            h(
              'button',
              { className: 'dshComfyAlbum-btn', onClick: () => setClearedBefore(0) },
              '显示之前的 ' + items.length + ' 张',
            ),
          ),
        )
      else content = layout === 'flat' ? flatGrid : defaultView

      return h(
        'div',
        {
          style: ALBUM_SHELL,
          className: nightTheme ? 'dshComfySurface-dark' : 'dshComfySurface-light',
          ref: shellRef,
        },
        h(AlbumStyles),
        h(PulseKeyframes),
        h(
          'div',
          { style: ALBUM_HEAD, className: 'dshComfyAlbum-head' },
          h('span', { style: { fontWeight: 600, fontSize: 12 } }, '相册'),
          h('span', { style: Object.assign({}, SUB, NUM, { fontSize: 11 }) }, visible.length + ' 张'),
          comparing
            ? h(
                'span',
                { style: { fontSize: 10, color: 'var(--dsw-alias-state-business-primary)', whiteSpace: 'nowrap' } },
                '对比 2 张',
              )
            : null,
          h('span', { style: { flex: 1 } }),
          clearedBefore > 0
            ? h('button', { className: 'dshComfyAlbum-btn', onClick: () => setClearedBefore(0) }, '恢复')
            : null,
          visible.length > 0
            ? h(
                'button',
                {
                  className: 'dshComfyAlbum-btn',
                  style: confirming
                    ? {
                        color: 'var(--dsw-alias-state-error-primary)',
                        borderColor: 'var(--dsw-alias-state-error-primary)',
                      }
                    : null,
                  onClick: requestClear,
                },
                confirming ? '确认清空？' : '清空',
              )
            : null,
          h(
            'button',
            {
              className: 'dshComfyAlbum-btn',
              title: 'ComfyUI 输出目录里的图',
              style:
                source === 'album'
                  ? {
                      background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent)',
                      color: 'var(--dsw-alias-state-business-primary)',
                      borderColor: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent)',
                      fontWeight: 600,
                    }
                  : null,
              onClick: () => setSource('album'),
            },
            '输出',
          ),
          h(
            'button',
            {
              className: 'dshComfyAlbum-btn',
              title: '指定目录里的图',
              style:
                source === 'dir'
                  ? {
                      background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent)',
                      color: 'var(--dsw-alias-state-business-primary)',
                      borderColor: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent)',
                      fontWeight: 600,
                    }
                  : null,
              onClick: () => setSource('dir'),
            },
            '目录',
          ),
          h(
            'button',
            {
              className: 'dshComfyAlbum-btn',
              title: layout === 'flat' ? '切换为默认分组视图' : '切换为平铺视图',
              onClick: () => setLayout(layout === 'flat' ? 'default' : 'flat'),
            },
            layout === 'flat' ? '分组' : '平铺',
          ),
          source === 'dir' ? h('button', { className: 'dshComfyAlbum-btn', onClick: pickAlbumDir }, '选择目录') : null,
          source === 'dir'
            ? h(
                'button',
                {
                  className: 'dshComfyAlbum-btn',
                  title: saveDirSub
                    ? '只显示本地生图保存目录里的图片：' + saveDirSub
                    : '先在本地文生图里设置保存位置，再启用这个过滤',
                  disabled: !saveDirSub,
                  style: !saveDirSub
                    ? { opacity: 0.45, cursor: 'not-allowed' }
                    : onlySaveDir
                      ? {
                          background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent)',
                          color: 'var(--dsw-alias-state-business-primary)',
                          borderColor: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent)',
                          fontWeight: 600,
                        }
                      : null,
                  onClick: () => {
                    if (!saveDirSub) return
                    setOnlySaveDir(!onlySaveDir)
                  },
                },
                onlySaveDir && saveDirSub ? '只显示：' + saveDirSub : '只显示保存目录',
              )
            : null,
          h(
            'button',
            {
              className: 'dshComfyAlbum-btn',
              onClick: source === 'dir' ? () => setDirNonce((value) => value + 1) : reload,
            },
            '刷新',
          ),
          // Theme switch sits last, matching the canvas tab's header.
          h(
            'button',
            {
              className: 'dshComfyAlbum-btn',
              'data-square': 'true',
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              },
              title:
                albumSurfaceTheme.mode === 'auto'
                  ? '跟随 DSH 主题（点击改为手动）'
                  : '当前手动：' + (nightTheme ? '深色' : '浅色') + '（点击继续切换）',
              'aria-label': '切换深浅主题',
              onClick: albumSurfaceTheme.cycle,
            },
            h(ThemeIcon, { night: nightTheme }),
          ),
        ),
        source === 'dir' && dirPath
          ? h(
              'div',
              {
                title: dirPath,
                style: {
                  flex: 'none',
                  padding: '0 10px 6px',
                  fontSize: 10,
                  color: 'var(--dsw-alias-label-secondary)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              dirPath,
            )
          : null,
        content,
        h(DirectoryPicker, {
          open: dirPickerOpen,
          title: '选择相册目录',
          startPath: albumDir || '',
          onPick: (path) => {
            setAlbumDir(path)
            setDirPickerOpen(false)
          },
          onClose: () => setDirPickerOpen(false),
        }),
        dirViewer && shownItems.length > 0
          ? h(ImageViewer, {
              images: shownItems.map((item) => ({
                url: item.images[0].url,
                filename: item.images[0].filename,
                meta: item.meta,
              })),
              startIndex: Math.max(0, Math.min(dirPick, shownItems.length - 1)),
              filename: shownItems[dirPick] ? shownItems[dirPick].images[0].filename : '',
              onClose: () => setDirViewer(false),
            })
          : null,
      )
    }

    function AlbumTitle() {
      return h(
        'span',
        { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
        h(AlbumIcon, { size: 14 }),
        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, 'ComfyUI 相册'),
      )
    }

    /** A theme-aware switch: the knob is the page colour, so it reads on either track. */
    function ModuleSwitch(props) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': props.checked,
          'aria-label': props.label,
          onClick: () => props.onChange(!props.checked),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: props.checked ? 'flex-end' : 'flex-start',
            flex: 'none',
            width: 34,
            height: 20,
            padding: 2,
            border: 0,
            borderRadius: 999,
            cursor: 'pointer',
            background: props.checked
              ? 'var(--dsw-alias-state-business-primary)'
              : 'var(--dsw-alias-border-l2)',
            transition: 'background .15s ease',
          },
        },
        h('span', {
          style: {
            display: 'block',
            width: 16,
            height: 16,
            borderRadius: '50%',
            background: 'var(--dsw-alias-bg-base)',
            boxShadow: '0 1px 2px rgba(0, 0, 0, 0.25)',
          },
        }),
      )
    }

    /** One module row on the plugin page: what it is, and its switch. */
    function ModuleRow(props) {
      return h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 16,
            padding: '10px 0',
            borderTop: props.first ? 'none' : '1px solid var(--dsw-alias-border-l1)',
          },
        },
        h(
          'div',
          { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { fontSize: 12, fontWeight: 500 } }, props.title),
          h(
            'div',
            { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 2, lineHeight: 1.5 } },
            props.description,
          ),
        ),
        h(ModuleSwitch, { checked: props.checked, onChange: props.onChange, label: props.title }),
      )
    }

    /** This bundle's own configuration block, rendered on its plugin page. */
    function ModuleSettings(props) {
      const [statusOn, setStatusOn] = usePref('status')
      const [albumOn, setAlbumOn] = usePref('album')
      const [canvasOn, setCanvasOn] = usePref('canvas')
      const [workspaceOn, setWorkspaceOn] = usePref('canvasWorkspace')
      const [comfyPath, setComfyPath] = usePref('comfyPath')
      const [templatesMsg, setTemplatesMsg] = useState('')

      if (props.view === 'summary') {
        return h(
          'span',
          { style: { zoom: UI_SCALE, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
          '侧边栏状态' +
            (statusOn ? '开' : '关') +
            ' · 相册' +
            (albumOn ? '开' : '关') +
            ' · 画板MOSS' +
            (canvasOn ? '开' : '关') +
            ' · 工作台' +
            (workspaceOn ? '开' : '关'),
        )
      }

      return h(
        'div',
        { style: { zoom: UI_SCALE } },
        h(ModuleRow, {
          first: true,
          title: '侧边栏状态卡片',
          description: '在左侧边栏底部显示队列、显存与最近一次任务。',
          checked: statusOn,
          onChange: setStatusOn,
        }),
        h(ModuleRow, {
          title: '相册标签页',
          description: '在右侧边栏提供输出图画廊，含提示词、模型与采样参数。',
          checked: albumOn,
          onChange: setAlbumOn,
        }),
        h(ModuleRow, {
          title: '画板标签页（MOSS）',
          description: 'MOSS 模型专用：在右侧边栏编辑画框、整图描述与版式提示词。',
          checked: canvasOn,
          onChange: setCanvasOn,
        }),
        h(ModuleRow, {
          title: 'Image 工作台',
          description: '在左侧边栏「自动化任务」下的入口：进入后可选「本地 ComfyUI 工作流」或「在线 API 出图」。',
          checked: workspaceOn,
          onChange: setWorkspaceOn,
        }),
        h(
          'div',
          { style: { padding: '10px 0', borderTop: '1px solid var(--dsw-alias-border-l1)' } },
          h('div', { style: { fontSize: 12, fontWeight: 500 } }, 'ComfyUI 安装路径'),
          h(
            'div',
            {
              style: {
                fontSize: 11,
                color: 'var(--dsw-alias-label-secondary)',
                margin: '2px 0 6px',
                lineHeight: 1.5,
              },
            },
            '用于「启动 ComfyUI」：填绘世安装根目录，或含 main.py 的目录；留空则尝试常见位置。',
          ),
          h('input', {
            value: comfyPath,
            placeholder: '例：D:\\ComfyUI-aki\\ComfyUI',
            style: {
              width: '100%',
              boxSizing: 'border-box',
              padding: '5px 8px',
              borderRadius: 6,
              border: '1px solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-layer-1)',
              color: 'var(--dsw-alias-label-primary)',
              fontSize: 11,
              fontFamily: 'inherit',
              },
            onChange: (event) => setComfyPath(event.target.value),
          }),
          // Settings page only: one button, two states (other call sites keep the
          // old pair for now).
          h(LaunchComfyButton, { marginTop: 8, toggle: true }),
          h(
            'div',
            { style: { marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--dsw-alias-border-l1)' } },
            h('div', { style: { fontSize: 12, fontWeight: 500 } }, '内置画板工作流'),
            h(
              'div',
              {
                style: {
                  fontSize: 11,
                  color: 'var(--dsw-alias-label-secondary)',
                  margin: '3px 0 6px',
                  lineHeight: 1.5,
                },
              },
              '把 moss-base-canvas / moss-sft-canvas 重新写入 ComfyUI 工作流目录（旧文件备份为 .bak）。',
            ),
            h(
              'button',
              {
                type: 'button',
                style: {
                  padding: '4px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--dsw-alias-border-l2)',
                  background: 'var(--dsw-alias-bg-layer-1)',
                  color: 'var(--dsw-alias-label-primary)',
                  fontSize: 11,
                  fontFamily: 'inherit',
                  cursor: 'pointer',
                },
                onClick: async () => {
                  setTemplatesMsg('')
                  try {
                    const res = await fetch('/plugin/comfy-canvas/reset-templates', { method: 'POST' })
                    const data = await res.json().catch(() => null)
                    setTemplatesMsg(data && data.ok ? '已重新安装' : (data && data.error) || '失败')
                  } catch (error) {
                    setTemplatesMsg(String((error && error.message) || error))
                  }
                },
              },
              '重置内置画板工作流',
            ),
            templatesMsg
              ? h(
                  'span',
                  { style: { marginLeft: 8, fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } },
                  templatesMsg,
                )
              : null,
          ),
        ),
      )
    }


    // ======================= merged: ComfyUI canvas =======================
    const CANVAS_SUB = { color: 'var(--dsw-alias-label-secondary)' }
    const API = '/plugin/comfy-canvas'
    const CANVAS_TAB_ID = 'dsh-comfy-canvas'
    const CANVAS_TAB_KIND = 'comfy-canvas'
    const NODE_TYPE = 'CreateBoundingBoxes'

    /** The board may take more of the viewport now that the two control rows share
     *  one line. */
    const BOARD_MAX_HEIGHT = '50vh'
    const SHELL = {
      zoom: UI_SCALE,
      display: 'flex',
      flexDirection: 'column',
      height: '100%',
      minHeight: 0,
      fontSize: 12,
      color: 'var(--dsw-alias-label-primary)',
    }
    const HEAD = {
      flex: 'none',
      display: 'flex',
      alignItems: 'center',
      gap: 10,
      padding: '12px 14px',
      borderBottom: '1px solid var(--dsw-alias-border-l2)',
    }
    /** Status folded into the header row instead of costing its own line. */
    const STATUS_TEXT = {
      flex: 'none',
      maxWidth: 84,
      fontSize: 11,
      color: 'var(--dsw-alias-label-secondary)',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }
    const STAGE = {
      flex: 'none',
      padding: '14px',
      borderBottom: '1px solid var(--dsw-alias-border-l2)',
    }
    /** Canvas and the box list share one row. */
    const STAGE_MAIN = { display: 'flex', gap: 10, alignItems: 'flex-start' }
    const BOARD_WRAP = { display: 'flex', justifyContent: 'center', flex: 1, minWidth: 0 }
    const BOX_LIST = {
      flex: 'none',
      width: 96,
      maxHeight: '50vh',
      overflowY: 'auto',
      display: 'flex',
      flexDirection: 'column',
      gap: 2,
    }
    const BOX_LIST_INDEX = {
      flex: 'none',
      fontSize: 10,
      opacity: 0.6,
      fontVariantNumeric: 'tabular-nums',
    }
    const BOX_LIST_TEXT = {
      flex: 1,
      minWidth: 0,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }
    const BOARD = {
      position: 'relative',
      // Background, radius and shadow come from .dshCanvasBoard so the dark theme
      // can swap them; see ensureBaseStyle().
      border: '1px solid var(--dsw-alias-border-l2)',
      overflow: 'hidden',
      touchAction: 'none',
      userSelect: 'none',
    }
    const STAGE_META = {
      display: 'flex',
      alignItems: 'center',
      gap: 10,
      marginTop: 10,
      fontSize: 11,
      color: 'var(--dsw-alias-label-secondary)',
    }
    const RES_ROW = {
      display: 'flex',
      alignItems: 'center',
      gap: 6,
      marginBottom: 10,
      fontSize: 10,
      color: 'var(--dsw-alias-label-secondary)',
    }
    const RES_LABEL = {
      flex: 'none',
      fontSize: 10,
      color: 'var(--dsw-alias-label-secondary)',
    }
    const RES_SELECT = {
      flex: '1 1 0',
      minWidth: 0,
      fontSize: 10,
      padding: '3px 5px',
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-primary)',
      fontFamily: 'inherit',
    }
    const RES_MP = {
      flex: 'none',
      width: 46,
      fontSize: 10,
      padding: '3px 5px',
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-primary)',
      fontFamily: 'inherit',
    }
    const DROPDOWN = {
      position: 'absolute',
      top: 'calc(100% + 4px)',
      left: 0,
      right: 0,
      zIndex: 60,
      maxHeight: 260,
      display: 'flex',
      flexDirection: 'column',
      padding: 4,
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-1)',
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)',
    }

    /** Filter row shown on long lists (model pickers) at the top of the menu. */
    const DROPDOWN_SEARCH = {
      flex: 'none',
      width: '100%',
      boxSizing: 'border-box',
      marginBottom: 4,
      fontSize: 11,
      padding: '5px 7px',
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-2)',
      color: 'var(--dsw-alias-label-primary)',
      fontFamily: 'inherit',
      }

    // Full-screen working view ---------------------------------------------------
    const OVERLAY = {
      position: 'fixed',
      inset: 0,
      zIndex: 1200,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 20,
      background: 'rgba(0, 0, 0, 0.72)',
    }
    const PANEL = {
      display: 'flex',
      flexDirection: 'column',
      // Percentages instead of vw/vh: the overlay is zoomed, and viewport units
      // would be scaled a second time and overflow the screen.
      width: '94%',
      height: '92%',
      borderRadius: 14,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-base)',
      boxShadow: '0 24px 80px rgba(0, 0, 0, 0.45)',
      overflow: 'hidden',
    }
    const PANEL_HEAD = {
      flex: 'none',
      display: 'flex',
      alignItems: 'center',
      gap: 10,
      padding: '12px 16px',
      borderBottom: '1px solid var(--dsw-alias-border-l2)',
      fontSize: 12,
    }
    const PANEL_BODY = { flex: 1, minHeight: 0, display: 'flex' }
    const PANEL_STAGE = {
      flex: 1,
      minWidth: 0,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 16,
      background: 'var(--dsw-alias-bg-layer-2)',
    }
    const PANEL_SIDE = {
      flex: 'none',
      width: 260,
      display: 'flex',
      flexDirection: 'column',
      minHeight: 0,
      overflowY: 'auto',
      borderLeft: '1px solid var(--dsw-alias-border-l2)',
    }
    const PANEL_LIST = {
      flex: 'none',
      maxHeight: 230,
      overflowY: 'auto',
      padding: 8,
      borderBottom: '1px solid var(--dsw-alias-border-l2)',
    }
    const LIST_ROW = {
      display: 'flex',
      alignItems: 'center',
      gap: 6,
      width: '100%',
      boxSizing: 'border-box',
      marginBottom: 3,
    }
    const ZOOM_INFO = {
      flex: 1,
      minHeight: 0,
      overflowY: 'auto',
      display: 'flex',
      flexDirection: 'column',
      gap: 8,
      padding: 14,
    }
    const ZOOM_INFO_TITLE = {
      fontSize: 11,
      fontWeight: 600,
      color: 'var(--dsw-alias-label-primary)',
    }
    const ZOOM_INFO_BODY = {
      fontSize: 11,
      lineHeight: 1.6,
      color: 'var(--dsw-alias-label-secondary)',
      wordBreak: 'break-word',
    }
    const ZOOM_INFO_HINT = {
      fontSize: 10,
      lineHeight: 1.5,
      color: 'var(--dsw-alias-label-secondary)',
      opacity: 0.75,
    }
    const ZOOM_SEG_ROW = {
      display: 'flex',
      gap: 4,
      padding: 3,
      borderRadius: 9,
      background: 'var(--dsw-alias-bg-layer-2)',
    }
    /** Whole-image caption under the box list, so the overlay works standalone. */
    const ZOOM_SUMMARY = {
      flex: 'none',
      padding: '8px 10px 10px',
      borderTop: '1px solid var(--dsw-alias-border-l2)',
    }
    const ZOOM_SUMMARY_AREA = {
      width: '100%',
      boxSizing: 'border-box',
      minHeight: 40,
      maxHeight: 240,
      resize: 'vertical',
      padding: '5px 7px',
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 11,
      lineHeight: 1.5,
      fontFamily: 'inherit',
      }
    /** Drag strip on the overlay side column's left edge. */
    const ZOOM_RESIZE_HANDLE = {
      position: 'absolute',
      left: 0,
      top: 0,
      bottom: 0,
      width: 7,
      zIndex: 3,
      cursor: 'col-resize',
      background: 'transparent',
      transition: 'background .15s ease',
    }

    /** Reference image + resolution controls, stated inline in the header row. */
    const ZOOM_TOOL_LABEL = {
      flex: 'none',
      fontSize: 10,
      color: 'var(--dsw-alias-label-secondary)',
    }

    /** Keep a dragged editor height inside what the panel can show. */
    function clampZoomHeight(value) {
      const n = Number(value)
      if (!Number.isFinite(n)) return 68
      return Math.min(240, Math.max(40, Math.round(n)))
    }

    /** Keep the overlay side column wide enough to read, narrow enough to leave the board room. */
    function clampZoomSide(value) {
      const n = Number(value)
      if (!Number.isFinite(n)) return 260
      return Math.min(480, Math.max(200, Math.round(n)))
    }

    /** Tick marks for one axis, spaced so around a dozen labels fit the canvas. */
    function buildRulerTicks(logical) {
      if (!logical) return []
      const steps = [10, 20, 25, 50, 100, 200, 250, 500, 1000]
      const step = steps.find((value) => value >= logical / 12) || 1000
      const ticks = []
      for (let value = 0; value <= logical; value += step) {
        ticks.push({ ratio: value / logical, label: value })
      }
      return ticks
    }

    /**
     * Ruler strips and layout guides drawn over one canvas wrapper.
     *
     * The host mounts it INSIDE the element whose rect is the picture, so every
     * position is relative CSS — no measuring, and ticks always point outwards.
     */
    function RulerLayer(props) {
      const width = props.width
      const height = props.height
      const [guideDraft, setGuideDraft] = useState(null)
      const wrapOf = () => (props.wrapRef ? props.wrapRef.current : null)

      const toLogical = (axis, event) => {
        const wrap = wrapOf()
        if (!wrap) return 0
        const rect = wrap.getBoundingClientRect()
        if (axis === 'h') {
          return Math.round(clamp(((event.clientY - rect.top) / Math.max(1, rect.height)) * height, 0, height))
        }
        return Math.round(clamp(((event.clientX - rect.left) / Math.max(1, rect.width)) * width, 0, width))
      }

      const insideBoard = (event) => {
        const wrap = wrapOf()
        if (!wrap) return false
        const rect = wrap.getBoundingClientRect()
        return (
          event.clientX >= rect.left &&
          event.clientX <= rect.right &&
          event.clientY >= rect.top &&
          event.clientY <= rect.bottom
        )
      }

      /** Pull a fresh guide out of a ruler; releasing outside the board cancels it. */
      const startGuide = (axis, event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        if (!wrapOf()) return
        setGuideDraft({ axis, pos: toLogical(axis, event) })
        const move = (e) => setGuideDraft({ axis, pos: toLogical(axis, e) })
        const up = (e) => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          window.removeEventListener('pointercancel', up)
          const pos = toLogical(axis, e)
          setGuideDraft(null)
          if (insideBoard(e) && props.onGuidesChange) {
            props.onGuidesChange([...(props.guides || []), { axis, pos }])
          }
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        window.addEventListener('pointercancel', up)
      }

      /** Move an existing guide; dragging it off the board removes it. */
      const dragGuide = (index, event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        const guide = (props.guides || [])[index]
        if (!wrapOf() || !guide) return
        setGuideDraft({ axis: guide.axis, pos: guide.pos })
        const move = (e) => setGuideDraft({ axis: guide.axis, pos: toLogical(guide.axis, e) })
        const up = (e) => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          window.removeEventListener('pointercancel', up)
          const pos = toLogical(guide.axis, e)
          setGuideDraft(null)
          if (!props.onGuidesChange) return
          const next = (props.guides || []).slice()
          if (insideBoard(e)) next[index] = { axis: guide.axis, pos }
          else next.splice(index, 1)
          props.onGuidesChange(next)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        window.addEventListener('pointercancel', up)
      }

      if (!props.rulerOn) return null

      return h(
        React.Fragment,
        null,
        h(
          'div',
          {
            style: {
              position: 'absolute',
              left: 0,
              top: -22,
              width: '100%',
              height: 22,
              pointerEvents: 'auto',
              cursor: 'row-resize',
              zIndex: 4,
            },
            title: '拖动拉出水平参考线',
            onPointerDown: (event) => startGuide('h', event),
          },
          ...buildRulerTicks(width).map((tick) =>
            h('div', {
              key: 'ruler-h-' + tick.label,
              style: {
                position: 'absolute',
                left: tick.ratio * 100 + '%',
                bottom: 0,
                width: 1,
                height: 5,
                background: 'var(--dsw-alias-label-secondary)',
                opacity: 0.45,
              },
            }),
          ),
          ...buildRulerTicks(width).map((tick) =>
            h(
              'span',
              {
                key: 'ruler-h-label-' + tick.label,
                style: {
                  position: 'absolute',
                  left: 'calc(' + tick.ratio * 100 + '% + 3px)',
                  bottom: 7,
                  fontSize: 10,
                  lineHeight: 1,
                  color: 'var(--dsw-alias-label-secondary)',
                  opacity: 0.7,
                  whiteSpace: 'nowrap',
                },
              },
              tick.label,
            ),
          ),
        ),
        h(
          'div',
          {
            style: {
              position: 'absolute',
              left: -22,
              top: 0,
              width: 22,
              height: '100%',
              pointerEvents: 'auto',
              cursor: 'col-resize',
              zIndex: 4,
            },
            title: '拖动拉出垂直参考线',
            onPointerDown: (event) => startGuide('v', event),
          },
          ...buildRulerTicks(height).map((tick) =>
            h('div', {
              key: 'ruler-v-' + tick.label,
              style: {
                position: 'absolute',
                top: tick.ratio * 100 + '%',
                right: 0,
                width: 5,
                height: 1,
                background: 'var(--dsw-alias-label-secondary)',
                opacity: 0.45,
              },
            }),
          ),
          ...buildRulerTicks(height).map((tick) =>
            h(
              'span',
              {
                key: 'ruler-v-label-' + tick.label,
                style: {
                  position: 'absolute',
                  top: 'calc(' + tick.ratio * 100 + '% - 4px)',
                  right: 7,
                  fontSize: 10,
                  lineHeight: 1,
                  color: 'var(--dsw-alias-label-secondary)',
                  opacity: 0.7,
                  whiteSpace: 'nowrap',
                  textAlign: 'right',
                },
              },
              tick.label,
            ),
          ),
        ),
        ...(props.guides || []).map((guide, index) =>
          h(
            'div',
            {
              key: 'guide-' + index,
              style: {
                position: 'absolute',
                ...(guide.axis === 'h'
                  ? {
                      left: 0,
                      width: '100%',
                      top: 'calc(' + (guide.pos / Math.max(1, height)) * 100 + '% - 4px)',
                      height: 8,
                    }
                  : {
                      top: 0,
                      height: '100%',
                      left: 'calc(' + (guide.pos / Math.max(1, width)) * 100 + '% - 4px)',
                      width: 8,
                    }),
                zIndex: 5,
                pointerEvents: 'auto',
                cursor: guide.axis === 'h' ? 'row-resize' : 'col-resize',
              },
              title: '拖动移动参考线，拖出画布删除',
              onPointerDown: (event) => dragGuide(index, event),
            },
            h('div', {
              style:
                guide.axis === 'h'
                  ? {
                      position: 'absolute',
                      left: 0,
                      right: 0,
                      top: 3,
                      height: 1,
                      background: 'var(--dsw-alias-state-business-primary)',
                      opacity: 0.9,
                    }
                  : {
                      position: 'absolute',
                      top: 0,
                      bottom: 0,
                      left: 3,
                      width: 1,
                      background: 'var(--dsw-alias-state-business-primary)',
                      opacity: 0.9,
                    },
            }),
          ),
        ),
        guideDraft
          ? h('div', {
              style: {
                position: 'absolute',
                ...(guideDraft.axis === 'h'
                  ? {
                      left: 0,
                      right: 0,
                      top: (guideDraft.pos / Math.max(1, height)) * 100 + '%',
                      height: 1,
                    }
                  : {
                      top: 0,
                      bottom: 0,
                      left: (guideDraft.pos / Math.max(1, width)) * 100 + '%',
                      width: 1,
                    }),
                background: 'var(--dsw-alias-state-business-primary)',
                opacity: 0.6,
                zIndex: 6,
                pointerEvents: 'none',
              },
            })
          : null,
      )
    }

    const MODAL_BACKDROP = {
      position: 'fixed',
      inset: 0,
      zIndex: 60,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 16,
      background: 'rgba(0, 0, 0, 0.45)',
    }
    const MODAL_PANEL = {
      width: 380,
      maxWidth: 'calc(100vw - 32px)',
      // No overflow clipping: the dropdown menus open beyond this panel and must
      // not be cut off by it.
      overflow: 'visible',
      boxSizing: 'border-box',
      padding: 16,
      borderRadius: 12,
      background: 'var(--dsw-alias-bg-base)',
      color: 'var(--dsw-alias-label-primary)',
      border: '1px solid var(--dsw-alias-border-l2)',
      boxShadow: '0 18px 48px rgba(0, 0, 0, 0.4)',
    }

    // ------------------------------------------------------------ 生成设置面板
    // 样式集中在这里，颜色全部走 token（深色主题自动适配），由 ensureBaseStyle() 注入。
    const SETTINGS_CSS = [
      '.dshComfySetBackdrop{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.42);backdrop-filter:blur(3px);animation:dshComfySetBdIn .2s ease both}',
      '.dshComfySetBackdrop.is-closing{animation:dshComfySetBdOut .16s ease-out both}',
      '@keyframes dshComfySetBdIn{from{opacity:0}to{opacity:1}}',
      '@keyframes dshComfySetBdOut{from{opacity:1}to{opacity:0}}',
      '@keyframes dshComfySetFade{from{opacity:0}to{opacity:1}}',
      '.dshComfySetSheet{position:relative;width:960px;max-width:calc(100vw - 32px);max-height:calc(100vh - 32px);display:flex;flex-direction:column;overflow:hidden;border-radius:16px;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);box-shadow:0 0 0 1px rgba(0,0,0,.03),0 24px 64px -12px rgba(0,0,0,.32);animation:dshComfySetIn .24s cubic-bezier(.23,1,.32,1) both}',
      '.dshComfySetBackdrop.is-closing .dshComfySetSheet{animation:dshComfySetOut .16s ease-out both}',
      '@keyframes dshComfySetIn{from{opacity:0;transform:translateY(8px) scale(.98)}to{opacity:1;transform:none}}',
      '@keyframes dshComfySetOut{from{opacity:1;transform:none}to{opacity:0;transform:translateY(6px) scale(.98)}}',
      '.dshComfySetHead{display:flex;align-items:flex-start;gap:12px;padding:14px 16px 10px}',
      '.dshComfySetIco{flex:none;width:36px;height:36px;border-radius:10px;display:flex;align-items:center;justify-content:center;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary)}',
      '.dshComfySetIco svg{width:18px;height:18px}',
      '.dshComfySetTitle{font-size:15px;font-weight:600;line-height:1.35}',
      '.dshComfySetSub{margin-top:2px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.dshComfySetX{margin-left:auto;flex:none;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background .14s ease,color .14s ease,transform .1s ease}',
      '.dshComfySetX:active{transform:scale(.97)}',
      '.dshComfySetX:focus-visible,.dshComfySetBtn:focus-visible,.dshComfySetHandle:focus-visible,.dshComfySetIconBtn:focus-visible,.dshComfySetCtl:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
      '.dshComfySetBody{flex:1;min-height:0;overflow-y:auto;padding:4px 16px 16px;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px;align-items:stretch;scrollbar-width:thin;scrollbar-color:rgba(0,0,0,.22) transparent}',
      '.dshComfySetCard{display:flex;flex-direction:column;min-width:0;padding:10px;border-radius:12px;background:var(--dsw-alias-bg-layer-1)}',
      '.dshComfySetCard.is-sampling{grid-column:1 / -1;justify-self:center;width:min(100%,780px);padding:10px 12px}',
      '.dshComfySetCardHead{display:flex;align-items:center;gap:8px;height:28px;margin-bottom:8px}',
      '.dshComfySetCardHead h3{margin:0;font-size:12px;font-weight:600}',
      '.dshComfySetCount{display:inline-block;font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;transition:transform .18s cubic-bezier(.23,1,.32,1)}',
      '.dshComfySetCount.is-bump{transform:scale(1.16)}',
      '.dshComfySetAct{margin-left:auto;display:flex;align-items:center;gap:6px}',
      '.dshComfySetSubrow{display:flex;align-items:center;min-height:26px;margin-bottom:10px}',
      '.dshComfySetHint{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.dshComfySetCtl{height:32px;width:100%;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:12.5px;transition:border-color .14s ease,box-shadow .14s ease}',
      '.dshComfySetCtl:focus{border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);outline:none}',
      '.dshComfySetNum{font-variant-numeric:tabular-nums;text-align:right}',
      '.dshComfySetFieldRow{display:flex;align-items:center;gap:10px}',
      '.dshComfySetFieldRow+.dshComfySetFieldRow{margin-top:8px}',
      '.dshComfySetFieldRow>span:first-child{flex:none;width:44px;font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.dshComfySetStatus{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary);transition:color .2s ease}',
      '.dshComfySetStatus .dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary);flex:none;transition:background .2s ease}',
      '.dshComfySetStatus.is-bad{color:var(--dsw-alias-state-error-primary)}',
      '.dshComfySetStatus.is-bad .dot{background:var(--dsw-alias-state-error-primary)}',
      '.dshComfySetSwap{transition:opacity .14s ease,filter .14s ease}',
      '.dshComfySetSwap.is-swapping{opacity:0;filter:blur(2px)}',
      '.dshComfySetSamplingRow{display:flex;align-items:center;gap:14px}',
      '.dshComfySetSamplingRow h3{margin:0;flex:none;font-size:12px;font-weight:600}',
      '.dshComfySetInline{display:flex;align-items:center;gap:6px;min-width:0}',
      '.dshComfySetInline>span:first-child{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.dshComfySetInline .dshComfySetNum{width:76px;flex:none}',
      '.dshComfySetInline.is-grow{flex:1}',
      '.dshComfySetBtn{height:32px;padding:0 14px;display:inline-flex;align-items:center;gap:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap;transition:background .14s ease,border-color .14s ease,transform .1s ease,color .14s ease}',
      '.dshComfySetBtn:disabled{opacity:.5;cursor:default}',
      '.dshComfySetBtn.is-sm{height:28px;padding:0 10px;font-size:11.5px;border-radius:7px}',
      '.dshComfySetBtn.is-block{width:100%;justify-content:center;margin-top:auto}',
      '.dshComfySetBtn.is-ghost{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary)}',
      '.dshComfySetBtn.is-primary{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dshcomfy-on-brand, #ffffff);font-weight:600}',
      '.dshComfySetBtn:active:not(:disabled){transform:scale(.97)}',
      '.dshComfySetBtn.is-done{color:var(--dsw-alias-state-success-primary)}',
      '.dshComfySetIcoSwap{position:relative;width:14px;height:14px;flex:none}',
      '.dshComfySetIcoSwap>span{position:absolute;inset:0;display:flex;transition:opacity .18s ease,transform .22s cubic-bezier(.23,1,.32,1),filter .18s ease}',
      '.dshComfySetIcoSwap .is-check{opacity:0;transform:scale(.6);filter:blur(2px)}',
      '.dshComfySetBtn.is-done .dshComfySetIcoSwap .is-reset{opacity:0;transform:scale(.6);filter:blur(2px)}',
      '.dshComfySetBtn.is-done .dshComfySetIcoSwap .is-check{opacity:1;transform:none;filter:none}',
      '.dshComfySetLoras{display:flex;flex-direction:column;gap:6px;max-height:186px;overflow-y:auto;padding:0 2px;margin:0 -2px;scrollbar-width:thin;scrollbar-color:rgba(0,0,0,.22) transparent}',
      '.dshComfySetLoras.has-top{-webkit-mask-image:linear-gradient(to bottom,transparent 0,#000 22px);mask-image:linear-gradient(to bottom,transparent 0,#000 22px)}',
      '.dshComfySetLoras.has-bottom{-webkit-mask-image:linear-gradient(to top,transparent 0,#000 22px);mask-image:linear-gradient(to up,transparent 0,#000 22px)}',
      '.dshComfySetLoras.has-top.has-bottom{-webkit-mask-image:linear-gradient(to bottom,transparent 0,#000 22px,#000 calc(100% - 22px),transparent 100%);mask-image:linear-gradient(to bottom,transparent 0,#000 22px,#000 calc(100% - 22px),transparent 100%)}',
      '.dshComfySetLoras.is-sorting,.dshComfySetLoras.is-sorting *{cursor:grabbing!important;user-select:none}',
      '.dshComfySetLoras.is-overflowing{overflow:visible}',
      '.dshComfySetLora{display:flex;align-items:center;gap:8px;height:42px;padding:0 8px;flex:none;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-base);transition:height .22s cubic-bezier(.23,1,.32,1),opacity .2s ease,transform .2s cubic-bezier(.23,1,.32,1),margin .22s cubic-bezier(.23,1,.32,1),border-color .14s ease,box-shadow .16s ease,background .14s ease}',
      '.dshComfySetLora.is-dragging{z-index:3;box-shadow:0 12px 30px rgba(0,0,0,.18);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,transparent);transition:box-shadow .16s ease,border-color .14s ease}',
      '.dshComfySetLora.is-leaving{height:0;opacity:0;transform:scale(.97);margin-top:-6px;padding-top:0;padding-bottom:0;border-width:0;overflow:hidden}',
      '.dshComfySetLora.is-entering{height:0;opacity:0;transform:translateY(8px);padding-top:0;padding-bottom:0;border-width:0;overflow:hidden}',
      '.dshComfySetIdx{flex:none;width:18px;height:18px;display:inline-flex;align-items:center;justify-content:center;border-radius:6px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary);font-size:10px;font-weight:600;font-variant-numeric:tabular-nums}',
      '.dshComfySetHandle,.dshComfySetIconBtn{flex:none;width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;opacity:.55;transition:background .14s ease,color .14s ease,opacity .14s ease,transform .1s ease}',
      '.dshComfySetLora:hover .dshComfySetHandle,.dshComfySetLora:hover .dshComfySetIconBtn,.dshComfySetHandle:focus-visible,.dshComfySetIconBtn:focus-visible{opacity:1}',
      '.dshComfySetHandle:active{cursor:grabbing;transform:scale(.96)}',
      '.dshComfySetIconBtn:active{transform:scale(.96)}',
      '.dshComfySetHandle{touch-action:none}',
      '.dshComfySetStrength{display:flex;align-items:center;gap:6px;flex:none}',
      '.dshComfySetStrength .dshComfySetNum{width:52px;flex:none;height:28px;padding:0 6px}',
      '.dshComfySetStrength input[type=range]{-webkit-appearance:none;appearance:none;width:64px;flex:none;height:4px;border-radius:2px;margin:0;cursor:pointer;background:linear-gradient(to right,var(--dsw-alias-state-business-primary) var(--pct,50%),var(--dsw-alias-bg-layer-2) var(--pct,50%))}',
      '.dshComfySetStrength input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);box-shadow:0 1px 3px rgba(0,0,0,.2);transition:transform .12s ease}',
      '.dshComfySetStrength input[type=range]:active::-webkit-slider-thumb{transform:scale(.94)}',
      '.dshComfySetStrength input[type=range]::-moz-range-thumb{width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2)}',
      '.dshComfySetEmpty{padding:14px;border:1px dashed var(--dsw-alias-border-l2);border-radius:10px;text-align:center;font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base);animation:dshComfySetFade .22s ease both}',
      '.dshComfySetFoot{display:flex;align-items:center;gap:8px;padding:10px 16px;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base)}',
      '.dshComfySetSpacer{flex:1}',
      '.dshComfySetFlash{animation:dshComfySetFlash .6s ease-out both}',
      '@keyframes dshComfySetFlash{0%{box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,transparent)}100%{box-shadow:0 0 0 3px transparent}}',
      '@media (hover:hover) and (pointer:fine){',
      '.dshComfySetX:hover{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
      '.dshComfySetCtl:hover{border-color:var(--dsw-alias-border-l1)}',
      '.dshComfySetBtn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}',
      '.dshComfySetBtn.is-ghost:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.dshComfySetBtn.is-primary:hover:not(:disabled){background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dshcomfy-on-brand, #ffffff);filter:brightness(1.08)}',
      '.dshComfySetLora:hover{border-color:var(--dsw-alias-border-l2);box-shadow:0 4px 14px rgba(0,0,0,.08)}',
      '.dshComfySetHandle:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.dshComfySetIconBtn:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);color:var(--dsw-alias-state-error-primary)}',
      '.dshComfySetStrength input[type=range]::-webkit-slider-thumb:hover{transform:scale(1.15)}',
      '}',
      '@media (max-width:1000px){.dshComfySetSheet{width:560px}.dshComfySetBody{grid-template-columns:minmax(0,1fr)}.dshComfySetCard.is-sampling{width:auto}.dshComfySetSamplingRow{flex-wrap:wrap}.dshComfySetInline.is-grow{flex:1 1 40%}}',
      '@media (prefers-reduced-motion:reduce){',
      '.dshComfySetSheet,.dshComfySetEmpty{animation:none}',
      '.dshComfySetBackdrop.is-closing,.dshComfySetBackdrop.is-closing .dshComfySetSheet{animation:dshComfySetBdOut .12s ease both}',
      '.dshComfySetLora,.dshComfySetBtn,.dshComfySetX,.dshComfySetHandle,.dshComfySetIconBtn,.dshComfySetCount,.dshComfySetStatus,.dshComfySetStatus .dot,.dshComfySetSwap,.dshComfySetIcoSwap>span{transition:none}',
      '.dshComfySetFlash{animation:none}',
      '}',
    ].join('')

    /** True when the OS asks for less motion; read once per mount. */
    function useReducedMotion() {
      const [reduced] = useState(() =>
        typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
          : false,
      )
      return reduced
    }

    /** Text that fades in from a blur when it changes, so a value swap is not a hard cut. */
    function SwapText(props) {
      const ref = useRef(null)
      const prev = useRef(props.text)
      useEffect(() => {
        const node = ref.current
        if (prev.current === props.text) return
        prev.current = props.text
        if (!node || props.reduced) return
        node.classList.add('is-swapping')
        requestAnimationFrame(() => requestAnimationFrame(() => node.classList.remove('is-swapping')))
      }, [props.text])
      return h('span', { ref, className: props.className, style: props.style }, props.text)
    }

    /** Number input that lets you type "0." without the value snapping back to "0". */
    function NumberField(props) {
      const [draft, setDraft] = useState(null)
      return h(
        'input',
        Object.assign(
          {
            type: 'number',
            min: props.min,
            max: props.max,
            step: props.step,
            value: draft !== null ? draft : String(props.value),
            onChange: (event) => {
              const raw = event.target.value
              setDraft(raw)
              const next = Number(raw)
              if (raw !== '' && Number.isFinite(next)) props.onCommit(Math.min(props.max, Math.max(props.min, next)))
            },
            onBlur: () => setDraft(null),
          },
          props.inputProps || {},
        ),
      )
    }

    /**
     * Model + LoRA picker, shared by the canvas tab, the zoom overlay, the workspace
     * and the comic bench. Layout: models on the left, LoRA on the right, sampling
     * in one row underneath. LoRA rows drag to reorder (pointer events + FLIP).
     */
    function ModelSettingsDialog(props) {
      ensureBaseStyle()
      const [options, setOptions] = useState(null)
      const [samplerChoices, setSamplerChoices] = useState(null)
      const models = props.models || {}
      const night = Boolean(props.night)
      const open = Boolean(props.open)
      const reduced = useReducedMotion()
      const loras = Array.isArray(models.loras) ? models.loras : []
      const sampling = models.sampling || {}
      const MAX_LORAS = 4
      const [dragging, setDragging] = useState(false)
      const [draggingId, setDraggingId] = useState(null)
      const [leavingId, setLeavingId] = useState(null)
      const [enteringId, setEnteringId] = useState(null)
      const [bump, setBump] = useState(false)
      const [mask, setMask] = useState('')
      const [flash, setFlash] = useState(false)
      const [resetDone, setResetDone] = useState(false)
      const listRef = useRef(null)
      const rowRefs = useRef({})
      const idsRef = useRef([])
      const idSeq = useRef(0)
      const flipRef = useRef(null)
      const dragRef = useRef(null)
      const lorasRef = useRef(loras)
      lorasRef.current = loras

      // Stable ids so a reordered row keeps its DOM node (and its drag state).
      if (idsRef.current.length < loras.length) {
        while (idsRef.current.length < loras.length) idsRef.current.push('lora-' + idSeq.current++)
      } else if (idsRef.current.length > loras.length) {
        idsRef.current.length = loras.length
      }
      const ids = idsRef.current

      useEffect(() => {
        if (!open || options) return undefined
        let alive = true
        fetch('/plugin/comfy-canvas/model-options', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (alive && data && data.ok) setOptions(data)
          })
          .catch(() => {
            // The pickers still show whatever is stored.
          })
        return () => {
          alive = false
        }
      }, [open, options])

      useEffect(() => {
        if (!open || samplerChoices) return undefined
        let alive = true
        fetch('/plugin/comfy-status/sampler-options', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (alive && data && Array.isArray(data.samplers) && data.samplers.length > 0) {
              setSamplerChoices(data)
            }
          })
          .catch(() => {
            // Keep the stored values; the dropdowns still show them.
          })
        return () => {
          alive = false
        }
      }, [open, samplerChoices])

      // The dialog keeps rendering through its exit animation; the parent only
      // flips `open`, so closing stays smooth instead of snapping away.
      const [visible, setVisible] = useState(open)
      const [closing, setClosing] = useState(false)
      const visibleRef = useRef(open)
      useEffect(() => {
        if (open) {
          visibleRef.current = true
          setVisible(true)
          setClosing(false)
          return undefined
        }
        if (!visibleRef.current) return undefined
        setClosing(true)
        const timer = setTimeout(() => {
          visibleRef.current = false
          setVisible(false)
          setClosing(false)
        }, 170)
        return () => clearTimeout(timer)
      }, [open])

      // Esc closes the panel; while a drag is in flight Esc belongs to the drag.
      useEscape(open && !dragging, props.onClose)

      const update = (patch) => {
        if (props.onChange) props.onChange(Object.assign({}, models, patch))
      }
      const setSampling = (patch) => update({ sampling: Object.assign({}, sampling, patch) })

      // A stored value the list does not carry stays selectable and visible, so the
      // trigger never blanks out a model that is set but not installed.
      const withStored = (list, value, suffix) => {
        const items = list.map((entry) => ({ value: entry, label: entry }))
        if (value && list.indexOf(value) < 0) items.unshift({ value, label: value + (suffix || '') })
        return items
      }

      // ---------------------------------------------------------------- LoRA 排序
      const capture = () => {
        const map = new Map()
        for (const id of idsRef.current) {
          const node = rowRefs.current[id]
          if (node) map.set(id, node.getBoundingClientRect())
        }
        return map
      }
      const reorder = (from, to, instant) => {
        const list = lorasRef.current
        if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return
        flipRef.current = { before: capture(), instant: Boolean(instant) }
        const next = list.slice()
        const [moved] = next.splice(from, 1)
        next.splice(to, 0, moved)
        const nextIds = idsRef.current.slice()
        const [movedId] = nextIds.splice(from, 1)
        nextIds.splice(to, 0, movedId)
        idsRef.current = nextIds
        update({ loras: next })
      }
      // FLIP: the rows that changed slot slide from where they were to where they are.
      useLayoutEffect(() => {
        const flip = flipRef.current
        if (!flip) return
        flipRef.current = null
        const drag = dragRef.current
        for (const [id, rect] of flip.before) {
          const node = rowRefs.current[id]
          if (!node) continue
          const now = node.getBoundingClientRect()
          if (drag && drag.id === id) {
            // The dragged row moved slot: recompute so it stays under the pointer.
            drag.ty = drag.lastY - drag.grab - (now.top - drag.ty)
            node.style.transform = 'translateY(' + drag.ty + 'px) scale(1.02)'
            continue
          }
          if (flip.instant || reduced) continue
          const dx = rect.left - now.left
          const dy = rect.top - now.top
          if (!dx && !dy) continue
          node.animate(
            [{ transform: 'translate(' + dx + 'px,' + dy + 'px)' }, { transform: 'none' }],
            { duration: 240, easing: 'cubic-bezier(.23,1,.32,1)' },
          )
        }
      })

      const onHandleDown = (event, index, id) => {
        if (event.button !== 0) return
        const node = rowRefs.current[id]
        const list = listRef.current
        if (!node || !list) return
        const rect = node.getBoundingClientRect()
        dragRef.current = {
          id,
          index,
          startIndex: index,
          startY: event.clientY,
          lastY: event.clientY,
          grab: event.clientY - rect.top,
          ty: 0,
          moved: false,
          maxScroll: Math.max(0, list.scrollHeight - list.clientHeight),
        }
        try {
          node.setPointerCapture(event.pointerId)
        } catch (error) {
          // Synthetic pointer: capture is not available, the listeners still work.
        }
        setDragging(true)
        setDraggingId(id)
        if (reduced) {
          node.style.transform = 'scale(1.02)'
        } else {
          node.style.transition = 'transform .12s ease-out'
          node.style.transform = 'scale(1.02)'
        }
        event.preventDefault()
      }

      const onRowMove = (event) => {
        const drag = dragRef.current
        if (!drag) return
        const node = rowRefs.current[drag.id]
        const list = listRef.current
        if (!node || !list) return
        drag.lastY = event.clientY
        if (!drag.moved) {
          if (Math.abs(event.clientY - drag.startY) < 3) return
          drag.moved = true
          node.style.transition = 'none'
        }
        const listRect = list.getBoundingClientRect()
        const edge = 30
        if (event.clientY < listRect.top + edge) {
          list.scrollTop = Math.max(0, list.scrollTop - Math.min(14, (listRect.top + edge - event.clientY) / 2))
        } else if (event.clientY > listRect.bottom - edge) {
          list.scrollTop = Math.min(drag.maxScroll, list.scrollTop + Math.min(14, (event.clientY - (listRect.bottom - edge)) / 2))
        }
        // The slot depends on the pointer only, never on the current order, so the
        // row cannot flip back and forth around a boundary.
        const first = list.querySelector('.dshComfySetLora')
        const pitch = first ? first.getBoundingClientRect().height + 6 : 48
        const slotTop = event.clientY - drag.grab - listRect.top + list.scrollTop
        const count = lorasRef.current.length
        const want = Math.max(0, Math.min(count - 1, Math.round(slotTop / pitch)))
        if (want !== drag.index) {
          reorder(drag.index, want)
          drag.index = want
        }
        drag.ty = event.clientY - drag.grab - (node.getBoundingClientRect().top - drag.ty)
        node.style.transform = 'translateY(' + drag.ty + 'px) scale(1.02)'
      }

      const endDrag = (cancel) => {
        const drag = dragRef.current
        if (!drag) return
        dragRef.current = null
        const node = rowRefs.current[drag.id]
        if (node) {
          node.style.transition = 'transform .2s cubic-bezier(.23,1,.32,1)'
          node.style.transform = ''
          setTimeout(() => {
            node.style.transition = ''
          }, 220)
        }
        setDragging(false)
        setDraggingId(null)
        if (cancel && drag.index !== drag.startIndex) reorder(drag.index, drag.startIndex)
      }

      useEffect(() => {
        if (!dragging) return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          endDrag(true)
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [dragging])

      // Keyboard reorder: focus the handle, then ↑ / ↓. No animation: keyboard
      // actions are repeated, motion would only make them feel slow.
      const onRowKey = (event, index, id) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        event.preventDefault()
        const to = event.key === 'ArrowUp' ? index - 1 : index + 1
        if (to < 0 || to >= lorasRef.current.length) return
        reorder(index, to, true)
        requestAnimationFrame(() => {
          const node = rowRefs.current[id]
          const handle = node && node.querySelector('.dshComfySetHandle')
          if (handle) handle.focus()
        })
      }

      const addLora = () => {
        if (lorasRef.current.length >= MAX_LORAS) return
        const id = 'lora-' + idSeq.current++
        idsRef.current = idsRef.current.concat([id])
        setEnteringId(id)
        update({ loras: lorasRef.current.concat([{ name: '', strength: 1 }]) })
        requestAnimationFrame(() => requestAnimationFrame(() => setEnteringId(null)))
        setTimeout(() => {
          const node = rowRefs.current[id]
          if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' })
        }, 240)
      }

      const removeLora = (index) => {
        const id = idsRef.current[index]
        const commit = () => {
          const list = lorasRef.current
          const next = list.slice()
          next.splice(index, 1)
          const nextIds = idsRef.current.slice()
          nextIds.splice(index, 1)
          idsRef.current = nextIds
          flipRef.current = { before: capture(), instant: false, skip: id }
          setLeavingId(null)
          update({ loras: next })
        }
        if (reduced) {
          commit()
          return
        }
        setLeavingId(id)
        setTimeout(commit, 220)
      }

      const firstCount = useRef(true)
      useEffect(() => {
        if (firstCount.current) {
          firstCount.current = false
          return undefined
        }
        setBump(true)
        const timer = setTimeout(() => setBump(false), 180)
        return () => clearTimeout(timer)
      }, [loras.length])

      const syncMask = () => {
        const list = listRef.current
        if (!list) return
        const max = list.scrollHeight - list.clientHeight
        const next = (list.scrollTop > 2 ? 't' : '') + (list.scrollTop < max - 2 ? 'b' : '')
        setMask((current) => (current === next ? current : next))
      }
      useEffect(() => {
        syncMask()
      }, [loras.length, visible])

      const setStrength = (index, value) => {
        const next = lorasRef.current.slice()
        next[index] = Object.assign({}, next[index], { strength: value })
        update({ loras: next })
      }

      // ---------------------------------------------------------------- 模型
      const modelRows = [
        ['unet', 'UNET'],
        ['clip', 'CLIP'],
        ['vae', 'VAE'],
      ]
      const picked = modelRows.filter(([key]) => models[key]).length
      const missing = modelRows.filter(([key]) => {
        const list = (options && options[key]) || []
        const value = models[key]
        return list.length > 0 && value && list.indexOf(value) < 0
      }).length
      const statusText =
        picked === 0
          ? '还没有选择模型'
          : missing > 0
            ? missing + ' 个模型未安装，提交时会被拦下'
            : picked + ' 个模型均已安装'

      const readReference = () => {
        const meta = props.referenceMeta
        if (!meta || !Array.isArray(meta.models)) return
        const next = Object.assign({}, models)
        meta.models.forEach((entry) => {
          const role = String(entry.role || '').toLowerCase()
          if (role === 'unet') next.unet = entry.name
          else if (role === 'clip') next.clip = entry.name
          else if (role === 'vae') next.vae = entry.name
        })
        next.loras = meta.models
          .filter((entry) => entry.role === 'LoRA')
          .slice(0, MAX_LORAS)
          .map((entry) => ({
            name: entry.name,
            strength: typeof entry.strength === 'number' ? entry.strength : 1,
          }))
        update(next)
      }

      const resetAll = () => {
        if (props.onChange) props.onChange(Object.assign({}, DEFAULT_CANVAS_MODELS))
        setFlash(true)
        setTimeout(() => setFlash(false), 650)
        setResetDone(true)
        setTimeout(() => setResetDone(false), 1600)
      }

      if (!visible) return null

      const modelDropdown = (key, label) =>
        h(
          'div',
          { className: 'dshComfySetFieldRow' },
          h('span', null, label),
          h(Dropdown, {
            title: label + ' 模型',
            placeholder: '选择模型',
            value: models[key] || '',
            options: withStored((options && options[key]) || [], models[key], '（未安装）'),
            onPick: (next) => update({ [key]: next }),
            dark: night,
            search: true,
            count: true,
            check: true,
            chevron: true,
            boxStyle: { flex: 1, minWidth: 0 },
            triggerClassName: flash ? 'dshComfySetFlash' : undefined,
            triggerStyle: {
              height: 32,
              minHeight: 32,
              fontSize: 12.5,
              padding: '0 10px',
              borderRadius: 8,
              background: 'var(--dsw-alias-bg-base)',
            },
            rowStyle: { fontSize: 12, padding: '7px 8px' },
          }),
        )

      const loraRows = loras.map((entry, index) => {
        const id = ids[index]
        const strength = Number.isFinite(Number(entry.strength)) ? Number(entry.strength) : 1
        const pct = Math.max(0, Math.min(100, (strength / 2) * 100))
        return h(
          'div',
          {
            key: id,
            ref: (node) => {
              if (node) rowRefs.current[id] = node
              else delete rowRefs.current[id]
            },
            className:
              'dshComfySetLora' +
              (draggingId === id ? ' is-dragging' : '') +
              (leavingId === id ? ' is-leaving' : '') +
              (enteringId === id ? ' is-entering' : ''),
            onPointerMove: onRowMove,
            onPointerUp: () => endDrag(false),
            onPointerCancel: () => endDrag(true),
          },
          h('span', { className: 'dshComfySetIdx' }, String(index + 1)),
          h(
            'button',
            {
              type: 'button',
              className: 'dshComfySetHandle',
              title: '拖动调整顺序（聚焦后按 ↑ / ↓）',
              'aria-label': '调整 LoRA ' + (index + 1) + ' 的顺序（↑ / ↓）',
              onPointerDown: (event) => onHandleDown(event, index, id),
              onKeyDown: (event) => onRowKey(event, index, id),
            },
            h(Icon, { name: 'grip-vertical', size: 14 }),
          ),
          h(
            'div',
            { style: { flex: 1, minWidth: 0 } },
            h(Dropdown, {
              title: 'LoRA ' + (index + 1),
              placeholder: '选择 LoRA',
              value: entry.name || '',
              options: withStored((options && options.lora) || [], entry.name, '（未安装）'),
              onPick: (next) => {
                const copy = lorasRef.current.slice()
                copy[index] = Object.assign({}, copy[index], { name: next })
                update({ loras: copy })
              },
              dark: night,
              search: true,
              count: true,
              check: true,
              chevron: true,
              boxStyle: { flex: 1, minWidth: 0 },
              triggerStyle: {
                height: 28,
                minHeight: 28,
                fontSize: 12,
                padding: '0 8px',
                borderRadius: 7,
                background: 'var(--dsw-alias-bg-base)',
              },
              rowStyle: { fontSize: 12, padding: '7px 8px' },
            }),
          ),
          h(
            'div',
            { className: 'dshComfySetStrength' },
            h('input', {
              type: 'range',
              min: 0,
              max: 2,
              step: 0.05,
              value: strength,
              'aria-label': 'LoRA ' + (index + 1) + ' 强度',
              style: { '--pct': pct + '%' },
              onChange: (event) => setStrength(index, Number(event.target.value)),
            }),
            h(NumberField, {
              min: 0,
              max: 2,
              step: 0.05,
              value: strength,
              onCommit: (next) => setStrength(index, next),
              inputProps: {
                className: 'dshComfySetCtl dshComfySetNum' + (flash ? ' dshComfySetFlash' : ''),
                title: 'LoRA 强度（0–2）',
                'aria-label': 'LoRA ' + (index + 1) + ' 强度数值',
              },
            }),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dshComfySetIconBtn',
              title: '移除这个 LoRA',
              'aria-label': '移除 LoRA ' + (index + 1),
              onClick: () => removeLora(index),
            },
            h(Icon, { name: 'trash-2', size: 14 }),
          ),
        )
      })

      const samplingDropdown = (key, label, list, fallback) =>
        h(
          'label',
          { className: 'dshComfySetInline is-grow' },
          h('span', null, label),
          h(Dropdown, {
            title: label,
            placeholder: fallback,
            value: sampling[key] || '',
            options: withStored(list, sampling[key], '（当前值）'),
            onPick: (next) => setSampling({ [key]: next }),
            dark: night,
            chevron: true,
            boxStyle: { flex: 1, minWidth: 0 },
            triggerClassName: flash ? 'dshComfySetFlash' : undefined,
            triggerStyle: {
              height: 32,
              minHeight: 32,
              fontSize: 12.5,
              padding: '0 10px',
              borderRadius: 8,
              background: 'var(--dsw-alias-bg-base)',
            },
            rowStyle: { fontSize: 12, padding: '7px 8px' },
          }),
        )

      return h(
        'div',
        {
          className: 'dshComfySetBackdrop' + (closing ? ' is-closing' : ''),
          onClick: (event) => {
            if (event.target === event.currentTarget) props.onClose()
          },
        },
        h(
          'div',
          {
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': '生成设置',
            className: 'dshComfySetSheet ' + (night ? 'dshComfySurface-dark' : 'dshComfySurface-light'),
            onClick: (event) => event.stopPropagation(),
          },
          h(
            'div',
            { className: 'dshComfySetHead' },
            h('span', { className: 'dshComfySetIco', 'aria-hidden': true }, h(Icon, { name: 'sliders-horizontal', size: 18 })),
            h(
              'div',
              null,
              h('div', { className: 'dshComfySetTitle' }, '生成设置'),
              h('div', { className: 'dshComfySetSub' }, '只影响画板的快速生成。'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dshComfySetX',
                title: '关闭（Esc）',
                'aria-label': '关闭（Esc）',
                onClick: props.onClose,
              },
              h(Icon, { name: 'x', size: 14 }),
            ),
          ),
          h(
            'div',
            { className: 'dshComfySetBody' },
            h(
              'section',
              { className: 'dshComfySetCard' },
              h('div', { className: 'dshComfySetCardHead' }, h('h3', null, '模型')),
              h(
                'div',
                { className: 'dshComfySetSubrow' },
                h(
                  'div',
                  { className: 'dshComfySetStatus' + (missing > 0 ? ' is-bad' : '') },
                  h('span', { className: 'dot' }),
                  h(SwapText, { className: 'dshComfySetSwap', text: statusText, reduced }),
                ),
              ),
              modelDropdown('unet', 'UNET'),
              modelDropdown('clip', 'CLIP'),
              modelDropdown('vae', 'VAE'),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dshComfySetBtn is-sm is-block',
                  disabled: !props.referenceMeta,
                  title: props.referenceMeta ? '用参考图的生成参数填写模型与 LoRA' : '当前没有参考图',
                  onClick: readReference,
                },
                props.referenceMeta ? '读取参考图' : '读取参考图（先选参考图）',
              ),
            ),
            h(
              'section',
              { className: 'dshComfySetCard' },
              h(
                'div',
                { className: 'dshComfySetCardHead' },
                h('h3', null, 'LoRA'),
                h('span', { className: 'dshComfySetCount' + (bump ? ' is-bump' : '') }, loras.length + ' / ' + MAX_LORAS),
                h(
                  'span',
                  { className: 'dshComfySetAct' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dshComfySetBtn is-sm',
                      disabled: loras.length >= MAX_LORAS,
                      onClick: addLora,
                    },
                    h(Icon, { name: 'plus', size: 13 }),
                    '添加 LoRA',
                  ),
                ),
              ),
              h(
                'div',
                { className: 'dshComfySetSubrow' },
                h('div', { className: 'dshComfySetHint' }, '顺序即串联顺序：UNET → 1 → 2 → … → 采样器'),
              ),
              h(
                'div',
                {
                  ref: listRef,
                  className:
                    'dshComfySetLoras' +
                    (mask.indexOf('t') >= 0 ? ' has-top' : '') +
                    (mask.indexOf('b') >= 0 ? ' has-bottom' : '') +
                    (dragging ? ' is-sorting' : '') +
                    (dragging && !mask ? ' is-overflowing' : ''),
                  onScroll: syncMask,
                },
                loras.length === 0
                  ? h('div', { className: 'dshComfySetEmpty' }, '还没有 LoRA：点右上角「添加 LoRA」')
                  : loraRows,
              ),
            ),
            h(
              'section',
              { className: 'dshComfySetCard is-sampling' },
              h(
                'div',
                { className: 'dshComfySetSamplingRow' },
                h('h3', null, '采样'),
                h(
                  'label',
                  { className: 'dshComfySetInline' },
                  h('span', null, '步数'),
                  h(NumberField, {
                    min: 1,
                    max: 100,
                    step: 1,
                    value: Number.isFinite(sampling.steps) ? sampling.steps : 16,
                    onCommit: (next) => setSampling({ steps: next }),
                    inputProps: {
                      className: 'dshComfySetCtl dshComfySetNum' + (flash ? ' dshComfySetFlash' : ''),
                      'aria-label': '步数',
                    },
                  }),
                ),
                h(
                  'label',
                  { className: 'dshComfySetInline' },
                  h('span', null, 'CFG'),
                  h(NumberField, {
                    min: 0,
                    max: 30,
                    step: 0.1,
                    value: Number.isFinite(sampling.cfg) ? sampling.cfg : 1,
                    onCommit: (next) => setSampling({ cfg: next }),
                    inputProps: {
                      className: 'dshComfySetCtl dshComfySetNum' + (flash ? ' dshComfySetFlash' : ''),
                      'aria-label': 'CFG',
                    },
                  }),
                ),
                samplingDropdown('sampler', '采样器', (samplerChoices && samplerChoices.samplers) || [], sampling.sampler || '采样器'),
                samplingDropdown('scheduler', '调度', (samplerChoices && samplerChoices.schedulers) || [], sampling.scheduler || '调度'),
              ),
            ),
          ),
          h(
            'div',
            { className: 'dshComfySetFoot' },
            h(
              'button',
              {
                type: 'button',
                className: 'dshComfySetBtn is-ghost' + (resetDone ? ' is-done' : ''),
                onClick: resetAll,
              },
              h(
                'span',
                { className: 'dshComfySetIcoSwap', 'aria-hidden': true },
                h('span', { className: 'is-reset' }, h(Icon, { name: 'rotate-ccw', size: 14 })),
                h('span', { className: 'is-check' }, h(Icon, { name: 'check', size: 14 })),
              ),
              resetDone ? '已恢复默认' : '恢复默认',
            ),
            h('span', { className: 'dshComfySetSpacer' }),
            h('button', { type: 'button', className: 'dshComfySetBtn is-primary', onClick: props.onClose }, '完成'),
          ),
        ),
      )
    }
    const ZOOM_CHECK_ROW = {
      display: 'flex',
      alignItems: 'center',
      gap: 6,
      fontSize: 11,
      color: 'var(--dsw-alias-label-secondary)',
      cursor: 'pointer',
    }
    const INSPECTOR = {
      flex: 1,
      minHeight: 0,
      overflowY: 'auto',
      padding: 14,
    }
    const INSPECTOR_HEAD = {
      display: 'flex',
      alignItems: 'center',
      gap: 10,
      marginBottom: 14,
    }
    const SEGMENT_WRAP = {
      display: 'flex',
      padding: 3,
      borderRadius: 9,
      background: 'var(--dsw-alias-bg-layer-2)',
      border: '1px solid var(--dsw-alias-border-l1)',
    }
    const SEGMENT = {
      flex: 1,
      appearance: 'none',
      border: 0,
      borderRadius: 6,
      padding: '5px 8px',
      fontSize: 11,
      fontWeight: 500,
      lineHeight: 1.35,
      fontFamily: 'inherit',
      cursor: 'pointer',
      background: 'transparent',
      color: 'var(--dsw-alias-label-secondary)',
      transition: 'background .15s ease, color .15s ease, box-shadow .15s ease',
    }
    // The selected segment reads as a filled blue pill: the wrapper supplies the
    // inset track, so the active half needs its own colour, not a background swap.
    const SEGMENT_ON = Object.assign({}, SEGMENT, {
      background: 'var(--dsw-alias-state-business-primary)',
      color: 'var(--dshcomfy-on-brand, #ffffff)',
      fontWeight: 600,
      cursor: 'default',
      boxShadow: '0 1px 3px color-mix(in srgb, var(--dsw-alias-state-business-primary) 35%, transparent)',
    })
    // Compact variant for rows that also hold buttons: same 25.75px height, less
    // inset, so it can sit beside them without pushing the row taller.
    const SEGMENT_WRAP_SM = Object.assign({}, SEGMENT_WRAP, { padding: 2, borderRadius: 7 })
    const SEGMENT_SM = Object.assign({}, SEGMENT, {
      padding: '3px 8px',
      fontSize: 11,
      lineHeight: 1.25,
      borderRadius: 5,
      // The niche labels here are Chinese and short: wrapping them would grow the
      // row taller than the buttons beside it.
      whiteSpace: 'nowrap',
    })

    /** Segmented control whose blue thumb slides between the options. */
    function SegmentToggle(props) {
      const options = props.options || []
      const compact = Boolean(props.compact)
      const wrap = compact ? SEGMENT_WRAP_SM : SEGMENT_WRAP
      const seg = compact ? SEGMENT_SM : SEGMENT
      const inset = compact ? 2 : 3
      const found = options.findIndex((option) => option.value === props.value)
      const index = found >= 0 ? found : 0
      const width = 'calc((100% - ' + inset * 2 + 'px) / ' + Math.max(1, options.length) + ')'
      return h(
        'div',
        { style: Object.assign({}, wrap, { position: 'relative' }, props.style || null) },
        h('div', {
          style: {
            position: 'absolute',
            top: inset,
            bottom: inset,
            left: inset,
            width,
            borderRadius: compact ? 5 : 6,
            background: 'var(--dsw-alias-state-business-primary)',
            boxShadow: '0 1px 3px color-mix(in srgb, var(--dsw-alias-state-business-primary) 35%, transparent)',
            transform: 'translateX(' + index * 100 + '%)',
            transition: 'transform .22s cubic-bezier(0.23, 1, 0.32, 1)',
            pointerEvents: 'none',
          },
        }),
        ...options.map((option, at) =>
          h(
            'button',
            {
              key: option.value,
              type: 'button',
              style: Object.assign({}, seg, {
                position: 'relative',
                zIndex: 1,
                background: 'transparent',
                color: at === index ? '#ffffff' : 'var(--dsw-alias-label-secondary)',
                fontWeight: at === index ? 600 : 500,
                cursor: at === index ? 'default' : 'pointer',
                transition: 'color .18s ease',
              }),
              onClick: () => {
                if (at !== index) props.onChange(option.value)
              },
            },
            option.label,
          ),
        ),
      )
    }
    const FIELD_LABEL = {
      display: 'block',
      fontSize: 11,
      color: 'var(--dsw-alias-label-secondary)',
      marginBottom: 6,
    }
    const INPUT = {
      width: '100%',
      boxSizing: 'border-box',
      fontSize: 11,
      padding: '5px 8px',
      borderRadius: 7,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-primary)',
      fontFamily: 'inherit',
    }
    const AREA = Object.assign({}, INPUT, { resize: 'vertical', minHeight: 68, lineHeight: 1.55 })
    const SUMMARY_BLOCK = {
      flex: 'none',
      padding: '0 14px 12px',
      borderBottom: '1px solid var(--dsw-alias-border-l2)',
    }
    const SUMMARY_AREA = Object.assign({}, INPUT, {
      minHeight: 58,
      resize: 'vertical',
      lineHeight: 1.5,
    })
    const NUM_GRID = {
      display: 'grid',
      gridTemplateColumns: '1fr 1fr',
      columnGap: 12,
      rowGap: 10,
      marginTop: 14,
    }
    const NUM_CELL = { display: 'flex', alignItems: 'center', gap: 7 }
    const NUM_LABEL = {
      flex: 'none',
      width: 20,
      fontSize: 11,
      color: 'var(--dsw-alias-label-secondary)',
    }
    const EMPTY = {
      padding: '42px 18px',
      textAlign: 'center',
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: 12,
      lineHeight: 1.75,
    }
    const LABEL_CHIP = {
      fontSize: 10,
      lineHeight: 1.25,
      margin: 2,
      padding: '1px 4px',
      borderRadius: 3,
      background: 'rgba(0, 0, 0, 0.55)',
      color: '#fff',
      maxWidth: 'calc(100% - 4px)',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }

    /** Text drawn inside a box once it has one; wraps to the box width like a caption. */
    const INLINE_TEXT = {
      width: '100%',
      maxHeight: '100%',
      boxSizing: 'border-box',
      padding: '1px 3px',
      borderRadius: 3,
      background: 'rgba(0, 0, 0, 0.45)',
      color: '#ffffff',
      fontSize: 10,
      lineHeight: 1.35,
      wordBreak: 'break-word',
      whiteSpace: 'pre-wrap',
      overflow: 'hidden',
      pointerEvents: 'none',
    }
    /** The in-place editor opened by a double click. */
    const INLINE_EDITOR = {
      width: '100%',
      height: '100%',
      boxSizing: 'border-box',
      margin: 0,
      padding: 3,
      border: 0,
      borderRadius: 4,
      resize: 'none',
      background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 11,
      lineHeight: 1.4,
      fontFamily: 'inherit',
      }

    function Styles() {
      ensureBaseStyle()
      return h(
        'style',
        null,
        [
          '.dshCanvasBtn{appearance:none;flex:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:1.5;padding:4px 11px;border-radius:7px;cursor:pointer;white-space:nowrap}',
          '.dshCanvasBtn{transition:transform 160ms cubic-bezier(0.23,1,0.32,1)}',
          '.dshCanvasBtn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
          // Same-row heights: children that size themselves from their content
          // (icon buttons, dropdown triggers, the back arrow) stretch to the row's
          // tallest item instead of sitting a few pixels short of it. Text spans
          // are left alone so their baselines keep sitting where they were.
          '.dshComfyCanvasHead>button,.dshComfyCanvasHead>a,.dshComfyCanvasHead>div,.dshComfyCanvasHead>input,.dshComfyWorkbenchBar>button,.dshComfyWorkbenchBar>a,.dshComfyWorkbenchBar>div,.dshComfyWorkbenchBar>input{align-self:stretch}',
          // Dropdown triggers live inside the dropdown's own positioning wrapper, so
          // they cannot stretch with the row on their own. The canvas header keeps
          // 26.5px (what a .dshCanvasBtn measures); the workbench bar is a 30px row
          // (ghost buttons, inputs), so its triggers match that height and type size.
          '.dshComfyCanvasHead .dshCanvasPicker{height:26.5px;box-sizing:border-box}',
          '.dshComfyWorkbenchBar .dshCanvasPicker{height:30px;font-size:11px;box-sizing:border-box}',
          '.dshCanvasBtn:active:not(:disabled){transform:scale(.97) translateY(1px)}',
          '@media (prefers-reduced-motion:reduce){.dshCanvasBtn{transition:none}.dshCanvasBtn:active:not(:disabled){transform:none}}',
          '.dshCanvasBtn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
          '.dshCanvasBtn:disabled{opacity:.4;cursor:default}',
          '.dshCanvasBtn[data-tone="primary"]{background:var(--dsw-alias-state-business-primary);color:var(--dshcomfy-on-brand);border-color:var(--dsw-alias-state-business-primary)}',
          '.dshCanvasBtn[data-tone="primary"]:disabled{opacity:.4}',
          '.dshCanvasBtn[data-tone="primary"]:hover:not(:disabled){background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dshcomfy-on-brand, #ffffff)}',
          '.dshCanvasBtn[data-tone="danger"]:hover:not(:disabled){color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-layer-1)}',
          '.dshCanvasBoard:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}',
          '.dshCanvasSeg:hover:not([data-on="true"]){background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
          '.dshCanvasSeg:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
          '.dshCanvasPicker{appearance:none;display:flex;align-items:center;width:100%;box-sizing:border-box;font:inherit;font-size:10px;padding:3px 5px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;text-align:left}',
          '.dshCanvasPicker:hover{background:var(--dsw-alias-bg-layer-2)}',
          '.dshCanvasPicker:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
          '.dshCanvasOption{appearance:none;display:block;width:100%;box-sizing:border-box;text-align:left;font:inherit;font-size:10px;padding:4px 6px;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
          '.dshCanvasOption:hover{background:var(--dsw-alias-bg-layer-2)}',
          '.dshCanvasOption:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
          '.dshCanvasOption[data-on="true"]{background:var(--dsw-alias-state-business-primary);color:var(--dshcomfy-on-brand, #ffffff)}',
          '.dshCanvasBoxItem:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
          '.dshCanvasBoxItem{appearance:none;display:flex;align-items:center;gap:5px;width:100%;box-sizing:border-box;font:inherit;font-size:10px;padding:3px 6px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;text-align:left;outline:none}',
          '.dshCanvasBoxItem:hover{background:var(--dsw-alias-bg-layer-2)}',
          '.dshCanvasBoxItem:focus:not(:focus-visible){outline:none}',
          '.dshCanvasBoxItem[data-on="true"]{background:var(--dsw-alias-bg-layer-1);border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}',
          '@keyframes dshComfyOverlayIn{from{opacity:0}to{opacity:1}}',
          '@keyframes dshComfyOverlayOut{from{opacity:1}to{opacity:0}}',
          '@keyframes dshComfyPanelIn{from{opacity:0;transform:scale(.97)}to{opacity:1;transform:scale(1)}}',
          '@keyframes dshComfyPanelOut{from{opacity:1;transform:scale(1)}to{opacity:0;transform:scale(.98)}}',
          '@keyframes dshComfySpin{to{transform:rotate(360deg)}}',
          '@keyframes dshComfyDropIn{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:translateY(0)}}',
          '@keyframes dshComfyJobSlide{0%{transform:translateX(-110%)}100%{transform:translateX(360%)}}',
          '@keyframes dshComfyJobPulse{0%,100%{opacity:.45}50%{opacity:1}}',
          '@keyframes dshComfyGlowInBlue{from{box-shadow:0 0 0 color-mix(in srgb, var(--dsw-alias-state-business-primary) 0%, transparent)}to{box-shadow:0 0 18px color-mix(in srgb, var(--dsw-alias-state-business-primary) 72%, transparent)}}',
          '@keyframes dshComfyGlowBreatheBlue{0%,100%{box-shadow:0 0 18px color-mix(in srgb, var(--dsw-alias-state-business-primary) 72%, transparent)}50%{box-shadow:0 0 8px color-mix(in srgb, var(--dsw-alias-state-business-primary) 35%, transparent)}}',
          '@keyframes dshComfyGlowInRed{from{box-shadow:0 0 0 rgba(239,68,68,0)}to{box-shadow:0 0 18px rgba(239,68,68,.68)}}',
          '@keyframes dshComfyGlowBreatheRed{0%,100%{box-shadow:0 0 18px rgba(239,68,68,.68)}50%{box-shadow:0 0 8px rgba(239,68,68,.3)}}',
          '.dshComfyGenBlue:hover:not(:disabled){animation:dshComfyGlowInBlue .28s ease-out forwards,dshComfyGlowBreatheBlue 2.4s ease-in-out .28s infinite}',
          '.dshComfyGenRed:hover:not(:disabled){animation:dshComfyGlowInRed .28s ease-out forwards,dshComfyGlowBreatheRed 2.4s ease-in-out .28s infinite}',
          '@media (prefers-reduced-motion:reduce){.dshComfyGenBlue:hover,.dshComfyGenRed:hover{animation:none!important}}',
          '.dshCanvasBtn:hover:not(:disabled){filter:brightness(1.08)}',
          '.dshComfyAlbum-card{transition:border-color .16s ease,transform .16s ease,box-shadow .16s ease}',
          '.dshComfyAlbum-card:hover{border-color:var(--dsw-alias-state-business-primary);transform:translateY(-1px);box-shadow:0 6px 16px rgba(0,0,0,.12)}',
          '.dshComfyAlbum-card img{transition:transform .22s ease}',
          '.dshComfyAlbum-card:hover img{transform:scale(1.04)}',
          SURFACE_LIGHT_CSS,
          SURFACE_DARK_CSS,
          '.dshComfyDesk{background-color:var(--dsw-alias-bg-layer-1);background-image:radial-gradient(circle,rgba(0,0,0,.09) 1px,transparent 1.2px);background-size:16px 16px}',
          '.dshComfySurface-dark .dshComfyDesk{background-image:radial-gradient(circle,rgba(255,255,255,.1) 1px,transparent 1.2px)}',
          '.dshCanvasBoard{background-color:#ffffff;background-image:linear-gradient(rgba(0,0,0,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(0,0,0,.035) 1px,transparent 1px);background-size:6.25% 6.25%;border-radius:6px;box-shadow:0 1px 2px rgba(0,0,0,.05),0 12px 32px rgba(0,0,0,.08)}',
          '.dshComfySurface-dark .dshCanvasBoard{background-color:var(--dsw-alias-bg-layer-2);background-image:none}',
          THEME_ICON_CSS,
          '.dshComfyZoom-resize:hover{background:rgba(128,128,128,.18)}',
          // Surface cross-fade rules live in ensureBaseStyle() (zero-specificity
          // :where form) so they cannot outrank component transitions.
        ].join(''),
      )
    }

    function boxLabel(box) {
      const meta = box.metadata || {}
      if (meta.type === 'text' && meta.text) return meta.text
      const desc = (meta.desc || '').trim()
      if (desc) return desc
      return meta.type || 'obj'
    }

    /** Short kind label shown beside a box in the list. */
    function boxKind(box) {
      const meta = box.metadata || {}
      if (meta.type === 'text') return '文字'
      if (meta.character) return '人物'
      return '元素'
    }

    /** Leading characters of a box label, for the compact list. */
    function shortLabel(box, max) {
      const text = boxLabel(box) || '未命名'
      const chars = Array.from(text)
      return chars.length > max ? chars.slice(0, max).join('') + '…' : text
    }

    /** Percentage geometry so one layout serves every container width. */
    function boxStyle(box, width, height, selected) {
      return {
        position: 'absolute',
        left: (box.x / width) * 100 + '%',
        top: (box.y / height) * 100 + '%',
        width: (box.width / width) * 100 + '%',
        height: (box.height / height) * 100 + '%',
        boxSizing: 'border-box',
        border: '1.5px solid ' + (selected ? 'var(--dsw-alias-state-business-primary)' : 'rgba(0, 0, 0, 0.42)'),
        background: selected ? 'rgba(0, 0, 0, 0.09)' : 'rgba(0, 0, 0, 0.025)',
        borderRadius: 5,
        cursor: 'move',
        display: 'flex',
        alignItems: 'flex-start',
        // No clipping: the handle sits astride the corner, so it must not be cut.
        // The label constrains its own overflow.
        padding: 0,
      }
    }

    /**
     * Bottom-right grab handle on the selected box: a small rounded key with a
     * diagonal-resize glyph, so it reads as a control rather than a stray pixel.
     */
    const HANDLE = {
      position: 'absolute',
      right: -3,
      bottom: -3,
      width: 16,
      height: 16,
      boxSizing: 'border-box',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: 4,
      border: '1px solid var(--dsw-alias-state-business-primary)',
      background: 'var(--dsw-alias-bg-base)',
      color: 'var(--dsw-alias-state-business-primary)',
      cursor: 'nwse-resize',
      boxShadow: '0 1px 3px rgba(0, 0, 0, 0.25)',
    }

    function clamp(value, min, max) {
      return Math.min(max, Math.max(min, value))
    }

    /** A guide is { axis: 'h' | 'v', pos } in canvas pixels; anything else is dropped. */
    function normalizeGuide(entry) {
      if (!entry || typeof entry !== 'object') return null
      const axis = entry.axis === 'v' ? 'v' : entry.axis === 'h' ? 'h' : null
      const pos = Number(entry.pos)
      if (!axis || !Number.isFinite(pos)) return null
      return { axis, pos: Math.round(pos) }
    }

    /**
     * Snap a dragged box to guides, canvas edges/center and other boxes.
     * The threshold arrives already converted from screen pixels to canvas pixels.
     */
    function snapBoxMove(x, y, width, height, context) {
      const threshold = context.threshold
      const xTargets = []
      const yTargets = []
      for (const guide of context.guides || []) {
        if (guide.axis === 'v') xTargets.push(guide.pos)
        else yTargets.push(guide.pos)
      }
      xTargets.push(0, context.size.width / 2, context.size.width)
      yTargets.push(0, context.size.height / 2, context.size.height)
      ;(context.boxes || []).forEach((box, index) => {
        if (index === context.index) return
        xTargets.push(box.x, box.x + box.width / 2, box.x + box.width)
        yTargets.push(box.y, box.y + box.height / 2, box.y + box.height)
      })

      const pick = (ownValues, targets) => {
        let best = null
        for (const target of targets) {
          for (const own of ownValues) {
            const delta = target - own
            if (Math.abs(delta) > threshold) continue
            if (best === null || Math.abs(delta) < Math.abs(best.delta)) {
              best = { delta, target }
            }
          }
        }
        return best
      }

      const lines = []
      let nextX = x
      let nextY = y
      const bestX = pick([x, x + width / 2, x + width], xTargets)
      if (bestX) {
        nextX = x + bestX.delta
        lines.push({ axis: 'v', pos: bestX.target })
      }
      const bestY = pick([y, y + height / 2, y + height], yTargets)
      if (bestY) {
        nextY = y + bestY.delta
        lines.push({ axis: 'h', pos: bestY.target })
      }
      return { x: nextX, y: nextY, lines }
    }

    // ------------------------------------------------------------ draft storage

    const DRAFT_PREFIX = 'dsh.comfy-canvas.draft.'
    /** The standalone workspace keeps its own copies so the two surfaces never mix. */
    const WORKSPACE_DRAFT_PREFIX = 'dsh.comfy-canvas.workspace-draft.'

    /** One draft per workflow file, so switching files never mixes two edits. */
    function draftKeyOf(file, prefix) {
      return (prefix || DRAFT_PREFIX) + encodeURIComponent(String(file || ''))
    }

    function readDraft(file, prefix) {
      if (!file) return null
      try {
        const raw = localStorage.getItem(draftKeyOf(file, prefix))
        if (!raw) return null
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' && Array.isArray(parsed.boxes) ? parsed : null
      } catch {
        return null
      }
    }

    function writeDraft(file, value, prefix) {
      if (!file) return
      try {
        localStorage.setItem(draftKeyOf(file, prefix), JSON.stringify(value))
      } catch {
        // Storage unavailable or full: editing still works in memory.
      }
    }

    function clearDraft(file, prefix) {
      if (!file) return
      try {
        localStorage.removeItem(draftKeyOf(file, prefix))
      } catch {
        // Nothing to remove.
      }
    }

    /** Keep every box inside the canvas with a workable minimum size. */
    function sanitizeBoxes(boxes, width, height) {
      return (Array.isArray(boxes) ? boxes : []).map((box) => {
        const w = Math.max(16, Math.min(Math.round(Number(box.width) || 16), width))
        const h = Math.max(16, Math.min(Math.round(Number(box.height) || 16), height))
        const x = clamp(Math.round(Number(box.x) || 0), 0, Math.max(0, width - w))
        const y = clamp(Math.round(Number(box.y) || 0), 0, Math.max(0, height - h))
        return { ...box, x, y, width: w, height: h }
      })
    }

    /**
     * Build the exact layout prompt JSON MOSSImageLayoutPrompt would emit:
     * 0-1000 normalised boxes become canvas-centred pixels as [y0, x0, y1, x1].
     */
    /** Axis-aligned bounds of a box that may carry a rotation (degrees). */
    function aabbOf(box) {
      const rotation = Number(box.rotation) || 0
      if (rotation % 360 === 0) return { x: box.x, y: box.y, width: box.width, height: box.height }
      const rad = (rotation * Math.PI) / 180
      const cos = Math.abs(Math.cos(rad))
      const sin = Math.abs(Math.sin(rad))
      const width = box.width * cos + box.height * sin
      const height = box.width * sin + box.height * cos
      const cx = box.x + box.width / 2
      const cy = box.y + box.height / 2
      return { x: cx - width / 2, y: cy - height / 2, width, height }
    }

    function buildMossLayout(summary, width, height, boxes) {
      const halfW = Math.floor(width / 2)
      const halfH = Math.floor(height / 2)
      const items = boxes.map((box) => {
        const meta = box.metadata || {}
        const isText = meta.type === 'text'
        const item = {
          label: isText ? 'text' : meta.character ? 'character' : 'object',
          caption: String(meta.desc || '').trim(),
        }
        if (isText) item.text = String(meta.text || '')
        const palette = Array.isArray(meta.palette) ? meta.palette.filter(Boolean) : []
        if (palette.length > 0) item.palette = palette.slice(0, 5)
        // A rotated box is sent as its axis-aligned bounds: MOSS bboxes carry no
        // rotation field.
        const bounds = aabbOf(box)
        // Mirrors nodes_moss_image.py: floor the near edge, ceil the far edge.
        item.bbox = [
          Math.floor((bounds.y / height) * 1000 * (height / 1000)) - halfH,
          Math.floor((bounds.x / width) * 1000 * (width / 1000)) - halfW,
          Math.ceil(((bounds.y + bounds.height) / height) * 1000 * (height / 1000)) - halfH,
          Math.ceil(((bounds.x + bounds.width) / width) * 1000 * (width / 1000)) - halfW,
        ]
        return item
      })
      return {
        summary: { caption: String(summary || '').trim() },
        items,
        bbox_coord_space: 'abs_centralized',
        bbox_format: 'yxyx',
      }
    }

    /**
     * ResolutionSelector's own maths. The `multiple` comes from the workflow node
     * itself (16 in the shipped template) — MOSS rejects anything off the grid, so
     * it is never assumed here.
     */
    function resolveSize(ratioLabel, megapixels, multiple) {
      const match = /^(\d+)\s*:\s*(\d+)/.exec(String(ratioLabel || ''))
      const a = match ? Number(match[1]) : 1
      const b = match ? Number(match[2]) : 1
      const ratio = b === 0 ? 1 : a / b
      const area = Math.max(0.1, Number(megapixels) || 1) * 1024 * 1024
      const step = Math.max(8, Math.round(Number(multiple) || 16))
      const width = Math.max(step, Math.round(Math.sqrt(area * ratio) / step) * step)
      const height = Math.max(step, Math.round(Math.sqrt(area / ratio) / step) * step)
      return { width, height }
    }

    /** Drag a box; the pointer delta is converted back into canvas units. */
    /**
     * Uncontrolled in-place editor, used inside the zoom overlay.
     *
     * The overlay re-renders through a store on every state change, and a
     * controlled textarea rewrites `value` each time — which kills an IME
     * composition. Keeping the DOM as the source of truth lets Chinese input work
     * there, where the plain (controlled) editor in the main pane does not need it.
     */
    function PlainEditor(props) {
      const ref = useRef(null)
      const closed = useRef(false)

      useEffect(() => {
        if (ref.current) ref.current.focus()
      }, [])

      const finish = (value) => {
        if (closed.current) return
        closed.current = true
        props.onCommit(value)
      }

      const cancel = () => {
        if (closed.current) return
        closed.current = true
        props.onCancel()
      }

      return h('textarea', {
        ref,
        defaultValue: props.initial,
        style: INLINE_EDITOR,
        onPointerDown: (event) => event.stopPropagation(),
        onKeyDown: (event) => {
          // Enter / Escape belong to the IME while a composition is open.
          if (event.nativeEvent && event.nativeEvent.isComposing) return
          if (event.key === 'Escape') {
            event.preventDefault()
            cancel()
          }
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            finish(ref.current ? ref.current.value : '')
          }
        },
        onBlur: () => {
          // Capture the value first: the node may unmount before the timer runs.
          const value = ref.current ? ref.current.value : ''
          window.setTimeout(() => {
            if (document.activeElement && document.activeElement.tagName === 'TEXTAREA') return
            finish(value)
          }, 160)
        },
      })
    }

    function Board(props) {
      const boardRef = useRef(null)
      const [drag, setDrag] = useState(null)
      const [snapLines, setSnapLines] = useState(null)
      const [rotating, setRotating] = useState(null)

      /** Start rotating the box around its own centre. */
      const onRotateStart = (event, index, box) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        const rect = boardRef.current ? boardRef.current.getBoundingClientRect() : null
        if (!rect || rect.width === 0) return
        const scale = rect.width / Math.max(1, props.width)
        const centerX = box.x + box.width / 2
        const centerY = box.y + box.height / 2
        const cx = rect.left + centerX * scale
        const cy = rect.top + centerY * scale
        setRotating({
          index,
          centerX,
          centerY,
          startAngle: (Math.atan2(event.clientY - cy, event.clientX - cx) * 180) / Math.PI,
          startRotation: Number(box.rotation) || 0,
        })
      }

      useEffect(() => {
        if (!rotating) return undefined
        const onMove = (event) => {
          const rect = boardRef.current ? boardRef.current.getBoundingClientRect() : null
          if (!rect || rect.width === 0) return
          const scale = rect.width / Math.max(1, props.width)
          const cx = rect.left + rotating.centerX * scale
          const cy = rect.top + rotating.centerY * scale
          const angle = (Math.atan2(event.clientY - cy, event.clientX - cx) * 180) / Math.PI
          props.onChange(rotating.index, {
            rotation: Math.round(rotating.startRotation + (angle - rotating.startAngle)),
          })
        }
        const onUp = () => setRotating(null)
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onUp)
        return () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onUp)
        }
      }, [rotating, props])

      useEffect(() => {
        if (!drag) return undefined
        const onMove = (event) => {
          const rect = boardRef.current ? boardRef.current.getBoundingClientRect() : null
          if (!rect || rect.width === 0 || rect.height === 0) return
          const dx = ((event.clientX - drag.startX) / rect.width) * props.width
          const dy = ((event.clientY - drag.startY) / rect.height) * props.height
          const box = props.boxes[drag.index]
          if (!box) return
          if (drag.mode === 'resize') {
            const minimum = 16
            const maxWidth = Math.max(minimum, props.width - box.x)
            const maxHeight = Math.max(minimum, props.height - box.y)
            let nextWidth = clamp(drag.origW + dx, minimum, maxWidth)
            let nextHeight = clamp(drag.origH + dy, minimum, maxHeight)
            // Resizing snaps to guides only (not to canvas edges or other boxes):
            // the right/bottom edge is what the handle actually moves.
            if (!event.shiftKey) {
              const scale = rect.width / Math.max(1, props.width)
              const threshold = 4 / Math.max(0.01, scale)
              const lines = []
              let bestX = null
              let bestY = null
              for (const guide of props.guides || []) {
                if (guide.axis === 'v') {
                  const delta = guide.pos - (box.x + nextWidth)
                  if (Math.abs(delta) <= threshold && (bestX === null || Math.abs(delta) < Math.abs(bestX.delta))) {
                    bestX = { delta, target: guide.pos }
                  }
                } else {
                  const delta = guide.pos - (box.y + nextHeight)
                  if (Math.abs(delta) <= threshold && (bestY === null || Math.abs(delta) < Math.abs(bestY.delta))) {
                    bestY = { delta, target: guide.pos }
                  }
                }
              }
              if (bestX) {
                nextWidth = clamp(bestX.target - box.x, minimum, maxWidth)
                lines.push({ axis: 'v', pos: bestX.target })
              }
              if (bestY) {
                nextHeight = clamp(bestY.target - box.y, minimum, maxHeight)
                lines.push({ axis: 'h', pos: bestY.target })
              }
              setSnapLines(lines.length > 0 ? lines : null)
            } else {
              setSnapLines(null)
            }
            props.onChange(drag.index, {
              width: Math.round(nextWidth),
              height: Math.round(nextHeight),
            })
            return
          }
          const rawX = clamp(drag.origX + dx, 0, props.width - box.width)
          const rawY = clamp(drag.origY + dy, 0, props.height - box.height)
          const scale = rect.width / Math.max(1, props.width)
          const snapped = event.shiftKey
            ? { x: rawX, y: rawY, lines: [] }
            : snapBoxMove(rawX, rawY, box.width, box.height, {
                size: { width: props.width, height: props.height },
                boxes: props.boxes,
                guides: props.guides,
                index: drag.index,
                threshold: 4 / Math.max(0.01, scale),
              })
          setSnapLines(snapped.lines)
          props.onChange(drag.index, {
            x: Math.round(clamp(snapped.x, 0, props.width - box.width)),
            y: Math.round(clamp(snapped.y, 0, props.height - box.height)),
          })
        }
        const onUp = () => {
          setDrag(null)
          setSnapLines(null)
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onUp)
        return () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onUp)
        }
      }, [drag, props])

      const ratio = props.width / props.height

      return h(
        'div',
        {
          ref: boardRef,
          className: 'dshCanvasBoard',
          style: Object.assign(
            {},
            BOARD,
            props.fill
              ? { width: '100%', height: '100%' }
              : {
                  // Width capped by BOTH the stage width and the ratio at max
                  // height: a portrait board sized `100%` wide is taller than its
                  // max height, which pushed its top edge past the stage.
                  width: 'min(100%, calc(' + (props.maxHeight || BOARD_MAX_HEIGHT) + ' * ' + ratio + '))',
                  aspectRatio: props.width + ' / ' + props.height,
                },
          ),
          onPointerDown: (event) => {
            // Left click only: a right press belongs to the context menu.
            if (event.button !== 0) return
            props.onSelect(null)
          },
          onContextMenu: (event) => {
            // Empty canvas: keep the browser menu suppressed so the gesture stays
            // consistent with right-clicking a box.
            event.preventDefault()
          },
          onDoubleClick: (event) => {
            // Only empty space: box double clicks stop propagation themselves.
            if (props.preview || event.target !== boardRef.current) return
            if (!props.onAddAt || !boardRef.current) return
            const rect = boardRef.current.getBoundingClientRect()
            if (rect.width === 0 || rect.height === 0) return
            const x = ((event.clientX - rect.left) / rect.width) * props.width
            const y = ((event.clientY - rect.top) / rect.height) * props.height
            props.onAddAt(x, y)
          },
        },
        // Sits under every box and never takes pointer events, so it stays a
        // visual underlay to trace against.
        props.reference
          ? h('img', {
              src: props.reference.url,
              alt: '',
              draggable: false,
              onError: () => {
                if (props.onReferenceError) props.onReferenceError()
              },
              style: {
                position: 'absolute',
                inset: 0,
                width: '100%',
                height: '100%',
                objectFit: 'contain',
                // Preview shows the picture at its own opacity, with the boxes gone.
                opacity: props.preview ? 1 : props.reference.opacity,
                pointerEvents: 'none',
                userSelect: 'none',
              },
            })
          : null,
        ...(snapLines || []).map((line, index) =>
          h('div', {
            key: 'snap-line-' + index,
            style: {
              position: 'absolute',
              ...(line.axis === 'h'
                ? { left: 0, right: 0, top: (line.pos / Math.max(1, props.height)) * 100 + '%', height: 1 }
                : { top: 0, bottom: 0, left: (line.pos / Math.max(1, props.width)) * 100 + '%', width: 1 }),
              background: '#ec4899',
              opacity: 0.9,
              pointerEvents: 'none',
              zIndex: 30,
            },
          }),
        ),
        ...(props.preview ? [] : props.boxes.map((box, index) =>
          h(
            'div',
            {
              key: index,
              // Lifting the selected box keeps an overlapping neighbour from
              // burying it, without touching the array order MOSS cares about.
              style: Object.assign(
                {},
                boxStyle(box, props.width, props.height, props.selected === index),
                {
                  zIndex: props.selected === index ? 20 : 1,
                  transform: box.rotation ? 'rotate(' + box.rotation + 'deg)' : undefined,
                  transformOrigin: '50% 50%',
                  // While zooming, boxes (and their labels) fade so the reference
                  // underneath can be inspected.
                  opacity: props.hideBoxes ? 0 : props.dimBoxes ? 0.35 : 1,
                  pointerEvents: props.hideBoxes ? 'none' : undefined,
                  transition: 'opacity .15s ease',
                },
              ),
              onPointerDown: (event) => {
                if (event.button !== 0) return
                event.stopPropagation()
                props.onSelect(index)
                setDrag({
                  mode: 'move',
                  index,
                  startX: event.clientX,
                  startY: event.clientY,
                  origX: box.x,
                  origY: box.y,
                })
              },
              onContextMenu: (event) => {
                event.preventDefault()
                event.stopPropagation()
                props.onRemove(index)
              },
              onDoubleClick: (event) => {
                event.preventDefault()
                event.stopPropagation()
                setDrag(null)
                props.onEditStart(index)
              },
            },
            props.editing === index
              ? props.plainEditor
                ? h(PlainEditor, {
                    initial: props.draft,
                    onCommit: (value) => props.onEditCommit(value),
                    onCancel: props.onEditCancel,
                  })
                : h('textarea', {
                    autoFocus: true,
                    value: props.draft,
                    style: INLINE_EDITOR,
                    onPointerDown: (event) => event.stopPropagation(),
                    onChange: (event) => props.onDraftChange(event.target.value),
                    onBlur: () => props.onEditCommit(),
                    onKeyDown: (event) => {
                      // Enter/Escape during an IME composition belong to the IME.
                      const busy = event.nativeEvent ? event.nativeEvent.isComposing : event.isComposing
                      if (busy) return
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        props.onEditCancel()
                      }
                      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault()
                        props.onEditCommit()
                      }
                    },
                  })
              : (() => {
                  const meta = box.metadata || {}
                  // Show the same field the double click edits.
                  const body = meta.type === 'text' ? meta.text || '' : meta.desc || ''
                  return body
                    ? h('div', { style: INLINE_TEXT }, body)
                    : h('span', { style: LABEL_CHIP }, boxLabel(box))
                })(),
            props.selected === index && props.editing !== index
              ? h(
                  'div',
                  {
                    style: HANDLE,
                    title: '拖动调整大小',
                    onPointerDown: (event) => {
                      if (event.button !== 0) return
                      event.preventDefault()
                      event.stopPropagation()
                      setDrag({
                        mode: 'resize',
                        index,
                        startX: event.clientX,
                        startY: event.clientY,
                        origW: box.width,
                        origH: box.height,
                      })
                    },
                  },
                  h(Icon, { name: 'move-diagonal', size: 10 }),
                )
              : null,
            props.rotatable && props.selected === index && props.editing !== index
              ? h('div', {
                  style: {
                    position: 'absolute',
                    left: '50%',
                    top: -17,
                    width: 10,
                    height: 10,
                    marginLeft: -5,
                    borderRadius: '50%',
                    background: 'var(--dsw-alias-state-business-primary)',
                    border: '2px solid #ffffff',
                    boxShadow: '0 1px 3px rgba(0, 0, 0, 0.35)',
                    cursor: 'grab',
                    zIndex: 7,
                  },
                  title: '拖动旋转',
                  onPointerDown: (event) => onRotateStart(event, index, box),
                })
              : null,
            props.showDimensions && drag && drag.index === index
              ? h(
                  'div',
                  {
                    style: {
                      position: 'absolute',
                      left: '50%',
                      top: '50%',
                      transform: 'translate(-50%, -50%)',
                      padding: '2px 6px',
                      borderRadius: 5,
                      fontSize: 10,
                      fontVariantNumeric: 'tabular-nums',
                      color: '#ffffff',
                      background: 'rgba(0, 0, 0, 0.72)',
                      whiteSpace: 'nowrap',
                      pointerEvents: 'none',
                      zIndex: 8,
                    },
                  },
                  Math.round(box.width) + ' × ' + Math.round(box.height),
                )
              : null,
          ),
        )),
      )
    }

    /**
     * A self-drawn dropdown. A native <select> renders its open list itself, so
     * newly fetched options cannot appear until it is reopened; this one re-renders
     * from React state while open.
     */
    function Dropdown(props) {
      const dark = Boolean(props.dark)
      const [open, setOpen] = useState(false)
      const [coords, setCoords] = useState(null)
      const [reducedMotion] = useState(
        () =>
          typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      )
      const boxRef = useRef(null)
      const menuRef = useRef(null)
      const triggerRef = useRef(null)
      const [query, setQuery] = useState('')
      const [active, setActive] = useState(0)
      const activeRef = useRef(0)
      const filteredRef = useRef([])

      useEffect(() => {
        if (!open) return undefined
        const onDown = (event) => {
          if (boxRef.current && boxRef.current.contains(event.target)) return
          if (menuRef.current && menuRef.current.contains(event.target)) return
          setOpen(false)
        }
        const onKey = (event) => {
          if (event.isComposing) return
          if (event.key === 'Escape') {
            // An open menu owns Escape: close it without closing a dialog underneath.
            event.stopPropagation()
            setOpen(false)
            return
          }
          const total = filteredRef.current.length
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            if (total === 0) return
            const next =
              event.key === 'ArrowDown' ? Math.min(total - 1, activeRef.current + 1) : Math.max(0, activeRef.current - 1)
            activeRef.current = next
            setActive(next)
            return
          }
          if (event.key === 'Enter' && total > 0) {
            event.preventDefault()
            const pick = filteredRef.current[Math.max(0, activeRef.current)]
            if (pick) {
              props.onPick(pick.value)
              setOpen(false)
            }
          }
        }
        document.addEventListener('pointerdown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('pointerdown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])

      useEffect(() => {
        if (!open || !menuRef.current) return
        const node = menuRef.current.querySelector('[data-active="true"]')
        if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest' })
      }, [active, open])

      // The menu is portaled to <body> and positioned in viewport coordinates, so
      // narrow side columns never clip it and it can never widen a flex row.
      useEffect(() => {
        if (!open) {
          setCoords(null)
          return undefined
        }
        const update = () => {
          const node = triggerRef.current
          if (!node) return
          const rect = node.getBoundingClientRect()
          const width = Math.max(rect.width, props.menuMinWidth || 0)
          const alignRight = props.menuAlign === 'right'
          let left = alignRight ? rect.right - width : rect.left
          const maxLeft = Math.max(8, (window.innerWidth || 1280) - width - 8)
          left = Math.max(8, Math.min(left, maxLeft))
          // 下方空间不够时向上弹，高度压进可用区域（列表自己滚动）。
          const viewport = window.innerHeight || 720
          const spaceBelow = viewport - rect.bottom - 12
          const spaceAbove = rect.top - 12
          const flip = props.menuPlacement === 'up' || (spaceBelow < 200 && spaceAbove > spaceBelow)
          const maxHeight = Math.max(160, Math.min(300, flip ? spaceAbove : spaceBelow))
          setCoords({
            left,
            width,
            maxHeight,
            placement: flip ? 'up' : 'down',
            top: flip ? undefined : rect.bottom + 4,
            bottom: flip ? viewport - rect.top + 4 : undefined,
          })
        }
        update()
        window.addEventListener('resize', update)
        window.addEventListener('scroll', update, true)
        return () => {
          window.removeEventListener('resize', update)
          window.removeEventListener('scroll', update, true)
        }
      }, [open, props.menuAlign, props.menuMinWidth, props.menuPlacement])

      const groups = Array.isArray(props.groups) ? props.groups : null
      const choices = groups ? groups.flatMap((group) => group.options || []) : props.options || []
      const normalized = query.trim().toLowerCase()
      const filtered = normalized
        ? choices.filter((option) => String(option.label).toLowerCase().indexOf(normalized) >= 0)
        : choices
      filteredRef.current = filtered
      const current = choices.find((option) => option.value === props.value)
      const optionRow = (option, index) =>
        h(
          'button',
          {
            key: option.value,
            type: 'button',
            className: 'dshCanvasOption',
            'data-on': option.value === props.value ? 'true' : 'false',
            'data-active': index === active ? 'true' : undefined,
            'data-dark': dark ? 'true' : undefined,
            title: option.title || option.label,
            // The flex column would otherwise shrink every row and
            // squeeze the labels together.
            style: Object.assign(
              { flex: 'none' },
              props.rowStyle || null,
              index === active && option.value !== props.value ? { background: 'var(--dsw-alias-bg-layer-2)' } : null,
            ),
            onClick: () => {
              props.onPick(option.value)
              setOpen(false)
            },
            onMouseEnter: () => {
              activeRef.current = index
              setActive(index)
            },
          },
          props.check
            ? h(Icon, {
                name: 'check',
                size: 12,
                style: { opacity: option.value === props.value ? 1 : 0, color: 'currentColor' },
              })
            : null,
          h(
            'span',
            { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            option.label,
          ),
        )
      // Grouped menus keep provider sections readable while searching; a group
      // whose options were all filtered out loses its header too.
      let flatIndex = -1
      const rows = groups
        ? groups.flatMap((group) => {
            const items = (group.options || []).filter((option) => filtered.indexOf(option) >= 0)
            if (items.length === 0) return []
            return [
              group.label
                ? h(
                    'div',
                    {
                      key: 'group:' + group.label,
                      style: {
                        flex: 'none',
                        padding: '6px 8px 3px',
                        fontSize: 10,
                        fontWeight: 600,
                        letterSpacing: '0.02em',
                        color: 'var(--dsw-alias-label-secondary)',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      },
                    },
                    group.label,
                  )
                : null,
              ...items.map((option) => optionRow(option, ++flatIndex)),
            ].filter(Boolean)
          })
        : filtered.map(optionRow)
      const menuSkin = dark
        ? {
            border: '1px solid rgba(255, 255, 255, 0.14)',
            background: 'rgba(30, 30, 34, 0.98)',
            boxShadow: '0 12px 32px rgba(0, 0, 0, 0.5)',
          }
        : null

      const menu =
        open && coords
          ? h(
              'div',
              {
                ref: menuRef,
                style: Object.assign({}, DROPDOWN, menuSkin, {
                  position: 'fixed',
                  zIndex: 1400,
                  top: coords.top,
                  bottom: coords.bottom,
                  left: coords.left,
                  width: coords.width,
                  minWidth: coords.width,
                  maxHeight: coords.maxHeight,
                  right: 'auto',
                  animation:
                    reducedMotion || coords.placement === 'up'
                      ? 'dshComfyOverlayIn 120ms ease both'
                      : 'dshComfyDropIn 140ms cubic-bezier(0.23, 1, 0.32, 1) both',
                }),
              },
              choices.length > 8 || props.search === true
                ? h('input', {
                    type: 'search',
                    value: query,
                    placeholder: '搜索…',
                    autoFocus: true,
                    style: DROPDOWN_SEARCH,
                    onChange: (event) => setQuery(event.target.value),
                  })
                : null,
              props.count
                ? h(
                    'div',
                    {
                      style: {
                        flex: 'none',
                        padding: '2px 8px 4px',
                        fontSize: 10.5,
                        color: 'var(--dsw-alias-label-secondary)',
                      },
                    },
                    filtered.length + ' 个' + (query.trim() ? '匹配' : '可选'),
                  )
                : null,
              h(
                'div',
                {
                  style: {
                    overflowY: 'auto',
                    minHeight: 0,
                    display: 'flex',
                    flexDirection: 'column',
                  },
                },
                ...rows,
              ),
            )
          : null

      return h(
        'div',
        {
          ref: boxRef,
          style: Object.assign({ position: 'relative', flex: '1 1 0', minWidth: 96 }, props.boxStyle || null),
        },
        h(
          'button',
          {
            ref: triggerRef,
            type: 'button',
            className: 'dshCanvasPicker' + (props.triggerClassName ? ' ' + props.triggerClassName : ''),
            'data-dark': dark ? 'true' : undefined,
            title: props.title,
            // A flex row with an empty label collapses to its padding; keep the
            // trigger at a usable height even before a value is picked.
            style: Object.assign({ minHeight: 22 }, props.triggerStyle || null),
            onClick: () => {
              if (!open) {
                setQuery('')
                const found = (props.options || []).findIndex((option) => option.value === props.value)
                const start = found >= 0 ? found : 0
                activeRef.current = start
                setActive(start)
                if (props.onOpen) props.onOpen()
              }
              setOpen(!open)
            },
            onKeyDown: (event) => {
              if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
              event.preventDefault()
              if (!open) {
                setQuery('')
                if (props.onOpen) props.onOpen()
                setOpen(true)
              }
            },
          },
          h(SwapText, {
            className: 'dshComfySetSwap',
            text: current ? current.label : props.placeholder || '',
            reduced: reducedMotion,
            style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          }),
          // A bare text button reads as a label, not a chooser; the mark is what
          // says "this opens a list" when a neighbouring field has an arrow.
          props.chevron
            ? h(
                'span',
                { style: { flex: 'none', marginLeft: 6, fontSize: 10, lineHeight: 1, opacity: 0.55 } },
                '▾',
              )
            : null,
        ),
        menu && createPortal ? createPortal(menu, document.body) : menu,
      )
    }

    /**
     * Model picker over every provider DSH can route to. The value is the pair
     * "provider\0model": the same model id can be advertised by several
     * providers, so a bare id cannot name one route.
     */
    function LlmModelPicker(props) {
      const { catalog, error } = useLlmCatalog()
      useEffect(() => {
        llmCatalogStore.ensure()
      }, [])
      const value = props.model ? routeKey(props.provider, props.model) : ''
      const groups = []
      const known = new Set()
      const extra = [{ value: '', label: '跟随默认', title: '跟随 DSH 当前选中的模型' }]
      for (const group of catalog ? catalog.groups : []) {
        const options = group.models.map((model) => {
          const key = routeKey(group.id, model.id)
          known.add(key)
          return {
            value: key,
            label: model.badge ? model.name + ' · ' + model.badge : model.name,
            title: (group.name || group.id) + ' / ' + model.id + (model.description ? '\n' + model.description : ''),
          }
        })
        if (options.length > 0) groups.push({ label: group.name || group.id, options })
      }
      // A stored id the catalog does not advertise stays selectable: routing
      // accepts unlisted models, so the picker must not drop the stored choice.
      if (props.model && !known.has(value)) {
        extra.push({ value, label: props.model, title: '当前值（不在模型目录里）' })
      }
      groups.unshift({ label: '', options: extra })
      return h(
        'div',
        { style: { minWidth: 0 } },
        h(Dropdown, {
          title: props.title || '润色模型（跟随默认时用 DSH 当前选中的模型）',
          placeholder: error ? '模型：读取失败' : '跟随默认',
          value,
          groups,
          menuMinWidth: props.menuMinWidth || 260,
          dark: Boolean(props.dark),
          chevron: Boolean(props.chevron),
          triggerStyle: props.triggerStyle,
          onOpen: () => llmCatalogStore.load(true),
          onPick: props.onPick,
        }),
        error
          ? h(
              'div',
              {
                style: {
                  marginTop: 2,
                  fontSize: 10,
                  lineHeight: 1.4,
                  color: 'var(--dsw-alias-state-error-primary)',
                  wordBreak: 'break-word',
                },
              },
              error,
            )
          : null,
      )
    }

    /**
     * Contains a crash inside the zoom view. Without it a throwing child blanks the
     * whole slot entry, which looks like the panel silently disappearing.
     */
    class ZoomBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      render() {
        if (this.state.error) {
          return h(
            'div',
            {
              style: {
                position: 'fixed',
                inset: 0,
                zIndex: 1200,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 10,
                padding: 24,
                background: 'rgba(0, 0, 0, 0.72)',
                color: '#ffffff',
                fontSize: 12,
                lineHeight: 1.6,
                textAlign: 'center',
              },
            },
            h('span', { style: { fontWeight: 600 } }, '放大视图渲染失败'),
            h('span', { style: { opacity: 0.85, maxWidth: 520, wordBreak: 'break-word' } },
              String((this.state.error && this.state.error.message) || this.state.error)),
            h('button', {
              className: 'dshCanvasBtn',
              onClick: () => this.setState({ error: null }),
            }, '重试'),
          )
        }
        return this.props.children
      }
    }

    /**
     * Keeps one card's render failure inside that card. Without a boundary React
     * unmounts up to the shell, so a single broken panel reads as "the plugin
     * took the UI down" instead of "this card is broken".
     */
    class SlotBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      render() {
        if (this.state.error) {
          return h(
            'div',
            {
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                padding: '10px 12px',
                margin: 6,
                borderRadius: 8,
                border: '1px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-layer-1)',
                color: 'var(--dsw-alias-label-primary)',
                fontSize: 11,
                lineHeight: 1.5,
              },
            },
            h('span', { style: { fontWeight: 600 } }, String(this.props.label || 'ComfyUI') + ' 渲染失败'),
            h(
              'span',
              { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-word' } },
              String((this.state.error && this.state.error.message) || this.state.error),
            ),
            h(
              'button',
              {
                type: 'button',
                style: {
                  alignSelf: 'flex-start',
                  flex: 'none',
                  padding: '3px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--dsw-alias-border-l2)',
                  background: 'var(--dsw-alias-bg-layer-2)',
                  color: 'var(--dsw-alias-label-primary)',
                  fontSize: 11,
                  fontFamily: 'inherit',
                  cursor: 'pointer',
                },
                onClick: () => this.setState({ error: null }),
              },
              '重试',
            ),
          )
        }
        return this.props.children
      }
    }

    /** Slot-facing wrapper: every registered entry renders inside its own boundary. */
    function guardSlot(Component, label) {
      function Guarded(props) {
        return h(SlotBoundary, { label }, h(Component, props))
      }
      Guarded.displayName = 'Guarded(' + String(label || 'slot') + ')'
      return Guarded
    }

    /** One registration step; a throw must not cost the bundle its other cards. */
    function safe(label, fn) {
      try {
        return fn()
      } catch (error) {
        if (typeof console !== 'undefined' && console.error) {
          console.error('[dsh-comfy-enhance] ' + String(label) + '注册失败：', error)
        }
        return null
      }
    }

    /**
     * Full-screen working view: a larger canvas beside a flat list of every box,
     * so an overlapping box is always reachable even when it cannot be clicked in
     * the pile.
     */
    function ZoomOverlay(props) {
      const onClose = props.onClose
      const overlayNight = useSurfaceTheme('albumTheme').night
      const [localEditing, setLocalEditing] = useState(null)
      const [localDraft, setLocalDraft] = useState('')
      const [confirmRemove, setConfirmRemove] = useState(false)
      const [closing, setClosing] = useState(false)
      // Read once: the preference does not change mid-gesture.
      const [reducedMotion] = useState(
        () =>
          typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      )
      const closingRef = useRef(false)
      const closeTimer = useRef(null)
      const [summaryHeight, setSummaryHeight] = usePref('zoomSummaryHeight')
      const [descHeight, setDescHeight] = usePref('zoomDescHeight')
      const [sideWidth, setSideWidthPref] = usePref('zoomPanelWidth')
      const [liveSideWidth, setLiveSideWidth] = useState(null)
      const sideDragRef = useRef(null)
      const liveSideRef = useRef(null)
      const sideHandlersRef = useRef(null)
      const [preview, setPreview] = useState(false)
      const [rulerOn, setRulerOn] = usePref('canvasRuler')
      const boardWrapRef = useRef(null)
      const [canvasModels, setCanvasModels] = usePref('canvasModels')
      const [modelPanel, setModelPanel] = useState(false)
      const [job, setJob] = useState(() => jobStore.get())
      const [jobClock, setJobClock] = useState(() => Date.now())
      const jobActive = job !== null && (job.status === 'queued' || job.status === 'running')
      const summaryRef = useRef(null)
      const descRef = useRef(null)

      // The overlay unmounts only after the exit animation, so the timer must not
      // outlive the component.
      useEffect(
        () => () => {
          if (closeTimer.current) clearTimeout(closeTimer.current)
        },
        [],
      )

      // A side-width drag listens on window; drop those listeners with the overlay.
      useEffect(
        () => () => {
          const handlers = sideHandlersRef.current
          if (!handlers) return
          window.removeEventListener('pointermove', handlers.move)
          window.removeEventListener('pointerup', handlers.up)
          window.removeEventListener('pointercancel', handlers.up)
        },
        [],
      )

      useEffect(() => jobStore.subscribe(() => setJob(jobStore.get())), [])

      useEffect(() => {
        if (!jobActive) return undefined
        setJobClock(Date.now())
        const timer = setInterval(() => setJobClock(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [jobActive])

      const jobElapsed = job && job.at && jobClock ? Math.max(0, Math.floor((jobClock - job.at) / 1000)) : 0


      const missingModels = Array.isArray(props.missingModels) ? props.missingModels : null

      // Native textarea resize does not reliably fire mouseup on the element, so
      // the settled height is read off the box itself instead of the event.
      useEffect(() => {
        const node = summaryRef.current
        if (!node) return undefined
        let timer = null
        const observer = new ResizeObserver(() => {
          if (timer) clearTimeout(timer)
          timer = setTimeout(() => {
            const height = Math.round(node.offsetHeight)
            if (height > 0) setSummaryHeight(clampZoomHeight(height))
          }, 250)
        })
        observer.observe(node)
        return () => {
          observer.disconnect()
          if (timer) clearTimeout(timer)
        }
      }, [])

      useEffect(() => {
        const node = descRef.current
        if (!node) return undefined
        let timer = null
        const observer = new ResizeObserver(() => {
          if (timer) clearTimeout(timer)
          timer = setTimeout(() => {
            const height = Math.round(node.offsetHeight)
            if (height > 0) setDescHeight(clampZoomHeight(height))
          }, 250)
        })
        observer.observe(node)
        return () => {
          observer.disconnect()
          if (timer) clearTimeout(timer)
        }
      }, [props.selected])

      const requestClose = () => {
        if (closingRef.current) return
        closingRef.current = true
        setClosing(true)
        closeTimer.current = setTimeout(() => {
          if (onClose) onClose()
        }, 190)
      }

      // Between pointerdown and pointerup the live width wins; the stored one is
      // written once the drag ends.
      const sidePx = clampZoomSide(liveSideWidth === null ? sideWidth : liveSideWidth)

      const onSideMove = (event) => {
        const drag = sideDragRef.current
        if (!drag) return
        const limit = Math.max(200, Math.min(480, window.innerWidth * 0.5))
        const next = Math.min(limit, Math.max(200, drag.startWidth - (event.clientX - drag.startX)))
        liveSideRef.current = next
        setLiveSideWidth(next)
      }

      const onSideUp = () => {
        if (!sideDragRef.current) return
        sideDragRef.current = null
        window.removeEventListener('pointermove', onSideMove)
        window.removeEventListener('pointerup', onSideUp)
        window.removeEventListener('pointercancel', onSideUp)
        if (liveSideRef.current !== null) setSideWidthPref(clampZoomSide(liveSideRef.current))
        liveSideRef.current = null
        setLiveSideWidth(null)
      }

      const onSideDown = (event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        sideDragRef.current = { startX: event.clientX, startWidth: sidePx }
        liveSideRef.current = sidePx
        setLiveSideWidth(sidePx)
        sideHandlersRef.current = { move: onSideMove, up: onSideUp }
        window.addEventListener('pointermove', onSideMove)
        window.addEventListener('pointerup', onSideUp)
        window.addEventListener('pointercancel', onSideUp)
      }

      const overlayAnimation = closing
        ? 'dshComfyOverlayOut 160ms ease-out both'
        : 'dshComfyOverlayIn 200ms ease-out both'
      const panelAnimation = reducedMotion
        ? 'none'
        : closing
          ? 'dshComfyPanelOut 160ms ease-out both'
          : 'dshComfyPanelIn 220ms cubic-bezier(0.23, 1, 0.32, 1) both'

      useEffect(() => {
        if (!confirmRemove) return undefined
        const timer = setTimeout(() => setConfirmRemove(false), 4000)
        return () => clearTimeout(timer)
      }, [confirmRemove])

      /** Two-step delete: the second press within four seconds really removes it. */
      const requestRemove = () => {
        if (!confirmRemove) {
          setConfirmRemove(true)
          return
        }
        setConfirmRemove(false)
        props.onRemove(props.selected)
      }

      /** Opens the in-place editor from the box the user just double clicked. */
      const startLocalEdit = (index) => {
        const box = props.boxes[index]
        if (!box) return
        const meta = box.metadata || {}
        setLocalEditing(index)
        setLocalDraft(meta.type === 'text' ? meta.text || '' : meta.desc || '')
      }

      const cancelLocalEdit = () => {
        setLocalEditing(null)
        setLocalDraft('')
      }

      const commitLocalEdit = (value) => {
        const index = localEditing
        setLocalEditing(null)
        setLocalDraft('')
        if (index === null) return
        const box = props.boxes[index]
        if (!box) return
        const isText = Boolean((box.metadata || {}).type === 'text')
        props.onChange(index, { metadata: isText ? { text: value } : { desc: value } })
      }

      useEffect(() => {
        const onKey = (event) => {
          // An IME uses Escape to cancel a candidate; that must not close the panel.
          if (event.isComposing) return
          if (event.key === 'Escape') requestClose()
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [])

      const selectedBox = props.selected !== null ? props.boxes[props.selected] : null

      return h(
        'div',
        {
          style: Object.assign({}, OVERLAY, { animation: overlayAnimation, zoom: UI_SCALE }),
          // Only a click on the backdrop itself closes the overlay. Clicks that
          // bubble out of the panel (or a floating dialog) must not.
          onClick: (event) => {
            if (event.target === event.currentTarget) requestClose()
          },
          role: 'presentation',
        },
        h(
          'div',
          {
            style: Object.assign({}, PANEL, { animation: panelAnimation }),
            className: overlayNight ? 'dshComfySurface-dark' : 'dshComfySurface-light',
            role: 'dialog',
            'aria-label': 'MOSS 画框大视图',
            onClick: (event) => event.stopPropagation(),
          },
          h(
            'div',
            { style: PANEL_HEAD },
            h(
              'span',
              { style: { fontWeight: 600, whiteSpace: 'nowrap' } },
              '画框 MOSS · ' + props.width + ' × ' + props.height,
            ),
            jobActive
              ? h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: 6, flex: 'none' } },
                  h('span', {
                    style: {
                      width: 7,
                      height: 7,
                      borderRadius: '50%',
                      flex: 'none',
                      background: 'var(--dsw-alias-state-error-primary)',
                      animation: 'dshComfyJobPulse 1.1s ease-in-out infinite',
                    },
                  }),
                  h(
                    'span',
                    {
                      style: {
                        fontSize: 11,
                        fontWeight: 600,
                        color: 'var(--dsw-alias-state-error-primary)',
                        whiteSpace: 'nowrap',
                      },
                    },
                    job.status === 'running' ? '正在生成' : '排队中',
                  ),
                  h(
                    'span',
                    {
                      style: {
                        fontSize: 10,
                        color: 'rgba(255, 107, 107, 0.85)',
                        fontVariantNumeric: 'tabular-nums',
                      },
                    },
                    jobElapsed + 's',
                  ),
                  h(
                    'div',
                    {
                      style: {
                        width: 64,
                        height: 3,
                        borderRadius: 99,
                        background: 'var(--dsw-alias-bg-layer-2)',
                        overflow: 'hidden',
                        flex: 'none',
                      },
                    },
                    h('div', {
                      style: {
                        width: '40%',
                        height: '100%',
                        borderRadius: 99,
                        background: 'linear-gradient(90deg, var(--dsw-alias-state-error-primary), var(--dsw-alias-state-warn-primary))',
                        animation: 'dshComfyJobSlide 1.15s ease-in-out infinite',
                      },
                    }),
                  ),
                  h(
                    'button',
                    {
                      className: 'dshCanvasBtn',
                      style: {
                        flexShrink: 0,
                        padding: '2px 8px',
                        minHeight: 24,
                        color: 'var(--dsw-alias-state-error-primary)',
                        borderColor: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 50%, transparent)',
                      },
                      title: '停止任务',
                      onClick: cancelTrackedJob,
                    },
                    '停止',
                  ),
                )
              : props.status
                ? h(
                    'span',
                    {
                      style: Object.assign({}, CANVAS_SUB, {
                        fontSize: 11,
                        maxWidth: 170,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }),
                    },
                    props.status,
                  )
                : null,
            h('span', { style: { flex: 1 } }),
            h('span', { style: ZOOM_TOOL_LABEL }, '参考'),
            h(
              'div',
              { style: { flex: '0 1 200px', minWidth: 120 } },
              h(Dropdown, {
                title: '参考图（来自 ComfyUI 相册）',
                placeholder: '选择参考图',
                value: props.referenceUrl || '',
                options: [
                  { value: '', label: '无' },
                  ...(props.referenceOptions || []).map((option) => ({ value: option.url, label: option.label })),
                  ...(props.referenceKind === 'file' && props.referenceUrl
                    ? [{ value: props.referenceUrl, label: '本地 · ' + (props.referenceName || '') }]
                    : []),
                ],
                onOpen: () => {
                  if (props.onRefreshReference) props.onRefreshReference()
                },
                onPick: (value) => {
                  if (props.onReferencePick) props.onReferencePick(value)
                },
                dark: overlayNight,
              }),
            ),
            h('span', { style: ZOOM_TOOL_LABEL }, '比例'),
            h(
              'div',
              { style: { flex: 'none', width: 150 } },
              h(Dropdown, {
                title: '画面比例',
                placeholder: '比例',
                value: props.ratio || (props.ratioOptions && props.ratioOptions[0]) || '',
                options: (props.ratioOptions || []).map((option) => ({ value: option, label: option })),
                onPick: (value) => {
                  if (props.onRatioChange) props.onRatioChange(value)
                },
                dark: overlayNight,
              }),
            ),
            h('input', {
              type: 'number',
              value: props.megapixels || 1,
              min: props.mpMeta && typeof props.mpMeta.min === 'number' ? props.mpMeta.min : 0.1,
              max: props.mpMeta && typeof props.mpMeta.max === 'number' ? props.mpMeta.max : 16,
              step: props.mpMeta && typeof props.mpMeta.step === 'number' ? props.mpMeta.step : 0.1,
              style: Object.assign({}, RES_MP, NUM),
              title: '百万像素',
              onChange: (event) => {
                const next = Number(event.target.value)
                if (Number.isFinite(next) && next > 0 && props.onMegapixelsChange) {
                  props.onMegapixelsChange(next)
                }
              },
            }),
            h('span', { style: ZOOM_TOOL_LABEL }, 'MP'),
            h('span', { style: ZOOM_TOOL_LABEL }, '种子'),
            h('input', {
              type: 'number',
              value: (canvasModels.sampling && canvasModels.sampling.seed) || 0,
              disabled: (canvasModels.sampling && canvasModels.sampling.seedMode) === 'random',
              title:
                (canvasModels.sampling && canvasModels.sampling.seedMode) === 'random'
                  ? '随机模式：每次快速生成自动换种子'
                  : '固定种子',
              style: {
                flex: 'none',
                width: 92,
                boxSizing: 'border-box',
                fontSize: 11,
                padding: '5px 7px',
                borderRadius: 6,
                border: '1px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-layer-1)',
                color: 'var(--dsw-alias-label-primary)',
                fontFamily: 'inherit',
                opacity: (canvasModels.sampling && canvasModels.sampling.seedMode) === 'random' ? 0.55 : 1,
              },
              onChange: (event) => {
                const next = Number(event.target.value)
                if (!Number.isFinite(next)) return
                const sampling = Object.assign({}, canvasModels.sampling, {
                  seed: Math.max(0, Math.floor(next)),
                })
                setCanvasModels(Object.assign({}, canvasModels, { sampling }))
              },
            }),
            h(
              'button',
              {
                className: 'dshCanvasBtn',
                title:
                  (canvasModels.sampling && canvasModels.sampling.seedMode) === 'random'
                    ? '随机模式已开启：每次快速生成换一个种子'
                    : '开启随机模式：每次快速生成自动换种子',
                style: Object.assign(
                  {
                    flexShrink: 0,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                  },
                  (canvasModels.sampling && canvasModels.sampling.seedMode) === 'random'
                    ? { background: 'var(--dsw-alias-state-business-primary)', borderColor: 'var(--dsw-alias-state-business-primary)', color: 'var(--dshcomfy-on-brand, #ffffff)', fontWeight: 600 }
                    : null,
                ),
                onClick: () => {
                  const sampling = canvasModels.sampling || {}
                  const nextMode = sampling.seedMode === 'random' ? 'fixed' : 'random'
                  const patch = { seedMode: nextMode }
                  if (nextMode === 'random') patch.seed = Math.floor(Math.random() * 1e15)
                  setCanvasModels(Object.assign({}, canvasModels, { sampling: Object.assign({}, sampling, patch) }))
                },
              },
              h(Icon, { name: 'shuffle', size: 12 }),
              h('span', null, '随机'),
            ),
            h(
              'button',
              {
                className: 'dshCanvasBtn',
                title: '从参考图读取种子',
                style: { flexShrink: 0 },
                disabled: !props.referenceMeta,
                onClick: () => {
                  const meta = props.referenceMeta
                  const seed =
                    meta && meta.sampler && typeof meta.sampler.seed === 'number' ? meta.sampler.seed : null
                  if (seed === null) return
                  const sampling = Object.assign({}, canvasModels.sampling, { seed, seedMode: 'fixed' })
                  setCanvasModels(Object.assign({}, canvasModels, { sampling }))
                },
              },
              '读取',
            ),
            h(
              'span',
              { style: Object.assign({}, CANVAS_SUB, { fontSize: 11, whiteSpace: 'nowrap' }) },
              props.boxes.length + ' 个框',
            ),
            h(
              'button',
              {
                className: 'dshCanvasBtn',
                title: '标尺',
                style: { flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 4 },
                onClick: () => setRulerOn(!rulerOn),
              },
              h(Icon, { name: 'ruler', size: 12 }),
              h('span', null, '标尺'),
            ),
            h(
              'button',
              {
                className: 'dshCanvasBtn',
                title: '生成设置：模型 / LoRA / 采样',
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  flexShrink: 0,
                  whiteSpace: 'nowrap',
                },
                onClick: () => setModelPanel(true),
              },
              h(Icon, { name: 'sliders-horizontal', size: 12 }),
              h('span', null, '模型'),
            ),
            h(
              'button',
              {
                className: 'dshCanvasBtn',
                onClick: () => {
                  if (props.onAdd) props.onAdd()
                },
              },
              props.boxes.length === 0 ? '加第一个框' : '加框',
            ),
            h(
              'button',
              {
                className: 'dshCanvasBtn dshComfyGenBlue',
                title: '不经过 agent，直接把当前版式提交给 ComfyUI',
                style: {
                  background: 'var(--dsw-alias-state-business-primary)',
                  borderColor: 'var(--dsw-alias-state-business-primary)',
                  color: 'var(--dshcomfy-on-brand, #ffffff)',
                  fontWeight: 600,
                },
                onClick: () => {
                  if (props.onGenerate) props.onGenerate()
                },
              },
              '快速生成',
            ),
            h(
              'button',
              {
                className: 'dshCanvasBtn',
                disabled: props.boxes.length === 0,
                title: props.confirmSend ? '再点一次确认发送' : '把当前画板作为草稿交给 agent',
                style: {
                  borderColor: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent)',
                  color: 'var(--dsw-alias-state-business-primary)',
                  fontWeight: 600,
                  opacity: props.boxes.length === 0 ? 0.45 : 1,
                },
                onClick: () => {
                  if (props.onSend) props.onSend()
                },
              },
              props.confirmSend ? '确认发送？' : '发给 agent',
            ),
            h('button', { className: 'dshCanvasBtn', onClick: requestClose }, '关闭'),
          ),
          h(
            'div',
            { style: PANEL_BODY },
            h(
              'div',
              {
                // Size containment lets the board's width cap read the stage's
                // own height via cqh, instead of guessing from the viewport.
                className: 'dshComfyDesk',
                style: Object.assign({}, PANEL_STAGE, { containerType: 'size', position: 'relative' }),
              },
              h(
                'div',
                {
                  ref: boardWrapRef,
                  style: {
                    position: 'relative',
                    flex: 'none',
                    width: 'min(100%, calc(100cqh * ' + (props.width / props.height) + '))',
                    aspectRatio: props.width + ' / ' + props.height,
                    display: 'flex',
                  },
                },
                h(RulerLayer, {
                  width: props.width,
                  height: props.height,
                  rulerOn,
                  guides: props.guides,
                  onGuidesChange: props.onGuidesChange,
                  wrapRef: boardWrapRef,
                }),
                h(Board, {
                  width: props.width,
                  height: props.height,
                  boxes: props.boxes,
                  selected: props.selected,
                  onSelect: props.onSelect,
                  onChange: props.onChange,
                  onRemove: props.onRemove,
                  onAddAt: props.onAddAt,
                  // The overlay owns its editing session: routing it through the
                  // store costs a publish/notify round trip, and a stale closure
                  // there makes a double click silently do nothing.
                  editing: localEditing,
                  draft: localDraft,
                  // Plain (uncontrolled) editor, so the store re-renders cannot
                  // clobber an in-flight IME composition.
                  plainEditor: true,
                  reference: props.reference,
                  onReferenceError: props.onReferenceError,
                  onEditStart: startLocalEdit,
                  onDraftChange: setLocalDraft,
                  onEditCommit: commitLocalEdit,
                  onEditCancel: cancelLocalEdit,
                  preview,
                  fill: true,
                  guides: props.guides,
                }),
              ),
              h(
                'div',
                {
                  style: {
                    position: 'absolute',
                    left: '50%',
                    transform: 'translateX(-50%)',
                    bottom: 12,
                    fontSize: 10,
                    lineHeight: 1,
                    color: 'var(--dsw-alias-label-secondary)',
                    background: 'var(--dsw-alias-bg-layer-1)',
                    padding: '5px 10px',
                    borderRadius: 99,
                    opacity: 0.85,
                    pointerEvents: 'none',
                    whiteSpace: 'nowrap',
                    boxShadow: '0 2px 8px rgba(0, 0, 0, 0.15)',
                  },
                },
                '双击空白加框 · 双击框编辑 · 拖动移动 · 右下角缩放',
              ),
              h(
                'button',
                {
                  className: 'dshCanvasBtn',
                  style: {
                    position: 'absolute',
                    right: 18,
                    bottom: 18,
                    zIndex: 20,
                    // Fixed footprint: toggling the label must not resize the
                    // button and make it jump around.
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5,
                    width: 96,
                    height: 30,
                    padding: 0,
                    boxSizing: 'border-box',
                    whiteSpace: 'nowrap',
                    boxShadow: '0 1px 2px rgba(0, 0, 0, 0.08), 0 3px 10px rgba(0, 0, 0, 0.07)',
                  },
                  title: preview ? '退出预览，显示画框' : '隐藏画框，按实际画面预览',
                  onClick: () => setPreview(!preview),
                },
                h(Icon, { name: preview ? 'eye-off' : 'eye', size: 14 }),
                h('span', null, preview ? '退出预览' : '预览'),
              ),
            ),
            h(
              'div',
              { style: Object.assign({}, PANEL_SIDE, { position: 'relative', width: sidePx }) },
              h('div', {
                className: 'dshComfyZoom-resize',
                style: ZOOM_RESIZE_HANDLE,
                onPointerDown: onSideDown,
                title: '拖动调整宽度',
              }),
              h(
                'div',
                { style: PANEL_LIST },
                ...props.boxes.map((box, index) =>
                  h(
                    'button',
                    {
                      key: index,
                      type: 'button',
                      className: 'dshCanvasOption',
                      'data-on': props.selected === index ? 'true' : 'false',
                      style: LIST_ROW,
                      title: boxLabel(box),
                      onClick: () => props.onSelect(index),
                    },
                    h('span', { style: { flex: 'none', opacity: 0.65, fontSize: 10 } }, String(index + 1)),
                    h(
                      'span',
                      {
                        style: {
                          flex: 1,
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        },
                      },
                      boxLabel(box) || '未命名',
                    ),
                    h('span', { style: { flex: 'none', fontSize: 10, opacity: 0.7 } }, boxKind(box)),
                  ),
                ),
              ),
              selectedBox
                ? (() => {
                    const meta = selectedBox.metadata || {}
                    const isText = meta.type === 'text'
                    const patch = (next) => props.onChange(props.selected, { metadata: { ...meta, ...next } })
                    return h(
                      'div',
                      { style: ZOOM_INFO },
                      h(
                        'div',
                        { style: ZOOM_INFO_TITLE },
                        '第 ' + (props.selected + 1) + ' 个框 · ' + boxKind(selectedBox),
                      ),
                      h(SegmentToggle, {
                        value: isText ? 'text' : 'obj',
                        options: [
                          { value: 'obj', label: '画面元素' },
                          { value: 'text', label: '文字' },
                        ],
                        onChange: (value) => patch({ type: value }),
                      }),
                      isText
                        ? null
                        : h(
                            'label',
                            { style: ZOOM_CHECK_ROW },
                            h('input', {
                              type: 'checkbox',
                              checked: Boolean(meta.character),
                              onChange: (event) => patch({ character: event.target.checked }),
                            }),
                            '标记为人物',
                          ),
                      h('div', { style: ZOOM_INFO_BODY }, boxLabel(selectedBox) || '未命名'),
                      h(
                        'div',
                        { style: { marginTop: 2 } },
                        h(
                          'label',
                          {
                            style: {
                              display: 'block',
                              fontSize: 10,
                              color: 'var(--dsw-alias-label-secondary)',
                              marginBottom: 4,
                            },
                          },
                          '描述',
                        ),
                        h('textarea', {
                          key: 'zoom-desc-' + String(props.selected),
                          ref: descRef,
                          defaultValue: meta.desc || '',
                          style: Object.assign({}, ZOOM_SUMMARY_AREA, { height: clampZoomHeight(descHeight) }),
                          onMouseUp: (event) => setDescHeight(clampZoomHeight(event.currentTarget.offsetHeight)),
                          onChange: (event) => patch({ desc: event.target.value }),
                        }),
                      ),
                      h('div', { style: ZOOM_INFO_HINT }, '双击画框可直接编辑，改完点框外保存'),
                      h(
                        'div',
                        { style: { display: 'flex', gap: 6, marginTop: 4 } },
                        h(
                          'button',
                          {
                            className: 'dshCanvasBtn',
                            onClick: () => {
                              if (props.onAdd) props.onAdd()
                            },
                          },
                          '加框',
                        ),
                        h(
                          'button',
                          {
                            className: 'dshCanvasBtn',
                            'data-tone': confirmRemove ? 'danger' : undefined,
                            onClick: requestRemove,
                          },
                          confirmRemove ? '确认删除？' : '删除',
                        ),
                      ),
                    )
                  })()
                : h(
                    'div',
                    { style: EMPTY },
                    props.boxes.length === 0 ? '点上方「加第一个框」开始' : '点选一个框',
                  ),
              h(
                'div',
                { style: ZOOM_SUMMARY },
                h(
                  'label',
                  {
                    style: {
                      display: 'block',
                      fontSize: 11,
                      color: 'var(--dsw-alias-label-secondary)',
                      marginBottom: 4,
                    },
                  },
                  '正面提示词',
                ),
                h('textarea', {
                  ref: summaryRef,
                  defaultValue: props.summary || '',
                  style: Object.assign({}, ZOOM_SUMMARY_AREA, { height: clampZoomHeight(summaryHeight) }),
                  onMouseUp: (event) => setSummaryHeight(clampZoomHeight(event.currentTarget.offsetHeight)),
                  onChange: (event) => {
                    if (props.onSummaryChange) props.onSummaryChange(event.target.value)
                  },
                }),
              ),
              h(
                'div',
                { style: { padding: '0 10px 10px' } },
                h(
                  'label',
                  {
                    style: {
                      display: 'block',
                      fontSize: 11,
                      color: 'var(--dsw-alias-label-secondary)',
                      marginBottom: 4,
                    },
                  },
                  '负面提示词',
                ),
                h('textarea', {
                  defaultValue: props.negative || '',
                  placeholder: '留空则沿用模板',
                  style: Object.assign({}, ZOOM_SUMMARY_AREA, { height: 64 }),
                  onChange: (event) => {
                    if (props.onNegativeChange) props.onNegativeChange(event.target.value)
                  },
                }),
              ),
            ),
          ),
          h(ModelSettingsDialog, {
            open: modelPanel,
            models: canvasModels,
            onChange: setCanvasModels,
            onClose: () => setModelPanel(false),
            night: overlayNight,
            referenceMeta: props.referenceMeta,
          }),
          missingModels && missingModels.length > 0
            ? h(
                'div',
                {
                  style: {
                    position: 'fixed',
                    inset: 0,
                    zIndex: 61,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: 'rgba(0, 0, 0, 0.45)',
                  },
                  onClick: (event) => {
                    if (event.target !== event.currentTarget) return
                    if (props.onClearMissing) props.onClearMissing()
                  },
                },
                h(
                  'div',
                  {
                    className: overlayNight ? 'dshComfySurface-dark' : 'dshComfySurface-light',
                    style: {
                      width: 400,
                      maxWidth: 'calc(100vw - 32px)',
                      boxSizing: 'border-box',
                      padding: 16,
                      borderRadius: 12,
                      background: 'var(--dsw-alias-bg-base)',
                      color: 'var(--dsw-alias-label-primary)',
                      border: '1px solid var(--dsw-alias-border-l2)',
                      boxShadow: '0 18px 48px rgba(0, 0, 0, 0.4)',
                    },
                    onClick: (event) => event.stopPropagation(),
                  },
                  h(
                    'div',
                    {
                      style: {
                        fontWeight: 600,
                        fontSize: 12,
                        marginBottom: 8,
                        color: 'var(--dsw-alias-state-error-primary)',
                      },
                    },
                    '缺少模型，无法生成',
                  ),
                  ...missingModels.map((entry, index) =>
                    h(
                      'div',
                      { key: index, style: { fontSize: 11, marginBottom: 4 } },
                      String(entry && entry.kind ? entry.kind.toUpperCase() : '模型') +
                        '：' +
                        String((entry && entry.file) || ''),
                    ),
                  ),
                  h(
                    'div',
                    {
                      style: {
                        fontSize: 11,
                        color: 'var(--dsw-alias-label-secondary)',
                        lineHeight: 1.5,
                        margin: '8px 0 12px',
                      },
                    },
                    '把这些文件放进 ComfyUI 的 models 对应目录，或在「模型」里换一个已安装的模型。',
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', justifyContent: 'flex-end', gap: 6 } },
                    h(
                      'button',
                      {
                        className: 'dshCanvasBtn',
                        onClick: () => {
                          if (props.onClearMissing) props.onClearMissing()
                          setModelPanel(true)
                        },
                      },
                      '去设置',
                    ),
                    h(
                      'button',
                      {
                        className: 'dshCanvasBtn',
                        'data-tone': 'primary',
                        onClick: () => {
                          if (props.onClearMissing) props.onClearMissing()
                        },
                      },
                      '知道了',
                    ),
                  ),
                ),
              )
            : null,
        ),
      )
    }

    /**
     * The canvas tab and the frame-wide overlay seat sit on different contexts, so
     * a tiny store carries the open flag and the working copy between them.
     */
    const zoomStore = (() => {
      let state = null
      const listeners = new Set()
      const notify = () => {
        for (const listener of [...listeners]) listener()
      }
      return {
        get: () => state,
        set(next) {
          state = next
          notify()
        },
        /** Open or close without discarding the working copy the canvas published. */
        setOpen(open) {
          if (!state) return
          state = Object.assign({}, state, { open: Boolean(open) })
          notify()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    })()

    /** Rendered in the frame-wide overlay seat, outside every column container. */
    function ZoomHost() {
      const [state, setState] = useState(zoomStore.get())
      useEffect(() => zoomStore.subscribe(() => setState(zoomStore.get())), [])
      if (!state || !state.open) return null
      return h(ZoomBoundary, null, h(ZoomOverlay, state))
    }

    function Inspector(props) {
      const box = props.box
      const meta = box.metadata || {}
      const type = meta.type || 'obj'
      const patchMeta = (patch) => props.onChange({ metadata: { ...meta, ...patch } })
      const patchBox = (patch) => props.onChange(patch)

      const numeric = (key, label) =>
        h(
          'div',
          { key, style: NUM_CELL },
          h('span', { style: NUM_LABEL }, label),
          h('input', {
            type: 'number',
            value: box[key],
            style: Object.assign({}, INPUT, NUM),
            onChange: (event) => patchBox({ [key]: Number(event.target.value) || 0 }),
          }),
        )

      return h(
        'div',
        { style: INSPECTOR },
        h(
          'div',
          { style: INSPECTOR_HEAD },
          h('span', { style: { fontWeight: 600, fontSize: 12 } }, '画框 ' + (props.index + 1)),
          h('span', { style: Object.assign({}, NUM, { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' }) },
            box.width + ' × ' + box.height),
          h('span', { style: { flex: 1 } }),
          h('button', { className: 'dshCanvasBtn', 'data-tone': 'danger', onClick: props.onRemove }, '删除'),
        ),
        h(
          'div',
          { style: { marginBottom: 16 } },
          h('span', { style: FIELD_LABEL }, '类型'),
          h(SegmentToggle, {
            value: type,
            options: [
              { value: 'obj', label: '画面元素' },
              { value: 'text', label: '文字' },
            ],
            onChange: (value) => patchMeta({ type: value }),
          }),
        ),
        type === 'text'
          ? h(
              'div',
              { style: { marginBottom: 14 } },
              h('label', { style: FIELD_LABEL }, '文字'),
              h('input', {
                value: meta.text || '',
                style: INPUT,
                placeholder: '框里要出现的文字',
                onChange: (event) => patchMeta({ text: event.target.value }),
              }),
            )
          : h(
              'div',
              { style: { marginBottom: 14 } },
              h(
                'label',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 7,
                    fontSize: 11,
                    cursor: 'pointer',
                    color: 'var(--dsw-alias-label-primary)',
                  },
                },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(meta.character),
                  onChange: (event) => patchMeta({ character: event.target.checked }),
                }),
                h('span', null, '标记为人物（character）'),
              ),
            ),
        h(
          'div',
          null,
          h(
            'label',
            { style: FIELD_LABEL },
            '描述',
            String(meta.desc || '').trim()
              ? null
              : h(
                  'span',
                  { style: { color: 'var(--dsw-alias-state-error-primary)', marginLeft: 6 } },
                  '必填',
                ),
          ),
          h('textarea', {
            value: meta.desc || '',
            style: Object.assign({}, AREA, {
              borderColor: String(meta.desc || '').trim()
                ? 'var(--dsw-alias-border-l2)'
                : 'var(--dsw-alias-state-error-primary)',
            }),
            placeholder: meta.type === 'text'
              ? '这个字长什么样：字体、颜色、粗细、有无底色边框'
              : '这个框里画什么（会作为该框的 caption）',
            onChange: (event) => patchMeta({ desc: event.target.value }),
          }),
        ),
        h('div', { style: NUM_GRID }, numeric('x', 'x'), numeric('y', 'y'), numeric('width', '宽'), numeric('height', '高')),
      )
    }

    function CanvasTab(props) {
      const [files, setFiles] = useState(null)
      const [file, setFile] = usePref('canvasFile')
      const [nodeId, setNodeId] = useState(null)
      const [size, setSize] = useState({ width: 1024, height: 1024 })
      const [boxes, setBoxes] = useState([])
      // Layout guides: { axis: 'h' | 'v', pos } in canvas pixels.
      const [guides, setGuides] = useState([])
      const [selected, setSelected] = useState(null)
      const [dirty, setDirty] = useState(false)
      const [status, setStatus] = useState('')
      const [error, setError] = useState('')
      const [ratio, setRatio] = useState('')
      const [megapixels, setMegapixels] = useState(1)
      const [multiple, setMultiple] = useState(16)
      const [summary, setSummary] = useState('')
      const [ratioOptions, setRatioOptions] = useState([])
      const [mpMeta, setMpMeta] = useState({ min: 0.1, max: 16, step: 0.1 })
      const [confirmSend, setConfirmSend] = useState(false)
      const [submitting, setSubmitting] = useState(false)
      const [clearOpen, setClearOpen] = useState(false)
      const [clearing, setClearing] = useState(false)
      const [confirmReset, setConfirmReset] = useState(false)
      const [reloadNonce, setReloadNonce] = useState(0)
      const [lastRemoved, setLastRemoved] = useState(null)
      const [editing, setEditing] = useState(null)
      const [draft, setDraft] = useState('')
      const [referenceOptions, setReferenceOptions] = useState([])
      // Album item meta keyed by image URL, so the canvas can read the settings
      // (seed, models, LoRA) of whatever picture it is tracing.
      const [albumMetaByUrl, setAlbumMetaByUrl] = useState({})
      const [referenceUrl, setReferenceUrl] = useState('')
      const [referenceKind, setReferenceKind] = useState('')
      const [referenceName, setReferenceName] = useState('')
      const [referenceOpacity, setReferenceOpacity] = useState(55)
      const [negative, setNegative] = useState('')
      /** Set by the polling effect so opening the dropdown can refresh on demand. */
      const refreshAlbum = useRef(null)
      const canvasSurfaceTheme = useSurfaceTheme('albumTheme')
      const canvasNight = canvasSurfaceTheme.night
      const [canvasModels, setCanvasModels] = usePref('canvasModels')
      // The zoom overlay publishes a snapshot of this component's callbacks; read
      // the live models through a ref so a freshly edited model actually applies.
      const canvasModelsRef = useRef(canvasModels)
      canvasModelsRef.current = canvasModels
      const [modelPanel, setModelPanel] = useState(false)
      const [preview, setPreview] = useState(false)
      const [trackedJob, setTrackedJob] = useState(() => jobStore.get())
      const [quickMissing, setQuickMissing] = useState(null)
      // Generation meta of the picture currently used as the reference.
      const referenceMeta = referenceUrl && albumMetaByUrl[referenceUrl] ? albumMetaByUrl[referenceUrl] : null

      useEffect(() => jobStore.subscribe(() => setTrackedJob(jobStore.get())), [])

      const [jobClock, setJobClock] = useState(() => Date.now())
      const trackedActive =
        trackedJob !== null && (trackedJob.status === 'queued' || trackedJob.status === 'running')

      useEffect(() => {
        if (!trackedActive) return undefined
        setJobClock(Date.now())
        const timer = setInterval(() => setJobClock(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [trackedActive])

      const trackedElapsed =
        trackedJob && trackedJob.at ? Math.max(0, Math.floor((jobClock - trackedJob.at) / 1000)) : 0

      // A canvas-initiated render replaces the reference with its own result, so
      // the next iteration starts from what just came out.
      useEffect(() => {
        if (!trackedJob || trackedJob.status !== 'done') return
        if (trackedJob.origin !== 'canvas' || !trackedJob.imageUrl) return
        setReferenceUrl(trackedJob.imageUrl)
        setReferenceKind('album')
        setReferenceName(trackedJob.filename || '')
        setDirty(true)
      }, [trackedJob])

      // Reference images come from the ComfyUI album plugin when it is enabled.
      // Polled so a render that finishes while the board is open shows up without
      // a reload.
      useEffect(() => {
        let alive = true
        let timer = null

        const load = async () => {
          try {
            const res = await fetch('/plugin/comfy-status/album', { cache: 'no-store' })
            const data = await res.json()
            // The album endpoint answers { up, count, items, running } and carries
            // no `ok` flag, unlike this plugin's own routes.
            if (!alive || !data) return
            const items = Array.isArray(data.items) ? data.items : []
            const options = []
            const metaByUrl = {}
            for (const item of items) {
              for (const image of item.images || []) {
                if (image && image.url) {
                  options.push({ url: image.url, label: image.filename || image.url })
                  metaByUrl[image.url] = item.meta || null
                }
              }
            }
            setAlbumMetaByUrl(metaByUrl)
            const signature = options.map((option) => option.url).join('|')
            setReferenceOptions((previous) => {
              // Keep the same array when nothing changed, so the panel does not
              // re-render every poll.
              return previous.map((option) => option.url).join('|') === signature ? previous : options
            })
          } catch {
            // The album plugin may be switched off; the file picker still works.
          }
        }

        let refreshTimer = null
        const refreshSoon = () => {
          if (!alive) return
          load()
          if (refreshTimer) clearTimeout(refreshTimer)
          refreshTimer = setTimeout(() => {
            refreshTimer = null
            if (alive) load()
          }, 2500)
        }
        load()
        refreshAlbum.current = load
        const unsubscribeEvents = comfyEvents.subscribe((event) => {
          const type = event && event.type
          if (type === 'execution_success' || type === 'executed') refreshSoon()
        })
        return () => {
          alive = false
          if (refreshTimer) clearTimeout(refreshTimer)
          unsubscribeEvents()
        }
      }, [])

      // Revoke the previous blob URL whenever the local reference is replaced.
      useEffect(() => {
        return () => {
          if (referenceKind === 'file' && referenceUrl && referenceUrl.startsWith('blob:')) {
            URL.revokeObjectURL(referenceUrl)
          }
        }
      }, [referenceKind, referenceUrl])

      const pickReferenceFile = (event) => {
        const file = event.target.files && event.target.files[0]
        event.target.value = ''
        if (!file) return
        setReferenceUrl(URL.createObjectURL(file))
        setReferenceKind('file')
        setReferenceName(file.name)
        setDirty(true)
      }

      const clearReference = () => {
        setReferenceUrl('')
        setReferenceKind('')
        setReferenceName('')
        setDirty(true)
      }

      const chooseReference = (value) => {
        if (!value) {
          clearReference()
          return
        }
        setReferenceUrl(value)
        setReferenceKind(value.startsWith('blob:') ? 'file' : 'album')
        setDirty(true)
      }

      useEffect(() => {
        if (!confirmReset) return undefined
        const timer = setTimeout(() => setConfirmReset(false), 4000)
        return () => clearTimeout(timer)
      }, [confirmReset])

      /** Drop the stored draft and reload the workflow's own values. */
      const requestReset = () => {
        if (!confirmReset) {
          setConfirmReset(true)
          return
        }
        setConfirmReset(false)
        clearDraft(file)
        // Reset means a blank board. Reloading the workflow would pull its sample
        // caption and preset boxes straight back in, so clear the working copy.
        setBoxes([])
        setSelected(null)
        setEditing(null)
        setSummary('')
        setDirty(false)
        setStatus('已重置为空白画板')
      }

      useEffect(() => {
        if (!confirmSend) return undefined
        const timer = setTimeout(() => setConfirmSend(false), 4000)
        return () => clearTimeout(timer)
      }, [confirmSend])

      useEffect(() => {
        let alive = true
        fetch(API + '/resolutions', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!alive || !data.ok) return
            setRatioOptions(data.ratios || [])
            if (data.megapixels && typeof data.megapixels.min === 'number') {
              setMpMeta({
                min: data.megapixels.min,
                max: data.megapixels.max,
                step: data.megapixels.step,
              })
            }
          })
          .catch(() => {
            // Without the list the canvas still works at its stored size.
          })
        return () => {
          alive = false
        }
      }, [])

      useEffect(() => {
        let alive = true
        fetch(API + '/workflows', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!alive) return
            if (!data.ok) throw new Error(data.error || '无法读取工作流目录')
            const list = data.files || []
            setFiles(list)
            if (list.length > 0) {
              const saved = pluginPrefs.get().canvasFile
              const valid = typeof saved === 'string' && list.some((item) => item.name === saved)
              setFile(valid ? saved : list[0].name)
            }
          })
          .catch((err) => {
            if (alive) setError(describeError(err))
          })
        return () => {
          alive = false
        }
      }, [])

      useEffect(() => {
        if (!file) return undefined
        let alive = true
        setError('')
        setStatus('')
        fetch(API + '/workflow?file=' + encodeURIComponent(file), { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!alive) return
            if (!data.ok) throw new Error(data.error || '无法读取工作流')
            const wf = data.workflow
            const node = (wf.nodes || []).find((item) => item.type === NODE_TYPE)
            if (!node) {
              setNodeId(null)
              setBoxes([])
              setSelected(null)
              setSummary('')
              setDirty(false)
              return
            }
            const values = Array.isArray(node.widgets_values) ? node.widgets_values : []
            const width = typeof values[0] === 'number' ? values[0] : 1024
            const height = typeof values[1] === 'number' ? values[1] : 1024
            const resolver = (wf.nodes || []).find((item) => item.type === 'ResolutionSelector')
            const resolverValues = resolver && Array.isArray(resolver.widgets_values) ? resolver.widgets_values : []
            const wfRatio = typeof resolverValues[0] === 'string' ? resolverValues[0] : ''
            const wfMegapixels = typeof resolverValues[1] === 'number' ? resolverValues[1] : 1
            const wfMultiple = typeof resolverValues[2] === 'number' ? resolverValues[2] : 16
            // The whole-image caption lives on MOSSImageLayoutPrompt's `prompt`.
            const layoutNode = (wf.nodes || []).find((item) => item.type === 'MOSSImageLayoutPrompt')
            const wfSummary =
              layoutNode && Array.isArray(layoutNode.widgets_values) && typeof layoutNode.widgets_values[0] === 'string'
                ? layoutNode.widgets_values[0]
                : ''

            // An unsent draft wins over the file: it is what the user last saw.
            // The template's preset boxes are intentionally ignored: a fresh board
            // starts empty and the user adds boxes from the toolbar.
            const draft = readDraft(file)
            const useWidth = draft && typeof draft.width === 'number' ? draft.width : width
            const useHeight = draft && typeof draft.height === 'number' ? draft.height : height
            const useBoxes = draft ? draft.boxes : []

            setNodeId(node.id)
            setSize({ width: useWidth, height: useHeight })
            setRatio(draft && typeof draft.ratio === 'string' ? draft.ratio : wfRatio)
            setMegapixels(draft && typeof draft.megapixels === 'number' ? draft.megapixels : wfMegapixels)
            setMultiple(draft && typeof draft.multiple === 'number' ? draft.multiple : wfMultiple)
            setSummary(draft && typeof draft.summary === 'string' ? draft.summary : wfSummary)
            setBoxes(sanitizeBoxes(useBoxes, useWidth, useHeight))
            setGuides(Array.isArray(draft && draft.guides) ? draft.guides.map(normalizeGuide).filter(Boolean) : [])
            setSelected(useBoxes.length > 0 ? 0 : null)
            // A local file's blob URL dies with the page, so only album references
            // are restored; the opacity choice still comes back either way.
            const draftKind = draft && typeof draft.referenceKind === 'string' ? draft.referenceKind : ''
            if (draftKind === 'album' && typeof draft.referenceUrl === 'string' && draft.referenceUrl) {
              setReferenceUrl(draft.referenceUrl)
              setReferenceKind('album')
              setReferenceName(typeof draft.referenceName === 'string' ? draft.referenceName : '')
            } else if (draft) {
              setReferenceUrl('')
              setReferenceKind('')
              setReferenceName('')
            }
            if (draft && typeof draft.referenceOpacity === 'number') {
              setReferenceOpacity(clamp(draft.referenceOpacity, 0, 100))
            }
            setNegative(draft && typeof draft.negative === 'string' ? draft.negative : '')
            setDirty(Boolean(draft))
            if (draft) setStatus('已恢复上次未发送的编辑')
          })
          .catch((err) => {
            if (alive) setError(describeError(err))
          })
        return () => {
          alive = false
        }
      }, [file, reloadNonce])

      // Persist the working copy so leaving and returning to the tab loses nothing.
      // Only dirty state is stored: a untouched view keeps no draft, which is what
      // makes "reset" stay clean.
      useEffect(() => {
        if (!file || nodeId === null || !dirty) return undefined
        const timer = setTimeout(() => {
          writeDraft(file, {
            width: size.width,
            height: size.height,
            ratio,
            megapixels,
            multiple,
            summary,
            boxes,
            guides,
            referenceUrl,
            referenceKind,
            referenceName,
            referenceOpacity,
            negative,
          })
        }, 400)
        return () => clearTimeout(timer)
      }, [file, nodeId, dirty, size, ratio, megapixels, multiple, summary, boxes, guides, referenceUrl, referenceKind, referenceName, referenceOpacity, negative])

      const changeBox = (index, patch) => {
        setBoxes((current) =>
          current.map((box, at) =>
            at === index ? { ...box, ...patch, metadata: { ...box.metadata, ...(patch.metadata || {}) } } : box,
          ),
        )
        setDirty(true)
      }

      const addBox = () => {
        const next = {
          x: Math.round(size.width * 0.1),
          y: Math.round(size.height * 0.1),
          width: Math.round(size.width * 0.3),
          height: Math.round(size.height * 0.3),
          metadata: { type: 'obj', text: '', desc: '', palette: [] },
        }
        setBoxes((current) => [...current, next])
        setSelected(boxes.length)
        setDirty(true)
      }

      /** A double click on empty board space drops a 100×100 box centred there. */
      const addBoxAt = (x, y) => {
        const side = 100
        const next = {
          x: Math.round(clamp(x - side / 2, 0, Math.max(0, size.width - side))),
          y: Math.round(clamp(y - side / 2, 0, Math.max(0, size.height - side))),
          width: side,
          height: side,
          metadata: { type: 'obj', text: '', desc: '', palette: [] },
        }
        setBoxes((current) => [...current, next])
        setSelected(boxes.length)
        setDirty(true)
      }

      const removeBox = (index) => {
        const removed = boxes[index]
        if (!removed) return
        setBoxes((current) => current.filter((_, at) => at !== index))
        setSelected(null)
        setEditing(null)
        setDirty(true)
        // Keep the last removal so a right-click slip is one click away from undone.
        setLastRemoved({ box: removed, index })
      }

      /** Double click edits what that box type actually carries. */
      const startEdit = (index) => {
        const box = boxes[index]
        if (!box) return
        const meta = box.metadata || {}
        setSelected(index)
        setEditing(index)
        // A text box prints its text; every other box only has a description.
        setDraft(meta.type === 'text' ? meta.text || '' : meta.desc || '')
      }

      const commitEdit = (value) => {
        if (editing === null) return
        const index = editing
        const box = boxes[index]
        const isText = Boolean(box && (box.metadata || {}).type === 'text')
        // The editor is uncontrolled and passes the DOM value; fall back to the
        // stored draft when nothing was passed.
        const finalValue = typeof value === 'string' ? value : draft
        setEditing(null)
        changeBox(index, { metadata: isText ? { text: finalValue } : { desc: finalValue } })
      }

      const cancelEdit = () => {
        setEditing(null)
        setDraft('')
      }

      const undoRemove = () => {
        if (!lastRemoved) return
        const { box, index } = lastRemoved
        setBoxes((current) => {
          const next = [...current]
          next.splice(Math.min(index, next.length), 0, box)
          return next
        })
        setSelected(Math.min(index, boxes.length))
        setLastRemoved(null)
        setDirty(true)
      }

      /** Empty the board in one step; the confirm dialog is the safety net. */
      const clearBoxes = () => {
        if (boxes.length === 0 || clearing) return
        const total = boxes.length
        // Rows collapse one after another; the board is emptied once they are gone.
        const step = Math.min(18, Math.floor(200 / Math.max(1, total)))
        setClearing(true)
        setTimeout(() => {
          setBoxes([])
          setSelected(null)
          setEditing(null)
          setLastRemoved(null)
          setDirty(true)
          setClearing(false)
          setStatus('已清空 ' + total + ' 个画框')
        }, 240 + step * total)
      }

      /**
       * Change the canvas ratio. The boxes are absolute pixel coordinates, so a
       * new canvas size would strand them; every box is scaled by the same
       * factor to keep the composition intact.
       */
      const applyResolution = (nextRatio, nextMegapixels) => {
        const target = resolveSize(nextRatio, nextMegapixels, multiple)
        if (target.width === size.width && target.height === size.height) {
          setRatio(nextRatio)
          setMegapixels(nextMegapixels)
          return
        }
        const sx = target.width / Math.max(1, size.width)
        const sy = target.height / Math.max(1, size.height)
        setBoxes((current) =>
          current.map((box) => ({
            ...box,
            x: Math.round(clamp(box.x * sx, 0, Math.max(0, target.width - 1))),
            y: Math.round(clamp(box.y * sy, 0, Math.max(0, target.height - 1))),
            width: Math.max(8, Math.round(box.width * sx)),
            height: Math.max(8, Math.round(box.height * sy)),
          })),
        )
        setGuides((current) =>
          current.map((guide) => ({
            ...guide,
            pos: Math.round(guide.pos * (guide.axis === 'h' ? sy : sx)),
          })),
        )
        setSize(target)
        setRatio(nextRatio)
        setMegapixels(nextMegapixels)
        setDirty(true)
      }

      /**
       * Hand the canvas to the agent as an editable draft card over the composer.
       * Nothing is sent until the user confirms the card's submit.
       */
      const sendToAgent = () => {
        if (boxes.length === 0) {
          setStatus('画布上还没有框')
          return
        }
        // Two-step: the first click only arms the button (it turns into
        // "确认发送？"), the second one within 4s hands the draft over. The
        // arming state was wired but never set, so it used to send at once.
        if (!confirmSend) {
          setConfirmSend(true)
          return
        }
        setConfirmSend(false)
        const layout = buildMossLayout(summary, size.width, size.height, boxes)
        const emptyCaptions = boxes.filter((box) => !String((box.metadata || {}).desc || '').trim()).length
        const text = [
          'MOSS 画板（' +
            file +
            ' · ' +
            size.width +
            '×' +
            size.height +
            ' · ' +
            boxes.length +
            ' 个框' +
            (emptyCaptions > 0 ? '，其中 ' + emptyCaptions + ' 个还没写 desc' : '') +
            '）',
          '```json',
          JSON.stringify(layout, null, 2),
          '```',
          'caption 就是每个框的 desc，空的请补；bbox 已按 abs_centralized / yxyx 算好，不要改动。',
        ].join('\n')
        draftStore.set({
          open: true,
          sessionId: (props && props.sessionId) || '',
          title: 'MOSS 画板 · ' + file,
          text,
          mode: 'final',
          note: '',
        })
        setStatus('草稿已打开：可在输入框上方编辑后提交')
      }

      /** Direct preview: hand the current layout to ComfyUI without the agent. */
      const quickGenerate = async () => {
        const plainPrompt = String(summary || '').trim()
        if (boxes.length === 0 && !plainPrompt) {
          setStatus('画布上还没有框：可以先写整图描述做文生图')
          return
        }
        const layout = boxes.length > 0 ? buildMossLayout(summary, size.width, size.height, boxes) : null
        const stored = canvasModelsRef.current || {}
        let sampling = stored.sampling || {}
        if (sampling.seedMode === 'random') {
          // Random mode: a fresh seed per submission, then shown in the field so
          // the run can be reproduced.
          sampling = Object.assign({}, sampling, { seed: Math.floor(Math.random() * 1e15) })
          setCanvasModels(Object.assign({}, stored, { sampling }))
        }
        const models = Object.assign({}, stored, { sampling })
        if (submitting) return
        setSubmitting(true)
        setStatus('正在提交…')
        try {
          const res = await fetch('/plugin/comfy-canvas/generate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              layout,
              plainPrompt: boxes.length === 0 ? plainPrompt : '',
              models,
              width: size.width,
              height: size.height,
              negative,
            }),
          })
          const data = await res.json().catch(() => null)
          if (data && data.code === 'missing-models') {
            setQuickMissing(Array.isArray(data.missing) ? data.missing : [])
            setStatus('缺少模型，查看提示')
            return
          }
          if (!res.ok || !data || !data.ok) {
            throw new Error((data && data.error) || 'HTTP ' + res.status)
          }
          setQuickMissing(null)
          jobStore.start(data.promptId, 'canvas')
          setStatus('已提交，正在生成')
        } catch (error) {
          setStatus('提交失败：' + describeError(error))
        } finally {
          setSubmitting(false)
        }
      }

      const hasNode = nodeId !== null

      /** Publish the working copy to the overlay store; `open` is explicit so the
       *  open button hands over the freshest data the moment it opens. */
      const publishZoom = (open) => {
        zoomStore.set({
          open: Boolean(open),
          width: size.width,
          height: size.height,
          boxes,
          selected,
          editing,
          draft,
          reference: referenceUrl ? { url: referenceUrl, opacity: referenceOpacity / 100 } : null,
          onReferenceError: clearReference,
          onChange: changeBox,
          onRemove: removeBox,
          onSelect: setSelected,
          onEditStart: startEdit,
          onDraftChange: setDraft,
          onEditCommit: commitEdit,
          onEditCancel: cancelEdit,
          onAdd: addBox,
          onAddAt: addBoxAt,
          onClose: () => zoomStore.setOpen(false),
          summary,
          onSummaryChange: (value) => {
            setSummary(value)
            setDirty(true)
          },
          negative,
          onNegativeChange: (value) => {
            setNegative(value)
            setDirty(true)
          },
          onSend: sendToAgent,
          onGenerate: quickGenerate,
          confirmSend,
          status,
          referenceUrl,
          referenceKind,
          referenceName,
          referenceOptions,
          onReferencePick: chooseReference,
          onRefreshReference: () => {
            if (refreshAlbum.current) refreshAlbum.current()
          },
          ratioOptions,
          ratio,
          megapixels,
          mpMeta,
          onRatioChange: (value) => applyResolution(value, megapixels),
          onMegapixelsChange: (value) => applyResolution(ratio || ratioOptions[0], value),
          missingModels: quickMissing,
          onClearMissing: () => setQuickMissing(null),
          referenceMeta,
          guides,
          onGuidesChange: (next) => {
            setGuides(Array.isArray(next) ? next : [])
            setDirty(true)
          },
        })
      }

      // Hand the working copy to the frame-wide overlay host. It renders outside
      // this pane, so a fixed overlay here would be clipped by the column.
      useEffect(() => {
        publishZoom(Boolean(zoomStore.get() && zoomStore.get().open))
      }, [
        size.width,
        size.height,
        boxes,
        selected,
        editing,
        draft,
        referenceUrl,
        referenceOpacity,
        summary,
        confirmSend,
        status,
        referenceKind,
        referenceName,
        referenceOptions,
        ratioOptions,
        ratio,
        megapixels,
        mpMeta,
        quickMissing,
        referenceMeta,
        guides,
      ])

      // The overlay owns its open flag in the store: unmounting this tab (an agent
      // turn, a tab switch) must not slam the working view shut.
      let body
      if (error) {
        const workflowError = /CreateBoundingBoxes|没有画板|工作流/.test(String(error))
        body = h(
          'div',
          { style: Object.assign({}, EMPTY, { color: 'var(--dsw-alias-state-error-primary)' }) },
          error,
          workflowError ? null : h(LaunchComfyButton, { marginTop: 8 }),
        )
      }
      else if (files === null) body = h('div', { style: EMPTY }, '正在读取工作流…')
      else if (files.length === 0) body = h('div', { style: EMPTY }, '工作流目录是空的')
      else if (!hasNode)
        body = h(
          'div',
          { style: EMPTY },
          '这个工作流里没有 CreateBoundingBoxes 节点',
          h('div', { style: { marginTop: 8 } }, '先在 ComfyUI 里打开带画板的模板并另存为工作流'),
        )
      else
        body = h(
          React.Fragment,
          null,
          h(
            'div',
            { style: STAGE, className: 'dshComfyDesk' },
            h(
              'div',
              { style: RES_ROW },
              ratioOptions.length > 0
                ? h(
                    React.Fragment,
                    null,
                    h('span', { style: RES_LABEL }, '比例'),
                    h(
                      'div',
                      { style: { flex: 'none', width: 150 } },
                      h(Dropdown, {
                        title: '画布比例',
                        placeholder: '选择比例',
                        value: ratio || ratioOptions[0] || '',
                        options: ratioOptions.map((option) => ({ value: option, label: option })),
                        onPick: (value) => applyResolution(value, megapixels),
                      }),
                    ),
                    h('input', {
                      type: 'number',
                      value: megapixels,
                      min: mpMeta.min,
                      max: mpMeta.max,
                      step: mpMeta.step,
                      style: Object.assign({}, RES_MP, NUM),
                      title: '百万像素',
                      onChange: (event) => {
                        const next = Number(event.target.value)
                        if (Number.isFinite(next) && next > 0) {
                          applyResolution(ratio || ratioOptions[0], next)
                        }
                      },
                    }),
                    h('span', { style: RES_LABEL }, 'MP'),
                  )
                : null,
              h('span', { style: RES_LABEL }, '参考'),
              h(Dropdown, {
                title: '参考图（来自 ComfyUI 相册）',
                placeholder: '选择参考图',
                value: referenceUrl,
                options: [
                  { value: '', label: '无' },
                  ...referenceOptions.map((option) => ({ value: option.url, label: option.label })),
                  ...(referenceKind === 'file' && referenceUrl
                    ? [{ value: referenceUrl, label: '本地 · ' + referenceName }]
                    : []),
                ],
                onOpen: () => {
                  if (refreshAlbum.current) refreshAlbum.current()
                },
                onPick: chooseReference,
              }),
              h(
                'label',
                {
                  className: 'dshCanvasBtn',
                  style: { cursor: 'pointer', margin: 0, padding: '3px 8px' },
                  title: '选择本地图片作为参考',
                },
                h('input', {
                  type: 'file',
                  accept: 'image/*',
                  style: { display: 'none' },
                  onChange: pickReferenceFile,
                }),
                '本地',
              ),
              h('input', {
                type: 'number',
                min: 0,
                max: 100,
                step: 5,
                value: referenceOpacity,
                style: Object.assign({}, RES_MP, NUM, { width: 42 }),
                title: '参考图不透明度 %',
                onChange: (event) => {
                  const next = Number(event.target.value)
                  if (Number.isFinite(next)) {
                    setReferenceOpacity(clamp(next, 0, 100))
                    setDirty(true)
                  }
                },
              }),
              h('span', { style: RES_LABEL }, '%'),
            ),
            h(
              'div',
              { style: Object.assign({}, STAGE_MAIN, { position: 'relative' }) },
              h('div', { style: BOARD_WRAP }, h(Board, {
                width: size.width,
                height: size.height,
                boxes,
                selected,
                onSelect: setSelected,
                onChange: changeBox,
                onRemove: removeBox,
                onAddAt: addBoxAt,
                editing,
                draft,
                reference: referenceUrl ? { url: referenceUrl, opacity: referenceOpacity / 100 } : null,
                onReferenceError: clearReference,
                onEditStart: startEdit,
                onDraftChange: setDraft,
                onEditCommit: commitEdit,
                onEditCancel: cancelEdit,
                preview,
              })),
              boxes.length > 0
                ? h(
                    'div',
                    { style: { flex: 'none', display: 'flex', flexDirection: 'column', gap: 6 } },
                    h(
                      'div',
                      { style: BOX_LIST, className: 'dshComfyBoxList' + (clearing ? ' is-clearing' : '') },
                      ...boxes.map((box, index) =>
                        h(
                          'button',
                          {
                            key: index,
                            type: 'button',
                            className: 'dshCanvasBoxItem',
                            'data-on': selected === index ? 'true' : 'false',
                            title: boxLabel(box),
                            style: {
                              animationDelay: clearing
                                ? Math.min(18, Math.floor(200 / Math.max(1, boxes.length))) * index + 'ms'
                                : undefined,
                            },
                            onClick: () => setSelected(index),
                          },
                          h('span', { style: BOX_LIST_INDEX }, String(index + 1)),
                          h('span', { style: BOX_LIST_TEXT }, shortLabel(box, 5)),
                        ),
                      ),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dshCanvasBtn',
                        title: '清空画板上的全部画框',
                        style: {
                          width: 96,
                          minHeight: 24,
                          padding: '2px 6px',
                          color: 'var(--dsw-alias-state-error-primary)',
                        },
                        onClick: () => setClearOpen(true),
                      },
                      '清空',
                    ),
                  )
                : null,
              trackedActive
                ? h(
                    'div',
                    { style: RUNNING_FLOAT_SIDEBAR },
                    h(
                      'div',
                      { style: RUNNING_BOX },
                      h(
                        'div',
                        { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                        h('span', {
                          style: {
                            width: 7,
                            height: 7,
                            borderRadius: '50%',
                            flex: 'none',
                            background: 'var(--dsw-alias-state-error-primary)',
                            animation: 'dshComfyJobPulse 1.1s ease-in-out infinite',
                          },
                        }),
                        h(
                          'span',
                          {
                            style: {
                              fontSize: 11,
                              fontWeight: 600,
                              color: 'var(--dsw-alias-state-error-primary)',
                              whiteSpace: 'nowrap',
                            },
                          },
                          trackedJob.status === 'running' ? '正在生成' : '排队中',
                        ),
                        h(
                          'span',
                          {
                            style: {
                              fontSize: 10,
                              color: 'rgba(255, 107, 107, 0.85)',
                              fontVariantNumeric: 'tabular-nums',
                            },
                          },
                          trackedElapsed + 's',
                        ),
                        h('span', { style: { flex: 1 } }),
                        h(
                          'button',
                          {
                            className: 'dshCanvasBtn',
                            style: {
                              flexShrink: 0,
                              padding: '2px 8px',
                              color: 'var(--dsw-alias-state-error-primary)',
                              borderColor: 'rgba(255, 90, 90, 0.5)',
                            },
                            onClick: cancelTrackedJob,
                          },
                          '停止',
                        ),
                      ),
                      h(
                        'div',
                        {
                          style: {
                            marginTop: 6,
                            height: 3,
                            borderRadius: 99,
                            background: 'var(--dsw-alias-bg-layer-2)',
                            overflow: 'hidden',
                          },
                        },
                        h('div', {
                          style: {
                            width: '40%',
                            height: '100%',
                            borderRadius: 99,
                            background: 'linear-gradient(90deg, var(--dsw-alias-state-error-primary), var(--dsw-alias-state-warn-primary))',
                            animation: 'dshComfyJobSlide 1.15s ease-in-out infinite',
                          },
                        }),
                      ),
                    ),
                  )
                : null,
              h(
                'button',
                {
                  className: 'dshCanvasBtn',
                  style: {
                    position: 'absolute',
                    right: 8,
                    bottom: 8,
                    zIndex: 6,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 4,
                    width: 84,
                    height: 26,
                    padding: 0,
                    boxSizing: 'border-box',
                    whiteSpace: 'nowrap',
                    boxShadow: '0 1px 2px rgba(0, 0, 0, 0.08), 0 3px 10px rgba(0, 0, 0, 0.07)',
                  },
                  title: preview ? '退出预览，显示画框' : '隐藏画框，按实际画面预览',
                  onClick: () => setPreview(!preview),
                },
                h(Icon, { name: preview ? 'eye-off' : 'eye', size: 12 }),
                h('span', null, preview ? '退出预览' : '预览'),
              ),
            ),
            h(
              'div',
              { style: STAGE_META },
              h('span', { style: NUM }, size.width + ' × ' + size.height),
              h('span', null, boxes.length + ' 个框'),
              h('span', { style: { flex: 1 } }),
              h(
                'button',
                {
                  className: 'dshCanvasBtn',
                  style: { display: 'inline-flex', alignItems: 'center', gap: 5 },
                  title: '在放大视图里编辑画框',
                  onClick: () => publishZoom(true),
                },
                h(Icon, { name: 'maximize', size: 12 }),
                '放大',
              ),
              h('button', { className: 'dshCanvasBtn', onClick: addBox }, '加框'),
            ),
            h(
              'div',
              {
                style: {
                  marginTop: 8,
                  fontSize: 10,
                  lineHeight: 1.5,
                  color: 'var(--dsw-alias-label-secondary)',
                  opacity: 0.7,
                },
              },
              '双击画布空白加框；点「放大」进入大视图，可拖动调整、双击编辑、换参考图与比例。',
            ),
          ),
          h(
            'div',
            {
              style: {
                flex: 'none',
                display: 'grid',
                gridTemplateColumns: '1fr 1fr',
                gap: 8,
                padding: '0 14px 12px',
                borderBottom: '1px solid var(--dsw-alias-border-l2)',
              },
            },
            h(
              'div',
              null,
              h(
                'label',
                { style: FIELD_LABEL },
                '整图描述',
                String(summary || '').trim()
                  ? null
                  : h(
                      'span',
                      { style: { color: 'var(--dsw-alias-state-error-primary)', marginLeft: 6 } },
                      '必填',
                    ),
              ),
              h('textarea', {
                value: summary,
                style: Object.assign({}, SUMMARY_AREA, {
                  borderColor: String(summary || '').trim()
                    ? 'var(--dsw-alias-border-l2)'
                    : 'var(--dsw-alias-state-error-primary)',
                }),
                placeholder: '整张图讲什么',
                onChange: (event) => {
                  setSummary(event.target.value)
                  setDirty(true)
                },
              }),
            ),
            h(
              'div',
              null,
              h('label', { style: FIELD_LABEL }, '负面提示词'),
              h('textarea', {
                value: negative,
                style: SUMMARY_AREA,
                placeholder: '留空则沿用模板',
                onChange: (event) => {
                  setNegative(event.target.value)
                  setDirty(true)
                },
              }),
            ),
          ),
          selected !== null && boxes[selected]
            ? h(Inspector, {
                box: boxes[selected],
                index: selected,
                onChange: (patch) => changeBox(selected, patch),
                onRemove: () => removeBox(selected),
              })
            : h('div', { style: EMPTY }, '点选画布里的框来编辑'),
        )

      return h(
        'div',
        {
          style: SHELL,
          className: canvasNight ? 'dshComfySurface-dark' : 'dshComfySurface-light',
        },
        h(Styles),
        h(
          'div',
          { style: HEAD, className: 'dshComfyCanvasHead' },
          h(
            'div',
            { style: { flex: '0 1 150px', minWidth: 84 } },
            h(Dropdown, {
              title: '选择工作流',
              placeholder: files && files.length > 0 ? '选择工作流' : '无工作流',
              value: file || '',
              options: (files || []).map((item) => ({ value: item.name, label: item.name })),
              onPick: (value) => setFile(value),
              dark: canvasNight,
              menuMinWidth: 260,
            }),
          ),
          // Everything after this spacer sits flush right; the file picker keeps
          // the left edge.
          h('span', { style: { flex: 1 } }),
          status || dirty || lastRemoved
            ? h('span', { style: STATUS_TEXT, title: status || '未发送' }, status || '未发送')
            : null,
          lastRemoved
            ? h('button', { className: 'dshCanvasBtn', title: '撤销删除', onClick: undoRemove }, '撤销')
            : null,
          h(
            'button',
            {
              className: 'dshCanvasBtn',
              'data-tone': confirmReset ? 'danger' : undefined,
              onClick: requestReset,
              disabled: files === null || files.length === 0,
            },
            confirmReset ? '确认重置？' : '重置',
          ),
          h(
            'button',
            {
              className: 'dshCanvasBtn dshComfyGenBlue',
              disabled: !hasNode || submitting,
              title: '不经过 agent，直接把当前版式提交给 ComfyUI',
              style: {
                background: 'var(--dsw-alias-state-business-primary)',
                borderColor: 'var(--dsw-alias-state-business-primary)',
                color: 'var(--dshcomfy-on-brand, #ffffff)',
                fontWeight: 600,
                flexShrink: 0,
                opacity: !hasNode ? 0.45 : 1,
              },
              onClick: quickGenerate,
            },
            submitting ? '提交中…' : '快速生成',
          ),
          h(
            'button',
            {
              className: 'dshCanvasBtn',
              disabled: !hasNode,
              title: confirmSend ? '再点一次确认发送' : '把当前画板作为草稿交给 agent',
              style: {
                borderColor: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent)',
                color: 'var(--dsw-alias-state-business-primary)',
                fontWeight: 600,
                flexShrink: 0,
                opacity: !hasNode ? 0.45 : 1,
              },
              onClick: sendToAgent,
            },
            confirmSend ? '确认发送？' : '发给 agent',
          ),
          h(
            'button',
            {
              className: 'dshCanvasBtn',
              title: '生成设置：模型 / LoRA / 采样',
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                flexShrink: 0,
                whiteSpace: 'nowrap',
              },
              onClick: () => setModelPanel(true),
            },
            h(Icon, { name: 'sliders-horizontal', size: 12 }),
            h('span', null, '模型'),
          ),
          h(
            'button',
            {
              className: 'dshCanvasBtn',
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                // Height comes from align-self: stretch in the header rule. padding
                // must be cleared here: the class supplies 4px 11px, which would
                // leave a 1px content box inside a 25px button and push the icon
                // out of centre.
                width: 25,
                padding: 0,
                boxSizing: 'border-box',
              },
              title:
                canvasSurfaceTheme.mode === 'auto'
                  ? '跟随 DSH 主题（点击改为手动）'
                  : '当前手动：' + (canvasNight ? '深色' : '浅色') + '（点击继续切换）',
              'aria-label': '切换深浅主题',
              onClick: canvasSurfaceTheme.cycle,
            },
            h(ThemeIcon, { night: canvasNight }),
          ),
        ),
        body,
        h(ModelSettingsDialog, {
          open: modelPanel,
          models: canvasModels,
          onChange: setCanvasModels,
          onClose: () => setModelPanel(false),
          night: canvasNight,
          referenceMeta,
        }),
        h(ConfirmDialog, {
          open: clearOpen,
          title: '清空全部画框？',
          message: '将删除画板上的全部 ' + boxes.length + ' 个画框。整图描述、负面提示词和生成设置会保留。此操作不能撤销。',
          confirmLabel: '清空画框',
          onConfirm: clearBoxes,
          onClose: () => setClearOpen(false),
        }),
      )
    }

    function CanvasTitle() {
      return h(
        'span',
        { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
        h(Icon, { name: 'scan', size: 14, style: { flex: 'none' } }),
        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, 'ComfyUI 画框 MOSS'),
      )
    }

    function CanvasIcon(props) {
      return h(Icon, { name: 'scan', size: (props && props.size) || 16 })
    }

    const WORKSPACE_KEY = 'dsh-comfy-workspace'
    const WORKSPACE_SHELL = {
      position: 'relative',
      display: 'flex',
      flexDirection: 'column',
      height: '100%',
      minHeight: 0,
      fontSize: 12,
      color: 'var(--dsw-alias-label-primary)',
    }
    const WORKSPACE_TOOLBAR = {
      flex: 'none',
      display: 'flex',
      alignItems: 'center',
      // The archive panel drops out of this row: without a stacking context here
      // the transformed board below paints over it.
      position: 'relative',
      zIndex: 30,
      // The row carries more than fits a narrow window: wrap instead of clipping.
      flexWrap: 'wrap',
      gap: 8,
      rowGap: 6,
      padding: '10px 14px',
      borderBottom: '1px solid var(--dsw-alias-border-l2)',
    }
    const WORKSPACE_BODY = { flex: 1, minHeight: 0, display: 'flex' }
    const WORKSPACE_STAGE = {
      flex: 1,
      minHeight: 0,
      position: 'relative',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '32px 32px 40px',
      // Zoomed content must stay inside the stage instead of covering the page.
      overflow: 'hidden',
      containerType: 'size',
    }
    const WORKSPACE_SIDE = {
      flex: 'none',
      width: 280,
      minHeight: 0,
      borderLeft: '1px solid var(--dsw-alias-border-l2)',
      display: 'flex',
      flexDirection: 'column',
    }
    const WORKSPACE_AREA = {
      flex: 1,
      minHeight: 0,
      overflowY: 'auto',
      padding: '10px 12px',
    }
    const WORKSPACE_AREA_INPUT = {
      width: '100%',
      boxSizing: 'border-box',
      minHeight: 90,
      resize: 'vertical',
      padding: '6px 8px',
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: 11,
      lineHeight: 1.5,
      fontFamily: 'inherit',
      }
    const WORKSPACE_LABEL = {
      flex: 'none',
      fontSize: 10,
      color: 'var(--dsw-alias-label-secondary)',
    }
    const WORKSPACE_FIELD = {
      flex: 'none',
      boxSizing: 'border-box',
      fontSize: 11,
      padding: '4px 7px',
      borderRadius: 6,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-primary)',
      fontFamily: 'inherit',
      }
    const WORKSPACE_PARAM_TITLE = { fontSize: 11, fontWeight: 600, margin: '10px 0 4px' }
    const WORKSPACE_PARAM_BODY = {
      fontSize: 11,
      lineHeight: 1.5,
      color: 'var(--dsw-alias-label-secondary)',
      wordBreak: 'break-word',
    }

    /**
     * Full-screen canvas workspace opened from the left sidebar entry.
     *
     * It owns a working copy of its own, sharing the per-file draft storage with
     * the right-side canvas tab so both surfaces see the same edits.
     */
    // ------------------------------------------------------------ board snapshots

    const SNAPSHOT_KEY = 'dsh.comfy-canvas.snapshots'

    function loadSnapshotList() {
      try {
        const raw = localStorage.getItem(SNAPSHOT_KEY)
        const parsed = raw ? JSON.parse(raw) : null
        return Array.isArray(parsed) ? parsed : []
      } catch {
        return []
      }
    }

    function persistSnapshots(list) {
      try {
        localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(list))
      } catch {
        // Storage full: the snapshot simply does not persist.
      }
    }

    /** Page-switch motion for the Image workbench views. */
    function ensureBaseStyle() {
      if (typeof document === 'undefined' || document.getElementById('dsh-comfy-workbench-styles')) return
      const style = document.createElement('style')
      style.id = 'dsh-comfy-workbench-styles'
      style.textContent =
        '@keyframes dshPageIn{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}' +
        '@keyframes dshBlink{0%,100%{opacity:1}50%{opacity:.3}}' +
        // These three live on the canvas sheet, which this panel never mounts, so
        // their animations were pointing at names the document did not have: the
        // progress ring stood still and dropdowns opened without the fade.
        '@keyframes dshComfySpin{to{transform:rotate(360deg)}}' +
        '@keyframes dshComfyDropIn{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:translateY(0)}}' +
        '@keyframes dshComfyOverlayIn{from{opacity:0}to{opacity:1}}' +
        '@keyframes dshComfyOverlayOut{from{opacity:1}to{opacity:0}}' +
        // Ring rotation as a paint-only animation: stroke-dashoffset carries the
        // arc around the circle without promoting a composited layer, which is
        // what kept a stale copy of the ring visible behind the new one.
        '@keyframes dshComfyRingSpin{from{stroke-dashoffset:0}to{stroke-dashoffset:-53.407}}' +
        '@media (prefers-reduced-motion:reduce){.dshComfySpinnerArc{animation:none}}' +
        // The album-picker panel in this same workspace fades in with these.
        '@keyframes dshComfyPanelIn{from{opacity:0;transform:scale(.97)}to{opacity:1;transform:scale(1)}}' +
        '@keyframes dshComfyPanelOut{from{opacity:1;transform:scale(1)}to{opacity:0;transform:scale(.98)}}' +
        // The AI write/rewrite action is a secondary accent: an outline in the
        // host's blue, no fill. Each view keeps exactly one solid primary (the
        // generate action) and red is reserved for stop / delete, so this button
        // must not compete with either. Lift and press stay in CSS so the states
        // cannot desync from a rerender; hover is gated to real pointers.
        '.dshComfyAiBtn{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);border:1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 35%, transparent);color:var(--dsw-alias-state-business-primary);box-shadow:none;transition:transform 160ms cubic-bezier(.23,1,.32,1),box-shadow 160ms ease,background 160ms ease,border-color 160ms ease}' +
        '@media (hover:hover) and (pointer:fine){.dshComfyAiBtn:hover:not(:disabled){transform:translateY(-1px);background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 20%, transparent);box-shadow:0 4px 14px rgba(0,0,0,.12)}}' +
        '.dshComfyAiBtn:active:not(:disabled){transform:translateY(1px) scale(.985);box-shadow:none}' +
        '.dshComfyAiBtn:disabled{opacity:.55;box-shadow:none;transform:none;cursor:default}' +
        '@media (prefers-reduced-motion:reduce){.dshComfyAiBtn{transition:none}.dshComfyAiBtn:hover:not(:disabled),.dshComfyAiBtn:active:not(:disabled){transform:none}}' +
        // Floating back chip over the preview: dark glass so it reads on any
        // picture, and no transform animation (a moving layer under a blurred
        // backdrop is what smeared elsewhere in this panel).
        '.dshComfyBackChip{display:inline-flex;align-items:center;gap:3px;padding:5px 11px 5px 8px;border-radius:999px;border:1px solid rgba(255,255,255,.22);background:rgba(14,16,20,.55);color:#fff;font-size:12px;font-weight:600;font-family:inherit;cursor:pointer;transition:background 160ms ease,border-color 160ms ease}' +
        '.dshComfyBackChip:hover{background:rgba(14,16,20,.72);border-color:rgba(255,255,255,.34)}' +
        // Shared hover/press feedback: lift with a colour-matched glow, sink when
        // pressed. The glow colour comes from --dshComfyGlow so one class serves
        // both the blue start button and its red stop state.
        '.dshComfyLift{box-shadow:0 4px 14px var(--dshComfyGlow,color-mix(in srgb, var(--dsw-alias-state-business-primary) 35%, transparent));transition:transform 160ms cubic-bezier(.23,1,.32,1),box-shadow 160ms ease,background 160ms ease,border-color 160ms ease}' +
        '@media (hover:hover) and (pointer:fine){.dshComfyLift:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 0 22px var(--dshComfyGlow,color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent)),0 8px 22px var(--dshComfyGlow,color-mix(in srgb, var(--dsw-alias-state-business-primary) 40%, transparent))}}' +
        '.dshComfyLift:active:not(:disabled){transform:translateY(1px) scale(.985);box-shadow:0 0 10px var(--dshComfyGlow,color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, transparent))}' +
        '.dshComfyLift:disabled{transform:none;box-shadow:none}' +
        '@media (prefers-reduced-motion:reduce){.dshComfyLift{transition:none}.dshComfyLift:hover:not(:disabled),.dshComfyLift:active:not(:disabled){transform:none}}' +
        // Panel title with light running through the letters. The gradient is the
        // same warm pair as the call-to-action button; colour is a fallback for
        // engines without background-clip:text.
        '.dshComfyShimmerTitle{font-size:21px;font-weight:800;line-height:1.15;letter-spacing:.01em;color:var(--dsw-alias-state-business-primary)}' +
        '@supports ((-webkit-background-clip:text) or (background-clip:text)){.dshComfyShimmerTitle{background:linear-gradient(100deg,var(--dsw-alias-state-business-primary),color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, #ffffff) 42%,var(--dsw-alias-state-business-primary) 86%);background-size:220% auto;-webkit-background-clip:text;background-clip:text;color:transparent;animation:dshComfyTitleFlow 5.5s linear infinite}}' +
        '@keyframes dshComfyTitleFlow{from{background-position:200% center}to{background-position:-120% center}}' +
        '@media (prefers-reduced-motion:reduce){.dshComfyShimmerTitle{animation:none;background-position:38% center}}' +
        // Controls every surface shares. They live here (not in the album or
        // canvas sheets) so a panel that mounts only this sheet still gets them.
        '.dshCanvasBtn{appearance:none;flex:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:1.5;padding:4px 11px;border-radius:7px;cursor:pointer;white-space:nowrap}' +
        '.dshCanvasBtn{transition:transform 160ms cubic-bezier(0.23,1,0.32,1)}' +
        '.dshCanvasBtn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}' +
        '.dshCanvasBtn:active:not(:disabled){transform:scale(.97) translateY(1px)}' +
        '.dshCanvasBtn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}' +
        '.dshCanvasBtn:disabled{opacity:.5;cursor:default}' +
        '.dshCanvasPicker{appearance:none;display:flex;align-items:center;width:100%;box-sizing:border-box;font:inherit;font-size:11px;padding:4px 7px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;text-align:left}' +
        '.dshCanvasPicker:hover{background:var(--dsw-alias-bg-layer-2)}' +
        '.dshCanvasOption{appearance:none;display:block;width:100%;box-sizing:border-box;text-align:left;font:inherit;font-size:11px;padding:5px 8px;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
        '.dshCanvasOption:hover{background:var(--dsw-alias-bg-layer-2)}' +
        '.dshCanvasOption:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}' +
        '.dshCanvasOption[data-on="true"]{background:var(--dsw-alias-state-business-primary);color:var(--dshcomfy-on-brand, #ffffff)}' +
        // Collapsed setting rows: one dashed line that opens a dialog.
        '.dshComfyModelBar{display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;min-height:28px;padding:4px 9px;border-radius:8px;border:1px dashed var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer;text-align:left;transition:background .16s ease,border-color .16s ease,color .16s ease}' +
        '.dshComfyModelBar:hover{background:var(--dsw-alias-bg-layer-1);border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary)}' +
        '.dshComfyModelBar-key{flex:none;font-weight:600;color:var(--dsw-alias-label-primary)}' +
        '.dshComfyModelBar-value{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
        '.dshComfyModelBar-count{flex:none;font-size:10px;opacity:.8}' +
        '.dshComfyModelBar-chev{flex:none;opacity:.7}' +
        // Theme switches cross-fade instead of hard-cutting. The child rule is
        // written with :where so it carries zero specificity: anything that ships
        // its own transition (the lift buttons, the slider thumb) keeps working.
        '.dshComfySurface-dark,.dshComfySurface-light{transition:background-color .3s ease,color .3s ease}' +
        ':where(.dshComfySurface-dark) *,:where(.dshComfySurface-light) *{transition:background-color .26s ease,color .26s ease,border-color .26s ease}' +
        '@media (prefers-reduced-motion:reduce){.dshComfySurface-dark,.dshComfySurface-light{transition:none}:where(.dshComfySurface-dark) *,:where(.dshComfySurface-light) *{transition:none!important}}' +
        // The workbench panels mount this sheet, not the album one: without the
        // surface tokens their "dark" class would resolve to the host palette.
        // Desk + paper: the stage is a dotted desk, the board a white sheet with a
        // hairline edge, a soft shadow and a faint grid. Dark keeps a plain board.
        '.dshComfyDesk{background-color:var(--dsw-alias-bg-layer-1);background-image:radial-gradient(circle,rgba(0,0,0,.09) 1px,transparent 1.2px);background-size:16px 16px}' +
        '.dshComfySurface-dark .dshComfyDesk{background-image:radial-gradient(circle,rgba(255,255,255,.1) 1px,transparent 1.2px)}' +
        '.dshCanvasBoard{background-color:#ffffff;background-image:linear-gradient(rgba(0,0,0,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(0,0,0,.035) 1px,transparent 1px);background-size:6.25% 6.25%;border-radius:6px;box-shadow:0 1px 2px rgba(0,0,0,.05),0 12px 32px rgba(0,0,0,.08)}' +
        '.dshComfySurface-dark .dshCanvasBoard{background-color:var(--dsw-alias-bg-layer-2);background-image:none}' +
        // Toolbar: ghost buttons for secondary actions, hairline separators between
        // groups. Only the generate action stays a solid button.
        '.dshCanvasGhost{appearance:none;flex:none;display:inline-flex;align-items:center;gap:4px;height:30px;padding:0 10px;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:1.5;cursor:pointer;white-space:nowrap;transition:background 160ms ease,color 160ms ease}' +
        '.dshCanvasGhost:hover:not(:disabled){background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}' +
        '.dshCanvasGhost:active:not(:disabled){transform:scale(.97) translateY(1px)}' +
        '.dshCanvasGhost:disabled{opacity:.4;cursor:default}' +
        '.dshCanvasGhost:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}' +
        // Box list rows: a new row pushes in, a removed one leaves a fading ghost
        // while the rows below pull up. Rows are 28px with a 2px gap.
        '.dshComfyBoxRow{animation:dshComfyRowIn .22s cubic-bezier(.22,1,.36,1) both}' +
        '.dshComfyBoxRow.is-pull{animation:dshComfyRowPull .2s cubic-bezier(.22,1,.36,1) both}' +
        '.dshComfyBoxRow.is-ghost{position:absolute;left:0;right:0;pointer-events:none;animation:dshComfyRowGhost .18s ease-in both}' +
        // Push/pull block: its row grows from zero and pushes what is below it
        // down, and collapses the same way on the way out.
        '.dshComfyCollapse{display:grid;animation:dshComfyCollapseIn .26s cubic-bezier(.22,1,.36,1) both}' +
        '.dshComfyCollapse.is-closing{animation:dshComfyCollapseOut .2s ease-in both;pointer-events:none}' +
        '.dshComfyCollapseInner{overflow:hidden;min-height:0;padding:2px 2px 0;margin:-2px -2px 0}' +
        '@keyframes dshComfyCollapseIn{from{grid-template-rows:0fr;opacity:0}to{grid-template-rows:1fr;opacity:1}}' +
        '@keyframes dshComfyCollapseOut{from{grid-template-rows:1fr;opacity:1}to{grid-template-rows:0fr;opacity:0}}' +
        // Workbench home: mode cards on the dotted desk. Hover lifts the card,
        // tints the border, wakes the icon block and slides an arrow in.
        '.dshComfyModeGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:18px}' +
        '.dshComfyModeCard{position:relative;display:flex;flex-direction:column;gap:12px;min-height:148px;padding:20px;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer;box-shadow:0 1px 2px rgba(0,0,0,.05),0 6px 18px rgba(0,0,0,.06);transition:transform .22s cubic-bezier(.22,1,.36,1),box-shadow .22s cubic-bezier(.22,1,.36,1),border-color .18s ease;animation:dshComfyCardIn .38s cubic-bezier(.22,1,.36,1) both}' +
        '.dshComfyModeCard:hover,.dshComfyModeCard:focus-visible{transform:translateY(-5px);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,transparent);box-shadow:0 2px 4px rgba(0,0,0,.05),0 18px 44px rgba(0,0,0,.14)}' +
        '.dshComfyModeCard:active{transform:translateY(-1px) scale(.99);box-shadow:0 1px 2px rgba(0,0,0,.05),0 8px 20px rgba(0,0,0,.10)}' +
        '.dshComfyModeCard:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}' +
        '.dshComfyModeIcon{display:flex;align-items:center;justify-content:center;width:46px;height:46px;border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);transition:background .2s ease,color .2s ease,transform .28s cubic-bezier(.34,1.56,.64,1)}' +
        '.dshComfyModeCard:hover .dshComfyModeIcon,.dshComfyModeCard:focus-visible .dshComfyModeIcon{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary);transform:scale(1.08) rotate(-4deg)}' +
        '.dshComfyModeCard.is-primary .dshComfyModeIcon{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary)}' +
        '.dshComfyModeTitle{font-size:14px;font-weight:600;line-height:1.4}' +
        '.dshComfyModeDesc{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}' +
        '.dshComfyModeGo{position:absolute;right:18px;bottom:18px;display:flex;color:var(--dsw-alias-state-business-primary);opacity:0;transform:translateX(-8px);transition:opacity .2s ease,transform .24s cubic-bezier(.22,1,.36,1)}' +
        '.dshComfyModeCard:hover .dshComfyModeGo,.dshComfyModeCard:focus-visible .dshComfyModeGo{opacity:1;transform:none}' +
        '.dshComfySurface-dark .dshComfyModeCard{background:var(--dsw-alias-bg-layer-2)}' +
        '@keyframes dshComfyCardIn{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}' +
        '@media (prefers-reduced-motion:reduce){.dshComfyModeCard,.dshComfyModeIcon,.dshComfyModeGo{animation:none;transition:none}}' +
        // Confirm dialog: backdrop fades, panel rises in and sinks out. It stays
        // mounted through the exit so the closing frame is not skipped.
        '.dshComfyConfirmBackdrop{animation:dshComfyBackdropIn .16s ease both}' +
        '.dshComfyConfirmBackdrop.is-closing{animation:dshComfyBackdropOut .16s ease both}' +
        '.dshComfyConfirmPanel{animation:dshComfyConfirmIn .22s cubic-bezier(.22,1,.36,1) both}' +
        '.dshComfyConfirmPanel.is-closing{animation:dshComfyConfirmOut .15s ease-in both}' +
        '@keyframes dshComfyBackdropIn{from{opacity:0}to{opacity:1}}' +
        '@keyframes dshComfyBackdropOut{from{opacity:1}to{opacity:0}}' +
        '@keyframes dshComfyConfirmIn{from{opacity:0;transform:translateY(10px) scale(.95)}to{opacity:1;transform:none}}' +
        '@keyframes dshComfyConfirmOut{from{opacity:1;transform:none}to{opacity:0;transform:translateY(6px) scale(.97)}}' +
        // Clearing every box: rows collapse one after another, then the empty hint
        // fades in. The status pill rises again whenever its text changes.
        '.dshComfyBoxList.is-clearing .dshComfyBoxRow,.dshComfyBoxList.is-clearing .dshCanvasBoxItem{animation:dshComfyRowClear .22s ease-in both;pointer-events:none}' +
        '@keyframes dshComfyRowClear{from{opacity:1;max-height:40px;transform:none}to{opacity:0;max-height:0;transform:translateY(-6px)}}' +
        '.dshComfyBoxEmpty{animation:dshComfyFadeIn .24s ease both}' +
        '.dshComfyStatusPill{animation:dshComfyStatusIn .26s cubic-bezier(.22,1,.36,1) both}' +
        '@keyframes dshComfyStatusIn{from{opacity:0;transform:translate(-50%,8px)}to{opacity:1;transform:translate(-50%,0)}}' +
        '@media (prefers-reduced-motion:reduce){.dshComfyConfirmBackdrop,.dshComfyConfirmPanel,.dshComfyBoxList.is-clearing .dshComfyBoxRow,.dshComfyBoxEmpty,.dshComfyStatusPill,.dshComfyCollapse{animation:none}}' +
        '@keyframes dshComfyRowIn{from{opacity:0;max-height:0;transform:translateY(-6px)}to{opacity:1;max-height:28px;transform:none}}' +
        '@keyframes dshComfyRowPull{from{transform:translateY(30px)}to{transform:none}}' +
        '@keyframes dshComfyRowGhost{from{opacity:1;transform:none}to{opacity:0;transform:translateY(-8px)}}' +
        '@keyframes dshComfyFadeIn{from{opacity:0}to{opacity:1}}' +
        '@media (prefers-reduced-motion:reduce){.dshComfyBoxRow,.dshComfyBoxRow.is-pull,.dshComfyBoxRow.is-ghost,.dshComfyBoxEditor{animation:none}}' +
        '.dshComfyBarSep{flex:none;width:1px;height:20px;background:var(--dsw-alias-border-l1)}' +
        SETTINGS_CSS +
        ALBUM_CSS +
        '.dshComfySurface-dark :focus-visible,.dshComfySurface-light :focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}' +
        SURFACE_DARK_CSS +
        SURFACE_LIGHT_CSS +
        THEME_ICON_CSS
      document.head.appendChild(style)
    }
    // Old name kept as an alias: every surface calls the same injector now.
    const ensureWorkbenchStyle = ensureBaseStyle

    /** Load an image URL and return a small JPEG data URL for snapshot previews. */
    function makeThumbnail(url) {
      return new Promise((resolve) => {
        if (!url || typeof Image === 'undefined') return resolve(null)
        try {
          const image = new Image()
          image.crossOrigin = 'anonymous'
          image.onload = () => {
            try {
              const width = 96
              const height = Math.max(1, Math.round((image.naturalHeight / image.naturalWidth) * width))
              const canvas = document.createElement('canvas')
              canvas.width = width
              canvas.height = height
              const context = canvas.getContext('2d')
              if (!context) return resolve(null)
              context.drawImage(image, 0, 0, width, height)
              resolve(canvas.toDataURL('image/jpeg', 0.72))
            } catch {
              resolve(null)
            }
          }
          image.onerror = () => resolve(null)
          image.src = url
        } catch {
          resolve(null)
        }
      })
    }

    /** Render-error fallback so a broken workbench panel shows its error, not a blank page. */
    class WorkbenchBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }
      static getDerivedStateFromError(error) {
        return { error }
      }
      render() {
        if (this.state.error) {
          return h(
            'div',
            { style: { padding: 24, fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-state-error-primary)' } },
            '页面渲染出错：' + String((this.state.error && this.state.error.message) || this.state.error),
          )
        }
        return this.props.children
      }
    }

    /**
     * One confirm dialog for destructive actions (clearing every box, …).
     * Escape and a backdrop click cancel; the confirm button is the only red
     * one on screen, so a slip cannot be mistaken for a normal action.
     */
    /**
     * Push/pull wrapper for a block that appears and disappears inside a column:
     * it grows from zero height and pushes what is below down, and it collapses
     * the same way on the way out, staying mounted until the exit has finished.
     */
    function Collapse(props) {
      const open = Boolean(props.open)
      const [mounted, setMounted] = useState(open)
      const [closing, setClosing] = useState(false)
      useEffect(() => {
        if (open) {
          setMounted(true)
          setClosing(false)
          return undefined
        }
        if (!mounted) return undefined
        setClosing(true)
        const timer = setTimeout(() => {
          setClosing(false)
          setMounted(false)
        }, 200)
        return () => clearTimeout(timer)
      }, [open])
      if (!mounted) return null
      return h(
        'div',
        { className: 'dshComfyCollapse' + (closing ? ' is-closing' : '') },
        h('div', { className: 'dshComfyCollapseInner' }, props.children),
      )
    }

    function ConfirmDialog(props) {
      useEscape(props.open, props.onClose)
      // Stays mounted through the exit animation, like the other dialogs.
      const [shown, setShown] = useState(false)
      const [closing, setClosing] = useState(false)
      useEffect(() => {
        if (props.open) {
          setShown(true)
          setClosing(false)
          return undefined
        }
        if (!shown) return undefined
        setClosing(true)
        const timer = setTimeout(() => {
          setClosing(false)
          setShown(false)
        }, 170)
        return () => clearTimeout(timer)
      }, [props.open])
      if (!shown) return null
      const danger = props.danger !== false
      return h(
        'div',
        {
          className: 'dshComfyConfirmBackdrop' + (closing ? ' is-closing' : ''),
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 1500,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(0, 0, 0, 0.42)',
            backdropFilter: 'blur(2px)',
          },
          onClick: (event) => {
            if (event.target === event.currentTarget) props.onClose()
          },
        },
        h(
          'div',
          {
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': props.title || '确认操作',
            className: 'dshComfyConfirmPanel' + (closing ? ' is-closing' : ''),
            style: {
              width: 380,
              maxWidth: 'calc(100vw - 40px)',
              padding: 20,
              borderRadius: 14,
              border: '1px solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-base)',
              color: 'var(--dsw-alias-label-primary)',
              boxShadow: '0 24px 70px rgba(0, 0, 0, 0.3)',
            },
          },
          h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 8 } }, props.title || '确认操作'),
          h(
            'div',
            { style: { fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' } },
            props.message || '',
          ),
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 } },
            h(
              'button',
              {
                type: 'button',
                className: 'dshCanvasBtn',
                style: { minHeight: 32, padding: '0 14px' },
                onClick: props.onClose,
              },
              props.cancelLabel || '取消',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dshCanvasBtn',
                style: {
                  minHeight: 32,
                  padding: '0 14px',
                  fontWeight: 600,
                  background: danger
                    ? 'var(--dsw-alias-state-error-primary)'
                    : 'var(--dsw-alias-state-business-primary)',
                  borderColor: danger
                    ? 'var(--dsw-alias-state-error-primary)'
                    : 'var(--dsw-alias-state-business-primary)',
                  color: 'var(--dshcomfy-on-brand, #ffffff)',
                },
                onClick: () => {
                  if (props.onConfirm) props.onConfirm()
                  if (props.onClose) props.onClose()
                },
              },
              props.confirmLabel || '确认',
            ),
          ),
        ),
      )
    }

    /**
     * Pinned quality prefix: text every generation in this panel carries.
     *
     * Kept in its own dialog so the prompt box stays exactly what the user typed;
     * the prefix is only joined at submit time.
     */
    function PinnedPromptDialog(props) {
      ensureWorkbenchStyle()
      const [positive, setPositive] = useState(props.positive || '')
      const [negative, setNegative] = useState(props.negative || '')
      const [enabled, setEnabled] = useState(props.enabled !== false)
      useEffect(() => {
        if (!props.open) return
        setPositive(props.positive || '')
        setNegative(props.negative || '')
        setEnabled(props.enabled !== false)
      }, [props.open])
      useEscape(props.open, props.onClose)
      if (!props.open) return null
      const area = {
        width: '100%',
        boxSizing: 'border-box',
        padding: '8px 10px',
        borderRadius: 9,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 12,
        fontFamily: 'inherit',
        resize: 'vertical',
        lineHeight: 1.55,
      }
      const btn = {
        padding: '5px 12px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 11,
        fontWeight: 600,
        fontFamily: 'inherit',
        cursor: 'pointer',
      }
      const previewPositive = mergePinnedText(positive, props.samplePrompt, enabled)
      const previewNegative = mergePinnedText(negative, props.sampleNegative, enabled)
      const hasContent = Boolean(String(positive).trim() || String(negative).trim())
      const preview = (label, value) =>
        h(
          'div',
          { style: { display: 'flex', gap: 6, alignItems: 'flex-start' } },
          h('span', { style: { flex: 'none', width: 30, fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } }, label),
          h(
            'span',
            { style: { flex: 1, minWidth: 0, fontSize: 11, lineHeight: 1.5, wordBreak: 'break-word' } },
            value || '（空）',
          ),
        )
      return h(
        'div',
        {
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 1400,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(0, 0, 0, 0.42)',
            backdropFilter: 'blur(2px)',
          },
          onClick: (event) => {
            if (event.target === event.currentTarget) props.onClose()
          },
        },
        h(
          'div',
          {
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': '固定提示词',
            style: {
              width: 560,
              maxWidth: 'calc(100vw - 40px)',
              maxHeight: '82vh',
              display: 'flex',
              flexDirection: 'column',
              borderRadius: 16,
              border: '1px solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-base)',
              color: 'var(--dsw-alias-label-primary)',
              boxShadow: '0 24px 70px rgba(0, 0, 0, 0.3)',
              overflow: 'hidden',
            },
          },
          h(
            'div',
            {
              style: {
                flex: 'none',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '12px 16px',
                borderBottom: '1px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-layer-1)',
              },
            },
            h(Icon, { name: 'pin', size: 14 }),
            h('span', { style: { fontSize: 13, fontWeight: 600 } }, '固定提示词'),
            h('span', { style: { flex: 1 } }),
            h(
              'button',
              {
                type: 'button',
                onClick: props.onClose,
                'aria-label': '关闭',
                title: '关闭（Esc）',
                style: {
                  width: 24,
                  height: 24,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: 0,
                  borderRadius: '50%',
                  border: 0,
                  background: 'var(--dsw-alias-bg-layer-2)',
                  color: 'var(--dsw-alias-label-secondary)',
                  fontSize: 13,
                  fontFamily: 'inherit',
                  cursor: 'pointer',
                },
              },
              '×',
            ),
          ),
          h(
            'div',
            { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 12 } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => setEnabled(!enabled),
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '3px 9px',
                    borderRadius: 999,
                    border: '1px solid ' + (enabled ? '#f59e0b' : 'var(--dsw-alias-border-l2)'),
                    background: enabled ? 'rgba(245, 158, 11, 0.14)' : 'transparent',
                    color: enabled ? '#f59e0b' : 'var(--dsw-alias-label-secondary)',
                    fontSize: 10,
                    fontWeight: 600,
                    fontFamily: 'inherit',
                    cursor: 'pointer',
                    flex: 'none',
                  },
                },
                enabled ? '已启用' : '已停用',
              ),
              h('span', null, '停用后内容保留，但生成时不再拼接'),
              h('span', { style: { flex: 1 } }),
              h(
                'span',
                { style: { fontSize: 10, whiteSpace: 'nowrap' } },
                enabled && hasContent ? '生效中' : '未生效',
              ),
            ),
            h(
              'label',
              { style: { display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
              '正向（拼在正文前面）',
              h('textarea', {
                value: positive,
                rows: 3,
                placeholder: '例如：masterpiece, best quality, amazing quality, very awa',
                style: area,
                onChange: (event) => setPositive(event.target.value),
              }),
            ),
            h(
              'label',
              { style: { display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
              '负向（拼在负面提示词前面）',
              h('textarea', {
                value: negative,
                rows: 3,
                placeholder: '例如：worst quality, low quality, lowres, bad anatomy',
                style: area,
                onChange: (event) => setNegative(event.target.value),
              }),
            ),
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              h('span', { style: { fontSize: 11, fontWeight: 600 } }, '实际发送'),
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 5,
                    padding: '8px 10px',
                    borderRadius: 9,
                    border: '1px dashed var(--dsw-alias-border-l2)',
                    background: 'var(--dsw-alias-bg-layer-1)',
                    maxHeight: 120,
                    overflowY: 'auto',
                  },
                },
                preview('正向', previewPositive),
                preview('负向', previewNegative),
              ),
            ),
          ),
          h(
            'div',
            {
              style: {
                flex: 'none',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '10px 16px',
                borderTop: '1px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-layer-1)',
              },
            },
            h(
              'button',
              {
                type: 'button',
                style: btn,
                onClick: () => {
                  setPositive('')
                  setNegative('')
                },
              },
              '清空',
            ),
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', style: btn, onClick: props.onClose }, '取消'),
            h(
              'button',
              {
                type: 'button',
                style: Object.assign({}, btn, {
                  background: 'var(--dsw-alias-state-business-primary)',
                  borderColor: 'var(--dsw-alias-state-business-primary)',
                  color: 'var(--dshcomfy-on-brand, #ffffff)',
                }),
                onClick: () =>
                  props.onSave({ positive: positive.trim(), negative: negative.trim(), enabled }),
              },
              '保存',
            ),
          ),
        ),
      )
    }

    /** Edit the custom prompt-writing rules per style (tags vs natural language). */
    function PromptRulesDialog(props) {
      ensureWorkbenchStyle()
      const [tagsValue, setTagsValue] = usePref('promptWriteSystemTags')
      const [naturalValue, setNaturalValue] = usePref('promptWriteSystemNatural')
      const [tagsDraft, setTagsDraft] = useState(tagsValue || '')
      const [naturalDraft, setNaturalDraft] = useState(naturalValue || '')
      const [modelValue, setModelValue] = usePref('promptWriteModel')
      const [providerValue, setProviderValue] = usePref('promptWriteProvider')
      const [effortValue, setEffortValue] = usePref('promptWriteEffort')
      const [draftModel, setDraftModel] = useState(modelValue || '')
      const [draftProvider, setDraftProvider] = useState(providerValue || '')
      const [draftEffort, setDraftEffort] = useState(effortValue || 'high')
      const llmCatalog = useLlmCatalog()
      useEffect(() => {
        if (props.open) {
          setTagsDraft(tagsValue || '')
          setNaturalDraft(naturalValue || '')
          setDraftModel(modelValue || '')
          setDraftProvider(providerValue || '')
          setDraftEffort(effortValue || 'high')
        }
      }, [props.open])
      const hitModel = catalogModelOf(llmCatalog.catalog, draftProvider, draftModel)
      const advertised = hitModel && Array.isArray(hitModel.efforts) ? hitModel.efforts : []
      const effortPairs = (() => {
        const pairs =
          advertised.length > 0
            ? advertised.map((entry) => [entry.id, entry.name || entry.id])
            : [
                ['off', '关闭'],
                ['low', '低'],
                ['high', '高'],
                ['max', '最高'],
              ]
        // Keep a stored tier visible even when the picked model stopped listing it.
        return pairs.some((pair) => pair[0] === draftEffort) ? pairs : [[draftEffort, draftEffort]].concat(pairs)
      })()
      useEscape(props.open, props.onClose)
      if (!props.open) return null
      const field = {
        width: '100%',
        boxSizing: 'border-box',
        padding: '8px 10px',
        borderRadius: 9,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 12,
        fontFamily: 'inherit',
        resize: 'vertical',
        lineHeight: 1.55,
      }
      const btn = {
        padding: '5px 12px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 11,
        fontWeight: 600,
        fontFamily: 'inherit',
        cursor: 'pointer',
      }
      const block = (title, hint, value, onChange) =>
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
          h('div', { style: { fontSize: 11, fontWeight: 600 } }, title),
          h('div', { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.5 } }, hint),
          h('textarea', {
            value,
            rows: 6,
            placeholder: '例如：用中文标签；不要质量词；强调构图与光影…',
            style: field,
            onChange: (event) => onChange(event.target.value),
          }),
        )
      return h(
        'div',
        {
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 1400,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(0, 0, 0, 0.42)',
            backdropFilter: 'blur(2px)',
          },
          onClick: (event) => {
            if (event.target === event.currentTarget) props.onClose()
          },
        },
        h(
          'div',
          {
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': '提示词写作规则',
            style: {
              width: 640,
              maxWidth: 'calc(100vw - 40px)',
              maxHeight: '84vh',
              display: 'flex',
              flexDirection: 'column',
              borderRadius: 16,
              border: '1px solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-base)',
              boxShadow: '0 24px 70px rgba(0, 0, 0, 0.3)',
              overflow: 'hidden',
              animation: 'dshPageIn 200ms cubic-bezier(0.22, 1, 0.36, 1) both',
            },
          },
          h(
            'div',
            {
              style: {
                flex: 'none',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '12px 16px',
                borderBottom: '1px solid var(--dsw-alias-border-l2)',
              },
            },
            h(Icon, { name: 'sparkles', size: 14 }),
            h('span', { style: { fontSize: 13, fontWeight: 600 } }, '提示词写作规则'),
            h('span', { style: { flex: 1 } }),
            h(
              'button',
              {
                type: 'button',
                onClick: props.onClose,
                'aria-label': '关闭',
                title: '关闭（Esc）',
                style: {
                  width: 24,
                  height: 24,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: 0,
                  borderRadius: '50%',
                  border: 0,
                  background: 'var(--dsw-alias-bg-layer-2)',
                  color: 'var(--dsw-alias-label-secondary)',
                  fontSize: 13,
                  fontFamily: 'inherit',
                  cursor: 'pointer',
                },
              },
              '×',
            ),
          ),
          h(
            'div',
            { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 14 } },
            h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 10 } },
              h(
                'label',
                {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 5,
                    fontSize: 11,
                    color: 'var(--dsw-alias-label-secondary)',
                  },
                },
                '润色模型',
                h(LlmModelPicker, {
                  provider: draftProvider,
                  model: draftModel,
                  title: '润色模型（跟随默认时用 DSH 当前选中的模型）',
                  menuMinWidth: 300,
                  chevron: true,
                  // The same box as the select beside it: this dialog is a form, so
                  // the picker has to read as one of its fields, not a toolbar chip.
                  triggerStyle: {
                    height: 36,
                    boxSizing: 'border-box',
                    padding: '0 10px',
                    borderRadius: 9,
                    fontSize: 12,
                    lineHeight: 1.55,
                    fontFamily: 'inherit',
                    background: 'var(--dsw-alias-bg-layer-1)',
                    color: 'var(--dsw-alias-label-primary)',
                    border: '1px solid var(--dsw-alias-border-l2)',
                  },
                  onPick: (next) => {
                    const parsed = parseRouteKey(next)
                    setDraftProvider(parsed.provider)
                    setDraftModel(parsed.model)
                  },
                }),
              ),
              h(
                'label',
                {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 5,
                    fontSize: 11,
                    color: 'var(--dsw-alias-label-secondary)',
                  },
                },
                '思考强度',
                h(
                  'select',
                  // Same explicit box as the model picker: a native select is a hair
                  // taller than a padded input, which is what looked off. Zero vertical
                  // padding + a fixed height centers the text the way the picker does.
                  { value: draftEffort, style: Object.assign({}, field, { height: 36, padding: '0 10px' }), onChange: (event) => setDraftEffort(event.target.value) },
                  effortPairs.map(([value, text]) => h('option', { key: value, value }, text)),
                ),
              ),
            ),
            block(
              '标签式提示词（SD 风格）',
              'AI 写/润色选择「SD 标签」时使用；留空则用内置的标签风格规则。',
              tagsDraft,
              setTagsDraft,
            ),
            block(
              '自然语言提示词',
              'AI 写/润色选择「自然语言」（在线 API 面板也用它）时使用；留空则用内置的自然语言规则。',
              naturalDraft,
              setNaturalDraft,
            ),
          ),
          h(
            'div',
            {
              style: {
                flex: 'none',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '10px 16px',
                borderTop: '1px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-layer-1)',
              },
            },
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', style: btn, onClick: props.onClose }, '取消'),
            h(
              'button',
              {
                type: 'button',
                style: Object.assign({}, btn, {
                  background: 'var(--dsw-alias-state-business-primary)',
                  borderColor: 'var(--dsw-alias-state-business-primary)',
                  color: 'var(--dshcomfy-on-brand, #ffffff)',
                }),
                onClick: () => {
                  setTagsValue(tagsDraft)
                  setNaturalValue(naturalDraft)
                  setProviderValue(draftProvider)
                  setModelValue(draftModel)
                  setEffortValue(draftEffort)
                  props.onClose()
                },
              },
              '保存',
            ),
          ),
        ),
      )
    }

    /** Read the history of AI prompt-writing turns (per style). */
    function PromptHistoryDialog(props) {
      ensureWorkbenchStyle()
      const [history, setHistory] = usePref('promptWriteHistory')
      useEscape(props.open, props.onClose)
      if (!props.open) return null
      const list = Array.isArray(history) ? history : []
      const btn = {
        padding: '5px 12px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 11,
        fontWeight: 600,
        fontFamily: 'inherit',
        cursor: 'pointer',
      }
      return h(
        'div',
        {
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 1400,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(0, 0, 0, 0.42)',
            backdropFilter: 'blur(2px)',
          },
          onClick: (event) => {
            if (event.target === event.currentTarget) props.onClose()
          },
        },
        h(
          'div',
          {
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': '提示词对话',
            style: {
              width: 640,
              maxWidth: 'calc(100vw - 40px)',
              maxHeight: '80vh',
              display: 'flex',
              flexDirection: 'column',
              borderRadius: 16,
              border: '1px solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-base)',
              boxShadow: '0 24px 70px rgba(0, 0, 0, 0.3)',
              overflow: 'hidden',
              animation: 'dshPageIn 200ms cubic-bezier(0.22, 1, 0.36, 1) both',
            },
          },
          h(
            'div',
            {
              style: {
                flex: 'none',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '12px 16px',
                borderBottom: '1px solid var(--dsw-alias-border-l2)',
              },
            },
            h(Icon, { name: 'info', size: 14 }),
            h('span', { style: { fontSize: 13, fontWeight: 600 } }, '提示词对话'),
            h('span', { style: { flex: 1 } }),
            list.length > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => setHistory([]),
                    style: Object.assign({}, btn, { padding: '3px 8px', fontSize: 10 }),
                  },
                  '清空',
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                onClick: props.onClose,
                'aria-label': '关闭',
                title: '关闭（Esc）',
                style: {
                  width: 24,
                  height: 24,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: 0,
                  borderRadius: '50%',
                  border: 0,
                  background: 'var(--dsw-alias-bg-layer-2)',
                  color: 'var(--dsw-alias-label-secondary)',
                  fontSize: 13,
                  fontFamily: 'inherit',
                  cursor: 'pointer',
                },
              },
              '×',
            ),
          ),
          h(
            'div',
            { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 10 } },
            list.length === 0
              ? h(
                  'div',
                  { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                  '还没有对话。用「AI 写/润色」生成的每一轮都会记录在这里。',
                )
              : list.map((entry, index) =>
                  h(
                    'div',
                    {
                      key: index,
                      style: {
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 5,
                        padding: '8px 10px',
                        borderRadius: 8,
                        background: 'var(--dsw-alias-bg-layer-1)',
                      },
                    },
                    h(
                      'div',
                      { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } },
                      (entry.style === 'tags' ? 'SD 标签' : '自然语言') +
                        ' · ' +
                        new Date(entry.ts || Date.now()).toLocaleString(),
                    ),
                    h(
                      'div',
                      { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap', lineHeight: 1.45 } },
                      '输入：' + String(entry.input || ''),
                    ),
                    h(
                      'div',
                      { style: { fontSize: 11, whiteSpace: 'pre-wrap', lineHeight: 1.55 } },
                      String(entry.output || ''),
                    ),
                  ),
                ),
          ),
        ),
      )
    }

    /** Entry screen: pick the local ComfyUI board or the online API workstation. */
    function WorkbenchChooser(props) {
      ensureWorkbenchStyle()
      const card = (key, title, desc, iconName, primary, delay) =>
        h(
          'button',
          {
            key,
            type: 'button',
            className: 'dshComfyModeCard' + (primary ? ' is-primary' : ''),
            // Staggered entrance: each card rises a beat after the one before it.
            style: { animationDelay: delay + 'ms' },
            onClick: () => props.onPick(key),
          },
          h('span', { className: 'dshComfyModeIcon' }, h(Icon, { name: iconName, size: 20 })),
          h('span', { className: 'dshComfyModeTitle' }, title),
          h('span', { className: 'dshComfyModeDesc' }, desc),
          h('span', { className: 'dshComfyModeGo', 'aria-hidden': true }, h(Icon, { name: 'arrow-right', size: 14 })),
        )
      return h(
        'div',
        {
          className: 'dshComfyDesk',
          style: {
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100%',
            boxSizing: 'border-box',
            padding: 24,
            color: 'var(--dsw-alias-label-primary)',
          },
        },
        h(
          'div',
          { style: { width: '100%', maxWidth: 1200 } },
          h('div', { style: { fontSize: 22, fontWeight: 600 } }, 'Image 工作台'),
          h(
            'div',
            { style: { fontSize: 13, color: 'var(--dsw-alias-label-secondary)', margin: '6px 0 24px' } },
            '选择出图方式',
          ),
          h(
            'div',
            { className: 'dshComfyModeGrid' },
            card('local', 'ComfyUI · MOSS 画板模式', 'MOSS 模型 / 画框版式 / 快速生成', 'scan', true, 0),
            card('online', '在线 API', '远程出图（gpt-image / MiniMax）', 'cloud', false, 60),
            card('text2img', '本地文生图', '非 MOSS 模型 / DiT 直出', 'cpu', false, 120),
            card('comic', '漫画工作台', '分格 / 逐格出图 / 页合成', 'book-open', false, 180),
          ),
        ),
      )
    }

    // --------------------------------------------------------------- 漫画工作台
    /**
     * 漫画工作台（Image 工作台第 4 个模式）。
     *
     * 独立于 React 的渲染：画布是 SVG，交互是 pointer 事件，状态放在一个可变
     * 对象里，所有 UI 都是命令式 DOM。这样和宿主的三套面板互不干扰，也方便把
     * 原型里的代码整段搬过来。
     *
     * 出图完全复用现有链路：/plugin/comfy-canvas/text2img + jobStore。
     */
    function createComicApp(root, opts) {
      const NS = 'http://www.w3.org/2000/svg'
      const api = opts || {}
      const jobStore = api.jobStore
      const getModels = api.getModels || function () { return {} }
      const onBack = api.onBack || function () {}

      const S = {
        mode: 'page',
        order: 'rtl',
        pages: [{ id: 'pg1', panels: [], image: '' }],
        pageIdx: 0,
        panels: [],
        sel: [],
        selPanel: null,
        selBubble: null,
        zoom: 4,
        seq: 1,
        grid: { on: true, size: 5 },
        snap: { on: true, tol: 0.6 },
        tool: 'select',
        knife: null,
        guides: null,
        running: false,
        pageImage: '',
        pageMp: 1,
        textInImage: true,
        summary: '',
        pageSeed: 0,
        pageRandom: true,
        models: null,
        options: { unet: [], clip: [], vae: [] },
        status: '',
      }

      // ---- 单位：1 = 1mm，B5 176×250mm，导出口径 300dpi
      function PW() { return S.mode === 'page' ? 176 : 105 }
      function MG() { return S.mode === 'page' ? 10 : 6 }
      function GT() { return S.mode === 'page' ? 5 : 4 }
      function PH() {
        if (S.mode === 'page') return 250
        let bottom = 200
        S.panels.forEach(function (p) { const b = bbox(p.poly); bottom = Math.max(bottom, b.y + b.h) })
        return Math.round(bottom + MG())
      }
      function mmToPx(mm) { return (mm * 300) / 25.4 }
      function r2(v) { return Math.round(v * 100) / 100 }
      function clamp(v, a, b) { return Math.max(a, Math.min(b, v)) }

      // ---- 几何
      function bbox(poly) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
        poly.forEach(function (p) {
          x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y)
          x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y)
        })
        return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
      }
      function area(poly) {
        let a = 0
        for (let i = 0; i < poly.length; i++) {
          const p = poly[i], q = poly[(i + 1) % poly.length]
          a += p.x * q.y - q.x * p.y
        }
        return Math.abs(a) / 2
      }
      function pts(poly) { return poly.map(function (p) { return r2(p.x) + ',' + r2(p.y) }).join(' ') }
      function rectPoly(x, y, w, h) {
        return [{ x: x, y: y }, { x: x + w, y: y }, { x: x + w, y: y + h }, { x: x, y: y + h }]
      }
      function clipHalf(poly, a, b, sign) {
        const nx = -(b.y - a.y), ny = b.x - a.x
        const f = function (q) { return (q.x - a.x) * nx + (q.y - a.y) * ny }
        const inside = function (q) { return f(q) * sign >= 0 }
        const out = []
        for (let i = 0; i < poly.length; i++) {
          const cur = poly[i], nxt = poly[(i + 1) % poly.length]
          const ci = inside(cur), ni = inside(nxt)
          if (ci) out.push({ x: cur.x, y: cur.y })
          if (ci !== ni) {
            const d1 = f(cur), d2 = f(nxt)
            const t = d1 / (d1 - d2)
            out.push({ x: cur.x + (nxt.x - cur.x) * t, y: cur.y + (nxt.y - cur.y) * t })
          }
        }
        return out
      }
      function splitByLine(poly, a, b) {
        const L = clipHalf(poly, a, b, 1)
        const R = clipHalf(poly, a, b, -1)
        if (L.length < 3 || R.length < 3) return null
        const total = area(poly)
        const minSide = Math.max(12, total * 0.1)
        if (area(L) < minSide || area(R) < minSide) return null
        return [L, R]
      }
      function segCross(p1, p2, p3, p4) {
        const d = (p2.x - p1.x) * (p4.y - p3.y) - (p2.y - p1.y) * (p4.x - p3.x)
        if (Math.abs(d) < 1e-9) return false
        const t = ((p3.x - p1.x) * (p4.y - p3.y) - (p3.y - p1.y) * (p4.x - p3.x)) / d
        const u = ((p3.x - p1.x) * (p2.y - p1.y) - (p3.y - p1.y) * (p2.x - p1.x)) / d
        return t >= 0 && t <= 1 && u >= 0 && u <= 1
      }
      function hitPoly(a, b, poly) {
        for (let i = 0; i < poly.length; i++) {
          if (segCross(a, b, poly[i], poly[(i + 1) % poly.length])) return true
        }
        return false
      }
      function snapVal(v, alt) {
        if (alt || !S.snap.on) return Math.round(v * 100) / 100
        const g = S.grid.size
        const near = Math.round(v / g) * g
        return Math.abs(near - v) <= S.snap.tol ? near : Math.round(v * 100) / 100
      }

      // ---- 模型
      function uid() { return 'p' + (S.seq++) }
      function makePanel(poly, prompt) {
        return {
          id: uid(),
          poly: poly.map(function (p) { return { x: r2(p.x), y: r2(p.y) } }),
          prompt: prompt || '',
          neg: '',
          seed: 0,
          status: 'idle',
          img: '',
          err: '',
          balloons: [],
        }
      }
      function getPanel(id) { return S.panels.find(function (p) { return p.id === id }) || null }
      function setPanels(list) { S.panels.splice(0, S.panels.length); Array.prototype.push.apply(S.panels, list) }
      function ordered() {
        const arr = S.panels.slice()
        arr.sort(function (a, b) {
          const A = bbox(a.poly), B = bbox(b.poly)
          const rowA = Math.round((A.y + A.h / 2) / 12), rowB = Math.round((B.y + B.h / 2) / 12)
          if (rowA !== rowB) return rowA - rowB
          if (S.mode === 'strip') return A.y - B.y
          return S.order === 'rtl' ? (B.x - A.x) : (A.x - B.x)
        })
        return arr
      }
      function isSel(id) { return S.sel.indexOf(id) >= 0 }
      function setSel(ids, primary) {
        S.sel = ids.slice()
        S.selPanel = primary || (ids.length ? ids[ids.length - 1] : null)
        if (!isSel(S.selPanel)) S.selPanel = S.sel[0] || null
      }


      // ---- 本地持久化（localStorage）与 agent 草稿轮询
      const DOC_KEY = 'dsh.comfy.comicDoc.v1'
      const DRAFT_REV_KEY = 'dsh.comfy.comicDraftRev'
      let saveTimer = 0
      let draftTimer = 0
      let bootSavedAt = 0

      function serializeDoc() {
        return {
          v: 1,
          mode: S.mode,
          order: S.order,
          summary: S.summary,
          textInImage: S.textInImage,
          pageSeed: S.pageSeed,
          pageRandom: S.pageRandom,
          pageIdx: S.pageIdx,
          pages: S.pages.map(function (pg) {
            return {
              id: pg.id,
              image: pg.image || '',
              panels: pg.panels.map(function (p) {
                return {
                  id: p.id,
                  poly: p.poly,
                  prompt: p.prompt,
                  neg: p.neg,
                  seed: p.seed,
                  imgAt: p.img ? (p.imgAt || (p.imgAt = Date.now())) : 0,
                  status: p.status,
                  img: p.img,
                  err: p.err,
                  balloons: p.balloons,
                }
              }),
            }
          }),
        }
      }


      let pushTimer = 0
      /** 把当前文档推给 host，让 comic_status 能读到「用户手上的排版」 */
      function pushState() {
        clearTimeout(pushTimer)
        pushTimer = setTimeout(function () {
          try {
            fetch('/plugin/comfy-canvas/comic-state', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(serializeDoc()),
            }).catch(function () { /* host 不可用时静默 */ })
          } catch (e) { /* ignore */ }
        }, 1200)
      }

      function saveDoc() {
        clearTimeout(saveTimer)
        saveTimer = setTimeout(function () {
          try {
            localStorage.setItem(DOC_KEY, JSON.stringify(serializeDoc()))
            localStorage.setItem('dsh.comfy.comicSavedAt', String(Date.now()))
            pushState()
          } catch (e) {
            /* 配额满或隐私模式：放弃持久化，不影响使用 */
          }
        }, 500)
      }

      function revivePanel(raw) {
        return {
          id: raw.id || 'p' + (S.seq++),
          poly: (raw.poly || []).map(function (v) { return { x: Number(v.x) || 0, y: Number(v.y) || 0 } }),
          prompt: raw.prompt || '',
          neg: raw.neg || '',
          seed: Number(raw.seed) || 0,
          status: raw.status === 'busy' ? 'idle' : (raw.status || 'idle'),
          img: raw.img || '',
          err: raw.err || '',
          balloons: Array.isArray(raw.balloons) ? raw.balloons : [],
        }
      }

      function loadDoc() {
        try {
          const raw = localStorage.getItem(DOC_KEY)
          if (!raw) return false
          const doc = JSON.parse(raw)
          if (!doc || !Array.isArray(doc.pages) || !doc.pages.length) return false
          S.pages = doc.pages.map(function (pg) {
            const panels = (pg.panels || []).map(revivePanel).filter(function (p) { return p.poly.length >= 3 })
            return { id: pg.id || 'pg' + (S.seq++), image: pg.image || '', panels: panels }
          })
          if (doc.mode === 'strip' || doc.mode === 'page') S.mode = doc.mode
          if (doc.order === 'rtl' || doc.order === 'ltr') S.order = doc.order
          if (typeof doc.summary === 'string') S.summary = doc.summary
          if (typeof doc.textInImage === 'boolean') S.textInImage = doc.textInImage
          if (Number.isFinite(doc.pageSeed)) S.pageSeed = doc.pageSeed
          if (typeof doc.pageRandom === 'boolean') S.pageRandom = doc.pageRandom
          S.pageIdx = clamp(Number(doc.pageIdx) || 0, 0, S.pages.length - 1)
          return true
        } catch (e) {
          return false
        }
      }

      /** agent 把 JSON 写到 ~/.dsh/comic/draft.json，这里轮询 mtime 变化后自动导入 */
      async function pollDraft() {
        try {
          const res = await fetch('/plugin/comfy-canvas/comic-draft', { cache: 'no-store' })
          const data = await res.json()
          if (!data || !data.ok || !data.exists) return
          let seen = null
          try {
            const raw = localStorage.getItem(DRAFT_REV_KEY)
            seen = raw === null ? null : Number(raw)
          } catch (e) { seen = null }
          // 第一次看到草稿：只有它比本地最近一次保存更新时才导入，
          // 避免旧草稿覆盖用户手上刚编辑过的内容
          if (seen === null) {
            // 用挂载前的快照比：挂载后的 commit 会把 savedAt 刷成当前时间，
            // 拿它去比会让 agent 刚写的草稿永远显得"更旧"
            const savedAt = bootSavedAt
            if (!(data.mtimeMs > savedAt)) {
              try { localStorage.setItem(DRAFT_REV_KEY, String(data.mtimeMs)) } catch (e) { /* ignore */ }
              return
            }
          }
          if (!(data.mtimeMs > seen)) return
          try {
            importData(JSON.parse(data.text))
          } catch (e) {
            toast('自动导入失败：' + String((e && e.message) || e))
            return
          }
          try { localStorage.setItem(DRAFT_REV_KEY, String(data.mtimeMs)) } catch (e) { /* ignore */ }
          toast('已载入 agent 的新稿')
        } catch (e) {
          /* 路由不可用就静默跳过 */
        }
      }

      // ---- 撤销 / 重做（跨页快照；图片是字符串，按引用共享不复制）
      const HIST_MAX = 30
      let hist = []
      let hIdx = -1
      let btnUndo = null
      let btnRedo = null

      function clonePanels(list) {
        return (list || S.panels).map(function (p) {
          return {
            id: p.id,
            poly: p.poly.map(function (v) { return { x: v.x, y: v.y } }),
            prompt: p.prompt, neg: p.neg, seed: p.seed, status: p.status, img: p.img, err: p.err,
            balloons: p.balloons.map(function (b) { return Object.assign({}, b) }),
          }
        })
      }
      function commit() {
        hist = hist.slice(0, hIdx + 1)
        hist.push({
          pages: S.pages.map(function (pg) { return { id: pg.id, panels: clonePanels(pg.panels), image: pg.image || '' } }),
          pageIdx: S.pageIdx,
          sel: S.sel.slice(), selPanel: S.selPanel, selBubble: S.selBubble,
          mode: S.mode, order: S.order,
        })
        if (hist.length > HIST_MAX) hist.shift()
        hIdx = hist.length - 1
        updateUndoBtns()
        saveDoc()
      }
      function applySnapshot(sn) {
        S.pages = sn.pages.map(function (pg) { return { id: pg.id, panels: clonePanels(pg.panels), image: pg.image || '' } })
        S.pageIdx = clamp(sn.pageIdx || 0, 0, S.pages.length - 1)
        S.panels = S.pages[S.pageIdx].panels
        S.pageImage = S.pages[S.pageIdx].image || ''
        S.sel = (sn.sel || []).slice()
        S.selPanel = sn.selPanel
        S.selBubble = sn.selBubble
        S.mode = sn.mode || S.mode
        S.order = sn.order || S.order
        fitZoom()
        refresh()
      }
      function undo() {
        if (hIdx <= 0) { toast('没有可撤销的操作'); return }
        hIdx--
        applySnapshot(hist[hIdx])
        updateUndoBtns()
      }
      function redo() {
        if (hIdx >= hist.length - 1) { toast('没有可重做的操作'); return }
        hIdx++
        applySnapshot(hist[hIdx])
        updateUndoBtns()
      }
      function updateUndoBtns() {
        if (btnUndo) btnUndo.disabled = hIdx <= 0
        if (btnRedo) btnRedo.disabled = hIdx >= hist.length - 1
      }

      // ---- 模板
      function tpl(name) {
        const m = MG(), g = GT(), W = PW(), H = PH()
        const box = { x: m, y: m, w: W - 2 * m, h: H - 2 * m }
        if (name === 'two') {
          const hh2 = (box.h - g) / 2
          return [rectPoly(box.x, box.y, box.w, hh2), rectPoly(box.x, box.y + hh2 + g, box.w, hh2)]
        }
        if (name === 'slant') {
          const mid = box.x + box.w / 2, off = box.w * 0.09
          return [
            [{ x: box.x, y: box.y }, { x: mid + off, y: box.y }, { x: mid - off, y: box.y + box.h }, { x: box.x, y: box.y + box.h }],
            [{ x: mid + off, y: box.y }, { x: box.x + box.w, y: box.y }, { x: box.x + box.w, y: box.y + box.h }, { x: mid - off, y: box.y + box.h }],
          ]
        }
        if (name === 'grid6') {
          const w = (box.w - g * 2) / 3, hh2 = (box.h - g) / 2, out = []
          for (let r = 0; r < 2; r++) {
            for (let c = 0; c < 3; c++) out.push(rectPoly(box.x + c * (w + g), box.y + r * (hh2 + g), w, hh2))
          }
          return out
        }
        if (name === 'random') {
          let cells = [box]
          const target = 3 + Math.floor(Math.random() * 3)
          let guard = 0
          while (cells.length < target && guard++ < 40) {
            let idx = 0
            cells.forEach(function (c, i) { if (c.w * c.h > cells[idx].w * cells[idx].h) idx = i })
            const c = cells[idx]
            const horiz = c.w > c.h ? Math.random() < 0.72 : Math.random() < 0.3
            const t = 0.35 + Math.random() * 0.3
            let a, b
            if (horiz) {
              const w1 = Math.max(24, (c.w - g) * t), w2 = c.w - g - w1
              if (w2 < 24) { guard++; continue }
              a = rectPoly(c.x, c.y, w1, c.h); b = rectPoly(c.x + w1 + g, c.y, w2, c.h)
            } else {
              const h1 = Math.max(24, (c.h - g) * t), h2 = c.h - g - h1
              if (h2 < 24) { guard++; continue }
              a = rectPoly(c.x, c.y, c.w, h1); b = rectPoly(c.x, c.y + h1 + g, c.w, h2)
            }
            cells.splice(idx, 1, a, b)
          }
          return cells
        }
        // four（默认）
        const w = (box.w - g) / 2, hTop = box.h * 0.55, hBot = box.h - hTop - g
        return [
          rectPoly(box.x, box.y, w, hTop), rectPoly(box.x + w + g, box.y, w, hTop),
          rectPoly(box.x, box.y + hTop + g, w, hBot), rectPoly(box.x + w + g, box.y + hTop + g, w, hBot),
        ]
      }

      function readingOrderBoxes(boxes) {
        const arr = boxes.map(function (b) { return { b: b, bb: bbox(b) } })
        arr.sort(function (A, B) {
          const rowA = Math.round((A.bb.y + A.bb.h / 2) / 12), rowB = Math.round((B.bb.y + B.bb.h / 2) / 12)
          if (rowA !== rowB) return rowA - rowB
          return S.order === 'rtl' ? (B.bb.x - A.bb.x) : (A.bb.x - B.bb.x)
        })
        return arr.map(function (x) { return x.b })
      }

      // 智能对齐：边/中线（1.1mm）+ 三分线（0.8mm），命中就吸并给出参考线
      function smartSnap(bb, dx, dy, exclude) {
        const m = MG()
        const candX = [], candY = []
        S.panels.forEach(function (p) {
          if (exclude[p.id]) return
          const b = bbox(p.poly)
          candX.push({ v: b.x, t: 0 }, { v: b.x + b.w / 2, t: 0 }, { v: b.x + b.w, t: 0 })
          candX.push({ v: b.x + b.w / 3, t: 1 }, { v: b.x + (b.w * 2) / 3, t: 1 })
          candY.push({ v: b.y, t: 0 }, { v: b.y + b.h / 2, t: 0 }, { v: b.y + b.h, t: 0 })
          candY.push({ v: b.y + b.h / 3, t: 1 }, { v: b.y + (b.h * 2) / 3, t: 1 })
        })
        candX.push({ v: m, t: 0 }, { v: PW() / 2, t: 0 }, { v: PW() - m, t: 0 })
        candY.push({ v: m, t: 0 }, { v: PH() / 2, t: 0 }, { v: PH() - m, t: 0 })

        const x0 = bb.x + dx, y0 = bb.y + dy
        const myX = [
          { v: x0, t: 0 }, { v: x0 + bb.w / 2, t: 0 }, { v: x0 + bb.w, t: 0 },
          { v: x0 + bb.w / 3, t: 1 }, { v: x0 + (bb.w * 2) / 3, t: 1 },
        ]
        const myY = [
          { v: y0, t: 0 }, { v: y0 + bb.h / 2, t: 0 }, { v: y0 + bb.h, t: 0 },
          { v: y0 + bb.h / 3, t: 1 }, { v: y0 + (bb.h * 2) / 3, t: 1 },
        ]

        let hx = null, hy = null
        function probe(best, c, mm) {
          const d = c.v - mm.v
          const tol = (c.t || mm.t) ? 0.8 : 1.1
          if (Math.abs(d) > tol) return best
          const score = Math.abs(d) + ((c.t || mm.t) ? 0.6 : 0)
          if (!best || score < best.score) return { d: d, v: c.v, t: (c.t || mm.t) ? 1 : 0, score: score }
          return best
        }
        candX.forEach(function (c) { myX.forEach(function (mm) { hx = probe(hx, c, mm) }) })
        candY.forEach(function (c) { myY.forEach(function (mm) { hy = probe(hy, c, mm) }) })

        return {
          dx: hx ? dx + hx.d : snapVal(bb.x + dx, false) - bb.x,
          dy: hy ? dy + hy.d : snapVal(bb.y + dy, false) - bb.y,
          guides: (hx || hy)
            ? { xs: hx ? [{ v: hx.v, third: !!hx.t }] : [], ys: hy ? [{ v: hy.v, third: !!hy.t }] : [] }
            : null,
        }
      }

      // ---- 气泡
      const BUBBLES = [
        { id: 'speech', name: '对白' }, { id: 'thought', name: '心声' }, { id: 'shout', name: '喊叫' },
        { id: 'whisper', name: '低语' }, { id: 'box', name: '方框' }, { id: 'caption', name: '旁白' },
        { id: 'sfx', name: '拟声' }, { id: 'free', name: '自由' },
      ]
      const measureCtx = document.createElement('canvas').getContext('2d')
      function wrapLines(text, maxW, font) {
        measureCtx.font = font
        const lines = []
        String(text).split('\n').forEach(function (para) {
          let cur = ''
          Array.from(para).forEach(function (ch) {
            const test = cur + ch
            if (cur && measureCtx.measureText(test).width > maxW) { lines.push(cur); cur = ch } else cur = test
          })
          lines.push(cur)
        })
        return lines
      }
      function textBox(b) {
        const KW = { speech: 0.74, thought: 0.62, shout: 0.6, whisper: 0.74, box: 0.84, caption: 0.84, sfx: 0.94, free: 0.94 }
        const KH = { speech: 0.72, thought: 0.56, shout: 0.56, whisper: 0.72, box: 0.82, caption: 0.82, sfx: 0.94, free: 0.94 }
        return { w: b.w * (KW[b.type] || 0.74), h: b.h * (KH[b.type] || 0.72) }
      }
      function fitFont(b) {
        let fs = b.fontSize || 4.2
        const box = textBox(b)
        for (let k = 0; k < 18; k++) {
          if (b.vertical) {
            if (Array.from(String(b.text)).length * fs * 1.08 <= box.h || fs <= 1.6) break
          } else {
            const font = fs + 'px "Microsoft YaHei","PingFang SC",sans-serif'
            const lines = wrapLines(b.text, box.w, font)
            if (lines.length * fs * 1.28 <= box.h || fs <= 1.6) break
          }
          fs = Math.max(1.6, Math.round(fs * 0.9 * 100) / 100)
        }
        return fs
      }
      function cloudPath(cx, cy, rx, ry, n) {
        const k = n || 11
        let d = ''
        for (let i = 0; i < k; i++) {
          const a0 = (i / k) * Math.PI * 2, a1 = ((i + 1) / k) * Math.PI * 2
          const x0 = cx + Math.cos(a0) * rx, y0 = cy + Math.sin(a0) * ry
          const x1 = cx + Math.cos(a1) * rx, y1 = cy + Math.sin(a1) * ry
          const mx = (x0 + x1) / 2, my = (y0 + y1) / 2
          const ox = cx + (mx - cx) * 1.45, oy = cy + (my - cy) * 1.45
          d += (i === 0 ? 'M' + r2(x0) + ',' + r2(y0) : '') + ' Q' + r2(ox) + ',' + r2(oy) + ' ' + r2(x1) + ',' + r2(y1)
        }
        return d + ' Z'
      }
      function starPath(cx, cy, rx, ry, spikes, inner) {
        let d = ''
        for (let i = 0; i < spikes * 2; i++) {
          const a = (i / (spikes * 2)) * Math.PI * 2 - Math.PI / 2
          const f = i % 2 === 0 ? 1 : inner
          const x = cx + Math.cos(a) * rx * f, y = cy + Math.sin(a) * ry * f
          d += (i === 0 ? 'M' : 'L') + r2(x) + ',' + r2(y)
        }
        return d + ' Z'
      }

      // ---- DOM 骨架
      const shell = el('div', {
        display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0,
        background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)',
      })
      const bar = el('div', {
        display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap',
        padding: '8px 12px', borderBottom: '1px solid var(--dsw-alias-border-l2)',
      })
      const body = el('div', { display: 'flex', flex: '1 1 auto', minHeight: 0 })
      const left = el('div', {
        width: '184px', flex: '0 0 auto', overflow: 'auto',
        borderRight: '1px solid var(--dsw-alias-border-l2)', padding: '8px',
      })
      const stage = el('div', {
        flex: '1 1 auto', minWidth: 0, overflow: 'auto', display: 'flex',
        alignItems: 'flex-start', justifyContent: 'center', padding: '18px',
        background: 'var(--dsw-alias-bg-layer-1)',
      })
      const right = el('div', {
        width: '268px', flex: '0 0 auto', overflow: 'auto',
        borderLeft: '1px solid var(--dsw-alias-border-l2)', padding: '10px',
      })
      const svg = document.createElementNS(NS, 'svg')
      svg.setAttribute('style', 'background:#fff;box-shadow:0 8px 36px rgba(0,0,0,.35);border-radius:2px;user-select:none;touch-action:none;display:block')
      stage.append(svg)
      body.append(left, stage, right)
      shell.append(bar, body)
      root.append(shell)

      function el(tag, css, text) {
        const n = document.createElement(tag)
        if (css) Object.assign(n.style, css)
        if (text !== undefined && text !== null) n.textContent = String(text)
        return n
      }
      function svgEl(tag, attrs) {
        const n = document.createElementNS(NS, tag)
        if (attrs) {
          Object.keys(attrs).forEach(function (k) {
            const v = attrs[k]
            if (v === undefined || v === null || v === false) return
            n.setAttribute(k, String(v))
          })
        }
        return n
      }
      function btn(label, onclick, css) {
        const b = el('button', Object.assign({
          font: 'inherit', fontSize: '12px', color: 'var(--dsw-alias-label-primary)',
          background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l2)',
          borderRadius: '7px', padding: '4px 10px', cursor: 'pointer', whiteSpace: 'nowrap',
        }, css || {}), label)
        b.onclick = onclick
        return b
      }
      function toast(msg) {
        S.status = msg
        statusEl.textContent = msg
        clearTimeout(toast._t)
        toast._t = setTimeout(function () { statusEl.textContent = '' }, 4000)
      }

      // ---- 顶栏
      const btnBack = btn('← 模式', onBack)
      const btnPage = btn('页漫', function () { setMode('page') })
      const btnStrip = btn('条漫', function () { setMode('strip') })
      const btnRtl = btn('右→左', function () { S.order = 'rtl'; refresh() })
      const btnLtr = btn('左→右', function () { S.order = 'ltr'; refresh() })
      btnUndo = btn('↶', function () { undo() })
      btnRedo = btn('↷', function () { redo() })
      btnUndo.title = '撤销 Ctrl+Z'
      btnRedo.title = '重做 Ctrl+Shift+Z'
      const btnSelect = btn('选择', function () { setTool('select') })
      const btnKnife = btn('刀切', function () { setTool('knife') })
      btnKnife.title = '刀切：在页面上拖一条线，切开的格子各成一块'
      function setTool(tool) {
        S.tool = tool
        btnSelect.style.borderColor = tool === 'select' ? 'var(--dsw-alias-state-business-primary)' : ''
        btnKnife.style.borderColor = tool === 'knife' ? '#ff5f5f' : ''
        svg.style.cursor = tool === 'knife' ? 'crosshair' : 'default'
        if (tool !== 'knife') { S.knife = null; render() }
      }
      const tplSel = el('select', {
        font: 'inherit', fontSize: '12px', color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '7px', padding: '4px 6px', cursor: 'pointer',
      })
      ;[['four', '四格'], ['two', '上下二段'], ['slant', '斜切两分'], ['grid6', '2×3 网格'], ['random', '随机分格']].forEach(function (it) {
        const o = document.createElement('option')
        o.value = it[0]; o.textContent = it[1]
        tplSel.append(o)
      })
      tplSel.onchange = function () { applyTemplate(tplSel.value) }
      const gridChk = el('input')
      gridChk.type = 'checkbox'; gridChk.checked = S.grid.on
      gridChk.onchange = function () { S.grid.on = gridChk.checked; render() }
      const gridLbl = el('label', { display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' })
      gridLbl.append(gridChk, el('span', null, '网格'))

      const txtChk = el('input')
      txtChk.type = 'checkbox'
      txtChk.checked = S.textInImage
      txtChk.onchange = function () { S.textInImage = txtChk.checked; render() }
      const txtLbl = el('label', { display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' })
      txtLbl.title = '勾上：台词由 MOSS 直接画进图里（气泡只作排版参考）；不勾：用矢量气泡叠加'
      txtLbl.append(txtChk, el('span', null, '台词入图'))
      const btnFit = btn('适应', function () { fitAndSave() })
      btnFit.title = '按舞台大小铺满页面（并记住这个比例）'

      const btnGenPage = btn('整页出图', function () { generatePage() }, { borderColor: 'var(--dsw-alias-state-business-primary)', background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 24%, transparent)' })
      const btnGenAll = btn('批量生成', function () { generateAll() }, { borderColor: 'var(--dsw-alias-state-business-primary)', background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent)' })
      const btnImp = btn('导入 JSON', function () { openImport() })
      const btnExp = btn('导出 PNG', function () { exportPng() })
      const btnJson = btn('导出 JSON', function () { exportJson() })
      const btnLayout = btn('复制分格', function () { copyText(layoutSummary()) })
      const btnLayoutFile = btn('导出 layout', function () { exportLayout() })
      btnLayoutFile.title = '导出实际提交给 MOSS 的 layout（含画布尺寸、abs_centralized/yxyx 坐标）'
      btnLayout.title = '把当前格局写成一段清单，贴给对话模型让它按格写描述'
      const statusEl = el('span', { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' })

      bar.append(btnBack, sep(), btnPage, btnStrip, sep(), btnRtl, btnLtr, sep(), btnSelect, btnKnife, sep(), btnUndo, btnRedo, sep(), el('span', { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' }, '模板'), tplSel, gridLbl, txtLbl, btnFit)
      const spacer = el('div', { flex: '1 1 auto' })
      bar.append(spacer, statusEl, btnLayout, btnLayoutFile, btnGenPage, btnGenAll, btnImp, btnExp, btnJson)
      ;(function ensureComicBarStyle() {
        if (document.getElementById('dsh-comic-bar-css')) return
        const styleEl = document.createElement('style')
        styleEl.id = 'dsh-comic-bar-css'
        styleEl.textContent = [
          '.dsh-comic-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px;}',
          '.dsh-comic-bar button{transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease,transform 90ms ease,box-shadow 140ms ease;}',
          '.dsh-comic-bar button:hover{background:var(--dsw-alias-interactive-bg-hover);}',
          '.dsh-comic-bar button:active{transform:scale(.97);}',
          '.dsh-comic-bar .dsh-comic-toggle{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary);}',
          '.dsh-comic-bar .dsh-comic-toggle[data-on="true"]{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent);color:var(--dsw-alias-label-primary);font-weight:500;box-shadow:inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent);}',
          '.dsh-comic-bar .dsh-comic-action{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);}',
          '.dsh-comic-bar .dsh-comic-action:hover{border-color:var(--dsw-alias-state-business-primary);}',
          '.dsh-comic-bar .dsh-comic-switch{cursor:pointer;}',
          '.dsh-comic-bar .dsh-comic-cta{box-shadow:0 1px 2px rgb(0 0 0 / 12%);}',
          '.dsh-comic-bar .dsh-comic-cta:hover{filter:brightness(1.06);box-shadow:0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, transparent),0 2px 8px color-mix(in srgb, var(--dsw-alias-state-business-primary) 35%, transparent);}',
          '.dsh-comic-bar .dsh-comic-dark:hover{filter:brightness(1.15);}',
          '@media (prefers-reduced-motion: reduce){.dsh-comic-bar button{transition:none;}.dsh-comic-bar button:active{transform:none;}}',
        ].join('\n')
        document.head.appendChild(styleEl)
      })()
      // ---- 工具条：状态由 S 推导，外观分开关型 / 功能型 ----
      ;(function setupComicBar() {
        bar.classList.add('dsh-comic-bar')

        const TOGGLES = [
          [btnPage, function () { return S.mode === 'page' }],
          [btnStrip, function () { return S.mode === 'strip' }],
          [btnRtl, function () { return S.order === 'rtl' }],
          [btnLtr, function () { return S.order === 'ltr' }],
          [btnSelect, function () { return S.tool === 'select' }],
          [btnKnife, function () { return S.tool === 'knife' }],
        ]
        const switchLabels = [gridLbl, txtLbl]

        const toggleSet = new Set()
        TOGGLES.forEach(function (pair) {
          pair[0].classList.add('dsh-comic-toggle')
          toggleSet.add(pair[0])
        })
        bar.querySelectorAll('button').forEach(function (node) {
          if (toggleSet.has(node)) return
          node.classList.add('dsh-comic-action')
        })
        switchLabels.forEach(function (label) {
          if (!label) return
          label.classList.add('dsh-comic-switch')
        })

        // 主操作（出图）与右上角小按钮：实色填充，强化层级
        let pushedRight = false
        bar.querySelectorAll('button').forEach(function (node) {
          const text = String(node.textContent || '').trim()
          if (text === '整页出图' || text === '批量生成') {
            node.classList.add('dsh-comic-cta')
            node.classList.remove('dsh-comic-action')
            node.style.background = 'var(--dsw-alias-state-business-primary)'
            node.style.color = '#ffffff'
            node.style.borderColor = 'transparent'
            node.style.fontWeight = '500'
          }
          if (text === '切换' || text === '收起') {
            node.classList.add('dsh-comic-dark')
            node.classList.remove('dsh-comic-action')
            node.style.background = '#3d4048'
            node.style.color = '#ffffff'
            node.style.borderColor = 'transparent'
            if (!pushedRight) {
              node.style.marginLeft = 'auto'
              pushedRight = true
            }
          }
        })

        const paint = function (node, on) {
          node.dataset.on = on ? 'true' : 'false'
          // 内联优先级最高，且不再靠边框色表达状态
          node.style.borderColor = 'transparent'
          // 选中 = 实色填充 + 反白文字（分段控件观感，区分度最大）
          node.style.background = on ? 'var(--dsw-alias-state-business-primary)' : 'transparent'
          node.style.color = on ? '#ffffff' : 'var(--dsw-alias-label-secondary)'
          node.style.fontWeight = on ? '600' : ''
          node.style.boxShadow = on
            ? '0 1px 2px color-mix(in srgb, var(--dsw-alias-state-business-primary) 40%, transparent)'
            : ''
        }

        const sync = function () {
          TOGGLES.forEach(function (pair) {
            let on = false
            try { on = Boolean(pair[1]()) } catch (error) { on = false }
            paint(pair[0], on)
          })
        }

        sync()
        bar.addEventListener('click', function () { setTimeout(sync, 0) }, true)
        bar.addEventListener('keydown', function () { setTimeout(sync, 0) }, true)
        try {
          new MutationObserver(function () { setTimeout(sync, 0) }).observe(bar, {
            attributes: true, subtree: true, attributeFilter: ['style', 'class'],
          })
        } catch (error) { /* ignore */ }
        setInterval(sync, 1200)
      })()
      // 角落按钮：深灰实底 + 白字，整组推到工具条右端（换行后也靠右）
      const cornerWrap = el('div', { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '6px', flexShrink: '0' })
      const cornerBtn = function (label, onClick) {
        return btn(label, onClick, {
          padding: '2px 8px',
          fontSize: '11px',
          background: '#3d4048',
          color: '#ffffff',
          borderColor: 'transparent',
        })
      }
      if (typeof api.onToggleCompact === 'function') {
        cornerWrap.append(cornerBtn('切换', function () { api.onToggleCompact() }))
      }
      if (typeof api.onCollapse === 'function') {
        cornerWrap.append(cornerBtn('收起', function () { api.onCollapse() }))
      }
      if (cornerWrap.childNodes.length > 0) bar.append(cornerWrap)
      function sep() { return el('div', { width: '1px', height: '18px', background: 'var(--dsw-alias-border-l2)' }) }

      // ---- 渲染
      let defs = null
      function render() {
        const W = PW(), H = PH()
        svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H)
        svg.style.width = Math.round(W * S.zoom) + 'px'
        svg.style.height = Math.round(H * S.zoom) + 'px'
        while (svg.firstChild) svg.removeChild(svg.firstChild)

        defs = svgEl('defs')
        const pat = svgEl('pattern', { id: 'cmHatch', width: 4, height: 4, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' })
        pat.append(svgEl('rect', { width: 4, height: 4, fill: '#f4f6f9' }))
        pat.append(svgEl('rect', { width: 1.4, height: 4, fill: '#e8ecf2' }))
        defs.append(pat)
        svg.append(defs)

        svg.append(svgEl('rect', { x: 0, y: 0, width: W, height: H, fill: '#fff' }))
        if (S.grid.on) {
          const g = svgEl('g', { stroke: '#e2e8f1', 'stroke-width': 0.16, class: 'noexport' })
          for (let x = 0; x <= W; x += S.grid.size) g.append(svgEl('path', { d: 'M' + r2(x) + ' 0V' + H }))
          for (let y = 0; y <= H; y += S.grid.size) g.append(svgEl('path', { d: 'M0 ' + r2(y) + 'H' + W }))
          svg.append(g)
        }
        svg.append(svgEl('rect', {
          x: MG(), y: MG(), width: W - 2 * MG(), height: H - 2 * MG(),
          fill: 'none', stroke: '#c8d3e2', 'stroke-width': 0.2, 'stroke-dasharray': '1.2 1.4', class: 'noexport',
        }))

        if (S.pageImage) {
          svg.append(svgEl('image', {
            href: S.pageImage, x: 0, y: 0, width: W, height: H,
            preserveAspectRatio: 'none', style: 'pointer-events:none',
          }))
        }

        const list = ordered()
        list.forEach(function (p, i) { svg.append(panelGroup(p, i + 1)) })
        list.forEach(function (p) { p.balloons.forEach(function (b) { svg.append(bubbleGroup(b, p)) }) })

        if (S.guides) {
          (S.guides.xs || []).forEach(function (g) {
            const v = typeof g === 'number' ? g : g.v
            const col = (g && g.third) ? '#22c1a8' : '#ff4d8d'
            svg.append(svgEl('line', {
              x1: r2(v), y1: 0, x2: r2(v), y2: H,
              stroke: col, 'stroke-width': 0.22, 'stroke-dasharray': '2 1.6', class: 'noexport',
            }))
          })
          (S.guides.ys || []).forEach(function (g) {
            const v = typeof g === 'number' ? g : g.v
            const col = (g && g.third) ? '#22c1a8' : '#ff4d8d'
            svg.append(svgEl('line', {
              x1: 0, y1: r2(v), x2: W, y2: r2(v),
              stroke: col, 'stroke-width': 0.22, 'stroke-dasharray': '2 1.6', class: 'noexport',
            }))
          })
        }

        if (S.knife) {
          svg.append(svgEl('line', {
            x1: r2(S.knife.a.x), y1: r2(S.knife.a.y), x2: r2(S.knife.b.x), y2: r2(S.knife.b.y),
            stroke: '#ff5f5f', 'stroke-width': 0.5, 'stroke-dasharray': '2 1.4', class: 'noexport',
          }))
        }
      }

      function panelGroup(p, num) {
        const g = svgEl('g', { 'data-panel': p.id })
        const b = bbox(p.poly)
        if (!S.pageImage) g.append(svgEl('polygon', { points: pts(p.poly), fill: '#fff' }))

        if (!S.pageImage && p.img) {
          const cid = 'cmClip-' + p.id
          const clip = svgEl('clipPath', { id: cid })
          clip.append(svgEl('polygon', { points: pts(p.poly) }))
          defs.append(clip)
          g.append(svgEl('image', {
            href: p.img, x: r2(b.x), y: r2(b.y), width: r2(b.w), height: r2(b.h),
            preserveAspectRatio: 'xMidYMid slice', 'clip-path': 'url(#' + cid + ')',
            style: 'pointer-events:none',
          }))
        } else if (!S.pageImage) {
          g.append(svgEl('polygon', { points: pts(p.poly), fill: 'url(#cmHatch)' }))
          const t = svgEl('text', {
            x: r2(b.x + b.w / 2), y: r2(b.y + b.h / 2), 'text-anchor': 'middle',
            'font-size': r2(clamp(Math.min(b.w, b.h) / 9, 2.4, 4.4)),
            fill: p.status === 'error' ? '#d9534f' : '#9aa7b8', style: 'pointer-events:none',
          })
          t.textContent = p.status === 'busy' ? '生成中…' : p.status === 'error' ? '失败：' + (p.err || '') : '未生成'
          g.append(t)
        }

        g.append(svgEl('polygon', {
          points: pts(p.poly), fill: 'none',
          stroke: isSel(p.id) ? '#4c8dff' : '#1b2431',
          'stroke-width': S.selPanel === p.id ? 0.7 : (isSel(p.id) ? 0.55 : 0.35),
          'stroke-linejoin': 'round',
        }))

        const bx = b.x + 4, by = b.y + 4
        g.append(svgEl('circle', { cx: r2(bx), cy: r2(by), r: 3, fill: 'rgba(15,20,28,.82)', class: 'noexport' }))
        const nt = svgEl('text', { x: r2(bx), y: r2(by + 1.1), 'text-anchor': 'middle', 'font-size': 3.2, fill: '#fff', 'font-weight': 600, class: 'noexport' })
        nt.textContent = String(num)
        g.append(nt)

        if (S.selPanel === p.id) {
          p.poly.forEach(function (v, i) {
            g.append(svgEl('circle', {
              cx: r2(v.x), cy: r2(v.y), r: 1.6, fill: '#fff', stroke: '#4c8dff', 'stroke-width': 0.55,
              class: 'handle', 'data-panel': p.id, 'data-vertex': i, style: 'cursor:pointer',
            }))
          })
        }
        return g
      }

      /**
       * 台词入图时的气泡：不是画上去的气泡，而是"给 MOSS 的取词框"。
       * 画成虚线灰框 + 灰字，一眼能看出是占位；导出时整组剔除。
       */
      function textPlaceholder(b, p) {
        const g = svgEl('g', { 'data-bubble': b.id, 'data-panel': p.id, style: 'cursor:move', class: 'noexport' })
        g.append(svgEl('rect', {
          x: r2(b.x), y: r2(b.y), width: r2(b.w), height: r2(b.h), rx: 1.2,
          fill: 'rgba(140,160,190,.10)', stroke: '#8aa0bb', 'stroke-width': 0.22,
          'stroke-dasharray': '1.4 1.2',
        }))
        const fs = Math.min(3.2, Math.max(1.6, b.h / 6))
        if (b.vertical) {
          const t = svgEl('text', {
            x: r2(b.x + b.w / 2 + fs * 0.36), y: r2(b.y + 2),
            'font-size': fs, fill: '#6b7c92', style: 'writing-mode:vertical-rl;pointer-events:none',
          })
          t.textContent = String(b.text || '')
          g.append(t)
        } else {
          const box = textBox(b)
          const font = fs + 'px "Microsoft YaHei","PingFang SC",sans-serif'
          const lines = wrapLines(b.text, box.w, font)
          const lh = fs * 1.3
          const startY = b.y + b.h / 2 - ((lines.length - 1) * lh) / 2 + fs * 0.34
          const t = svgEl('text', { x: r2(b.x + b.w / 2), y: r2(startY), 'text-anchor': 'middle', 'font-size': fs, fill: '#6b7c92', style: 'pointer-events:none' })
          lines.forEach(function (line, i) {
            const ts = svgEl('tspan', { x: r2(b.x + b.w / 2), dy: i === 0 ? 0 : r2(lh) })
            ts.textContent = line
            t.append(ts)
          })
          g.append(t)
        }
        return g
      }

      function bubbleGroup(b, p) {
        if (S.textInImage) return textPlaceholder(b, p)
        {
        const g = svgEl('g', { 'data-bubble': b.id, 'data-panel': p.id, style: 'cursor:move', class: 'bubble' })
        const cx = b.x + b.w / 2, cy = b.y + b.h / 2
        const fill = b.type === 'caption' ? '#f4f1e6' : b.type === 'sfx' || b.type === 'free' ? 'none' : '#fff'
        const stroke = { fill: fill, stroke: '#141a22', 'stroke-width': 0.5, 'stroke-linejoin': 'round' }
        if (b.type === 'thought') g.append(svgEl('path', Object.assign({ d: cloudPath(cx, cy, b.w / 2, b.h / 2, 11) }, stroke)))
        else if (b.type === 'shout') g.append(svgEl('path', Object.assign({ d: starPath(cx, cy, b.w / 2 * 1.06, b.h / 2 * 1.1, 13, 0.7) }, stroke)))
        else if (b.type === 'box' || b.type === 'caption') g.append(svgEl('rect', Object.assign({ x: r2(b.x), y: r2(b.y), width: r2(b.w), height: r2(b.h), rx: 1 }, stroke)))
        else if (b.type === 'whisper') g.append(svgEl('ellipse', Object.assign({ cx: r2(cx), cy: r2(cy), rx: r2(b.w / 2), ry: r2(b.h / 2) }, stroke, { 'stroke-dasharray': '1.6 1.2', 'stroke-width': 0.42 })))
        else if (b.type === 'speech') g.append(svgEl('ellipse', Object.assign({ cx: r2(cx), cy: r2(cy), rx: r2(b.w / 2), ry: r2(b.h / 2) }, stroke)))

        if (b.type === 'speech' || b.type === 'whisper' || b.type === 'box') {
          const tipX = b.x + b.w * (b.tailX === undefined ? 0.72 : b.tailX)
          const tipY = b.y + b.h + (b.tailY === undefined ? 10 : b.tailY)
          g.append(svgEl('polygon', {
            points: pts([{ x: b.x + b.w * 0.34, y: b.y + b.h - 1.2 }, { x: b.x + b.w * 0.52, y: b.y + b.h - 1.2 }, { x: tipX, y: tipY }]),
            fill: fill, stroke: '#141a22', 'stroke-width': 0.5,
          }))
        }

        const fs = fitFont(b)
        if (b.type === 'sfx') {
          const t = svgEl('text', {
            x: r2(cx), y: r2(cy), 'text-anchor': 'middle', 'dominant-baseline': 'middle',
            'font-size': fs, 'font-weight': 800, 'font-style': 'italic', fill: '#fff',
            stroke: '#111820', 'stroke-width': Math.max(0.5, fs * 0.14), 'paint-order': 'stroke',
            style: 'pointer-events:none',
          })
          t.textContent = b.text
          g.append(t)
        } else if (b.type === 'free') {
          const t = svgEl('text', { x: r2(cx), y: r2(cy), 'text-anchor': 'middle', 'dominant-baseline': 'middle', 'font-size': fs, fill: '#111820', style: 'pointer-events:none' })
          t.textContent = b.text
          g.append(t)
        } else if (b.vertical) {
          const chars = Array.from(String(b.text))
          const total = chars.length * fs * 1.08
          const t = svgEl('text', {
            x: r2(cx + fs * 0.36), y: r2(b.y + Math.max(1.5, (b.h - total) / 2 + fs * 0.9)),
            'font-size': fs, fill: '#0d1117',
            style: 'writing-mode:vertical-rl;letter-spacing:.2mm;pointer-events:none',
          })
          t.textContent = b.text
          g.append(t)
        } else {
          const box = textBox(b)
          const font = fs + 'px "Microsoft YaHei","PingFang SC",sans-serif'
          const lines = wrapLines(b.text, box.w, font)
          const lh = fs * 1.28
          const startY = b.y + b.h / 2 - ((lines.length - 1) * lh) / 2 + fs * 0.34
          const t = svgEl('text', { x: r2(cx), y: r2(startY), 'text-anchor': 'middle', 'font-size': fs, fill: '#0d1117', style: 'pointer-events:none' })
          lines.forEach(function (line, i) {
            const ts = svgEl('tspan', { x: r2(cx), dy: i === 0 ? 0 : r2(lh) })
            ts.textContent = line
            t.append(ts)
          })
          g.append(t)
        }
        return g
        }
      }

      // ---- 左侧：页 + 格
      function renderLeft() {
        left.innerHTML = ''
        const nav = el('div', { display: 'flex', alignItems: 'center', gap: '4px', marginBottom: '8px' })
        const prev = btn('◀', function () { gotoPage(S.pageIdx - 1) }, { flex: '0 0 auto', padding: '2px 6px' })
        prev.disabled = S.pageIdx <= 0
        const next = btn('▶', function () { gotoPage(S.pageIdx + 1) }, { flex: '0 0 auto', padding: '2px 6px' })
        next.disabled = S.pageIdx >= S.pages.length - 1
        const label = el('div', { flex: '1 1 auto', textAlign: 'center', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' }, (S.pageIdx + 1) + ' / ' + S.pages.length)
        const add = btn('＋', function () { addPage() }, { padding: '2px 6px' })
        const del = btn('－', function () { delPage() }, { padding: '2px 6px' })
        nav.append(prev, label, next, add, del)
        left.append(nav)
        const allBtn = btn('整本导出 ZIP', function () { exportAll() }, { width: '100%', marginBottom: '8px', padding: '3px', fontSize: '11px' })
        left.append(allBtn)

        const list = ordered()
        if (!list.length) {
          left.append(el('div', { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.6, padding: '6px 2px' }, '这一页还没有格子。双击画布空白处加一格，或从顶部选模板。'))
          return
        }
        list.forEach(function (p, i) {
          const row = el('div', {
            display: 'flex', gap: '6px', alignItems: 'center', padding: '5px 6px',
            borderRadius: '6px', cursor: 'pointer', marginBottom: '2px',
            background: isSel(p.id) ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 16%, transparent)' : 'transparent',
            border: '1px solid ' + (isSel(p.id) ? 'var(--dsw-alias-state-business-primary)' : 'transparent'),
          })
          row.append(el('div', {
            flex: '0 0 auto', width: '18px', height: '18px', borderRadius: '5px',
            background: isSel(p.id) ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-bg-layer-2, #232c3b)',
            color: isSel(p.id) ? '#fff' : 'var(--dsw-alias-label-secondary)',
            fontSize: '11px', display: 'flex', alignItems: 'center', justifyContent: 'center',
          }, String(i + 1)))
          const meta = el('div', { minWidth: 0, flex: '1 1 auto' })
          meta.append(el('div', { fontSize: '11.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, (p.prompt || '（空提示词）').slice(0, 22)))
          meta.append(el('div', { fontSize: '10px', color: 'var(--dsw-alias-label-secondary)' },
            (p.status === 'done' ? '已出图' : p.status === 'busy' ? '生成中' : p.status === 'error' ? '失败' : '未生成') + (p.balloons.length ? ' · ' + p.balloons.length + ' 气泡' : '')))
          row.append(meta)
          row.onclick = function (ev) {
            if (ev.shiftKey) {
              if (isSel(p.id)) setSel(S.sel.filter(function (x) { return x !== p.id }), S.sel[0])
              else setSel(S.sel.concat(p.id), p.id)
            } else setSel([p.id], p.id)
            S.selBubble = null
            refresh()
          }
          left.append(row)
        })
      }

      // ---- 右侧：检查器
      function fieldWrap(label, node) {
        const w = el('div', { marginBottom: '9px' })
        w.append(el('label', { display: 'block', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', marginBottom: '3px' }, label))
        w.append(node)
        return w
      }
      function textInput(value, oninput, minH) {
        const t = el('textarea', {
          width: '100%', boxSizing: 'border-box', font: 'inherit', fontSize: '12px',
          color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-base)',
          border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '7px',
          padding: '6px 8px', resize: 'vertical', minHeight: (minH || 64) + 'px',
        })
        t.value = value || ''
        t.oninput = function () { oninput(t.value) }
        return t
      }

      // 模型设置：直接复用画板那个 ModelSettingsDialog（由 React 外壳渲染），
      // 这里只放一个入口 + 当前 UNET 摘要。
      function modelSection() {
        const sec = el('div', { marginBottom: '10px' })
        const row = el('div', { display: 'flex', alignItems: 'center', gap: '6px' })
        const models = S.models || {}
        const name = String(models.unet || '').trim()
        row.append(el('div', {
          flex: '1 1 auto', minWidth: 0, fontSize: '10.5px',
          color: 'var(--dsw-alias-label-secondary)',
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }, name || '未选择模型'))
        row.append(btn('模型设置', function () { if (api.openSettings) api.openSettings() }, { padding: '3px 9px', fontSize: '11px' }))
        sec.append(row)
        return sec
      }

      function shiftPoly(p, dx, dy) {
        p.poly.forEach(function (v) { v.x = r2(v.x + dx); v.y = r2(v.y + dy) })
      }

      function alignSel(kind) {
        const ps = S.sel.map(getPanel).filter(Boolean)
        if (ps.length < 2) { toast('至少选两格'); return }
        const items = ps.map(function (p) { return { p: p, b: bbox(p.poly) } })
        const minX = Math.min.apply(null, items.map(function (i) { return i.b.x }))
        const maxX = Math.max.apply(null, items.map(function (i) { return i.b.x + i.b.w }))
        const minY = Math.min.apply(null, items.map(function (i) { return i.b.y }))
        const maxY = Math.max.apply(null, items.map(function (i) { return i.b.y + i.b.h }))
        items.forEach(function (it) {
          let dx = 0, dy = 0
          if (kind === 'left') dx = minX - it.b.x
          if (kind === 'right') dx = maxX - (it.b.x + it.b.w)
          if (kind === 'hcenter') dx = (minX + maxX) / 2 - (it.b.x + it.b.w / 2)
          if (kind === 'top') dy = minY - it.b.y
          if (kind === 'bottom') dy = maxY - (it.b.y + it.b.h)
          if (kind === 'vcenter') dy = (minY + maxY) / 2 - (it.b.y + it.b.h / 2)
          if (dx || dy) shiftPoly(it.p, dx, dy)
        })
        refresh()
        commit()
      }

      function distributeSel(axis) {
        const ps = S.sel.map(getPanel).filter(Boolean)
        if (ps.length < 3) { toast('等距分布至少要选 3 格'); return }
        const items = ps.map(function (p) { return { p: p, b: bbox(p.poly) } })
        items.sort(function (a, b) { return axis === 'h' ? a.b.x - b.b.x : a.b.y - b.b.y })
        if (axis === 'h') {
          const x0 = items[0].b.x, x1 = items[items.length - 1].b.x + items[items.length - 1].b.w
          const total = items.reduce(function (s, i) { return s + i.b.w }, 0)
          const gap = (x1 - x0 - total) / (items.length - 1)
          let cur = x0
          items.forEach(function (i) {
            if (i.b.x !== cur) shiftPoly(i.p, cur - i.b.x, 0)
            cur += i.b.w + gap
          })
        } else {
          const y0 = items[0].b.y, y1 = items[items.length - 1].b.y + items[items.length - 1].b.h
          const total = items.reduce(function (s, i) { return s + i.b.h }, 0)
          const gap = (y1 - y0 - total) / (items.length - 1)
          let cur = y0
          items.forEach(function (i) {
            if (i.b.y !== cur) shiftPoly(i.p, 0, cur - i.b.y)
            cur += i.b.h + gap
          })
        }
        refresh()
        commit()
      }

      function multiSection() {
        const sec = el('div', {})
        sec.append(el('div', { fontSize: '10px', letterSpacing: '.12em', color: 'var(--dsw-alias-label-secondary)', marginBottom: '6px' }, '已选 ' + S.sel.length + ' 格'))
        function rowOf(defs) {
          const row = el('div', { display: 'flex', gap: '4px', marginBottom: '4px' })
          defs.forEach(function (d) {
            row.append(btn(d[0], d[1], { flex: '1 1 0', padding: '3px 2px', fontSize: '11px' }))
          })
          return row
        }
        sec.append(rowOf([['左对齐', function () { alignSel('left') }], ['水平居中', function () { alignSel('hcenter') }], ['右对齐', function () { alignSel('right') }]]))
        sec.append(rowOf([['顶对齐', function () { alignSel('top') }], ['垂直居中', function () { alignSel('vcenter') }], ['底对齐', function () { alignSel('bottom') }]]))
        sec.append(rowOf([['水平等距', function () { distributeSel('h') }], ['垂直等距', function () { distributeSel('v') }]]))
        return sec
      }

      let summaryTimer = 0
      function summarySection() {
        const sec = el('div', { marginBottom: '10px' })
        sec.append(el('div', { fontSize: '10px', letterSpacing: '.12em', color: 'var(--dsw-alias-label-secondary)', marginBottom: '4px' }, '整页描述 / 画风'))
        const ta = textInput(S.summary || '', function () {}, 46)
        ta.placeholder = '全页统一：雨夜、冷蓝主调、电影级打光、写实动漫风'
        ta.oninput = function () {
          S.summary = ta.value
          clearTimeout(summaryTimer)
          summaryTimer = setTimeout(function () {
            if (api.saveSummary) api.saveSummary(S.summary)
          }, 400)
        }
        sec.append(ta)

        const seedRow = el('div', { display: 'flex', gap: '6px', alignItems: 'center', marginTop: '6px' })
        seedRow.append(el('span', { fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' }, '页面种子'))
        const seedIn = el('input', {
          flex: '1 1 auto', minWidth: 0, font: 'inherit', fontSize: '11px',
          color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-base)',
          border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px',
          padding: '3px 6px', })
        seedIn.value = String(S.pageSeed || 0)
        seedIn.oninput = function () { S.pageSeed = Number(seedIn.value) || 0 }
        seedIn.onchange = function () {
          S.pageSeed = Number(seedIn.value) || 0
          S.pageRandom = !S.pageSeed
          if (api.savePageSeed) api.savePageSeed({ value: S.pageSeed, random: S.pageRandom })
        }
        const rndChk = el('input')
        rndChk.type = 'checkbox'
        rndChk.checked = !!S.pageRandom
        rndChk.onchange = function () {
          S.pageRandom = rndChk.checked
          if (api.savePageSeed) api.savePageSeed({ value: S.pageSeed, random: S.pageRandom })
        }
        const rndLbl = el('label', { display: 'flex', alignItems: 'center', gap: '3px', fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', whiteSpace: 'nowrap' })
        rndLbl.append(rndChk, el('span', null, '随机'))
        if (S.pageRandom) seedIn.placeholder = '每次随机'
        seedRow.append(seedIn, rndLbl)
        sec.append(seedRow)
        return sec
      }

      function renderRight() {
        right.innerHTML = ''
        right.append(modelSection())
        right.append(summarySection())
        if (S.sel.length > 1) {
          right.append(multiSection())
          return
        }
        const p = getPanel(S.selPanel)
        if (!p) {
          const box = el('div', { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.7, padding: '4px 2px' })
          box.innerHTML = ''
          box.append(
            el('div', null, '选中一格开始编辑。'),
            el('div', { marginTop: '8px' }, '双击空白 = 加一格'),
            el('div', null, '拖格子 = 移动（网格 + 邻近边吸附）'),
            el('div', null, '拖圆点 = 改形状'),
            el('div', null, 'Alt 拖动 = 不吸附'),
            el('div', null, 'Del = 删除'),
          )
          right.append(box)
          return
        }
        const b = bbox(p.poly)

        right.append(fieldWrap('提示词', textInput(p.prompt, function (v) { p.prompt = v }, 86)))
        right.append(fieldWrap('负面', textInput(p.neg, function (v) { p.neg = v }, 40)))

        const seedRow = el('div', { display: 'flex', gap: '6px' })
        const seedIn = el('input', {
          flex: '1 1 auto', minWidth: 0, font: 'inherit', fontSize: '12px',
          color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-base)',
          border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '7px', padding: '5px 8px', })
        seedIn.value = String(p.seed || 0)
        seedIn.oninput = function () { p.seed = Number(seedIn.value) || 0 }
        const dice = btn('随机', function () {
          p.seed = Math.floor(Math.random() * 1e15)
          seedIn.value = String(p.seed)
        }, { padding: '4px 8px' })
        seedRow.append(seedIn, dice)
        right.append(fieldWrap('种子（0 = 用模板默认）', seedRow))

        const genBtn = btn(p.status === 'busy' ? '生成中…' : '生成本格', function () { generateOne(p) }, {
          width: '100%', padding: '7px', borderColor: 'var(--dsw-alias-state-business-primary)', background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 16%, transparent)',
        })
        genBtn.disabled = p.status === 'busy'
        right.append(genBtn)

        right.append(el('div', { fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)', margin: '7px 0 10px' },
          '输出 ' + Math.round(mmToPx(b.w)) + ' × ' + Math.round(mmToPx(b.h)) + ' px' + (p.err ? ' · ' + p.err : '')))

        right.append(el('div', { height: '1px', background: 'var(--dsw-alias-border-l2)', margin: '0 0 10px' }))
        right.append(el('div', { fontSize: '10.5px', letterSpacing: '.14em', color: 'var(--dsw-alias-label-secondary)', marginBottom: '6px' }, '气泡 · ' + p.balloons.length))

        const addRow = el('div', { display: 'flex', gap: '6px', marginBottom: '8px' })
        const typeSel = el('select', {
          flex: '1 1 auto', font: 'inherit', fontSize: '12px', color: 'var(--dsw-alias-label-primary)',
          background: 'var(--dsw-alias-bg-base)', border: '1px solid var(--dsw-alias-border-l2)',
          borderRadius: '7px', padding: '4px 6px', })
        BUBBLES.forEach(function (t) {
          const o = document.createElement('option')
          o.value = t.id; o.textContent = t.name
          typeSel.append(o)
        })
        addRow.append(typeSel, btn('+ 加', function () { addBubble(p, typeSel.value) }, { padding: '4px 9px' }))
        right.append(addRow)

        p.balloons.forEach(function (bub) {
          const card = el('div', {
            border: '1px solid ' + (S.selBubble === bub.id ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-border-l2)'),
            background: S.selBubble === bub.id ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent)' : 'transparent',
            borderRadius: '8px', padding: '7px', marginBottom: '7px', cursor: 'pointer',
          })
          card.onclick = function () { S.selBubble = bub.id; render(); renderRight() }
          card.append(el('div', { fontSize: '10px', color: 'var(--dsw-alias-label-secondary)', marginBottom: '4px' },
            (BUBBLES.find(function (t) { return t.id === bub.type }) || { name: bub.type }).name))
          const ta = textInput(bub.text, function (v) { bub.text = v; render() }, 40)
          card.append(ta)
          const tools = el('div', { display: 'flex', gap: '6px', marginTop: '5px' })
          const vBtn = btn(bub.vertical ? '横排' : '竖排', function (ev) {
            ev.stopPropagation(); bub.vertical = !bub.vertical; render(); renderRight(); commit()
          }, { padding: '2px 8px', fontSize: '11px' })
          const dBtn = btn('删', function (ev) {
            ev.stopPropagation()
            p.balloons = p.balloons.filter(function (x) { return x.id !== bub.id })
            if (S.selBubble === bub.id) S.selBubble = null
            render(); renderRight(); commit()
          }, { padding: '2px 8px', fontSize: '11px' })
          tools.append(vBtn, dBtn)
          card.append(tools)
          right.append(card)
        })
      }

      function addBubble(p, type) {
        const b = bbox(p.poly)
        const SIZE = {
          speech: { w: 0.34, h: 0.15 }, thought: { w: 0.34, h: 0.16 }, shout: { w: 0.34, h: 0.17 },
          whisper: { w: 0.34, h: 0.15 }, box: { w: 0.27, h: 0.24 }, caption: { w: 0.24, h: 0.3 },
          sfx: { w: 0.5, h: 0.2 }, free: { w: 0.5, h: 0.14 },
        }
        const spec = SIZE[type] || SIZE.speech
        const w = clamp(b.w * spec.w, 12, 64), hh2 = clamp(b.h * spec.h, 8, 80)
        const slots = [[0.04, 0.04], [0.56, 0.05], [0.05, 0.36], [0.57, 0.37], [0.04, 0.64], [0.56, 0.66]]
        const s = slots[p.balloons.length % slots.length]
        const bub = {
          id: 'b' + (S.seq++), type: type,
          text: type === 'caption' ? '旁白' : type === 'sfx' ? '咚！' : type === 'free' ? '文字' : '台词',
          x: r2(clamp(b.x + b.w * s[0], b.x + 1.5, b.x + b.w - w - 1.5)),
          y: r2(clamp(b.y + b.h * s[1], b.y + 1.5, b.y + b.h - hh2 - 1.5)),
          w: r2(w), h: r2(hh2), fontSize: type === 'sfx' ? 7.5 : 4.2,
          vertical: type === 'caption' || type === 'box', tailX: 0.72, tailY: 10,
        }
        p.balloons.push(bub)
        S.selBubble = bub.id
        render(); renderRight()
        commit()
      }

      function refresh() { render(); renderLeft(); renderRight() }

      // ---- 页
      function gotoPage(i) {
        if (i < 0 || i >= S.pages.length) return
        S.pageIdx = i
        S.panels = S.pages[i].panels
        S.pageImage = S.pages[i].image || ''
        setSel([], null)
        S.selBubble = null
        // 切页保持当前缩放，不重新适应
        refresh()
      }
      function addPage() {
        S.pages.splice(S.pageIdx + 1, 0, { id: 'pg' + (S.seq++), panels: [], image: '' })
        gotoPage(S.pageIdx + 1)
        commit()
      }
      function delPage() {
        if (S.pages.length <= 1) { toast('至少保留一页'); return }
        S.pages.splice(S.pageIdx, 1)
        gotoPage(Math.min(S.pageIdx, S.pages.length - 1))
        commit()
      }

      function setMode(mode) {
        S.mode = mode
        btnPage.style.borderColor = mode === 'page' ? 'var(--dsw-alias-state-business-primary)' : ''
        btnStrip.style.borderColor = mode === 'strip' ? 'var(--dsw-alias-state-business-primary)' : ''
        fitZoom(); refresh()
      }

      function applyTemplate(name) {
        const polys = tpl(name || 'four')
        setPanels(readingOrderBoxes(polys).map(function (poly) { return makePanel(poly, '') }))
        setSel(S.panels.length ? [S.panels[0].id] : [], S.panels.length ? S.panels[0].id : null)
        S.selBubble = null
        S.pageImage = ''
        if (S.pages[S.pageIdx]) S.pages[S.pageIdx].image = ''
        refresh(); commit()
      }

      const ZOOM_KEY = 'dsh.comfy.comicZoom'
      function readSavedZoom() {
        try {
          const v = Number(localStorage.getItem(ZOOM_KEY))
          if (Number.isFinite(v) && v >= 0.5 && v <= 30) return v
        } catch (e) { /* ignore */ }
        return 0
      }
      function saveZoom() {
        try { localStorage.setItem(ZOOM_KEY, String(S.zoom)) } catch (e) { /* ignore */ }
      }
      /** 手动「适应」：铺满舞台并记住这次的比例 */
      function fitAndSave() {
        fitZoom()
        saveZoom()
        render()
      }

      function fitZoom() {
        const availW = Math.max(240, stage.clientWidth - 40)
        const availH = Math.max(240, stage.clientHeight - 40)
        const z = S.mode === 'strip' ? availW / PW() : Math.min(availW / PW(), availH / PH())
        S.zoom = clamp(z, 0.8, 26)
      }

      // ---- 交互
      let drag = null
      function toMM(ev) {
        const pt = svg.createSVGPoint()
        pt.x = ev.clientX; pt.y = ev.clientY
        const m = svg.getScreenCTM()
        if (!m) return { x: 0, y: 0 }
        const q = pt.matrixTransform(m.inverse())
        return { x: q.x, y: q.y }
      }

      svg.addEventListener('pointerdown', function (ev) {
        const pt = toMM(ev)
        if (S.tool === 'knife') {
          const a = { x: snapVal(pt.x, ev.altKey), y: snapVal(pt.y, ev.altKey) }
          S.knife = { a: a, b: { x: a.x, y: a.y } }
          try { svg.setPointerCapture(ev.pointerId) } catch (e) { /* ignore */ }
          render()
          ev.preventDefault()
          return
        }
        const handle = ev.target.closest('[data-vertex]')
        const bubbleNode = ev.target.closest('[data-bubble]')
        const panelNode = ev.target.closest('[data-panel]')

        if (handle) {
          const p = getPanel(handle.getAttribute('data-panel'))
          if (!p) return
          setSel([p.id], p.id); S.selBubble = null
          drag = { kind: 'vertex', p: p, idx: Number(handle.getAttribute('data-vertex')), start: p.poly.map(function (v) { return { x: v.x, y: v.y } }) }
          try { svg.setPointerCapture(ev.pointerId) } catch (e) { /* ignore */ }
          refresh(); ev.preventDefault(); return
        }
        if (bubbleNode) {
          const p = getPanel(bubbleNode.getAttribute('data-panel'))
          const b = p && p.balloons.find(function (x) { return x.id === bubbleNode.getAttribute('data-bubble') })
          if (!b) return
          S.selPanel = p.id; S.selBubble = b.id
          drag = { kind: 'bubble', b: b, start: pt, bx: b.x, by: b.y }
          try { svg.setPointerCapture(ev.pointerId) } catch (e) { /* ignore */ }
          refresh(); ev.preventDefault(); return
        }
        if (panelNode) {
          const p = getPanel(panelNode.getAttribute('data-panel'))
          if (!p) return
          if (ev.shiftKey) {
            if (isSel(p.id)) setSel(S.sel.filter(function (x) { return x !== p.id }), S.sel[0])
            else setSel(S.sel.concat(p.id), p.id)
          } else if (!isSel(p.id)) setSel([p.id], p.id)
          else S.selPanel = p.id
          S.selBubble = null
          const ps = S.sel.map(getPanel).filter(Boolean)
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
          ps.forEach(function (q) {
            const bb = bbox(q.poly)
            x0 = Math.min(x0, bb.x); y0 = Math.min(y0, bb.y)
            x1 = Math.max(x1, bb.x + bb.w); y1 = Math.max(y1, bb.y + bb.h)
          })
          drag = {
            kind: 'move', start: pt, bb: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 },
            items: ps.map(function (q) { return { p: q, poly: q.poly.map(function (v) { return { x: v.x, y: v.y } }) } }),
          }
          try { svg.setPointerCapture(ev.pointerId) } catch (e) { /* ignore */ }
          refresh(); ev.preventDefault(); return
        }
        // 空白：取消选择
        setSel([], null); S.selBubble = null; refresh()
      })

      svg.addEventListener('pointermove', function (ev) {
        if (S.knife) {
          const pt = toMM(ev)
          S.knife.b = { x: snapVal(pt.x, ev.altKey), y: snapVal(pt.y, ev.altKey) }
          render()
          return
        }
        if (!drag) return
        const pt = toMM(ev)
        if (drag.kind === 'vertex') {
          const v = drag.p.poly[drag.idx]
          v.x = snapVal(pt.x, ev.altKey); v.y = snapVal(pt.y, ev.altKey)
          render(); return
        }
        if (drag.kind === 'bubble') {
          drag.b.x = r2(drag.bx + (pt.x - drag.start.x))
          drag.b.y = r2(drag.by + (pt.y - drag.start.y))
          render(); return
        }
        if (drag.kind === 'move') {
          let dx = pt.x - drag.start.x, dy = pt.y - drag.start.y
          if (ev.shiftKey) { if (Math.abs(dx) >= Math.abs(dy)) dy = 0; else dx = 0 }
          if (ev.altKey) S.guides = null
          else {
            const ex = {}
            drag.items.forEach(function (it) { ex[it.p.id] = 1 })
            const r = smartSnap(drag.bb, dx, dy, ex)
            dx = r.dx; dy = r.dy; S.guides = r.guides
          }
          drag.items.forEach(function (it) {
            it.p.poly.forEach(function (v, i) {
              v.x = r2(it.poly[i].x + dx); v.y = r2(it.poly[i].y + dy)
            })
          })
          render(); return
        }
      })

      svg.addEventListener('pointerup', function (ev) {
        try { svg.releasePointerCapture(ev.pointerId) } catch (e) { /* ignore */ }
        if (S.knife) {
          const line = S.knife
          S.knife = null
          applyKnife(line.a, line.b)
          return
        }
        if (!drag) return
        drag = null
        S.guides = null
        refresh()
        commit()
      })

      // 刀切：一条线穿过哪些格子，就把它们各自切成两块
      function applyKnife(a, b) {
        if (Math.hypot(b.x - a.x, b.y - a.y) < 3) { render(); return }
        const next = []
        let cut = 0
        S.panels.forEach(function (p) {
          if (!hitPoly(a, b, p.poly)) { next.push(p); return }
          const res = splitByLine(p.poly, a, b)
          if (!res) { next.push(p); return }
          cut++
          res.forEach(function (poly) {
            const np = makePanel(poly, p.prompt)
            np.neg = p.neg
            np.seed = p.seed
            next.push(np)
          })
        })
        if (!cut) { toast('这条线上没有格子'); render(); return }
        setPanels(next)
        setSel([], null)
        S.selBubble = null
        refresh()
        commit()
        toast('切开了 ' + cut + ' 格')
      }

      svg.addEventListener('dblclick', function (ev) {
        if (ev.target.closest('[data-panel]')) return
        const pt = toMM(ev)
        const w = S.mode === 'page' ? 60 : PW() - 2 * MG()
        const p = makePanel(rectPoly(r2(clamp(pt.x - w / 2, 0, PW() - w)), r2(clamp(pt.y - 30, 0, PH() - 60)), w, 55), '')
        S.panels.push(p)
        setSel([p.id], p.id)
        refresh()
        commit()
      })

      window.addEventListener('keydown', onKey)
      function onKey(ev) {
        const tag = (ev.target && ev.target.tagName) || ''
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
        const mod = ev.ctrlKey || ev.metaKey
        if (mod && (ev.key === 'z' || ev.key === 'Z')) {
          ev.preventDefault()
          if (ev.shiftKey) redo()
          else undo()
          return
        }
        if (mod && (ev.key === 'y' || ev.key === 'Y')) { ev.preventDefault(); redo(); return }
        if (ev.key === 'v' || ev.key === 'V') { setTool('select'); return }
        if (ev.key === 'k' || ev.key === 'K') { setTool('knife'); return }
        if (ev.key !== 'Delete' && ev.key !== 'Backspace') return
        if (!S.sel.length) return
        const kill = {}
        S.sel.forEach(function (id) { kill[id] = 1 })
        setPanels(S.panels.filter(function (p) { return !kill[p.id] }))
        setSel([], null)
        ev.preventDefault()
        refresh()
        commit()
      }

      const wheelTimer = { t: 0 }
      svg.addEventListener('wheel', function (ev) {
        ev.preventDefault()
        S.zoom = clamp(S.zoom * (ev.deltaY < 0 ? 1.08 : 1 / 1.08), 0.8, 26)
        render()
        clearTimeout(zoomSaveTimer)
        zoomSaveTimer = setTimeout(saveZoom, 400)
        clearTimeout(wheelTimer.t)
        wheelTimer.t = setTimeout(fitZoom, 1800)
      }, { passive: false })

      // ---- 出图
      function stripSeed(p) {
        const sampling = {}
        if (p.seed) sampling.seed = p.seed
        return sampling
      }

      // CLIPLoader.type 必须是引擎枚举里的值，模板默认的 flux 会被拒。
      // 预填写进来的值也未必合法（老配置里就可能是 flux），所以要拿引擎的真实
      // 列表校验一遍，再按 CLIP 模型名挑一个能用的。
      let clipTypesCache = null
      async function fetchClipTypes() {
        if (clipTypesCache) return clipTypesCache
        try {
          const res = await fetch('/plugin/comfy-canvas/model-options')
          const data = await res.json().catch(function () { return null })
          clipTypesCache = data && Array.isArray(data.clipTypes) ? data.clipTypes : []
        } catch (e) {
          clipTypesCache = []
        }
        return clipTypesCache
      }

      async function ensureClipType() {
        const preferred = api.getClipType ? String(api.getClipType() || '') : ''
        const list = await fetchClipTypes()
        if (!list.length) return preferred
        if (preferred && list.indexOf(preferred) >= 0) return preferred
        const models = getModels() || {}
        const clipName = String(models.clip || '').toLowerCase()
        if (clipName.indexOf('moss') >= 0 && list.indexOf('moss_image') >= 0) return 'moss_image'
        if (clipName.indexOf('qwen') >= 0 && list.indexOf('qwen_image') >= 0) return 'qwen_image'
        if (list.indexOf('moss_image') >= 0) return 'moss_image'
        return list[0]
      }

      async function submitPanel(p) {
        const models = getModels() || {}
        const clipType = await ensureClipType()
        const bb = bbox(p.poly)
        const W = Math.max(256, Math.round(mmToPx(bb.w) / 16) * 16)
        const H2 = Math.max(256, Math.round(mmToPx(bb.h) / 16) * 16)
        const body = {
          prompt: p.prompt || '',
          negative: p.neg || '',
          models: models,
          width: W,
          height: H2,
          sampling: stripSeed(p),
        }
        if (clipType) body.clipType = clipType
        const res = await fetch('/plugin/comfy-canvas/text2img', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        const data = await res.json().catch(function () { return null })
        if (!data || !data.ok) throw new Error((data && data.error) || '提交失败')
        if (!data.promptId) return ''
        if (jobStore) jobStore.start(data.promptId, 'comic')
        return waitForJob(data.promptId)
      }

      /**
       * 等一个任务结束。
       *
       * 不依赖 jobStore 的事件：它只保留"最后一个任务"，事件也可能在我们
       * 订阅之前就到；snapshot 里的 last 是引擎侧的真相，按 promptId 对得上
       * 才采信，出图后再从相册里取这张图的 url。
       */
      async function waitForJob(promptId) {
        const deadline = Date.now() + 600000
        while (Date.now() < deadline) {
          await new Promise(function (r) { setTimeout(r, 1200) })
          let snap = null
          try {
            const res = await fetch('/plugin/comfy-status/snapshot', { cache: 'no-store' })
            snap = await res.json()
          } catch (e) {
            continue
          }
          const last = snap && snap.last
          if (!last || last.promptId !== promptId) continue
          if (last.status === 'error') throw new Error('ComfyUI 执行失败，看 ComfyUI 控制台的报错')
          if (last.status === 'success') {
            let list = []
            try {
              const res = await fetch('/plugin/comfy-status/album', { cache: 'no-store' })
              const album = await res.json()
              list = Array.isArray(album) ? album : (album && album.items) || []
            } catch (e) {
              list = []
            }
            const hit = list.find(function (x) { return x && x.promptId === promptId })
            const img = hit && hit.images && hit.images[0]
            return img && img.url ? img.url : ''
          }
        }
        throw new Error('等待超时')
      }

      async function generateOne(p) {
        if (p.status === 'busy') return
        p.status = 'busy'; p.err = ''
        refresh()
        try {
          const url = await submitPanel(p)
          p.img = url || p.img
          p.status = url ? 'done' : 'idle'
        } catch (e) {
          p.status = 'error'; p.err = String((e && e.message) || e)
          toast('生成失败：' + p.err)
        }
        refresh()
        commit()
      }

      async function generateAll() {
        if (S.running) { toast('正在生成中'); return }
        S.running = true
        const list = ordered().slice()
        for (let i = 0; i < list.length; i++) {
          const p = list[i]
          if (p.status === 'busy') continue
          await generateOne(p)
        }
        S.running = false
        toast('全部完成')
      }

      // ---- 整页出图：多边形 → MOSS layout，一次生成一整页（带画格、带字）
      function pagePx() {
        const ratio = PW() / PH()
        const area = (S.pageMp || 1) * 1024 * 1024
        const step = 16
        const w = Math.round(Math.sqrt(area * ratio) / step) * step
        const h = Math.round(Math.sqrt(area / ratio) / step) * step
        return { w: Math.max(step, w), h: Math.max(step, h) }
      }

      function buildMossLayout() {
        const px = pagePx()
        const sx = px.w / PW(), sy = px.h / PH()
        const hw = Math.floor(px.w / 2), hh = Math.floor(px.h / 2)
        const items = []
        ordered().forEach(function (p) {
          const b = bbox(p.poly)
          items.push({
            label: 'object',
            caption: p.prompt || '',
            bbox: [
              Math.floor(b.y * sy) - hh,
              Math.floor(b.x * sx) - hw,
              Math.ceil((b.y + b.h) * sy) - hh,
              Math.ceil((b.x + b.w) * sx) - hw,
            ],
          })
          p.balloons.forEach(function (bal) {
            if (!bal.text) return
            const CN = {
              speech: '圆形对话气泡', thought: '云朵状思考气泡', shout: '爆炸形呐喊气泡',
              whisper: '虚线小声气泡', box: '方框台词框', caption: '旁白文字框',
              sfx: '拟声字，粗体无边框', free: '自由文字，无边框',
            }
            items.push({
              label: 'text',
              // 字只走 text 字段：caption 里再写一遍会让 MOSS 画两遍
              caption: (CN[bal.type] || '气泡') + '，气泡与画面风格一致',
              text: bal.text,
              bbox: [
                Math.floor(bal.y * sy) - hh,
                Math.floor(bal.x * sx) - hw,
                Math.ceil((bal.y + bal.h) * sy) - hh,
                Math.ceil((bal.x + bal.w) * sx) - hw,
              ],
            })
          })
        })
        return { summary: { caption: S.summary || '' }, items: items, bbox_coord_space: 'abs_centralized', bbox_format: 'yxyx' }
      }

      async function generatePage() {
        if (!S.panels.length) { toast('先分格'); return }
        if (S.running) { toast('正在生成中'); return }
        const px = pagePx()
        S.running = true
        toast('提交整页 ' + px.w + ' × ' + px.h + ' · 种子 ' + String(S.pageSeed || '').slice(0, 8) + '…')
        try {
          const models = S.models || (api.getCanvasModels ? api.getCanvasModels() : {}) || {}
          let seed = Number(S.pageSeed) || 0
          if (S.pageRandom || !seed) seed = Math.floor(Math.random() * 1e15)
          S.pageSeed = seed
          if (api.savePageSeed) api.savePageSeed({ value: seed, random: S.pageRandom })
          const modelsWithSeed = Object.assign({}, models, {
            sampling: Object.assign({}, models.sampling || {}, { seed: seed }),
          })
          const res = await fetch('/plugin/comfy-canvas/generate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              layout: buildMossLayout(),
              models: modelsWithSeed,
              width: px.w,
              height: px.h,
              negative: '',
            }),
          })
          const data = await res.json().catch(function () { return null })
          if (!data || !data.ok) {
            if (data && data.code === 'missing-models') {
              const miss = (data.missing || []).map(function (m) { return m.kind + ':' + m.file }).join(', ')
              throw new Error('缺模型 ' + miss)
            }
            throw new Error((data && data.error) || '提交失败')
          }
          if (data.promptId) {
            if (jobStore) jobStore.start(data.promptId, 'comic')
            const url = await waitForJob(data.promptId)
            if (url) { S.pageImage = url; S.pages[S.pageIdx].image = url }
            toast(url ? '整页出图完成' : '完成，但没拿到图片地址')
          }
        } catch (e) {
          toast('整页出图失败：' + String((e && e.message) || e))
        }
        S.running = false
        refresh()
        if (S.pageImage) commit()
      }

      // ---- 导出 / 导入
      const dataUrlCache = new Map()
      function toDataUrl(url) {
        if (dataUrlCache.has(url)) return Promise.resolve(dataUrlCache.get(url))
        return fetch(url)
          .then(function (r) { return r.blob() })
          .then(function (blob) {
            return new Promise(function (resolve, reject) {
              const fr = new FileReader()
              fr.onload = function () { dataUrlCache.set(url, String(fr.result)); resolve(String(fr.result)) }
              fr.onerror = function () { reject(new Error('读取图片失败')) }
              fr.readAsDataURL(blob)
            })
          })
      }

      /** 导出「实际提交给 MOSS 的那份」：画布尺寸 + abs_centralized/yxyx 的 layout */
      function exportLayout() {
        const px = pagePx()
        const payload = { width: px.w, height: px.h, layout: buildMossLayout() }
        download(
          new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
          'comic-layout-' + Date.now() + '.json'
        )
        toast('已导出 layout（' + px.w + ' × ' + px.h + '）')
      }

      function exportJson() {
        function ser(list) {
          return list.map(function (p, i) {
            return {
              index: i + 1, id: p.id, poly: p.poly, prompt: p.prompt, neg: p.neg,
              seed: p.seed, balloons: p.balloons,
            }
          })
        }
        const data = {
          version: 3, unit: 'mm', mode: S.mode, order: S.order, dpi: 300,
          summary: S.summary || '',
          page: { w: PW(), h: PH(), margin: MG(), gutter: GT() },
          pages: S.pages.map(function (pg, i) { return { index: i + 1, id: pg.id, panels: ser(pg.panels) } }),
        }
        download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), 'comic-' + Date.now() + '.json')
      }

      async function copyText(text) {
        const value = String(text || '')
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(value)
            toast('已复制到剪贴板')
            return
          }
        } catch (e) { /* fall through */ }
        const ta = document.createElement('textarea')
        ta.value = value
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.append(ta)
        ta.select()
        try { document.execCommand('copy'); toast('已复制到剪贴板') } catch (e) { toast('复制失败，请手动选中') }
        ta.remove()
      }

      /**
       * 给对话模型看的格局清单：直接用 MOSS 草案的几何（像素、左上原点、xyxy），
       * 并标出画布尺寸，模型不需要再自己换算或推导。
       */
      function layoutSummary() {
        const px = pagePx()
        const sx = px.w / PW(), sy = px.h / PH()
        const W = PW(), H = PH()
        const CN = {
          speech: '圆形对话气泡', thought: '云朵状思考气泡', shout: '爆炸形呐喊气泡',
          whisper: '虚线小声气泡', box: '方框台词框', caption: '旁白文字框',
          sfx: '拟声字，粗体无边框', free: '自由文字，无边框',
        }
        function where(b) {
          const cx = (b.x + b.w / 2) / W, cy = (b.y + b.h / 2) / H
          const v = cy < 0.4 ? '上' : cy > 0.6 ? '下' : '中'
          const h = cx < 0.4 ? '左' : cx > 0.6 ? '右' : '中'
          return v + h
        }
        function shape(b) {
          const r = b.w / b.h
          return r > 1.15 ? '横版' : r < 0.85 ? '竖版' : '方形'
        }

        const lines = []
        lines.push('—— 给模型的指令 ——')
        lines.push('你在填写一页漫画的画面内容。硬约束：')
        lines.push('1. 只改 items 里的 caption 与 text；bbox、label、width/height 一律不动')
        lines.push('2. 不要增删 items，不要重排，不要改坐标')
        lines.push('3. caption 用英文写：景别 + 主体 + 动作 + 光线 + 材质；不要把台词写进 caption')
        lines.push('4. text 里放原文中文，逐字照抄，不要改写')
        lines.push('5. 只输出完整 JSON，不要解释、不要代码块')
        lines.push('')
        lines.push('—— 当前格局 ——')
        lines.push('MOSS layout · 第 ' + (S.pageIdx + 1) + '/' + S.pages.length + ' 页 · ' + ordered().length + ' 格')
        lines.push('canvas: ' + px.w + ' × ' + px.h + ' px（16 的倍数；坐标原点左上角，xyxy 像素）')
        lines.push('summary.caption: ' + (S.summary || '（空，建议补一句整页画风）'))
        lines.push('阅读顺序：' + (S.order === 'rtl' ? '右→左、上→下' : '左→右、上→下'))
        lines.push('')

        let n = 0
        ordered().forEach(function (p) {
          const b = bbox(p.poly)
          const box = [
            Math.floor(b.x * sx), Math.floor(b.y * sy),
            Math.ceil((b.x + b.w) * sx), Math.ceil((b.y + b.h) * sy),
          ]
          n++
          lines.push(
            n + '. object  bbox [' + box.join(',') + ']  ' + where(b) + ' · ' +
            (box[2] - box[0]) + '×' + (box[3] - box[1]) + 'px · ' + shape(b)
          )
          lines.push('   caption: ' + ((p.prompt || '（空）').replace(/\s+/g, ' ')))
          p.balloons.forEach(function (bal) {
            if (!bal.text) return
            const tb = [
              Math.floor(bal.x * sx), Math.floor(bal.y * sy),
              Math.ceil((bal.x + bal.w) * sx), Math.ceil((bal.y + bal.h) * sy),
            ]
            n++
            lines.push(
              n + '. text  bbox [' + tb.join(',') + ']  「' + bal.text + '」 · ' +
              (CN[bal.type] || bal.type) + ' · ' + (tb[2] - tb[0]) + '×' + (tb[3] - tb[1]) + 'px'
            )
            lines.push('   caption: ' + (CN[bal.type] || '气泡') + '，气泡与画面风格一致')
          })
        })
        lines.push('')
        lines.push('—— 可直接提交的 layout（abs_centralized / yxyx，单行）——')
        lines.push(JSON.stringify(buildMossLayout()))
        return lines.join('\n')
      }

      function download(blob, name) {
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = name
        document.body.append(a)
        a.click()
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove() }, 4000)
      }

      // 极简 ZIP（store，无压缩）：只为整本导出打包 PNG
      function crc32(u8) {
        let crc = 0xFFFFFFFF
        for (let i = 0; i < u8.length; i++) {
          crc ^= u8[i]
          for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1))
        }
        return (crc ^ 0xFFFFFFFF) >>> 0
      }
      function makeZip(files) {
        const enc = new TextEncoder()
        const chunks = []
        const central = []
        let offset = 0
        const now = new Date()
        const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF
        const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF
        files.forEach(function (f) {
          const name = enc.encode(f.name)
          const crc = crc32(f.data)
          const size = f.data.length
          const lh = new Uint8Array(30 + name.length)
          const dv = new DataView(lh.buffer)
          dv.setUint32(0, 0x04034b50, true)
          dv.setUint16(4, 20, true)
          dv.setUint16(6, 0x0800, true)
          dv.setUint16(10, dosTime, true)
          dv.setUint16(12, dosDate, true)
          dv.setUint32(14, crc, true)
          dv.setUint32(18, size, true)
          dv.setUint32(22, size, true)
          dv.setUint16(26, name.length, true)
          lh.set(name, 30)
          chunks.push(lh, f.data)
          const ch = new Uint8Array(46 + name.length)
          const cdv = new DataView(ch.buffer)
          cdv.setUint32(0, 0x02014b50, true)
          cdv.setUint16(4, 20, true)
          cdv.setUint16(6, 20, true)
          cdv.setUint16(8, 0x0800, true)
          cdv.setUint16(12, dosTime, true)
          cdv.setUint16(14, dosDate, true)
          cdv.setUint32(16, crc, true)
          cdv.setUint32(20, size, true)
          cdv.setUint32(24, size, true)
          cdv.setUint16(28, name.length, true)
          cdv.setUint32(42, offset, true)
          ch.set(name, 46)
          central.push(ch)
          offset += lh.length + size
        })
        let cdSize = 0
        central.forEach(function (c) { cdSize += c.length })
        const eocd = new Uint8Array(22)
        const edv = new DataView(eocd.buffer)
        edv.setUint32(0, 0x06054b50, true)
        edv.setUint16(8, files.length, true)
        edv.setUint16(10, files.length, true)
        edv.setUint32(12, cdSize, true)
        edv.setUint32(16, offset, true)
        return new Blob(chunks.concat(central, [eocd]), { type: 'application/zip' })
      }

      async function renderPageBlob() {
        const canvas = await rasterizeData()
        return await new Promise(function (resolve) { canvas.toBlob(resolve, 'image/png') })
      }

      async function exportAll() {
        if (S.pages.length === 0) return
        const cur = S.pageIdx
        toast('正在导出 ' + S.pages.length + ' 页…')
        try {
          const files = []
          for (let i = 0; i < S.pages.length; i++) {
            S.pageIdx = i
            S.panels = S.pages[i].panels
            render()
            const blob = await renderPageBlob()
            const data = new Uint8Array(await blob.arrayBuffer())
            files.push({ name: 'page-' + String(i + 1).padStart(2, '0') + '.png', data: data })
          }
          download(makeZip(files), 'comic-book-' + Date.now() + '.zip')
          toast('已打包 ' + files.length + ' 页')
        } catch (e) {
          toast('打包失败：' + String((e && e.message) || e))
        }
        S.pageIdx = cur
        S.panels = S.pages[cur].panels
        S.pageImage = S.pages[cur].image || ''
        render(); renderLeft()
      }

      async function rasterizeData() {
        const clone = svg.cloneNode(true)
        Array.prototype.forEach.call(clone.querySelectorAll('.noexport,.handle'), function (n) { n.remove() })
        Array.prototype.forEach.call(clone.querySelectorAll('g > polygon'), function (n) {
          if (n.getAttribute('stroke')) {
            n.setAttribute('stroke', '#1b2431')
            n.setAttribute('stroke-width', '0.35')
          }
        })
        const imgs = Array.prototype.slice.call(clone.querySelectorAll('image'))
        for (let i = 0; i < imgs.length; i++) {
          const href = imgs[i].getAttribute('href')
          if (href && href.charAt(0) === '/') {
            try { imgs[i].setAttribute('href', await toDataUrl(href)) } catch (e) { /* 保持原样 */ }
          }
        }
        clone.setAttribute('xmlns', NS)
        clone.setAttribute('width', String(Math.round(mmToPx(PW()))))
        clone.setAttribute('height', String(Math.round(mmToPx(PH()))))
        const str = new XMLSerializer().serializeToString(clone)
        const blob = new Blob([str], { type: 'image/svg+xml;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        try {
          const img = new Image()
          await new Promise(function (resolve, reject) {
            img.onload = resolve
            img.onerror = function () { reject(new Error('SVG 光栅化失败')) }
            img.src = url
          })
          const cv = document.createElement('canvas')
          cv.width = Math.round(mmToPx(PW()))
          cv.height = Math.round(mmToPx(PH()))
          const g = cv.getContext('2d')
          g.fillStyle = '#fff'
          g.fillRect(0, 0, cv.width, cv.height)
          g.drawImage(img, 0, 0, cv.width, cv.height)
          return cv
        } finally {
          URL.revokeObjectURL(url)
        }
      }

      async function exportPng() {
        toast('正在合成…')
        try {
          const cv = await rasterizeData()
          cv.toBlob(function (b) { download(b, 'comic-' + S.mode + '-' + Date.now() + '.png') }, 'image/png')
          toast('已导出 ' + cv.width + ' × ' + cv.height)
        } catch (e) {
          toast('导出失败：' + String((e && e.message) || e))
        }
      }

      // 导入
      const importModal = el('div', {
        position: 'fixed', inset: '0', background: 'rgba(5,8,12,.72)', display: 'none',
        alignItems: 'center', justifyContent: 'center', zIndex: 60, padding: '24px',
      })
      const importBox = el('div', {
        background: 'var(--dsw-alias-bg-base)', border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '12px', padding: '14px', width: 'min(760px,92vw)', maxHeight: '100%', overflow: 'auto',
      })
      const importTa = el('textarea', {
        width: '100%', height: '320px', boxSizing: 'border-box', font: '12px/1.5 ui-monospace,Consolas,monospace',
        color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '8px', padding: '10px', })
      importTa.placeholder = '把 agent 返回的 JSON 贴在这里，或点「从文件读取」。\n\n{ "pages": [ { "panels": [ { "prompt": "…", "balloons": [ { "type": "speech", "text": "…" } ] } ] } ] }'
      const importBar = el('div', { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginBottom: '8px' })
      const fileIn = el('input')
      fileIn.type = 'file'
      fileIn.accept = '.json,application/json'
      fileIn.style.display = 'none'
      fileIn.onchange = function () {
        const f = fileIn.files && fileIn.files[0]
        if (!f) return
        const fr = new FileReader()
        fr.onload = function () { importTa.value = String(fr.result || '') }
        fr.readAsText(f, 'utf-8')
        fileIn.value = ''
      }
      importBar.append(
        btn('从文件读取', function () { fileIn.click() }),
        btn('关闭', function () { importModal.style.display = 'none' }),
        btn('导入', function () {
          try {
            let text = importText()
            importMsg.textContent = ''
            importData(JSON.parse(text))
            importModal.style.display = 'none'
          } catch (e) {
            importMsg.textContent = '导入失败：' + String((e && e.message) || e)
            toast('导入失败：' + String((e && e.message) || e))
          }
        }, { borderColor: 'var(--dsw-alias-state-business-primary)', background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 16%, transparent)' }),
      )
      const importMsg = el('div', { fontSize: '11.5px', color: '#e06666', marginTop: '8px', minHeight: '15px', whiteSpace: 'pre-wrap' })
      importBox.append(importBar, importTa, fileIn, importMsg)
      importModal.append(importBox)
      root.append(importModal)

      function importText() {
        let raw = String(importTa.value || '').trim()
        const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/)
        if (fence) raw = fence[1].trim()
        return raw
      }
      function openImport() {
        importModal.style.display = 'flex'
        importTa.focus()
      }

      function autoLayout(n) {
        const m = MG(), g = GT(), W = PW(), H = PH()
        const box = { x: m, y: m, w: W - 2 * m, h: H - 2 * m }
        if (n <= 1) return [rectPoly(box.x, box.y, box.w, box.h)]
        if (n === 2) {
          const hh2 = (box.h - g) / 2
          return [rectPoly(box.x, box.y, box.w, hh2), rectPoly(box.x, box.y + hh2 + g, box.w, hh2)]
        }
        if (n === 3) {
          const hTop = box.h * 0.55, hBot = box.h - hTop - g, w = (box.w - g) / 2
          return [rectPoly(box.x, box.y, box.w, hTop), rectPoly(box.x, box.y + hTop + g, w, hBot), rectPoly(box.x + w + g, box.y + hTop + g, w, hBot)]
        }
        if (n === 4) return tpl('four')
        const cols = n <= 6 ? 3 : 4
        const rows = Math.ceil(n / cols)
        const w = (box.w - g * (cols - 1)) / cols
        const hh2 = (box.h - g * (rows - 1)) / rows
        const out = []
        for (let r = 0; r < rows && out.length < n; r++) {
          for (let c = 0; c < cols && out.length < n; c++) {
            out.push(rectPoly(box.x + c * (w + g), box.y + r * (hh2 + g), w, hh2))
          }
        }
        return out
      }

      /** skill 草案格式 {width,height,items[{label,caption,bbox,text}]} → 工作台的页结构 */
      /**
       * 把「画板 / 草案」转成工作台的页结构。三种来源都要认：
       *   1. skill 草案：{width,height,bbox_coord_space:"abs",bbox_format:"xyxy"}
       *   2. 编译后的画板：无 width/height，box 是 abs_centralized 的 yxyx（可以有负数）
       *   3. 混合：有 width/height 但坐标是 centered
       * 画布尺寸缺失时，从框的极值反推，并对齐到 16 的倍数。
       */
      function pagesFromDraft(obj) {
        const round16 = function (v) { return Math.max(16, Math.round(Number(v) / 16) * 16) };
        const yxyx = String(obj.bbox_format || '').toLowerCase() === 'yxyx';
        const central = String(obj.bbox_coord_space || '').toLowerCase().indexOf('central') >= 0;

        const items = (Array.isArray(obj.items) ? obj.items : []).filter(function (it) {
          if (!it || !Array.isArray(it.bbox) || it.bbox.length !== 4) return false
          return it.bbox.map(Number).every(function (n) { return Number.isFinite(n) })
        })
        if (!items.length) throw new Error('items 里没有可用的框')

        const boxes = items.map(function (it) {
          const b = it.bbox.map(Number)
          return { it: it, box: yxyx ? [b[1], b[0], b[3], b[2]] : [b[0], b[1], b[2], b[3]] }
        })

        let W = Number(obj.width) || 0
        let H = Number(obj.height) || 0

        if (central) {
          const halfW = Math.max.apply(null, boxes.map(function (o) {
            return Math.max(Math.abs(o.box[0]), Math.abs(o.box[2]))
          }))
          const halfH = Math.max.apply(null, boxes.map(function (o) {
            return Math.max(Math.abs(o.box[1]), Math.abs(o.box[3]))
          }))
          if (!W) W = round16(halfW * 2)
          if (!H) H = round16(halfH * 2)
          boxes.forEach(function (o) {
            o.box = [o.box[0] + W / 2, o.box[1] + H / 2, o.box[2] + W / 2, o.box[3] + H / 2]
          })
        } else {
          if (!W) W = round16(Math.max.apply(null, boxes.map(function (o) { return o.box[2] })))
          if (!H) H = round16(Math.max.apply(null, boxes.map(function (o) { return o.box[3] })))
        }
        W = Math.max(16, W)
        H = Math.max(16, H)
        if (central || !Number(obj.width)) toast('按 ' + W + '×' + H + ' px 换算画布')

        const sx = PW() / W
        const sy = PH() / H
        const panels = []
        const texts = []
        boxes.forEach(function (o) {
          if (o.it.label === 'text') texts.push(o)
          else panels.push(o)
        })
        if (!panels.length) throw new Error('没有画面框（label 不是 text 的 item）')

        const made = panels.map(function (o) {
          const w = (o.box[2] - o.box[0]) * sx
          const h = (o.box[3] - o.box[1]) * sy
          return makePanel(rectPoly(o.box[0] * sx, o.box[1] * sy, w, h), String(o.it.caption || ''))
        })

        texts.forEach(function (o) {
          const cx = ((o.box[0] + o.box[2]) / 2) * sx
          const cy = ((o.box[1] + o.box[3]) / 2) * sy
          let host = null
          made.forEach(function (p) {
            const pb = bbox(p.poly)
            if (!host && cx >= pb.x && cx <= pb.x + pb.w && cy >= pb.y && cy <= pb.y + pb.h) host = p
          })
          if (!host) host = made[0]
          const cap = String(o.it.caption || '')
          const type = /爆炸|呐喊|burst|shout|jagged|spike/i.test(cap)
            ? 'shout'
            : /竖排|vertical|stacked|旁白|narration/i.test(cap)
              ? 'caption'
              : /云|thought|思考/i.test(cap)
                ? 'thought'
                : /拟声|sfx/i.test(cap)
                  ? 'sfx'
                  : 'speech'
          host.balloons.push({
            id: 'b' + (S.seq++),
            type: type,
            text: String(o.it.text || ''),
            x: r2(o.box[0] * sx),
            y: r2(o.box[1] * sy),
            w: r2(Math.max(6, (o.box[2] - o.box[0]) * sx)),
            h: r2(Math.max(5, (o.box[3] - o.box[1]) * sy)),
            fontSize: type === 'sfx' ? 7.5 : 4.2,
            vertical: type === 'caption',
            tailX: 0.72,
            tailY: 10,
          })
        })
        fitIntoPage(made)
        return [{ panels: made }]
      }

      /**
       * 画板文件常常是满版（框贴着 0 和画布边），直接按比例铺到 B5 上会压住页边距。
       * 这里把整组内容等比缩进版面框（页边距以内）并居中；本来就在版面内的不动。
       */
      function fitIntoPage(panels) {
        if (!panels.length) return
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
        panels.forEach(function (p) {
          const b = bbox(p.poly)
          x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y)
          x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h)
        })
        const m = MG()
        const tw = PW() - 2 * m
        const th = PH() - 2 * m
        const w = x1 - x0, h = y1 - y0
        const inside = x0 >= m - 0.01 && y0 >= m - 0.01 && x1 <= PW() - m + 0.01 && y1 <= PH() - m + 0.01
        if (inside) return
        const s = Math.min(1, tw / Math.max(0.01, w), th / Math.max(0.01, h))
        const tx = m + (tw - w * s) / 2 - x0 * s
        const ty = m + (th - h * s) / 2 - y0 * s
        panels.forEach(function (p) {
          p.poly.forEach(function (v) { v.x = r2(v.x * s + tx); v.y = r2(v.y * s + ty) })
          p.balloons.forEach(function (b) {
            b.x = r2(b.x * s + tx); b.y = r2(b.y * s + ty)
            b.w = r2(b.w * s); b.h = r2(b.h * s)
            b.fontSize = Math.max(1.6, Math.round((b.fontSize || 4.2) * s * 100) / 100)
          })
        })
      }

      function importData(obj) {
        if (!obj || typeof obj !== 'object') throw new Error('不是 JSON 对象')
        let pages = null
        if (Array.isArray(obj.pages) && obj.pages.length) pages = obj.pages
        else if (Array.isArray(obj.panels)) pages = [obj]
        else if (Array.isArray(obj.items) && obj.items.length) pages = pagesFromDraft(obj)
        if (!pages) throw new Error('找不到 pages / panels / items')

        const next = pages.map(function (pg) {
          const list = Array.isArray(pg.panels) ? pg.panels : []
          const hasPoly = list.length > 0 && list.every(function (x) { return Array.isArray(x.poly) && x.poly.length >= 3 })
          const polys = hasPoly ? null : readingOrderBoxes(autoLayout(list.length))
          const panels = list.map(function (it, i) {
            const p = makePanel(hasPoly ? it.poly : polys[i], it.prompt || '')
            if (it.neg) p.neg = it.neg
            if (Number.isFinite(it.seed)) p.seed = it.seed
            ;(Array.isArray(it.balloons) ? it.balloons : []).forEach(function (bb) {
              const known = BUBBLES.some(function (t) { return t.id === bb.type })
              const type = known ? bb.type : 'speech'
              const b = bbox(p.poly)
              const SIZE = { speech: { w: 0.34, h: 0.15 }, thought: { w: 0.34, h: 0.16 }, shout: { w: 0.34, h: 0.17 }, whisper: { w: 0.34, h: 0.15 }, box: { w: 0.27, h: 0.24 }, caption: { w: 0.24, h: 0.3 }, sfx: { w: 0.5, h: 0.2 }, free: { w: 0.5, h: 0.14 } }[type]
              const w = clamp(b.w * SIZE.w, 12, 64), hh2 = clamp(b.h * SIZE.h, 8, 80)
              const slots = [[0.04, 0.04], [0.56, 0.05], [0.05, 0.36], [0.57, 0.37], [0.04, 0.64], [0.56, 0.66]]
              const s = slots[p.balloons.length % slots.length]
              p.balloons.push({
                id: 'b' + (S.seq++), type: type, text: bb.text || '',
                x: r2(clamp(b.x + b.w * s[0], b.x + 1.5, b.x + b.w - w - 1.5)),
                y: r2(clamp(b.y + b.h * s[1], b.y + 1.5, b.y + b.h - hh2 - 1.5)),
                w: r2(w), h: r2(hh2), fontSize: type === 'sfx' ? 7.5 : 4.2,
                vertical: type === 'caption' || type === 'box', tailX: 0.72, tailY: 10,
              })
            })
            return p
          })
          return { id: 'pg' + (S.seq++), panels: panels }
        })

        const sumText = typeof obj.summary === 'string'
          ? obj.summary.trim()
          : (obj.summary && typeof obj.summary.caption === 'string' ? obj.summary.caption.trim() : '')
        if (sumText) {
          S.summary = sumText
          if (api.saveSummary) api.saveSummary(S.summary)
        }
        S.pages = next
        S.pageIdx = 0
        S.panels = S.pages[0].panels
        setSel([], null)
        S.selBubble = null
        fitZoom(); refresh()
        commit()
        toast('已导入 ' + next.length + ' 页')
      }

      // ---- 启动
      S.models = (api.getCanvasModels ? api.getCanvasModels() : null) || null
      S.summary = (api.getSummary ? api.getSummary() : '') || ''
      const savedSeed = api.getPageSeed ? api.getPageSeed() : null
      if (savedSeed && typeof savedSeed === 'object') {
        S.pageSeed = Number(savedSeed.value) || 0
        S.pageRandom = savedSeed.random !== false
      }
      let zoomSaveTimer = 0
      try { bootSavedAt = Number(localStorage.getItem('dsh.comfy.comicSavedAt')) || 0 } catch (e) { bootSavedAt = 0 }
      const savedZoom = readSavedZoom()
      if (savedZoom) S.zoom = savedZoom
      const restored = loadDoc()
      if (restored) {
        S.panels = S.pages[S.pageIdx].panels
        S.pageImage = S.pages[S.pageIdx].image || ''
        btnPage.style.borderColor = S.mode === 'page' ? 'var(--dsw-alias-state-business-primary)' : ''
        btnStrip.style.borderColor = S.mode === 'strip' ? 'var(--dsw-alias-state-business-primary)' : ''
        btnRtl.style.borderColor = S.order === 'rtl' ? 'var(--dsw-alias-state-business-primary)' : ''
        btnLtr.style.borderColor = S.order === 'ltr' ? 'var(--dsw-alias-state-business-primary)' : ''
        setTool('select')
        setTimeout(function () { if (!savedZoom) fitZoom(); refresh(); commit() }, 0)
      } else {
        setMode('page')
        setTool('select')
        applyTemplate('four')
        setTimeout(function () { if (!savedZoom) fitZoom(); refresh(); commit() }, 0)
      }

      // 舞台一开始量不到尺寸（面板还在布局），有真实尺寸后再适应一次
      let fittedOnce = Boolean(savedZoom)
      function fitWhenLaidOut() {
        if (fittedOnce) return
        if (stage.clientWidth < 80 || stage.clientHeight < 80) return
        fittedOnce = true
        fitZoom()
        render()
      }
      const stageObserver = new ResizeObserver(fitWhenLaidOut)
      stageObserver.observe(stage)
      setTimeout(fitWhenLaidOut, 60)
      setTimeout(fitWhenLaidOut, 300)

      draftTimer = setInterval(pollDraft, 2500)
      setTimeout(pollDraft, 60)

      return {
        setModels: function (next) {
          S.models = next || null
          renderRight()
        },
        destroy: function () {
          try { stageObserver.disconnect() } catch (e) { /* ignore */ }
          clearInterval(draftTimer)
          window.removeEventListener('keydown', onKey)
          if (root.contains(shell)) root.removeChild(shell)
          if (root.contains(importModal)) root.removeChild(importModal)
        },
      }
    }

    /** 第 4 个模式的 React 外壳：画布本身是命令式的，这里只提供挂载点。 */
    function ComicPanel(props) {
      const hostRef = React.useRef(null)
      const appRef = React.useRef(null)
      const [open, setOpen] = React.useState(false)
      const readModels = function () {
        const prefs = (pluginPrefs && pluginPrefs.get && pluginPrefs.get()) || {}
        return prefs.workspaceCanvasModels || prefs.canvasModels || null
      }
      const [models, setModels] = React.useState(readModels)

      // 偏好在别处（画板）被改过时，这里跟着刷新
      React.useEffect(function () {
        if (!pluginPrefs || !pluginPrefs.subscribe) return undefined
        // 任何偏好变化（包括打字保存提示词）都会触发这里；值没变就别更新，
        // 否则每敲一个字都会 setState + 让画布重设模型。
        let lastJson = JSON.stringify(readModels())
        return pluginPrefs.subscribe(function () {
          const next = readModels()
          const nextJson = JSON.stringify(next)
          if (nextJson === lastJson) return
          lastJson = nextJson
          setModels(next)
          if (appRef.current) appRef.current.setModels(next)
        })
      }, [])

      React.useEffect(function () {
        if (!hostRef.current) return undefined
        const app = createComicApp(hostRef.current, {
          onBack: props && props.onBack,
          jobStore: jobStore,
          getModels: function () {
            const prefs = (pluginPrefs && pluginPrefs.get && pluginPrefs.get()) || {}
            return prefs.t2iModels || {}
          },
          getClipType: function () {
            const prefs = (pluginPrefs && pluginPrefs.get && pluginPrefs.get()) || {}
            return prefs.t2iClipType || ''
          },
          getCanvasModels: readModels,
          getSummary: function () {
            const prefs = (pluginPrefs && pluginPrefs.get && pluginPrefs.get()) || {}
            return prefs.comicSummary || ''
          },
          saveSummary: function (text) {
            if (pluginPrefs && pluginPrefs.set) pluginPrefs.set('comicSummary', String(text || ''))
          },
          getPageSeed: function () {
            const prefs = (pluginPrefs && pluginPrefs.get && pluginPrefs.get()) || {}
            return prefs.comicPageSeed || null
          },
          savePageSeed: function (next) {
            if (pluginPrefs && pluginPrefs.set) pluginPrefs.set('comicPageSeed', next)
          },
          openSettings: function () { setOpen(true) },
        })
        appRef.current = app
        return function () {
          appRef.current = null
          app.destroy()
        }
      }, [])

      const onChange = function (next) {
        setModels(next)
        if (pluginPrefs && pluginPrefs.set) pluginPrefs.set('workspaceCanvasModels', next)
        if (appRef.current) appRef.current.setModels(next)
      }

      return h(
        'div',
        { style: { height: '100%', minHeight: 0 } },
        h('div', { ref: hostRef, style: { height: '100%', minHeight: 0 } }),
        h(ModelSettingsDialog, {
          open: open,
          models: models || {},
          onChange: onChange,
          onClose: function () { setOpen(false) },
          night: Boolean(props && props.night),
        }),
      )
    }

    /**
     * 蒙版画笔：在参考图上涂出「要重画的地方」，导出符合 OpenAI images/edits 约定的
     * PNG（涂过的地方 alpha=0）。零依赖，只用到 canvas 2D。
     *
     * 内部维护一张与原图同尺寸的 paintCanvas，涂过的地方是红色不透明；导出时用
     * destination-out 把它从白底上擦掉，得到「透明 = 重画」的蒙版。
     */
    function MaskPainterDialog(props) {
      ensureWorkbenchStyle()
      const open = Boolean(props.open)
      const [ready, setReady] = useState(false)
      const [mode, setMode] = useState('brush')
      const [size, setSize] = useState(28)
      const [strokeCount, setStrokeCount] = useState(0)
      const [dirty, setDirty] = useState(false)
      const [error, setError] = useState('')

      const stageRef = useRef(null)
      const viewRef = useRef(null)
      const paintRef = useRef(null)
      const imageRef = useRef(null)
      const baseRef = useRef('') // 打开时既有蒙版的快照（撤销要用它重放）
      const strokesRef = useRef([]) // 每条 stroke: { erase, size, points: [[x,y],…] }
      const drawingRef = useRef(null)

      // 打开时初始化：建同尺寸的 paintCanvas，把已有蒙版接进来
      useEffect(() => {
        if (!props.open) return
        setReady(false)
        setError('')
        setMode('brush')
        setStrokeCount(0)
        setDirty(false)
        strokesRef.current = []
        baseRef.current = ''
        let alive = true
        const img = new Image()
        img.onerror = () => {
          if (alive) setError('参考图读取失败')
        }
        img.onload = () => {
          if (!alive) return
          imageRef.current = img
          const canvas = document.createElement('canvas')
          canvas.width = img.naturalWidth
          canvas.height = img.naturalHeight
          paintRef.current = canvas
          const ctx = canvas.getContext('2d')
          ctx.clearRect(0, 0, canvas.width, canvas.height)
          const finish = () => {
            // 既有蒙版转成红色同 alpha 形状，之后所有涂抹都只改这一张
            if (props.initialMask) {
              const mask = new Image()
              mask.onload = () => {
                if (!alive) return
                ctx.globalCompositeOperation = 'source-over'
                ctx.drawImage(mask, 0, 0, canvas.width, canvas.height)
                ctx.globalCompositeOperation = 'source-in'
                ctx.fillStyle = '#ef4444'
                ctx.fillRect(0, 0, canvas.width, canvas.height)
                ctx.globalCompositeOperation = 'source-over'
                baseRef.current = canvas.toDataURL('image/png')
                setDirty(true)
                setReady(true)
                redraw()
              }
              mask.onerror = () => {
                setReady(true)
                redraw()
              }
              mask.src = props.initialMask
              return
            }
            setReady(true)
            redraw()
            // 首帧舞台可能还没量到尺寸，下一帧再画一次
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => redraw())
          }
          finish()
        }
        img.src = props.imageUrl || ''
        return () => {
          alive = false
        }
        // 只在打开时初始化一次
      }, [props.open])

      // 视图尺寸变化时重绘（窗口缩放 / 侧栏宽度变化都会走这里）
      useEffect(() => {
        if (!open || !ready) return undefined
        const onResize = () => redraw()
        window.addEventListener('resize', onResize)
        onResize()
        return () => window.removeEventListener('resize', onResize)
      }, [open, ready])

      function displayGeometry() {
        const stage = stageRef.current
        const paint = paintRef.current
        if (!stage || !paint) return null
        const rect = stage.getBoundingClientRect()
        if (rect.width < 2 || rect.height < 2) return null
        // contain：整张图完整放进舞台
        const scale = Math.min(rect.width / paint.width, rect.height / paint.height)
        const width = Math.max(1, Math.round(paint.width * scale))
        const height = Math.max(1, Math.round(paint.height * scale))
        return { rect, scale, width, height }
      }

      function redraw() {
        const view = viewRef.current
        const paint = paintRef.current
        const img = imageRef.current
        if (!view || !paint || !img) return
        const geo = displayGeometry()
        if (!geo) return
        const dpr = Math.min(2, window.devicePixelRatio || 1)
        view.width = Math.round(geo.width * dpr)
        view.height = Math.round(geo.height * dpr)
        view.style.width = geo.width + 'px'
        view.style.height = geo.height + 'px'
        const ctx = view.getContext('2d')
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.clearRect(0, 0, geo.width, geo.height)
        ctx.drawImage(img, 0, 0, geo.width, geo.height)
        ctx.globalAlpha = 0.55
        ctx.drawImage(paint, 0, 0, geo.width, geo.height)
        ctx.globalAlpha = 1
      }

      function pointFromEvent(event) {
        const view = viewRef.current
        const paint = paintRef.current
        if (!view || !paint) return null
        const rect = view.getBoundingClientRect()
        if (rect.width < 2) return null
        const scaleX = paint.width / rect.width
        const scaleY = paint.height / rect.height
        return [(event.clientX - rect.left) * scaleX, (event.clientY - rect.top) * scaleY]
      }

      function paintStroke(stroke) {
        const paint = paintRef.current
        if (!paint) return
        const ctx = paint.getContext('2d')
        ctx.save()
        ctx.globalCompositeOperation = stroke.erase ? 'destination-out' : 'source-over'
        ctx.strokeStyle = '#ef4444'
        ctx.fillStyle = '#ef4444'
        ctx.lineWidth = stroke.size
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        const pts = stroke.points
        if (pts.length === 1) {
          ctx.beginPath()
          ctx.arc(pts[0][0], pts[0][1], stroke.size / 2, 0, Math.PI * 2)
          ctx.fill()
        } else {
          ctx.beginPath()
          ctx.moveTo(pts[0][0], pts[0][1])
          for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i][0], pts[i][1])
          ctx.stroke()
        }
        ctx.restore()
      }

      function replay() {
        const paint = paintRef.current
        if (!paint) return
        const ctx = paint.getContext('2d')
        ctx.clearRect(0, 0, paint.width, paint.height)
        if (baseRef.current) {
          const base = new Image()
          base.onload = () => {
            ctx.clearRect(0, 0, paint.width, paint.height)
            ctx.drawImage(base, 0, 0, paint.width, paint.height)
            strokesRef.current.forEach(paintStroke)
            redraw()
          }
          base.src = baseRef.current
          return
        }
        strokesRef.current.forEach(paintStroke)
        redraw()
      }

      // 准星：一个跟着指针走的圆，直径 = 画笔在屏幕上的直径。
      const cursorRef = useRef(null)
      const lastPointRef = useRef(null)
      function updateCursor(event, overrideSize) {
        const stage = stageRef.current
        const cursor = cursorRef.current
        const view = viewRef.current
        if (!stage || !cursor || !view) return
        if (event) lastPointRef.current = { x: event.clientX, y: event.clientY }
        const point = lastPointRef.current
        if (!point) return
        const stageRect = stage.getBoundingClientRect()
        const viewRect = view.getBoundingClientRect()
        const paint = paintRef.current
        if (!paint || viewRect.width < 2) return
        // 画笔尺寸是原图像素，换算成屏幕像素才是准星直径
        const displayPerNatural = viewRect.width / paint.width
        const diameter = Math.max(4, (overrideSize || size) * displayPerNatural)
        cursor.setAttribute('width', String(diameter))
        cursor.setAttribute('height', String(diameter))
        cursor.style.left = point.x - stageRect.left + 'px'
        cursor.style.top = point.y - stageRect.top + 'px'
        cursor.style.opacity = '1'
      }
      function hideCursor() {
        if (cursorRef.current) cursorRef.current.style.opacity = '0'
      }

      const onPointerDown = (event) => {
        if (!ready) return
        event.preventDefault()
        updateCursor(event)
        viewRef.current && viewRef.current.setPointerCapture
          ? viewRef.current.setPointerCapture(event.pointerId)
          : null
        const point = pointFromEvent(event)
        if (!point) return
        const stroke = { erase: mode === 'erase', size, points: [point] }
        drawingRef.current = stroke
        paintStroke(stroke)
        redraw()
      }
      const onPointerMove = (event) => {
        updateCursor(event)
        const stroke = drawingRef.current
        if (!stroke) return
        const point = pointFromEvent(event)
        if (!point) return
        const last = stroke.points[stroke.points.length - 1]
        // 距离太近的点丢掉，省内存也省重绘
        if (Math.abs(point[0] - last[0]) + Math.abs(point[1] - last[1]) < stroke.size / 6) return
        stroke.points.push(point)
        paintStroke({ erase: stroke.erase, size: stroke.size, points: [last, point] })
        redraw()
      }
      const onPointerUp = () => {
        updateCursor(null)
        const stroke = drawingRef.current
        drawingRef.current = null
        if (!stroke) return
        strokesRef.current = strokesRef.current.concat([stroke])
        setStrokeCount(strokesRef.current.length)
        setDirty(true)
      }

      const undo = () => {
        if (strokesRef.current.length === 0) return
        strokesRef.current = strokesRef.current.slice(0, -1)
        setStrokeCount(strokesRef.current.length)
        replay()
        setDirty(true)
      }
      const clearAll = () => {
        strokesRef.current = []
        baseRef.current = ''
        setStrokeCount(0)
        const paint = paintRef.current
        if (paint) paint.getContext('2d').clearRect(0, 0, paint.width, paint.height)
        redraw()
        setDirty(false)
      }
      const invert = () => {
        const paint = paintRef.current
        if (!paint) return
        const ctx = paint.getContext('2d')
        const snapshot = document.createElement('canvas')
        snapshot.width = paint.width
        snapshot.height = paint.height
        snapshot.getContext('2d').drawImage(paint, 0, 0)
        ctx.clearRect(0, 0, paint.width, paint.height)
        ctx.fillStyle = '#ef4444'
        ctx.fillRect(0, 0, paint.width, paint.height)
        ctx.globalCompositeOperation = 'destination-out'
        ctx.drawImage(snapshot, 0, 0)
        ctx.globalCompositeOperation = 'source-over'
        // 反相后无法用 stroke 重放表达，直接固化进 base
        strokesRef.current = []
        baseRef.current = paint.toDataURL('image/png')
        setStrokeCount(0)
        redraw()
        setDirty(true)
      }

      const done = () => {
        const paint = paintRef.current
        if (!paint) {
          props.onClose && props.onClose()
          return
        }
        const out = document.createElement('canvas')
        out.width = paint.width
        out.height = paint.height
        const ctx = out.getContext('2d')
        // 白底 + 把涂过的区域擦成透明：这就是 OpenAI 要的「透明处 = 要改」
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(0, 0, out.width, out.height)
        ctx.globalCompositeOperation = 'destination-out'
        ctx.drawImage(paint, 0, 0)
        ctx.globalCompositeOperation = 'source-over'
        const dataUrl = out.toDataURL('image/png')
        if (props.onDone) props.onDone(dirty ? dataUrl : '')
        if (props.onClose) props.onClose()
      }

      const close = () => {
        props.onClose && props.onClose()
      }

      if (!open) return null

      const btn = {
        padding: '5px 10px',
        borderRadius: 7,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 11,
        fontFamily: 'inherit',
        cursor: 'pointer',
      }
      const chip = (active) => ({
        padding: '5px 10px',
        borderRadius: 7,
        border: '1px solid ' + (active ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-border-l2)'),
        background: active ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-bg-layer-1)',
        color: active ? '#ffffff' : 'var(--dsw-alias-label-secondary)',
        fontSize: 11,
        fontFamily: 'inherit',
        cursor: 'pointer',
      })

      return h(
        'div',
        {
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 1350,
            display: 'flex',
            background: 'rgba(0, 0, 0, 0.72)',
            backdropFilter: 'blur(3px)',
            animation: 'dshComfyOverlayIn 150ms ease-out both',
          },
        },
        h(
          'div',
          {
            style: {
              margin: 'auto',
              width: 'min(1100px, calc(100vw - 48px))',
              height: 'min(760px, calc(100vh - 48px))',
              display: 'flex',
              flexDirection: 'column',
              borderRadius: 14,
              border: '1px solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-base)',
              color: 'var(--dsw-alias-label-primary)',
              boxShadow: '0 28px 80px rgba(0, 0, 0, 0.5)',
              overflow: 'hidden',
              animation: 'dshComfyPanelIn 190ms cubic-bezier(.23, 1, .32, 1) both',
            },
          },
          // 标题栏
          h(
            'div',
            {
              style: {
                flex: 'none',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '10px 14px',
                borderBottom: '1px solid var(--dsw-alias-border-l2)',
              },
            },
            h('span', { style: { fontSize: 12, fontWeight: 600 } }, '画蒙版'),
            h(
              'span',
              { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } },
              '涂过的地方会被重画，其余保持不动',
            ),
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', style: btn, onClick: close }, '取消'),
            h(
              'button',
              {
                type: 'button',
                onClick: done,
                style: Object.assign({}, btn, {
                  background: 'var(--dsw-alias-state-business-primary)',
                  borderColor: 'var(--dsw-alias-state-business-primary)',
                  color: 'var(--dshcomfy-on-brand, #ffffff)',
                  fontWeight: 600,
                }),
              },
              '完成',
            ),
          ),
          // 工具条
          h(
            'div',
            {
              style: {
                flex: 'none',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '8px 14px',
                borderBottom: '1px solid var(--dsw-alias-border-l2)',
              },
            },
            h(
              'button',
              { type: 'button', style: chip(mode === 'brush'), onClick: () => setMode('brush') },
              '画笔',
            ),
            h(
              'button',
              { type: 'button', style: chip(mode === 'erase'), onClick: () => setMode('erase') },
              '橡皮',
            ),
            h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } }, '笔刷'),
            h('input', {
              type: 'range',
              min: 4,
              max: 200,
              step: 1,
              value: size,
              onChange: (event) => {
                const next = Number(event.target.value) || 28
                setSize(next)
                // 停下来调尺寸时也能看到准星变化
                if (typeof requestAnimationFrame === 'function') {
                  requestAnimationFrame(() => updateCursor(null, next))
                }
              },
              style: { width: 140 },
            }),
            h('span', { style: { fontSize: 10, width: 42, fontVariantNumeric: 'tabular-nums' } }, size + ' px'),
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', style: btn, onClick: undo, disabled: strokeCount === 0 }, '撤销'),
            h('button', { type: 'button', style: btn, onClick: invert }, '反相'),
            h('button', { type: 'button', style: btn, onClick: clearAll }, '清除'),
          ),
          // 画布舞台
          h(
            'div',
            {
              ref: stageRef,
              style: {
                flex: 1,
                minHeight: 0,
                position: 'relative',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: 12,
                background: 'var(--dsw-alias-bg-layer-1)',
                overflow: 'hidden',
              },
            },
            // 准星用 SVG 画：viewBox 固定 100×100，缩放时永远是正圆，
            // 不受 DSH 外层 zoom/缩放、边框和子像素取整的影响。
            h(
              'svg',
              {
                ref: cursorRef,
                'aria-hidden': true,
                viewBox: '0 0 100 100',
                width: 0,
                height: 0,
                style: {
                  position: 'absolute',
                  left: 0,
                  top: 0,
                  transform: 'translate(-50%, -50%)',
                  pointerEvents: 'none',
                  opacity: 0,
                  overflow: 'visible',
                  transition: 'opacity 120ms ease',
                  zIndex: 5,
                },
              },
              h('circle', {
                cx: 50,
                cy: 50,
                r: 47,
                fill: 'rgba(239, 68, 68, 0.28)',
                stroke: 'rgba(0, 0, 0, 0.6)',
                strokeWidth: 3,
              }),
              h('circle', {
                cx: 50,
                cy: 50,
                r: 47,
                fill: 'none',
                stroke: 'rgba(255, 255, 255, 0.95)',
                strokeWidth: 1.6,
              }),
            ),
            h('canvas', {
              ref: viewRef,
              onPointerDown,
              onPointerMove,
              onPointerUp,
              onPointerCancel: onPointerUp,
              onPointerLeave: hideCursor,
              onPointerEnter: (event) => updateCursor(event),
              style: {
                display: 'block',
                borderRadius: 8,
                boxShadow: '0 10px 30px rgba(0, 0, 0, 0.35)',
                // 系统光标隐藏，改用下面那个跟随画笔尺寸的圆
                cursor: 'none',
                touchAction: 'none',
              },
            }),
            error
              ? h(
                  'div',
                  { style: { position: 'absolute', fontSize: 11, color: 'var(--dsw-alias-state-error-primary)' } },
                  error,
                )
              : null,
          ),
          // 脚注
          h(
            'div',
            {
              style: {
                flex: 'none',
                padding: '6px 14px',
                borderTop: '1px solid var(--dsw-alias-border-l2)',
                fontSize: 10,
                color: 'var(--dsw-alias-label-secondary)',
              },
            },
            '导出的 PNG 中，涂过的地方是透明的——正是 OpenAI images/edits 里 mask 的语义；撤销按笔画回退，反相后无法再逐笔撤销。',
          ),
        ),
      )
    }

    /** Remotely generated images: OpenAI-compatible and MiniMax adapters. */
    /** Online API job state, kept outside the panel so a view switch cannot lose it. */
    const remoteJobStore = (() => {
      let state = { busy: false, since: 0, progress: null, result: null, error: '', savedTick: 0 }
      const listeners = new Set()
      const notify = () => {
        for (const listener of [...listeners]) listener()
      }
      return {
        get: () => state,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        update(patch) {
          state = Object.assign({}, state, patch)
          notify()
        },
        saved() {
          state = Object.assign({}, state, { savedTick: state.savedTick + 1 })
          notify()
        },
      }
    })()

    function OnlineImagePanel(props) {
      ensureWorkbenchStyle()
      ensureJobStyle()
      const [provider, setProvider] = usePref('remoteProvider')
      const [mode, setMode] = usePref('remoteMode')
      // ---------------------------------------------------------------- 多端点配置
      // 一家一个配置：端点 + 各自的 key（openai / minimax 分开存）。
      const [profileListRaw, setProfileList] = usePref('remoteProfiles')
      const [activeProfileIdRaw, setActiveProfileId] = usePref('remoteProfileId')
      // 换站点等于换模型命名空间：先清旧候选，再由缓存按新端点回填
      useEffect(() => {
        setModelOptions([])
      }, [activeProfileIdRaw])
      // 名称 / 端点 / key 是低频操作，默认收起，点「修改」再展开
      const [profileEditOpen, setProfileEditOpen] = useState(false)
      // 展开时可以把 key 明文看一眼，方便核对复制是否完整
      const [keyVisible, setKeyVisible] = useState(false)
      const profileList = Array.isArray(profileListRaw) ? profileListRaw : []
      // 首次使用：把旧的端点与 key 收进一个默认配置，避免升级后空白
      useEffect(() => {
        if (profileList.length > 0) return
        const prefs = pluginPrefs.get()
        const legacyEndpoint = typeof prefs.remoteEndpoint === 'string' ? prefs.remoteEndpoint : ''
        const seed = {
          id: 'p' + Date.now().toString(36),
          model: typeof prefs.remoteModel === 'string' ? prefs.remoteModel : '',
          name: legacyEndpoint ? legacyEndpoint.replace(/^https?:\/\//, '').replace(/\/.*$/, '') : '默认',
          endpoint: legacyEndpoint || 'https://api.quickrouter.ai/v1',
          keys: {
            openai: typeof prefs.remoteApiKeyOpenai === 'string' ? prefs.remoteApiKeyOpenai : '',
            minimax: typeof prefs.remoteApiKeyMinimax === 'string' ? prefs.remoteApiKeyMinimax : '',
          },
        }
        setProfileList([seed])
        setActiveProfileId(seed.id)
        // 只在没有任何配置时跑一次
      }, [])
      const activeProfile =
        profileList.find((item) => item && item.id === activeProfileIdRaw) || profileList[0] || null
      const endpoint = activeProfile ? String(activeProfile.endpoint || '') : ''
      const openaiKey = activeProfile && activeProfile.keys ? String(activeProfile.keys.openai || '') : ''
      const minimaxKey = activeProfile && activeProfile.keys ? String(activeProfile.keys.minimax || '') : ''
      const apiKey = provider === 'minimax' ? minimaxKey : openaiKey
      // 改端点 / 改 key 都写回「当前配置」，而不是写进全局
      const patchProfile = (patch, keyName) => {
        if (!activeProfile) return
        setProfileList(
          profileList.map((item) => {
            if (!item || item.id !== activeProfile.id) return item
            if (keyName) {
              const keys = Object.assign({}, item.keys || {}, { [keyName]: patch })
              return Object.assign({}, item, { keys })
            }
            return Object.assign({}, item, patch)
          }),
        )
      }
      const setEndpoint = (value) => patchProfile({ endpoint: value })
      const setOpenaiKey = (value) => patchProfile(value, 'openai')
      const setMinimaxKey = (value) => patchProfile(value, 'minimax')
      const setApiKey = (value) => (provider === 'minimax' ? setMinimaxKey(value) : setOpenaiKey(value))
      const addProfile = () => {
        const created = {
          id: 'p' + Date.now().toString(36),
          name: '站点 ' + (profileList.length + 1),
          endpoint: endpoint || 'https://api.quickrouter.ai/v1',
          keys: { openai: '', minimax: '' },
          model: '',
        }
        setProfileList(profileList.concat([created]))
        setActiveProfileId(created.id)
      }
      const removeProfile = () => {
        if (!activeProfile || profileList.length <= 1) return
        const rest = profileList.filter((item) => item && item.id !== activeProfile.id)
        setProfileList(rest)
        setActiveProfileId(rest[0] ? rest[0].id : '')
      }
      const renameProfile = (value) => patchProfile({ name: value })
      // 模型跟着站点走：同一个模型名在不同站点未必存在，切站点要换回它自己的
      const [legacyModel, setLegacyModel] = usePref('remoteModel')
      const DEFAULT_REMOTE_MODEL = 'gpt-image-2.5-flare-c'
      const model =
        activeProfile && typeof activeProfile.model === 'string' && activeProfile.model.trim()
          ? activeProfile.model.trim()
          : ''
      const setModel = (next) => {
        patchProfile({ model: next })
        // 兼容：偏好里那份「全局模型」也同步，别处读它的地方不至于空着
        if (typeof next === 'string' && next.trim()) setLegacyModel(next.trim())
      }
      const modelForRequest = model || DEFAULT_REMOTE_MODEL
      const [prompt, setPrompt] = usePref('remotePrompt')
      const [size, setSize] = usePref('remoteSize')
      const [quality, setQuality] = usePref('remoteQuality')
      const [background, setBackground] = usePref('remoteBackground')
      const [outputFormat, setOutputFormat] = usePref('remoteFormat')
      const [count, setCount] = usePref('remoteCount')
      const [aspectRatio, setAspectRatio] = usePref('remoteAspect')
      const [promptOptimizer, setPromptOptimizer] = usePref('remoteOptimizer')
      // 代理按 provider 分开存：MiniMax 走国内直连，OpenAI 兼容常常要代理，
      // 两边混用会互相干扰，所以各存各的。
      const [proxyMapRaw, setProxyMap] = usePref('remoteProxyMap')
      const proxyMap = proxyMapRaw && typeof proxyMapRaw === 'object' ? proxyMapRaw : {}
      const proxyEntry = proxyMap[provider] || {}
      const proxyOn = proxyEntry.on !== false
      const proxyUrl =
        typeof proxyEntry.url === 'string' && proxyEntry.url.trim()
          ? proxyEntry.url.trim()
          : 'http://127.0.0.1:7897'
      // 合并时读偏好的最新值，而不是本次渲染闭包里的快照：
      // 连续 writeProxy 调用（先写 url 再写 on）不会互相覆盖。
      const writeProxy = (patch) => {
        const latest = pluginPrefs.get().remoteProxyMap
        const map = latest && typeof latest === 'object' ? latest : {}
        const current = map[provider] || {}
        setProxyMap(Object.assign({}, map, { [provider]: Object.assign({}, current, patch) }))
      }
      const setProxyOn = (next) => writeProxy({ on: next })
      const setProxyUrl = (next) => writeProxy({ url: next })
      // 首次进入给当前 provider 落一份默认值，之后一律以存下来的为准
      useEffect(() => {
        // 同样看偏好的最新值：避免用渲染快照把刚检测出来的地址当成"还没配置"
        const latest = pluginPrefs.get().remoteProxyMap
        const map = latest && typeof latest === 'object' ? latest : {}
        if (!map[provider]) writeProxy({ on: true, url: 'http://127.0.0.1:7897' })
        // 只在 provider 变化且该侧还没有配置时补一次
      }, [provider])
      const proxySpec = proxyOn ? proxyUrl : ''
      const [proxyVia, setProxyVia] = useState('')
      const [proxyOpen, setProxyOpen] = useState(false)
      const [proxyTest, setProxyTest] = useState(null)
      // 尺寸选择持久化：切页 / 重启后保持原样。
      const [customW, setCustomW] = usePref('remoteSizeW')
      const [customH, setCustomH] = usePref('remoteSizeH')
      const [sizeMode, setSizeMode] = usePref('remoteSizeMode')
      // 自定义尺寸的比例锁：'free' 时两条边各自独立（= 以前的行为）。
      const [sizeAspect, setSizeAspect] = usePref('remoteSizeAspect')
      const aspectValue = SIZE_ASPECT_VALUES[sizeAspect] || 0
      const sizeIssue = sizeMode === 'custom' ? describeSize(Number(customW), Number(customH)) : ''
      const editCustom = (side, raw) => {
        if (side === 'w') {
          setCustomW(raw)
          const width = Number(raw)
          if (!aspectValue || !Number.isFinite(width) || width <= 0) return
          setCustomH(String(snapSide(width / aspectValue)))
          return
        }
        setCustomH(raw)
        const height = Number(raw)
        if (!aspectValue || !Number.isFinite(height) || height <= 0) return
        setCustomW(String(snapSide(height * aspectValue)))
      }
      // 失焦才归一：打字过程中不改写用户正在输入的那个框。
      const settleCustom = (side) => {
        const width = Number(customW)
        const height = Number(customH)
        if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) return
        const fitted = fitSide(width, height, aspectValue, side)
        setCustomW(String(snapSide(fitted.width)))
        setCustomH(String(snapSide(fitted.height)))
      }
      const pickSizeAspect = (key) => {
        setSizeAspect(key)
        const aspect = SIZE_ASPECT_VALUES[key]
        if (!aspect) return
        const next = sizeForAspect(Number(customW) || 1024, Number(customH) || 1024, aspect)
        setCustomW(String(next.width))
        setCustomH(String(next.height))
      }
      const seedCustomSize = () => {
        // 已经填过就不再覆盖。
        if (String(customW || '').trim() && String(customH || '').trim()) return
        const match = /^(\d+)x(\d+)$/.exec(String(size || ''))
        if (!match) return
        const seed = aspectValue
          ? sizeForAspect(Number(match[1]), Number(match[2]), aspectValue)
          : { width: snapSide(Number(match[1])), height: snapSide(Number(match[2])) }
        setCustomW(String(seed.width))
        setCustomH(String(seed.height))
      }
      // 参考图可以多张（OpenAI /images/edits 的 image 是数组，GPT 图像模型最多 16 张）
      const [imageList, setImageList] = useState([])
      const imageData = imageList[0] || ''
      // MiniMax 的 subject_reference 每次只收一张（官方文档明说）；OpenAI 最多 16 张。
      const maxRefs = provider === 'minimax' ? 1 : 16
      // mask：同尺寸 PNG，透明处表示要修改的地方（inpainting）
      const [maskData, setMaskData] = useState('')
      const [maskPainterOpen, setMaskPainterOpen] = useState(false)
      // 作业状态放在组件外：切页会卸载面板，结果要交给下一个实例。
      const [job, setJob] = useState(() => remoteJobStore.get())
      useEffect(() => remoteJobStore.subscribe(() => setJob(remoteJobStore.get())), [])
      const busy = job.busy
      const jobSince = job.since
      const remoteProgress = job.progress
      const result = job.result
      const [error, setError] = useState('')
      const [aiBusy, setAiBusy] = useState(false)
      const [aiError, setAiError] = useState('')
      const [rulesOpen, setRulesOpen] = useState(false)
      // 与本地文生图对齐：风格切换（SD 标签 / 自然语言）。
      const [promptStyle, setPromptStyle] = usePref('remotePromptStyle')
      // Extra requirements handed to the model on top of the prompt box.
      const [aiExtra, setAiExtra] = useState('')
      const [promptWriteSystemNatural] = usePref('promptWriteSystemNatural')
      const [promptHistory, setPromptHistory] = usePref('promptWriteHistory')
      const [promptWriteProvider] = usePref('promptWriteProvider')
      const [promptWriteModel] = usePref('promptWriteModel')
      const [promptWriteEffort] = usePref('promptWriteEffort')
      const [historyOpen, setHistoryOpen] = useState(false)
      const [modelOptions, setModelOptions] = useState([])
      // 拉过一次列表就存下来：按 provider 分开，互不影响。
      const [modelCacheMapRaw, setModelCacheMap] = usePref('remoteModelMap')
      const modelCacheMap =
        modelCacheMapRaw && typeof modelCacheMapRaw === 'object' ? modelCacheMapRaw : {}
      const modelCache = modelCacheMap[provider] || null
      // 同样从偏好最新值合并：两个 provider 先后写入时不会互相覆盖
      const setModelCache = (next) => {
        const latest = pluginPrefs.get().remoteModelMap
        const map = latest && typeof latest === 'object' ? latest : {}
        setModelCacheMap(Object.assign({}, map, { [provider]: next }))
      }
      const cacheAt =
        modelCache &&
        String(modelCache.endpoint || '')
          .trim()
          .replace(/\/+$/, '')
          .toLowerCase() ===
          String(endpoint || '')
            .trim()
            .replace(/\/+$/, '')
            .toLowerCase() &&
        Number.isFinite(modelCache.at)
          ? modelCache.at
          : 0
      const cacheLabel = cacheAt
        ? new Date(cacheAt).toLocaleString('zh-CN', {
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
          })
        : ''
      const [modelsBusy, setModelsBusy] = useState(false)
      const [modelsError, setModelsError] = useState('')
      const [saveDir, setSaveDir] = usePref('remoteSaveDir')
      const [pickerOpen, setPickerOpen] = useState(false)
      const [savedFiles, setSavedFiles] = useState([])
      const [savedError, setSavedError] = useState('')
      const savedTick = job.savedTick
      // 端点与模型都归站点配置管；切换 provider 只清候选列表（两家命名空间不同）
      useEffect(() => {
        setModelOptions([])
      }, [provider])
      useEffect(() => {
        // 读「保存目录」里的图：在线 API 的成果和 ComfyUI 无关，所以没设目录时
        // 一个请求都不发（以前会回落到 ComfyUI 的输出目录，引擎没起就成了空白）。
        if (!saveDir) return undefined
        let alive = true
        const url = '/plugin/comfy-status/outputs?dir=' + encodeURIComponent(saveDir)
        fetch(url, { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!alive) return
            if (!data || !data.ok) {
              setSavedError((data && data.error) || '读取失败')
              return
            }
            setSavedError('')
            setSavedFiles(Array.isArray(data.files) ? data.files : [])
          })
          .catch((err) => {
            if (alive) setSavedError(String((err && err.message) || err))
          })
        return () => {
          alive = false
        }
      }, [saveDir, savedTick])
      // 一次性迁移：拆分前 model 列表与代理是全局共用的（remoteModelCache /
      // remoteProxyOn / remoteProxyUrl），现在按 provider 分表，把它们并入 openai。
      useEffect(() => {
        const prefs = pluginPrefs.get()
        if (prefs.remotePrefsMigrated) return
        const nextModelMap =
          prefs.remoteModelMap && typeof prefs.remoteModelMap === 'object'
            ? Object.assign({}, prefs.remoteModelMap)
            : {}
        const legacyCache = prefs.remoteModelCache
        if (
          !nextModelMap.openai &&
          legacyCache &&
          Array.isArray(legacyCache.models) &&
          legacyCache.models.length > 0
        ) {
          nextModelMap.openai = legacyCache
          setModelCacheMap(nextModelMap)
        }
        const nextProxyMap =
          prefs.remoteProxyMap && typeof prefs.remoteProxyMap === 'object'
            ? Object.assign({}, prefs.remoteProxyMap)
            : {}
        if (!nextProxyMap.openai && (prefs.remoteProxyUrl || prefs.remoteProxyOn !== undefined)) {
          nextProxyMap.openai = {
            on: prefs.remoteProxyOn !== false,
            url:
              typeof prefs.remoteProxyUrl === 'string' && prefs.remoteProxyUrl.trim()
                ? prefs.remoteProxyUrl.trim()
                : 'http://127.0.0.1:7897',
          }
          setProxyMap(nextProxyMap)
        }
        pluginPrefs.set('remotePrefsMigrated', true)
      }, [])

      // 端点没变就用上次拉到的列表，省掉每次打开都要点一次「获取列表」。
      useEffect(() => {
        // 端点比较放宽：尾斜杠、大小写不同也算同一个端点，否则缓存看着像没生效
        const normalize = (value) =>
          String(value || '')
            .trim()
            .replace(/\/+$/, '')
            .toLowerCase()
        if (!modelCache || normalize(modelCache.endpoint) !== normalize(endpoint)) return
        if (!Array.isArray(modelCache.models) || modelCache.models.length === 0) return
        setModelOptions((current) => (current.length > 0 ? current : modelCache.models))
      }, [endpoint, modelCache])

      const pickImage = (event) => {
        const files = Array.from((event.target.files && event.target.files) || [])
        event.target.value = ''
        if (files.length === 0) return
        const readOne = (file) =>
          new Promise((resolve) => {
            const reader = new FileReader()
            reader.onload = () =>
              resolve(typeof reader.result === 'string' ? reader.result : '')
            reader.onerror = () => resolve('')
            reader.readAsDataURL(file)
          })
        Promise.all(files.map(readOne)).then((urls) => {
          const usable = urls.filter(Boolean)
          if (usable.length === 0) {
            setError('读取参考图失败')
            return
          }
          setImageList((current) => current.concat(usable).slice(0, maxRefs))
        })
      }
      const removeImageAt = (index) => {
        setImageList((current) => current.filter((_, at) => at !== index))
        // 第一张变了，旧蒙版的尺寸就对不上了，直接清掉
        if (index === 0) setMaskData('')
      }
      // 蒙版必须与第一张参考图同尺寸：读进来后按它的自然尺寸重绘，顺带兜住格式差异。
      const pickMask = (event) => {
        const file = event.target.files && event.target.files[0]
        event.target.value = ''
        if (!file) return
        if (!imageData) {
          setError('先选参考图，蒙版要和它同尺寸')
          return
        }
        const reader = new FileReader()
        reader.onerror = () => setError('读取蒙版失败')
        reader.onload = () => {
          const raw = typeof reader.result === 'string' ? reader.result : ''
          if (!raw) {
            setError('读取蒙版失败')
            return
          }
          const refImg = new Image()
          refImg.onerror = () => setError('参考图读取失败')
          refImg.onload = () => {
            const maskImg = new Image()
            maskImg.onerror = () => setError('蒙版不是有效图片')
            maskImg.onload = () => {
              const canvas = document.createElement('canvas')
              canvas.width = refImg.naturalWidth
              canvas.height = refImg.naturalHeight
              const ctx = canvas.getContext('2d')
              ctx.clearRect(0, 0, canvas.width, canvas.height)
              ctx.drawImage(maskImg, 0, 0, canvas.width, canvas.height)
              const out = canvas.toDataURL('image/png')
              // 4MB 上限（按 base64 长度粗估）
              if (out.length > 5.4 * 1024 * 1024) {
                setError('蒙版太大（PNG 需小于 4MB）')
                return
              }
              setMaskData(out)
              setError('')
            }
            maskImg.src = raw
          }
          refImg.src = imageData
        }
        reader.readAsDataURL(file)
      }
      // 扫本机常见端口，返回能真的建起隧道的那个（'' 表示都没通）
      const scanProxyPort = async () => {
        let host = ''
        try {
          host = new URL(String(endpoint).trim()).hostname
        } catch {
          host = ''
        }
        const scanRes = await fetch('/plugin/comfy-canvas/proxy-scan', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ host }),
        })
        const scan = await scanRes.json().catch(() => null)
        if (!scan || !scan.ok) return { found: '', results: [] }
        return { found: scan.found || '', results: scan.results || [] }
      }
      // 静默验证一个具体地址：能打通就返回 true
      const probeProxyUrl = async (url) => {
        try {
          const res = await fetch('/plugin/comfy-canvas/proxy-test', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ endpoint, key: apiKey, proxy: url }),
          })
          const data = await res.json().catch(() => null)
          return Boolean(data && data.ok && data.reachable)
        } catch {
          return false
        }
      }
      // 打开代理弹窗时自动校准：当前地址能用就不动；不能用但别的端口能通，就换上并落盘。
      useEffect(() => {
        if (!proxyOpen) return undefined
        let alive = true
        // 已有地址时只做后台校验，不弹提示，避免每次打开都闪一下
        const saved = proxyEntry.url || ''
        if (saved) {
          probeProxyUrl(saved).then((ok) => {
            if (!alive || ok) return
            scanProxyPort().then((scan) => {
              if (!alive || !scan.found) return
              setProxyUrl(scan.found)
              setProxyOn(true)
              setProxyTest({ ok: true, text: '原地址不通，已自动改用 ' + scan.found })
            })
          })
          return () => {
            alive = false
          }
        }
        scanProxyPort().then((scan) => {
          if (!alive || !scan.found) return
          setProxyUrl(scan.found)
          setProxyOn(true)
          setProxyTest({ ok: true, text: '已自动填入 ' + scan.found })
        })
        return () => {
          alive = false
        }
      }, [proxyOpen])

      const readSystemProxy = async () => {
        setProxyTest({ busy: true, text: '检测中…' })
        try {
          // 先按目标主机扫本机常见端口：哪个能真的建起隧道就用哪个，
          // 比读注册表可靠（注册表只说明"配置着"，不说明"能用"）。
          const scan = await scanProxyPort()
          if (scan.found) {
            setProxyUrl(scan.found)
            setProxyOn(true)
            setProxyTest({
              ok: true,
              text:
                '自动检测到可用代理：' +
                scan.found +
                (scan.results.length ? '（' + scan.results[scan.results.length - 1].ms + 'ms）' : ''),
            })
            return
          }
          const tried = (scan && scan.results ? scan.results.map((item) => item.port) : []).join(' / ')
          // 扫不到再退回注册表，至少把配置的端口读出来给用户看
          const res = await fetch('/plugin/comfy-canvas/system-proxy')
          const data = await res.json().catch(() => null)
          if (data && data.ok && data.url) {
            setProxyUrl(data.url)
            setProxyOn(true)
            setProxyTest({ ok: false, text: '常见端口都不通（试过 ' + tried + '），但注册表里配的是 ' + data.url })
            return
          }
          const raw = (data && data.raw) || {}
          setProxyTest({
            ok: false,
            text:
              '没检测到可用代理（试过 ' + tried + '）；注册表：ProxyEnable=' +
              (raw.enabled || '空') +
              (raw.enabledError ? '（' + raw.enabledError + '）' : ''),
          })
        } catch (error) {
          setProxyTest({ ok: false, text: String((error && error.message) || error) })
        }
      }
      const testProxy = async () => {
        if (!String(endpoint).trim()) {
          setProxyTest({ ok: false, text: '先填端点' })
          return
        }
        setProxyTest({ busy: true, text: '测试中…' })
        try {
          const res = await fetch('/plugin/comfy-canvas/proxy-test', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ endpoint, key: apiKey, proxy: proxySpec }),
          })
          const data = await res.json().catch(() => null)
          if (!data) throw new Error('没有响应')
          if (!data.ok) throw new Error(data.error || '测试失败')
          // 测通了就把这个地址落盘：验证过的配置不该在刷新后丢掉
          if (data.reachable) {
            setProxyUrl(proxySpec || proxyUrl)
            setProxyOn(true)
          }
          setProxyTest({
            ok: Boolean(data.reachable),
            text:
              (data.via === 'proxy' ? '经代理' : '直连') +
              ' · HTTP ' +
              data.status +
              ' · ' +
              data.ms +
              'ms' +
              (data.reachable ? ' · 已保存' : '（端点可达但返回非 2xx，多半是 key 问题）'),
          })
        } catch (error) {
          setProxyTest({ ok: false, text: String((error && error.message) || error) })
        }
      }

      const fetchModels = async () => {
        if (modelsBusy) return
        if (!String(endpoint).trim()) {
          setModelsError('先填端点')
          return
        }
        setModelsBusy(true)
        setModelsError('')
        try {
          const res = await fetch('/plugin/comfy-canvas/remote-models', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ endpoint, key: apiKey, proxy: proxySpec }),
          })
          const data = await res.json().catch(() => null)
          if (!data || !data.ok) throw new Error((data && data.error) || '获取失败')
          const list = Array.isArray(data.models) ? data.models : []
          setModelOptions(list)
          setModelCache({ endpoint, models: list, at: Date.now() })
          setProxyVia(data.via === 'proxy' ? '经代理' : '直连')
        } catch (err) {
          setModelsError(String((err && err.message) || err))
        } finally {
          setModelsBusy(false)
        }
      }
      const aiWrite = async () => {
        if (aiBusy) return
        const instruction = aiExtra.trim()
        if (!String(prompt).trim() && !instruction) {
          setAiError('先写下提示词，或填一句额外要求')
          return
        }
        setAiBusy(true)
        setAiError('')
        try {
          const res = await fetch('/plugin/comfy-canvas/prompt-write', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              current: prompt,
              // The extra box is the instruction; empty keeps the old behaviour.
              instruction: instruction || prompt,
              targetModel: model,
              style: promptStyle === 'tags' ? 'tags' : 'natural',
              system: promptStyle === 'tags' ? promptWriteSystemTags : promptWriteSystemNatural,
              provider: promptWriteProvider || undefined,
              model: promptWriteModel || undefined,
              effort: promptWriteEffort,
            }),
          })
          const data = await res.json().catch(() => null)
          if (!data || !data.ok) throw new Error((data && data.error) || '请求失败')
          const output = data.text || ''
          setPrompt(output)
          setPromptHistory(
            [{ ts: Date.now(), style: promptStyle === 'tags' ? 'tags' : 'natural', input: prompt, output }]
              .concat(Array.isArray(promptHistory) ? promptHistory : [])
              .slice(0, 50),
          )
        } catch (err) {
          setAiError(String((err && err.message) || err))
        } finally {
          setAiBusy(false)
        }
      }
      const generate = async () => {
        if (remoteJobStore.get().busy) return
        if (!String(endpoint).trim() || !String(apiKey).trim() || !String(prompt).trim()) {
          setError('需要端点、API Key 和 prompt')
          return
        }
        if (mode === 'edit' && !imageData) {
          setError('编辑模式需要先选参考图')
          return
        }
        let finalSize = size
        if (provider === 'openai' && sizeMode === 'custom') {
          const width = Number(customW)
          const height = Number(customH)
          const issue = describeSize(width, height)
          if (issue) {
            setError(issue)
            return
          }
          finalSize = width + 'x' + height
        }
        setError('')
        remoteJobStore.update({ busy: true, since: Date.now(), progress: null, result: null, error: '' })
        try {
          const res = await fetch('/plugin/comfy-canvas/remote-image', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              provider,
              endpoint,
              key: apiKey,
              model: modelForRequest,
              prompt,
              size: finalSize,
              mode: mode === 'edit' ? 'edits' : 'generations',
              image: mode === 'edit' ? imageData : '',
              images: mode === 'edit' ? imageList : [],
              mask: mode === 'edit' ? maskData : '',
              quality,
              background,
              output_format: outputFormat,
              n: count,
              aspect_ratio: aspectRatio,
              prompt_optimizer: promptOptimizer,
              width: Number(customW) || 0,
              height: Number(customH) || 0,
              proxy: proxySpec,
              // 只有直连的文生图会真的走流式，宿主会自己判断代理
              stream: mode !== 'edit',
            }),
          })
          const contentType = String(res.headers.get('content-type') || '')
          let data = null
          if (contentType.includes('application/x-ndjson') && res.body) {
            const reader = res.body.getReader()
            const decoder = new TextDecoder()
            let buffer = ''
            let finalPayload = null
            // eslint-disable-next-line no-constant-condition
            while (true) {
              const chunk = await reader.read()
              if (chunk.done) break
              buffer += decoder.decode(chunk.value, { stream: true })
              let cut = buffer.indexOf('\n')
              while (cut >= 0) {
                const line = buffer.slice(0, cut).trim()
                buffer = buffer.slice(cut + 1)
                cut = buffer.indexOf('\n')
                if (!line) continue
                let event = null
                try {
                  event = JSON.parse(line)
                } catch {
                  continue
                }
                if (event.type === 'partial' && event.b64) {
                  remoteJobStore.update({ progress: { index: Number(event.index) || 0, b64: event.b64 } })
                } else if (event.type === 'error') {
                  throw new Error(event.error || '请求失败')
                } else if (event.type === 'done') {
                  finalPayload = event
                }
              }
            }
            data = finalPayload
          } else {
            data = await res.json().catch(() => null)
          }
          if (!data || !data.ok) throw new Error((data && data.error) || '请求失败')
          remoteJobStore.update({ result: data })
          const list = Array.isArray(data.b64List) ? data.b64List : data.b64 ? [data.b64] : []
          if (saveDir && list.length > 0) {
            let savedAny = false
            for (const b64 of list) {
              try {
                const saved = await fetch('/plugin/comfy-canvas/save-image', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ dir: saveDir, b64 }),
                })
                const savedData = await saved.json().catch(() => null)
                if (savedData && savedData.ok) savedAny = true
              } catch {
                // Saving is best-effort; the preview still shows the images.
              }
            }
            if (savedAny) remoteJobStore.saved()
          }
          // 没保存目录时也要刷新一次：舞台读的是输出目录，新图落盘后要能立刻出现，
          // 列表按时间倒序，重排后第 0 张就是刚生成的那张。
          if (!saveDir) remoteJobStore.saved()
        } catch (err) {
          // 失败也写进 store，回来能看到。
          remoteJobStore.update({ error: String((err && err.message) || err) })
        } finally {
          remoteJobStore.update({ busy: false, since: 0, progress: null })
        }
      }
      const field = {
        width: '100%',
        boxSizing: 'border-box',
        padding: '7px 10px',
        borderRadius: 9,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 12,
        fontFamily: 'inherit',
        }
      // 下拉里显示「英文（中文说明）」，但提交的值仍是英文——只影响可读性。
      const OPTION_LABELS = {
        size: {
          '1024x1024': '1024x1024（方形）',
          '1536x1024': '1536x1024（横版）',
          '1024x1536': '1024x1536（竖版）',
          auto: 'auto（由模型决定）',
          custom: '自定义…',
        },
        quality: {
          auto: 'auto（自动）',
          low: 'low（低）',
          medium: 'medium（中）',
          high: 'high（高）',
          xhigh: 'xhigh（极高）',
        },
        background: {
          auto: 'auto（自动）',
          opaque: 'opaque（不透明）',
          transparent: 'transparent（透明）',
        },
        format: {
          png: 'png（无损，体积大）',
          jpeg: 'jpeg（有损，体积小）',
          webp: 'webp（兼顾两者）',
        },
        aspect: {
          '1:1': '1:1（方形）',
          '16:9': '16:9（宽屏）',
          '4:3': '4:3（横版）',
          '3:2': '3:2（横版）',
          '2:3': '2:3（竖版）',
          '3:4': '3:4（竖版）',
          '9:16': '9:16（竖屏）',
          '21:9': '21:9（超宽）',
        },
        effort: {},
      }
      const labelOf = (group, value) => (OPTION_LABELS[group] && OPTION_LABELS[group][value]) || value

      // 自绘下拉的触发器：和上面的字段盒子完全同规格，避免原生 select 的灰边。
      const pickerBox = {
        minHeight: 0,
        boxSizing: 'border-box',
        padding: '7px 10px',
        borderRadius: 9,
        fontSize: 12,
        fontFamily: 'inherit',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        border: '1px solid var(--dsw-alias-border-l2)',
      }
      const label = {
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        fontSize: 11,
        color: 'var(--dsw-alias-label-secondary)',
      }
      // 舞台数据源：相册（输出目录）里已有的图 + 刚生成但还没落盘的那几张。
      // 用 useMemo 固定引用：base64 的 data URL 每次渲染都重建的话，图片会被反复
      // 解码，面板一有状态更新就卡一下。
      const stageImages = React.useMemo(() => {
        const album = savedFiles.map((file) => ({ url: file.url, filename: file.name }))
        const fresh = result
          ? Array.isArray(result.b64List)
            ? result.b64List
            : result.b64
              ? [result.b64]
              : []
          : []
        if (fresh.length === 0) return album
        // 设了保存目录时，新图已经进了相册（排在第一位），不用再叠一份 base64
        if (saveDir && album.length > 0) return album
        const freshItems = fresh.map((b64, index) => ({
          url: 'data:image/png;base64,' + b64,
          filename: '新图-' + (index + 1) + '.png',
        }))
        return freshItems.concat(album)
      }, [savedFiles, result, saveDir])

      const btn = {
        padding: '5px 10px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 11,
        fontWeight: 600,
        fontFamily: 'inherit',
        cursor: 'pointer',
      }
      return h(
        'div',
        {
          className: props.night ? 'dshComfySurface-dark' : 'dshComfySurface-light',
          style: {
            display: 'flex',
            gap: 16,
            height: '100%',
            boxSizing: 'border-box',
            padding: 16,
            background: 'var(--dsw-alias-bg-base)',
            color: 'var(--dsw-alias-label-primary)',
            overflow: 'hidden',
          },
        },
        h(
          'div',
          {
            style: {
              width: 360,
              flex: 'none',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            },
          },
          // 表单单独滚动，页脚留在外面：按钮的发光不能被滚动容器裁剪。
          h(
            'div',
            {
              style: {
                flex: '1 1 auto',
                minHeight: 0,
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
                overflowY: 'auto',
                paddingRight: 2,
              },
            },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('button', { type: 'button', style: btn, onClick: props.onBack }, '返回'),
            h('div', { style: { fontSize: 14, fontWeight: 600 } }, '在线 API 出图'),
            h('span', { style: { flex: 1 } }),
            h(SurfaceThemeButton, { night: props.night, mode: props.themeMode, onClick: props.onTheme }),
          ),
          h(SegmentToggle, {
            options: [
              { value: 'openai', label: 'OpenAI 兼容' },
              { value: 'minimax', label: 'MiniMax' },
            ],
            value: provider,
            onChange: setProvider,
          }),
          h(SegmentToggle, {
            options: [
              { value: 't2i', label: '文生图' },
              { value: 'edit', label: '参考图编辑' },
            ],
            value: mode,
            onChange: setMode,
          }),
          mode === 'edit'
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '参考图'),
                imageList.length > 0
                  ? h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                      h(
                        'div',
                        { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
                        imageList.map((src, index) =>
                          h(
                            'div',
                            { key: index, style: { position: 'relative', width: 64, height: 64 } },
                            h('img', {
                              src,
                              alt: '',
                              title: '参考图 ' + (index + 1),
                              style: {
                                width: '100%',
                                height: '100%',
                                objectFit: 'cover',
                                borderRadius: 8,
                                border: '1px solid var(--dsw-alias-border-l2)',
                              },
                            }),
                            h(
                              'button',
                              {
                                type: 'button',
                                title: '移除这张',
                                onClick: () => removeImageAt(index),
                                style: {
                                  position: 'absolute',
                                  top: -6,
                                  right: -6,
                                  width: 18,
                                  height: 18,
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  padding: 0,
                                  borderRadius: '50%',
                                  border: '1px solid var(--dsw-alias-border-l2)',
                                  background: 'var(--dsw-alias-bg-base)',
                                  color: 'var(--dsw-alias-label-secondary)',
                                  fontSize: 11,
                                  lineHeight: 1,
                                  fontFamily: 'inherit',
                                  cursor: 'pointer',
                                },
                              },
                              '×',
                            ),
                          ),
                        ),
                        imageList.length < maxRefs
                          ? h(
                              'label',
                              {
                                title: '继续添加（最多 ' + maxRefs + ' 张）',
                                style: {
                                  width: 64,
                                  height: 64,
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  borderRadius: 8,
                                  border: '1px dashed var(--dsw-alias-border-l2)',
                                  background: 'var(--dsw-alias-bg-layer-1)',
                                  color: 'var(--dsw-alias-label-secondary)',
                                  cursor: 'pointer',
                                },
                              },
                              h('input', {
                                type: 'file',
                                accept: 'image/*',
                                multiple: true,
                                style: { display: 'none' },
                                onChange: pickImage,
                              }),
                              h('span', { style: { fontSize: 18, lineHeight: 1 } }, '+'),
                            )
                          : null,
                      ),
                      h(
                        'div',
                        { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                        h(
                          'span',
                          { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } },
                          imageList.length +
                            ' / ' +
                            maxRefs +
                            ' 张 · ' +
                            (provider === 'minimax' ? 'MiniMax 每次仅支持 1 张' : '会一起作为参考上传'),
                        ),
                        h('span', { style: { flex: 1 } }),
                        h(
                          'button',
                          {
                            type: 'button',
                            onClick: () => setImageList([]),
                            style: {
                              border: 0,
                              background: 'transparent',
                              padding: 0,
                              fontSize: 10,
                              color: 'var(--dsw-alias-label-secondary)',
                              fontFamily: 'inherit',
                              cursor: 'pointer',
                            },
                          },
                          '全部清除',
                        ),
                      ),
                    )
                  : h(
                      'label',
                      {
                        style: {
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: 6,
                          height: 96,
                          borderRadius: 10,
                          border: '1px dashed var(--dsw-alias-border-l2)',
                          background: 'var(--dsw-alias-bg-layer-1)',
                          cursor: 'pointer',
                          color: 'var(--dsw-alias-label-secondary)',
                          fontSize: 11,
                        },
                      },
                      h('input', {
                        type: 'file',
                        accept: 'image/*',
                        multiple: true,
                        style: { display: 'none' },
                        onChange: pickImage,
                      }),
                      h(Icon, { name: 'images', size: 18 }),
                      '选择参考图（可多选，最多 ' + maxRefs + ' 张）',
                    ),
                // 蒙版是 OpenAI 的能力，MiniMax 没有对应参数，换成它就直接不显示
                mode === 'edit' && imageList.length > 0 && provider !== 'minimax'
                  ? h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 } },
                      maskData
                        ? h('img', {
                            src: maskData,
                            alt: '',
                            title: '蒙版：透明处会被重画',
                            style: {
                              width: 40,
                              height: 40,
                              objectFit: 'contain',
                              borderRadius: 6,
                              border: '1px solid var(--dsw-alias-border-l2)',
                              background:
                                'repeating-conic-gradient(#00000014 0% 25%, transparent 0% 50%) 50% / 10px 10px',
                            },
                          })
                        : null,
                      h(
                        'button',
                        {
                          type: 'button',
                          onClick: () => setMaskPainterOpen(true),
                          title: '在参考图上直接涂出要重画的地方',
                          style: {
                            padding: '3px 8px',
                            borderRadius: 6,
                            border: '1px solid var(--dsw-alias-state-business-primary)',
                            background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent)',
                            color: 'var(--dsw-alias-state-business-primary)',
                            fontSize: 10,
                            fontFamily: 'inherit',
                            fontWeight: 600,
                            cursor: 'pointer',
                          },
                        },
                        '画蒙版',
                      ),
                      h(
                        'label',
                        {
                          style: { display: 'inline-flex', cursor: 'pointer' },
                          title: '上传一张与参考图同尺寸的 PNG，透明区域表示要修改的地方',
                        },
                        h('input', {
                          type: 'file',
                          accept: 'image/png,image/*',
                          style: { display: 'none' },
                          onChange: pickMask,
                        }),
                        h(
                          'span',
                          { style: { fontSize: 10, color: 'var(--dsw-alias-state-business-primary)' } },
                          maskData ? '更换蒙版' : '上传蒙版 PNG',
                        ),
                      ),
                      maskData
                        ? h(
                            'button',
                            {
                              type: 'button',
                              onClick: () => setMaskData(''),
                              style: {
                                border: 0,
                                background: 'transparent',
                                padding: 0,
                                fontSize: 10,
                                color: 'var(--dsw-alias-label-secondary)',
                                fontFamily: 'inherit',
                                cursor: 'pointer',
                              },
                            },
                            '清除蒙版',
                          )
                        : null,
                      h(
                        'span',
                        {
                          style: {
                            fontSize: 10,
                            color: 'var(--dsw-alias-label-secondary)',
                            lineHeight: 1.4,
                          },
                        },
                        maskData ? '透明处 = 重画区域' : '可选：只重画局部时用',
                      ),
                    )
                  : null,
              )
            : null,
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h(
                'span',
                { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                mode === 'edit' ? '修改要求' : 'Prompt',
              ),
              h('span', { style: { flex: 1 } }),
            ),
            h('textarea', {
              value: prompt,
              rows: 6,
              placeholder:
                mode === 'edit'
                  ? '描述怎么改这张参考图…'
                  : '描述要画的图…（也可以先写需求，点「AI 写/润色」）',
              style: Object.assign({}, field, { resize: 'vertical', lineHeight: 1.55 }),
              onChange: (event) => setPrompt(event.target.value),
            }),
            // 与本地文生图同一套：风格切换 + AI 写/润色（渐变橙红）+ 规则 + 对话 + 钉住。
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              h(SegmentToggle, {
                compact: true,
                style: { flex: 'none' },
                options: [
                  { value: 'tags', label: 'SD 标签' },
                  { value: 'natural', label: '自然语言' },
                ],
                value: promptStyle === 'tags' ? 'tags' : 'natural',
                onChange: setPromptStyle,
              }),
              h(
                'button',
                {
                  type: 'button',
                  disabled: aiBusy,
                  onClick: aiWrite,
                  title: 'AI 写 / 润色提示词',
                  className: 'dshComfyAiBtn',
                  style: {
                    flex: '1 1 auto',
                    minWidth: 0,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5,
                    padding: '6px 9px',
                    borderRadius: 8,
                    fontSize: 12,
                    fontWeight: 600,
                    fontFamily: 'inherit',
                    whiteSpace: 'nowrap',
                    cursor: aiBusy ? 'default' : 'pointer',
                  },
                },
                h(Icon, { name: 'sparkles', size: 12 }),
                aiBusy ? '生成中…' : 'AI 写/润色',
              ),
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => setRulesOpen(true),
                  title: '编辑提示词写作规则',
                  style: {
                    padding: '3px 8px',
                    borderRadius: 6,
                    border: '1px solid var(--dsw-alias-border-l2)',
                    background: 'transparent',
                    color: 'var(--dsw-alias-label-secondary)',
                    fontSize: 10,
                    fontFamily: 'inherit',
                    cursor: 'pointer',
                  },
                },
                '规则',
              ),
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => setHistoryOpen(true),
                  title: '查看提示词对话记录',
                  style: {
                    padding: '3px 8px',
                    borderRadius: 6,
                    border: '1px solid var(--dsw-alias-border-l2)',
                    background: 'transparent',
                    color: 'var(--dsw-alias-label-secondary)',
                    fontSize: 10,
                    fontFamily: 'inherit',
                    cursor: 'pointer',
                  },
                },
                '对话',
              ),
            ),
            h('textarea', {
              value: aiExtra,
              rows: 2,
              placeholder: '额外要求（可留空）：想让 AI 怎么改，例如更有电影感、补充材质细节',
              style: Object.assign({}, field, { resize: 'vertical', lineHeight: 1.5 }),
              onChange: (event) => setAiExtra(event.target.value),
            }),
            aiError
              ? h('div', { style: { fontSize: 10, color: 'var(--dsw-alias-state-error-primary)' } }, aiError)
              : null,
          ),
          provider === 'minimax'
            ? h(
                'div',
                { style: { display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8 } },
                h(
                  'label',
                  { style: label },
                  '宽高比',
                  h(Dropdown, {
                    title: '宽高比',
                    value: aspectRatio,
                    options: ['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16', '21:9'].map((option) => ({
                      value: option,
                      label: labelOf('aspect', option),
                    })),
                    onPick: setAspectRatio,
                    dark: props.night,
                    menuMinWidth: 120,
                    triggerStyle: pickerBox,
                  }),
                ),
                h(
                  'label',
                  { style: label },
                  '数量（1-9）',
                  h('input', {
                    type: 'number',
                    min: 1,
                    max: 9,
                    value: count,
                    style: field,
                    onChange: (event) => {
                      const next = Math.min(Math.max(1, Math.trunc(Number(event.target.value) || 1)), 9)
                      setCount(next)
                    },
                  }),
                ),
                h(
                  'label',
                  { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                  h('input', {
                    type: 'checkbox',
                    checked: Boolean(promptOptimizer),
                    onChange: (event) => setPromptOptimizer(event.target.checked),
                  }),
                  'prompt_optimizer（自动优化提示词）',
                ),
              )
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
                  h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '尺寸'),
                  h(Dropdown, {
                    title: '尺寸',
                    value: sizeMode === 'custom' ? 'custom' : size,
                    options: ['1024x1024', '1536x1024', '1024x1536', 'auto', 'custom'].map((option) => ({
                      value: option,
                      label: labelOf('size', option),
                    })),
                    onPick: (value) => {
                      if (value === 'custom') {
                        setSizeMode('custom')
                        seedCustomSize()
                      } else {
                        setSizeMode('preset')
                        setSize(value)
                      }
                    },
                    dark: props.night,
                    menuMinWidth: 200,
                    triggerStyle: pickerBox,
                  }),
                  sizeMode === 'custom'
                    ? h(
                        'div',
                        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                        h(
                          'div',
                          { style: { display: 'flex', flexWrap: 'wrap', gap: 4 } },
                          SIZE_ASPECTS.map(([key, text]) =>
                            h(
                              'button',
                              {
                                key,
                                type: 'button',
                                className: 'dshComfyChip',
                                'data-on': (sizeAspect || 'free') === key ? '1' : null,
                                title: key === 'free' ? '宽高各自独立' : '锁定 ' + key + '：改一边，另一边自动跟着变',
                                onClick: () => pickSizeAspect(key),
                              },
                              text,
                            ),
                          ),
                        ),
                        h(
                          'div',
                          { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 } },
                          h('input', {
                            type: 'number',
                            min: SIZE_MIN,
                            max: SIZE_MAX,
                            step: 16,
                            value: customW,
                            placeholder: '宽',
                            style: Object.assign({}, field, { width: 84 }),
                            onChange: (event) => editCustom('w', event.target.value),
                            onBlur: () => settleCustom('w'),
                          }),
                          h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } }, '×'),
                          h('input', {
                            type: 'number',
                            min: SIZE_MIN,
                            max: SIZE_MAX,
                            step: 16,
                            value: customH,
                            placeholder: '高',
                            style: Object.assign({}, field, { width: 84 }),
                            onChange: (event) => editCustom('h', event.target.value),
                            onBlur: () => settleCustom('h'),
                          }),
                          h(
                            'span',
                            {
                              style: {
                                fontSize: 10,
                                lineHeight: 1.4,
                                color: sizeIssue
                                  ? 'var(--dsw-alias-state-error-primary)'
                                  : 'var(--dsw-alias-label-secondary)',
                              },
                            },
                            sizeIssue || '16 的倍数 · ' + (aspectValue ? sizeAspect + ' 已锁定' : '1:3~3:1'),
                          ),
                        ),
                      )
                    : null,
                ),
                h(
                  'div',
                  { style: { display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8 } },
                  h(
                    'label',
                    { style: label },
                    '质量',
                    h(Dropdown, {
                      title: '质量',
                      value: quality,
                      options: ['auto', 'low', 'medium', 'high', 'xhigh'].map((option) => ({
                        value: option,
                        label: labelOf('quality', option),
                      })),
                      onPick: setQuality,
                      dark: props.night,
                      menuMinWidth: 140,
                      triggerStyle: pickerBox,
                    }),
                  ),
                  h(
                    'label',
                    { style: label },
                    '背景',
                    h(Dropdown, {
                      title: '背景',
                      value: background,
                      options: ['auto', 'opaque', 'transparent'].map((option) => ({
                        value: option,
                        label: labelOf('background', option),
                      })),
                      onPick: setBackground,
                      dark: props.night,
                      menuMinWidth: 140,
                      triggerStyle: pickerBox,
                    }),
                  ),
                  h(
                    'label',
                    { style: label },
                    '格式',
                    h(Dropdown, {
                      title: '格式',
                      value: outputFormat,
                      options: ['png', 'jpeg', 'webp'].map((option) => ({
                        value: option,
                        label: labelOf('format', option),
                      })),
                      onPick: setOutputFormat,
                      dark: props.night,
                      menuMinWidth: 140,
                      triggerStyle: pickerBox,
                    }),
                  ),
                  h(
                    'label',
                    { style: label },
                    '数量',
                    h('input', {
                      type: 'number',
                      min: 1,
                      max: 4,
                      value: count,
                      style: field,
                      onChange: (event) => {
                        const next = Math.min(Math.max(1, Math.trunc(Number(event.target.value) || 1)), 4)
                        setCount(next)
                      },
                    }),
                  ),
                ),
              ),
          h(
            'div',
            {
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                paddingTop: 8,
                borderTop: '1px solid var(--dsw-alias-border-l1)',
              },
            },
            h('div', { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } }, '接口设置'),
            // 多站点：每个配置独立保存端点与 key，切换站点等于换一套凭据。
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '站点'),
              h('span', { style: { flex: 1 } }),
              h(
                'button',
                {
                  type: 'button',
                  title: '新增一个站点配置',
                  onClick: addProfile,
                  style: {
                    padding: '2px 8px',
                    minHeight: 24,
                    borderRadius: 6,
                    border: '1px solid var(--dsw-alias-border-l2)',
                    background: 'var(--dsw-alias-bg-layer-2)',
                    color: 'var(--dsw-alias-label-secondary)',
                    fontSize: 10,
                    fontFamily: 'inherit',
                    cursor: 'pointer',
                  },
                },
                '新增',
              ),
              h(
                'button',
                {
                  type: 'button',
                  title: profileEditOpen ? '收起详情' : '展开名称 / 端点 / API Key',
                  onClick: () => setProfileEditOpen(!profileEditOpen),
                  style: {
                    padding: '2px 8px',
                    minHeight: 24,
                    borderRadius: 6,
                    border: '1px solid var(--dsw-alias-border-l2)',
                    background: profileEditOpen ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
                    color: 'var(--dsw-alias-label-secondary)',
                    fontSize: 10,
                    fontFamily: 'inherit',
                    cursor: 'pointer',
                  },
                },
                profileEditOpen ? '收起' : '修改',
              ),
              h(
                'button',
                {
                  type: 'button',
                  title: profileList.length > 1 ? '删除当前站点配置' : '至少保留一个配置',
                  disabled: profileList.length <= 1,
                  onClick: removeProfile,
                  style: {
                    padding: '2px 8px',
                    minHeight: 24,
                    borderRadius: 6,
                    border: '1px solid var(--dsw-alias-border-l2)',
                    background: 'var(--dsw-alias-bg-layer-2)',
                    color: 'var(--dsw-alias-label-secondary)',
                    fontSize: 10,
                    fontFamily: 'inherit',
                    cursor: profileList.length > 1 ? 'pointer' : 'not-allowed',
                    opacity: profileList.length > 1 ? 1 : 0.45,
                  },
                },
                '删除',
              ),
            ),
            h(Dropdown, {
              title: '选择站点配置',
              value: activeProfile ? activeProfile.id : '',
              options: profileList.map((item, index) => ({
                value: item.id,
                label: item.name || '站点 ' + (index + 1),
              })),
              onPick: (id) => setActiveProfileId(id),
              dark: props.night,
              menuMinWidth: 200,
              triggerStyle: pickerBox,
            }),
            profileEditOpen
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h(
                'label',
                { style: label },
                '名称',
                h('input', {
                  value: activeProfile ? activeProfile.name || '' : '',
                  placeholder: '例如 quickrouter',
                  style: field,
                  onChange: (event) => renameProfile(event.target.value),
                }),
              ),
              h(
                'label',
                { style: label },
                '端点',
                h('input', {
                  value: endpoint,
                  placeholder: provider === 'minimax' ? 'https://api.minimax.cn/v1' : 'https://api.quickrouter.ai/v1',
                  style: field,
                  onChange: (event) => setEndpoint(event.target.value),
                }),
              ),
              h(
                'label',
                { style: label },
                h(
                  'span',
                  { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                  'API Key（只存本机' + (apiKey ? ' · 末 4 位 ' + apiKey.slice(-4) : '') + '）',
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => setKeyVisible(!keyVisible),
                      style: {
                        border: 0,
                        background: 'transparent',
                        padding: 0,
                        fontSize: 10,
                        color: 'var(--dsw-alias-state-business-primary)',
                        fontFamily: 'inherit',
                        cursor: 'pointer',
                      },
                    },
                    keyVisible ? '隐藏' : '显示',
                  ),
                ),
                h('input', {
                  type: keyVisible ? 'text' : 'password',
                  value: apiKey,
                  placeholder: '填写你的 key（sk- 开头）',
                  style: field,
                  onChange: (event) => setApiKey(event.target.value),
                }),
              ),
                )
              : null,
            // 代理：收起成一行状态 + 按钮，细节在弹窗里（含系统代理读取与连通测试）。
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '代理'),
              h(
                'span',
                {
                  style: {
                    flex: 1,
                    fontSize: 10,
                    color: 'var(--dsw-alias-label-secondary)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  },
                },
                (proxyOn ? '开' : '关') + ' · ' + proxyUrl + (proxyVia ? ' · 上次' + proxyVia : ''),
              ),
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => setProxyOpen(true),
                  style: {
                    padding: '2px 8px',
                    minHeight: 24,
                    borderRadius: 6,
                    border: '1px solid var(--dsw-alias-border-l2)',
                    background: 'var(--dsw-alias-bg-layer-2)',
                    color: 'var(--dsw-alias-label-secondary)',
                    fontSize: 10,
                    fontFamily: 'inherit',
                    cursor: 'pointer',
                  },
                },
                '设置',
              ),
            ),
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '模型'),
                modelOptions.length > 0
                  ? h(
                      'span',
                      {
                        style: {
                          fontSize: 10,
                          color: 'var(--dsw-alias-label-secondary)',
                          whiteSpace: 'nowrap',
                        },
                      },
                      modelOptions.length + ' 个' + (cacheLabel ? ' · 更新于 ' + cacheLabel : ''),
                    )
                  : null,
                h('span', { style: { flex: 1 } }),
                provider === 'minimax'
                  ? null
                  : h(
                  'button',
                  {
                    type: 'button',
                    disabled: modelsBusy,
                    onClick: fetchModels,
                    style: {
                      padding: '2px 7px',
                      minHeight: 24,
                      borderRadius: 6,
                      border: '1px solid var(--dsw-alias-border-l2)',
                      background: 'var(--dsw-alias-bg-layer-2)',
                      color: 'var(--dsw-alias-label-secondary)',
                      fontSize: 10,
                      fontFamily: 'inherit',
                      cursor: modelsBusy ? 'default' : 'pointer',
                      opacity: modelsBusy ? 0.6 : 1,
                    },
                  },
                  modelsBusy ? '获取中…' : '获取列表',
                ),
              ),
              // 自绘下拉：原生 datalist 会按输入框当前值过滤候选项，只显示一条，
              // 看着像"列表载入失败"。有候选时用 Dropdown，没有候选（还没取过列表）
              // 时退回文本框，保证任何情况下都能手填模型名。
              modelOptions.length > 0
                ? h(Dropdown, {
                    title: '模型（' + modelOptions.length + ' 个可选）',
                    menuPlacement: 'up',
                    placeholder: model || (provider === 'minimax' ? 'image-01' : '选择模型'),
                    value: model || '',
                    options: (modelOptions.indexOf(model) >= 0 ? modelOptions : [model, ...modelOptions])
                      .filter(Boolean)
                      .map((item) => ({ value: item, label: item })),
                    onPick: (value) => setModel(value),
                    dark: props.night,
                    menuMinWidth: 260,
                    menuAlign: 'right',
                    triggerStyle: {
                      minHeight: 0,
                      boxSizing: 'border-box',
                      padding: '7px 10px',
                      borderRadius: 9,
                      fontSize: 12,
                      fontFamily: 'inherit',
                      background: 'var(--dsw-alias-bg-layer-1)',
                      color: 'var(--dsw-alias-label-primary)',
                      border: '1px solid var(--dsw-alias-border-l2)',
                    },
                  })
                : h('input', {
                    value: model || '',
                    placeholder: provider === 'minimax' ? 'image-01' : 'gpt-image-2.5-flare-c',
                    style: field,
                    onChange: (event) => setModel(event.target.value),
                  }),
              modelsError
                ? h('div', { style: { fontSize: 10, color: 'var(--dsw-alias-state-error-primary)' } }, modelsError)
                : null,
            ),
          ),
          ),
          h(
            'div',
            {
              style: {
                marginTop: 8,
                paddingTop: 8,
                borderTop: '1px solid var(--dsw-alias-border-l1)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              },
            },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6 } },
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '保存目录'),
              h('span', { style: { flex: 1 } }),
              h('button', { type: 'button', style: btn, onClick: () => setPickerOpen(true) }, '选择目录'),
            ),
            saveDir
              ? h(
                  'div',
                  {
                    style: {
                      fontSize: 10,
                      color: 'var(--dsw-alias-label-secondary)',
                      wordBreak: 'break-all',
                      lineHeight: 1.5,
                    },
                  },
                  saveDir,
                )
              : h(
                  'div',
                  {
                    style: {
                      fontSize: 11,
                      fontWeight: 600,
                      color: 'var(--dsw-alias-state-warn-primary)',
                    },
                  },
                  '请先设置保存目录（生成的图会存到这里）',
                ),
          ),
          h(
            'button',
            {
              type: 'button',
              disabled: busy,
              onClick: generate,
              className: 'dshComfyLift dshComfyGenBtn',
              'data-busy': busy ? '1' : null,
              style: {
                flex: 'none',
                boxSizing: 'border-box',
                padding: '10px 14px',
                borderRadius: 10,
                background: 'var(--dsw-alias-state-business-primary)',
                color: 'var(--dshcomfy-on-brand, #ffffff)',
                fontSize: 12,
                fontWeight: 600,
                fontFamily: 'inherit',
                cursor: busy ? 'default' : 'pointer',
                '--dshComfyGlow': busy ? 'rgba(255, 106, 61, 0.42)' : 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 40%, transparent)',
              },
            },
            busy
              ? h(JobClock, { since: jobSince, label: '生成中', tone: 'onButton' })
              : '生成',
          ),
          proxyOpen
            ? h(
                'div',
                {
                  style: {
                    position: 'fixed',
                    inset: 0,
                    zIndex: 1300,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: 'rgba(0, 0, 0, 0.55)',
                    backdropFilter: 'blur(2px)',
                    animation: 'dshComfyOverlayIn 160ms ease-out both',
                  },
                  onClick: (event) => {
                    if (event.target === event.currentTarget) setProxyOpen(false)
                  },
                },
                h(
                  'div',
                  {
                    style: {
                      width: 380,
                      maxWidth: 'calc(100vw - 40px)',
                      display: 'flex',
                      flexDirection: 'column',
                      borderRadius: 14,
                      border: '1px solid var(--dsw-alias-border-l2)',
                      background: 'var(--dsw-alias-bg-base)',
                      color: 'var(--dsw-alias-label-primary)',
                      boxShadow: '0 24px 70px rgba(0, 0, 0, 0.42)',
                      overflow: 'hidden',
                      animation: 'dshComfyPanelIn 180ms cubic-bezier(.23, 1, .32, 1) both',
                    },
                  },
                  h(
                    'div',
                    {
                      style: {
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: '10px 14px',
                        borderBottom: '1px solid var(--dsw-alias-border-l2)',
                      },
                    },
                    h('span', { style: { fontSize: 12, fontWeight: 600 } }, '代理'),
                    h('span', { style: { flex: 1 } }),
                    h(
                      'button',
                      {
                        type: 'button',
                        onClick: () => setProxyOpen(false),
                        style: {
                          padding: '4px 10px',
                          borderRadius: 7,
                          border: '1px solid var(--dsw-alias-border-l2)',
                          background: 'transparent',
                          color: 'var(--dsw-alias-label-secondary)',
                          fontSize: 11,
                          fontFamily: 'inherit',
                          cursor: 'pointer',
                        },
                      },
                      '完成',
                    ),
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 9, padding: '12px 14px' } },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                      h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '走代理'),
                      h('span', { style: { flex: 1 } }),
                      h(
                        'button',
                        {
                          type: 'button',
                          onClick: () => setProxyOn(!proxyOn),
                          style: {
                            padding: '3px 12px',
                            borderRadius: 7,
                            border: '1px solid ' + (proxyOn ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-border-l2)'),
                            background: proxyOn ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-bg-layer-2)',
                            color: proxyOn ? '#ffffff' : 'var(--dsw-alias-label-secondary)',
                            fontSize: 11,
                            fontFamily: 'inherit',
                            cursor: 'pointer',
                          },
                        },
                        proxyOn ? '开' : '关',
                      ),
                    ),
                    h('input', {
                      value: proxyUrl,
                      placeholder: 'http://127.0.0.1:7989',
                      disabled: !proxyOn,
                      style: Object.assign({}, field, proxyOn ? null : { opacity: 0.55 }),
                      onChange: (event) => setProxyUrl(event.target.value),
                    }),
                    h(
                      'div',
                      { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } },
                      '已保存：' + (proxyEntry.url || '（默认值）'),
                    ),
                    h(
                      'div',
                      { style: { display: 'flex', gap: 6 } },
                      h(
                        'button',
                        {
                          type: 'button',
                          onClick: readSystemProxy,
                          style: {
                            flex: 1,
                            padding: '5px 8px',
                            borderRadius: 7,
                            border: '1px solid var(--dsw-alias-border-l2)',
                            background: 'var(--dsw-alias-bg-layer-1)',
                            color: 'var(--dsw-alias-label-primary)',
                            fontSize: 11,
                            fontFamily: 'inherit',
                            cursor: 'pointer',
                          },
                        },
                        '自动检测',
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          onClick: testProxy,
                          style: {
                            flex: 1,
                            padding: '5px 8px',
                            borderRadius: 7,
                            border: '1px solid var(--dsw-alias-border-l2)',
                            background: 'var(--dsw-alias-bg-layer-1)',
                            color: 'var(--dsw-alias-label-primary)',
                            fontSize: 11,
                            fontFamily: 'inherit',
                            cursor: 'pointer',
                          },
                        },
                        '测试连通',
                      ),
                    ),
                    proxyTest
                      ? h(
                          'div',
                          {
                            style: {
                              fontSize: 10,
                              lineHeight: 1.5,
                              color: proxyTest.busy
                                ? 'var(--dsw-alias-label-secondary)'
                                : proxyTest.ok
                                  ? '#22c55e'
                                  : 'var(--dsw-alias-state-error-primary)',
                            },
                          },
                          proxyTest.text,
                        )
                      : null,
                    h(
                      'div',
                      { style: { fontSize: 10, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' } },
                      '宿主进程的 fetch 不读系统代理，所以境外端点要在这里显式打开；本机 ComfyUI 的请求始终直连。',
                    ),
                  ),
                ),
              )
            : null,
          h(DirectoryPicker, {
            open: pickerOpen,
            title: '选择保存目录',
            startPath: saveDir || '',
            onPick: (path) => {
              setSaveDir(path)
              setPickerOpen(false)
            },
            onClose: () => setPickerOpen(false),
          }),
        h(MaskPainterDialog, {
          open: maskPainterOpen,
          imageUrl: imageData,
          initialMask: maskData,
          onClose: () => setMaskPainterOpen(false),
          onDone: (next) => {
            setMaskData(next || '')
            setMaskPainterOpen(false)
          },
        }),
        h(PromptRulesDialog, { open: rulesOpen, onClose: () => setRulesOpen(false) }),
          h(PromptHistoryDialog, { open: historyOpen, onClose: () => setHistoryOpen(false) }),
          error || job.error
            ? h(
                'div',
                { style: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary)', lineHeight: 1.5 } },
                error || job.error,
              )
            : null,
        ),
        h(
          'div',
          {
            style: {
              flex: 1,
              minWidth: 0,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 10,
              padding: 16,
              borderRadius: 14,
              border: '1px solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-layer-1)',
              overflow: 'auto',
            },
          },
          stageImages.length > 0
            ? h(
                'div',
                {
                  style: {
                    flex: 1,
                    minWidth: 0,
                    position: 'relative',
                    display: 'flex',
                    borderRadius: 14,
                    border: '1px solid var(--dsw-alias-border-l2)',
                    overflow: 'hidden',
                  },
                },
                // 生成中的浮卡：与侧边栏相册那条同款（脉动点 + 文案 + 秒数），
                // 流式中间图直接显示在卡片里，越到后面越清晰。
                busy
                  ? h(
                      'div',
                      {
                        style: {
                          position: 'absolute',
                          top: 12,
                          left: 12,
                          zIndex: 8,
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          maxWidth: 'calc(100% - 24px)',
                          padding: '6px 10px',
                          borderRadius: 10,
                          border: '1px solid var(--dsw-alias-border-l2)',
                          background: 'var(--dsw-alias-bg-base)',
                          boxShadow: '0 10px 26px rgba(0, 0, 0, 0.32)',
                          animation: 'dshComfyPanelIn 180ms cubic-bezier(.23, 1, .32, 1) both',
                        },
                      },
                      h(JobClock, {
                        since: jobSince,
                        label: '正在生成',
                        detail: remoteProgress
                          ? '中间图 ' + (remoteProgress.index + 1) + '/' + count
                          : '等待第一张…',
                      }),
                      remoteProgress
                        ? h('img', {
                            src: 'data:image/png;base64,' + remoteProgress.b64,
                            alt: '',
                            title: '第 ' + (remoteProgress.index + 1) + ' 张中间图',
                            style: {
                              width: 64,
                              height: 64,
                              borderRadius: 6,
                              objectFit: 'cover',
                              border: '1px solid var(--dsw-alias-border-l2)',
                              flex: 'none',
                              animation: 'dshComfyViewerFadeIn 180ms ease-out both',
                            },
                          })
                        : null,
                    )
                  : null,
                h(ImageViewer, {
                  // 和本地文生图同一套嵌入式查看器：选中的大图 + 未选中的缩略图条。
                  // 新图落盘后列表首位会变，用首个文件名当 key：重挂载即自动切到新图。
                  key: 'remote-' + (stageImages[0] ? stageImages[0].filename : 'none') + '-' + stageImages.length,
                  embedded: true,
                  theme: props.night ? 'dark' : 'light',
                  images: stageImages,
                  startIndex: 0,
                  filename: stageImages[0] ? stageImages[0].filename : '',
                  onClose: () => {},
                }),
              )
            : h(
                'div',
                {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: 8,
                    color: 'var(--dsw-alias-label-secondary)',
                  },
                },
                h(Icon, { name: 'images', size: 34 }),
                busy
                  ? h(JobClock, {
                      since: jobSince,
                      label: '正在生成',
                      detail: remoteProgress ? '中间图 ' + (remoteProgress.index + 1) + '/' + count : '',
                    })
                  : h('div', { style: { fontSize: 12 } }, saveDir ? '这个目录里还没有图' : '先在左侧选择保存目录'),
                savedError
                  ? h(
                      'div',
                      { style: { fontSize: 10, color: 'var(--dsw-alias-state-error-primary)', maxWidth: 320, textAlign: 'center', lineHeight: 1.5 } },
                      '相册读取失败：' + savedError + (savedError.includes('fetch failed') ? '（ComfyUI 可能没启动）' : ''),
                    )
                  : null,
              )
        ),
      )
    }

    /** Plain text-to-image for non-MOSS DiT models (UNETLoader + CLIPLoader + KSampler). */
    function LocalText2ImgPanel(props) {
      ensureWorkbenchStyle()
      ensureJobStyle()
      const [prompt, setPrompt] = usePref('t2iPrompt')
      const [negative, setNegative] = usePref('t2iNegative')
      const [models, setModels] = usePref('t2iModels')
      const [clipType, setClipType] = usePref('t2iClipType')
      const [size, setSize] = usePref('t2iSize')
      const [scale, setScale] = usePref('t2iScale')
      // What the AI is told on top of the prompt next to it; empty means "only
      // rewrite what is written there", the behaviour before this box existed.
      const [aiExtra, setAiExtra] = useState('')
      const [sampling, setSampling] = usePref('t2iSampling')
      const [meta, setMeta] = usePref('t2iMeta')
      const [promptStyle, setPromptStyle] = usePref('t2iPromptStyle')
      // Pinned quality prefix: joined onto what is submitted, never onto the
      // prompt box itself.
      const [pinPositive, setPinPositive] = usePref('t2iPinPositive')
      const [pinNegative, setPinNegative] = usePref('t2iPinNegative')
      const [pinEnabled, setPinEnabled] = usePref('t2iPinEnabled')
      const [pinOpen, setPinOpen] = useState(false)
      const pinSet = Boolean(String(pinPositive || '').trim() || String(pinNegative || '').trim())
      const pinActive = pinSet && pinEnabled !== false
      // Seed mode is stored with the sampling settings so the request carries it
      // and the choice survives a reload, the same way the canvas does it.
      const randomSeed = Boolean(sampling && sampling.seedMode === 'random')
      const [aiBusy, setAiBusy] = useState(false)
      const [aiError, setAiError] = useState('')
      const [rulesOpen, setRulesOpen] = useState(false)
      const [modelsOpen, setModelsOpen] = useState(false)
      const [loraOpen, setLoraOpen] = useState(false)
      const [samplerOptions, setSamplerOptions] = useState(null)
      const [promptWriteSystemTags] = usePref('promptWriteSystemTags')
      const [promptWriteSystemNatural] = usePref('promptWriteSystemNatural')
      const [promptHistory, setPromptHistory] = usePref('promptWriteHistory')
      const [promptWriteProvider] = usePref('promptWriteProvider')
      const [promptWriteModel] = usePref('promptWriteModel')
      const [promptWriteEffort] = usePref('promptWriteEffort')
      const [historyOpen, setHistoryOpen] = useState(false)
      const [fileMeta, setFileMeta] = useState({})
      const startedRef = useRef(0)
      const [options, setOptions] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [status, setStatus] = useState('')
      const [gallery, setGallery] = useState([])
      // 保存子目录：留空就用 ComfyUI 默认输出目录；填了就落到 output/<子目录>/ 下。
      const [saveSubdir, setSaveSubdir] = usePref('t2iSaveSubdir')
      // 文件名前缀：ComfyUI 会在它后面自动接序号，例如 角色A_00001_.png
      const [saveName, setSaveName] = usePref('t2iSaveName')
      // 舞台相册的过滤：默认列全部，开启后只列保存目录
      const [onlySaveDirRaw, setOnlySaveDir] = usePref('t2iGalleryOnlySaveDir')
      const onlySaveDir = Boolean(onlySaveDirRaw) && Boolean(String(saveSubdir || '').trim())
      const [selected, setSelected] = useState('')
      const [jobId, setJobId] = useState('')
      // The same SSE tracker the album and the canvas use: ComfyUI's progress and
      // executed frames are what turn "已提交" into real numbers and a filename.
      const [job, setJob] = useState(() => jobStore.get())
      const [jobClock, setJobClock] = useState(() => Date.now())
      const [viewerOpen, setViewerOpen] = useState(false)
      const [viewerIndex, setViewerIndex] = useState(0)
      useEffect(() => {
        let alive = true
        fetch('/plugin/comfy-canvas/model-options', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (alive && data && data.ok) setOptions(data)
          })
          .catch(() => {})
        return () => {
          alive = false
        }
      }, [])
      // 采样器 / 调度器的候选值来自 ComfyUI 本身，避免手打进一个服务端不认的值。
      useEffect(() => {
        let alive = true
        fetch('/plugin/comfy-status/sampler-options', { cache: 'no-store' })
          .then((res) => (res.ok ? res.json() : null))
          .then((data) => {
            if (alive && data && Array.isArray(data.samplers)) setSamplerOptions(data)
          })
          .catch(() => {
            // 拿不到列表时下拉仍会带上当前值（见 samplerChoices）
          })
        return () => {
          alive = false
        }
      }, [])
      const applyGallery = (files) => {
        setGallery(files)
        setSelected((current) => {
          if (current && files.some((file) => file.name === current)) return current
          return files.length > 0 ? files[0].name : ''
        })
      }
      const refreshGallery = () => {
        const sub = onlySaveDir ? String(saveSubdir || '').trim() : ''
        const url = '/plugin/comfy-status/outputs' + (sub ? '?sub=' + encodeURIComponent(sub) : '')
        fetch(url, { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (data && data.ok) applyGallery(Array.isArray(data.files) ? data.files.slice(0, 24) : [])
          })
          .catch(() => {})
      }
      useEffect(() => {
        // 换保存位置或切换过滤后都要重新列，否则相册还是旧的内容
        refreshGallery()
      }, [saveSubdir, onlySaveDir])
      // Read the embedded ComfyUI parameters for the selected file (the same
      // endpoint the album viewer uses).
      useEffect(() => {
        if (!selected || fileMeta[selected]) return undefined
        let alive = true
        const pickedFile = gallery.find((file) => file.name === selected) || null
        const subOfPicked = pickedFile && pickedFile.sub ? pickedFile.sub : String(saveSubdir || '').trim()
        fetch(
          '/plugin/comfy-status/output-meta?filename=' +
            encodeURIComponent(selected) +
            (subOfPicked ? '&sub=' + encodeURIComponent(subOfPicked) : ''),
          { cache: 'no-store' },
        )
          .then((res) => res.json())
          .then((data) => {
            if (!alive || !data || !data.ok) return
            setFileMeta((prev) => Object.assign({}, prev, { [selected]: data.meta || {} }))
          })
          .catch(() => {})
        return () => {
          alive = false
        }
      }, [selected, fileMeta])
      // One subscription drives the status strip: queued/running show the spinner
      // and progress, done refreshes the gallery and selects the finished file,
      // error says what happened. This is the same tracker the album viewer and
      // the canvas use, fed by ComfyUI's own events over SSE.
      useEffect(() => jobStore.subscribe(() => setJob(jobStore.get())), [])
      const jobActive =
        job !== null && jobId !== '' && job.id === jobId && (job.status === 'queued' || job.status === 'running')
      useEffect(() => {
        if (!jobActive) return undefined
        setJobClock(Date.now())
        const timer = setInterval(() => setJobClock(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [jobActive])
      const jobElapsed = jobActive && job ? Math.max(0, Math.round((jobClock - (job.at || jobClock)) / 1000)) : 0
      // The overlay stays mounted for one exit animation after the job ends; a
      // purely derived condition would unmount it before the fade could run.
      const [overlayShown, setOverlayShown] = useState(false)
      const [overlayClosing, setOverlayClosing] = useState(false)
      useEffect(() => {
        if (jobActive) {
          setOverlayClosing(false)
          setOverlayShown(true)
          return undefined
        }
        if (!overlayShown) return undefined
        setOverlayClosing(true)
        const timer = setTimeout(() => {
          setOverlayShown(false)
          setOverlayClosing(false)
        }, 140)
        return () => clearTimeout(timer)
        // Overlay visibility follows the job; overlayShown is read, not watched.
      }, [jobActive])
      // Settle once per job status change. The folder is re-read here instead of
      // being polled while it runs: the tracker already knows when it ended.
      const settledRef = useRef('')
      useEffect(() => {
        if (!job || jobId === '' || job.id !== jobId) return
        if (job.status !== 'done' && job.status !== 'error') return
        const stamp = job.id + ':' + job.status
        if (settledRef.current === stamp) return
        settledRef.current = stamp
        setBusy(false)
        if (job.status === 'error') {
          setStatus(job.message || '生成失败')
          return
        }
        const elapsed = startedRef.current > 0 ? Math.max(1, Math.round((Date.now() - startedRef.current) / 1000)) : 0
        setStatus('已生成：' + (job.filename || '完成'))
        fetch('/plugin/comfy-status/outputs', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!data || !data.ok) return
            const files = Array.isArray(data.files) ? data.files : []
            setGallery(files.slice(0, 24))
            // Prefer the file the tracker named; fall back to the newest listing
            // entry when the save landed in a subfolder the flat listing misses.
            const target = (job.filename && files.find((file) => file.name === job.filename)) || files[0]
            if (!target) return
            setSelected(target.name)
            // Name the file the listing actually resolved, so the line still reads
            // right when the tracker could not name it (subfolder output).
            setStatus('已生成：' + target.name)
            setMeta(
              Object.assign({}, meta || {}, {
                [target.name]: {
                  model: (models && models.unet) || '',
                  width: outputSize.width,
                  height: outputSize.height,
                  steps: (sampling && sampling.steps) || 20,
                  cfg: sampling && sampling.cfg !== undefined ? sampling.cfg : 1,
                  sampler: (sampling && sampling.sampler) || 'euler',
                  scheduler: (sampling && sampling.scheduler) || 'simple',
                  seed: sampling && sampling.seed !== undefined ? sampling.seed : 0,
                  seconds: elapsed,
                },
              }),
            )
          })
          .catch(() => {})
      }, [job, jobId])
      const step = (delta) => {
        if (gallery.length === 0) return
        const index = gallery.findIndex((file) => file.name === selected)
        const next = ((index < 0 ? 0 : index) + delta + gallery.length) % gallery.length
        setSelected(gallery[next].name)
      }
      useEffect(() => {
        const onKey = (event) => {
          const target = event.target
          if (target && /^(input|textarea|select)$/i.test(target.tagName || '')) return
          if (event.key === 'ArrowLeft') {
            event.preventDefault()
            step(-1)
          }
          if (event.key === 'ArrowRight') {
            event.preventDefault()
            step(1)
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [gallery, selected])
      const aiWrite = async () => {
        if (aiBusy) return
        const instruction = aiExtra.trim()
        if (!String(prompt).trim() && !instruction) {
          setAiError('先写下提示词，或填一句额外要求')
          return
        }
        setAiBusy(true)
        setAiError('')
        try {
          const res = await fetch('/plugin/comfy-canvas/prompt-write', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              current: prompt,
              // The extra box is the instruction; empty keeps the old behaviour,
              // where the prompt is both what is rewritten and what is asked for.
              instruction: instruction || prompt,
              targetModel: (models && models.unet) || '',
              style: promptStyle,
              system: promptStyle === 'tags' ? promptWriteSystemTags : promptWriteSystemNatural,
              provider: promptWriteProvider || undefined,
              model: promptWriteModel || undefined,
              effort: promptWriteEffort,
            }),
          })
          const data = await res.json().catch(() => null)
          if (!data || !data.ok) throw new Error((data && data.error) || '请求失败')
          const output = data.text || ''
          setPrompt(output)
          setPromptHistory(
            [{ ts: Date.now(), style: promptStyle, input: prompt, output }]
              .concat(Array.isArray(promptHistory) ? promptHistory : [])
              .slice(0, 50),
          )
        } catch (err) {
          setAiError(String((err && err.message) || err))
        } finally {
          setAiBusy(false)
        }
      }
      const generate = async () => {
        if (!String(prompt).trim()) {
          setError('先写 prompt')
          return
        }
        // 三个模型没选全就提交，ComfyUI 只会回一句「prompt_outputs_failed_validation」，
        // 看不出是缺模型；这里先拦下来，把缺的项直接说出来。
        const missingModels = [
          ['unet', 'UNET'],
          ['clip', 'CLIP'],
          ['vae', 'VAE'],
        ]
          .filter(([key]) => !(models && typeof models[key] === 'string' && models[key].trim()))
          .map(([, label]) => label)
        if (missingModels.length > 0) {
          setError('先在「模型」里选择 ' + missingModels.join(' / '))
          setModelsOpen(true)
          return
        }
        // Random mode: a fresh seed per submission, written back so the field
        // shows the seed that was actually used.
        let submittedSampling = sampling || {}
        if (randomSeed) {
          submittedSampling = Object.assign({}, submittedSampling, { seed: Math.floor(Math.random() * 1e15) })
          setSampling(submittedSampling)
        }
        setBusy(true)
        setError('')
        setStatus('')
        setJobId('')
        startedRef.current = Date.now()
        try {
          const res = await fetch('/plugin/comfy-canvas/text2img', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              // The pinned quality prefix is joined here, at submit time only, so
              // the prompt box keeps exactly what the user wrote.
              prompt: mergePinnedText(pinPositive, prompt, pinEnabled !== false),
              negative: mergePinnedText(pinNegative, negative, pinEnabled !== false),
              models,
              clipType,
              width: outputSize.width,
              height: outputSize.height,
              sampling: submittedSampling,
              // 自定义保存位置（ComfyUI 的 SaveImage 子目录写法），留空即默认
              saveSubdir: String(saveSubdir || '').trim(),
              saveName: String(saveName || '').trim(),
            }),
          })
          const data = await res.json().catch(() => null)
          if (!data || !data.ok) throw new Error((data && data.error) || '提交失败')
          setJobId(data.promptId || 'ok')
          // Register the job with the shared tracker so this panel gets the same
          // queued/progress/executed events every other surface already shows.
          if (data.promptId) {
            jobStore.start(data.promptId, 't2i')
            setStatus('已提交 ' + outputSize.width + ' × ' + outputSize.height + '，等待生成…')
          } else {
            // No id means nothing to track: release the button instead of leaving
            // it spinning until the watchdog gives up.
            setBusy(false)
            refreshGallery()
            setStatus('已提交（没拿到任务号，稍后手动刷新）')
          }
        } catch (err) {
          setError(describeError(err))
          setBusy(false)
        }
      }
      const field = {
        width: '100%',
        boxSizing: 'border-box',
        padding: '7px 10px',
        borderRadius: 9,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 12,
        fontFamily: 'inherit',
        }
      const label = {
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        fontSize: 11,
        color: 'var(--dsw-alias-label-secondary)',
      }
      const btn = {
        padding: '5px 10px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 11,
        fontWeight: 600,
        fontFamily: 'inherit',
        cursor: 'pointer',
      }
      const pickModel = (key, value) => setModels(Object.assign({}, models || {}, { [key]: value }))
      // LoRA chain: keep 0..4 entries, each { name, strength }, in application order.
      const loraList = normalizeLoraList(models && models.loras)
      const loraOptions = ((options && options.lora) || []).filter(
        (name) => !loraList.some((entry) => entry.name === name),
      )
      const [dragLora, setDragLora] = useState(null)
      const [dropLora, setDropLora] = useState(null)
      const setLoras = (next) => setModels(Object.assign({}, models || {}, { loras: normalizeLoraList(next) }))
      const addLora = (name) => {
        if (!name) return
        setLoras(loraList.concat([{ name, strength: 1 }]))
      }
      const removeLora = (index) => setLoras(loraList.filter((entry, at) => at !== index))
      const setLoraStrength = (index, value) => {
        const next = loraList.slice()
        next[index] = Object.assign({}, next[index], {
          strength: Math.max(-2, Math.min(2, Number(value) || 0)),
        })
        setLoras(next)
      }
      const moveLora = (from, to) => {
        if (from === null || to === null || from === to) return
        const next = loraList.slice()
        const [moved] = next.splice(from, 1)
        next.splice(to, 0, moved)
        setLoras(next)
        setDragLora(null)
        setDropLora(null)
      }
      const updateSampling = (patch) => setSampling(Object.assign({}, sampling || {}, patch))
      const preset = (w, h) => setSize({ width: w, height: h })
      const clampSize = (value) => Math.max(64, Math.min(4096, Math.round(Number(value) || 1024)))
      const alignSize = (value) => Math.max(64, Math.min(4096, Math.round(value / 8) * 8))
      // 倍率：1 就是直传框里的值，不等于 1 才乘。乘完的结果显示在倍率右边，
      // 提交用的就是那个数——三处（框、预览、请求）永远对得上。
      const scaleFactor = (() => {
        const next = Number(scale)
        if (!Number.isFinite(next) || next <= 0) return 1
        return Math.min(8, Math.max(0.1, Math.round(next * 100) / 100))
      })()
      const outputSize = {
        width: alignSize((size && size.width ? size.width : 1024) * scaleFactor),
        height: alignSize((size && size.height ? size.height : 1152) * scaleFactor),
      }
      // 尺寸框也是「先改草稿、离焦或回车才提交」：逐字符 clamp 会让
      // 输入 1000 时先跳到 64，看着像输入不进去。
      const [draftSize, setDraftSize] = useState({ w: null, h: null })
      const commitSize = (axis) => {
        const raw = axis === 'w' ? draftSize.w : draftSize.h
        if (raw === null || raw === '') {
          setDraftSize((current) => Object.assign({}, current, axis === 'w' ? { w: null } : { h: null }))
          return
        }
        // 按 8 对齐后再存进状态：框里显示的值和提交出去的值永远一致。
        const next = alignSize(raw)
        setSize(Object.assign({}, size, axis === 'w' ? { width: next } : { height: next }))
        setDraftSize((current) => Object.assign({}, current, axis === 'w' ? { w: null } : { h: null }))
      }

      const current = gallery.find((file) => file.name === selected) || null
      const currentIndex = Math.max(0, gallery.findIndex((file) => file.name === selected))

      // 模型与 LoRA 各收成一行摘要，点开是弹窗：四格表单原来占掉 94px，LoRA 列表
      // 更多，收起后右栏不再需要滚动。
      const barOf = (key, value, count, onOpen, title) =>
        h(
          'button',
          { type: 'button', className: 'dshComfyModelBar', onClick: onOpen, title },
          h('span', { className: 'dshComfyModelBar-key' }, key),
          h('span', { className: 'dshComfyModelBar-value' }, value),
          count ? h('span', { className: 'dshComfyModelBar-count' }, count) : null,
          h('span', { className: 'dshComfyModelBar-chev' }, '›'),
        )

      // 下拉触发器要和同排的输入框一个盒子：field 是 7/10 内边距 + 11.5 字号，
      // .dshCanvasPicker 的默认值（4/7 + 10.5）矮 7px，一排摆开就是参差不齐。
      const pickerField = {
        minHeight: 0,
        boxSizing: 'border-box',
        padding: '7px 10px',
        borderRadius: 9,
        fontSize: 12,
        fontFamily: 'inherit',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        border: '1px solid var(--dsw-alias-border-l2)',
      }

      // 当前值永远在列表里：拿不到引擎列表、或列表里没有它时，控件也不会变空。
      const choicesOf = (values, current) => {
        const list = (Array.isArray(values) ? values : []).map((value) => ({ value, label: value }))
        if (current && !list.some((option) => option.value === current)) {
          list.unshift({ value: current, label: current })
        }
        return list
      }
      const samplerChoices = choicesOf(
        samplerOptions && samplerOptions.samplers,
        (sampling && sampling.sampler) || 'euler',
      )
      const schedulerChoices = choicesOf(
        samplerOptions && samplerOptions.schedulers,
        (sampling && sampling.scheduler) || 'simple',
      )

      const modelBar = barOf(
        '模型',
        (models && models.unet) || '选择 UNET / CLIP / VAE',
        '4 项',
        () => setModelsOpen(true),
        'UNET · CLIP · VAE · CLIP 类型',
      )

      const loraBar = barOf(
        'LoRA',
        loraList.length > 0 ? loraList[0].name : '还没有添加',
        loraList.length + ' / 4',
        () => setLoraOpen(true),
        loraList.length > 0 ? '拖动可调整顺序' : '添加 LoRA 并按顺序串联',
      )

      const dialogShell = (title, body, onClose) =>
        h(
          'div',
          {
            style: {
              position: 'fixed',
              inset: 0,
              zIndex: 1300,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'rgba(0, 0, 0, 0.55)',
              backdropFilter: 'blur(2px)',
              animation: 'dshComfyOverlayIn 160ms ease-out both',
            },
            onClick: (event) => {
              if (event.target === event.currentTarget) onClose()
            },
          },
          h(
            'div',
            {
              style: {
                width: 420,
                maxWidth: 'calc(100vw - 40px)',
                display: 'flex',
                flexDirection: 'column',
                borderRadius: 14,
                border: '1px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-base)',
                color: 'var(--dsw-alias-label-primary)',
                boxShadow: '0 24px 70px rgba(0, 0, 0, 0.42)',
                overflow: 'hidden',
                animation: 'dshComfyPanelIn 180ms cubic-bezier(.23, 1, .32, 1) both',
              },
            },
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '10px 14px',
                  borderBottom: '1px solid var(--dsw-alias-border-l2)',
                },
              },
              h('span', { style: { fontSize: 12, fontWeight: 600 } }, title),
              h('span', { style: { flex: 1 } }),
              h(
                'button',
                {
                  type: 'button',
                  onClick: onClose,
                  style: {
                    padding: '4px 10px',
                    borderRadius: 7,
                    border: '1px solid var(--dsw-alias-border-l2)',
                    background: 'transparent',
                    color: 'var(--dsw-alias-label-secondary)',
                    fontSize: 11,
                    fontFamily: 'inherit',
                    cursor: 'pointer',
                  },
                },
                '完成',
              ),
            ),
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 14px' } },
              ...body,
            ),
          ),
        )

      const fieldRow = (text, control) =>
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
          h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, text),
          h('div', { style: { minWidth: 0 } }, control),
        )

      const modelDialog = modelsOpen
        ? dialogShell(
            '生成设置 · 模型',
            [
              fieldRow(
                'UNET',
                h(Dropdown, {
                  title: 'UNET',
                  placeholder: '选择 UNET',
                  value: (models && models.unet) || '',
                  options: ((options && options.unet) || []).map((item) => ({ value: item, label: item })),
                  onPick: (value) => pickModel('unet', value),
                  menuMinWidth: 240,
                  menuAlign: 'right',
                  triggerStyle: pickerField,
                  dark: props.night,
                }),
              ),
              fieldRow(
                'CLIP',
                h(Dropdown, {
                  title: 'CLIP',
                  placeholder: '选择 CLIP',
                  value: (models && models.clip) || '',
                  options: ((options && options.clip) || []).map((item) => ({ value: item, label: item })),
                  onPick: (value) => pickModel('clip', value),
                  menuMinWidth: 240,
                  menuAlign: 'right',
                  triggerStyle: pickerField,
                  dark: props.night,
                }),
              ),
              fieldRow(
                'VAE',
                h(Dropdown, {
                  title: 'VAE',
                  placeholder: '选择 VAE',
                  value: (models && models.vae) || '',
                  options: ((options && options.vae) || []).map((item) => ({ value: item, label: item })),
                  onPick: (value) => pickModel('vae', value),
                  menuMinWidth: 200,
                  menuAlign: 'right',
                  triggerStyle: pickerField,
                  dark: props.night,
                }),
              ),
              fieldRow(
                'CLIP 类型',
                h(Dropdown, {
                  title: 'CLIP 类型',
                  placeholder: '选择类型',
                  value: clipType,
                  // 引擎给了就按引擎来：写死的列表换个 CLIP 就会「校验失败」。
                  options: ((options && options.clipTypes && options.clipTypes.length > 0) ? options.clipTypes : ['flux', 'qwen_image', 'stable_diffusion', 'sd3', 'stable_cascade']).map((item) => ({ value: item, label: item })),
                  onPick: (value) => setClipType(value),
                  menuMinWidth: 160,
                  menuAlign: 'right',
                  triggerStyle: pickerField,
                  dark: props.night,
                }),
              ),
            ],
            () => setModelsOpen(false),
          )
        : null

      const loraRow = (entry, index) =>
        h(
          'div',
          {
            key: entry.name,
            onDragOver: (event) => {
              event.preventDefault()
              if (dragLora !== null) setDropLora(index)
            },
            onDragLeave: () => setDropLora((current) => (current === index ? null : current)),
            onDrop: (event) => {
              event.preventDefault()
              moveLora(dragLora, index)
            },
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '3px 6px',
              borderRadius: 7,
              borderWidth: 1,
              borderStyle: 'solid',
              borderColor: dropLora === index && dragLora !== null ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-layer-1)',
              opacity: dragLora === index ? 0.45 : 1,
            },
          },
          h(
            'span',
            {
              draggable: true,
              title: '拖动调整顺序',
              onDragStart: (event) => {
                setDragLora(index)
                const transfer = event.dataTransfer
                if (transfer) {
                  transfer.effectAllowed = 'move'
                  try {
                    transfer.setData('text/plain', String(index))
                  } catch {
                    // 状态里已经有 index 了
                  }
                }
              },
              onDragEnd: () => {
                setDragLora(null)
                setDropLora(null)
              },
              style: {
                flex: 'none',
                cursor: 'grab',
                fontSize: 12,
                lineHeight: 1,
                color: 'var(--dsw-alias-label-secondary)',
                userSelect: 'none',
              },
            },
            '⠿',
          ),
          h(
            'span',
            {
              title: entry.name,
              style: {
                flex: 1,
                minWidth: 0,
                fontSize: 11,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              },
            },
            entry.name,
          ),
          h('input', {
            type: 'number',
            step: 0.1,
            min: -2,
            max: 2,
            value: entry.strength,
            title: '权重（strength_model）',
            style: Object.assign({}, field, { width: 56, flex: 'none', padding: '3px 6px', fontSize: 11 }),
            onChange: (event) => setLoraStrength(index, event.target.value),
          }),
          h(
            'button',
            {
              type: 'button',
              title: '移除',
              onClick: () => removeLora(index),
              style: {
                flex: 'none',
                width: 20,
                height: 20,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: 0,
                borderRadius: 5,
                border: 0,
                background: 'transparent',
                color: 'var(--dsw-alias-label-secondary)',
                fontSize: 12,
                fontFamily: 'inherit',
                cursor: 'pointer',
              },
            },
            '×',
          ),
        )

      const loraDialog = loraOpen
        ? dialogShell(
            '生成设置 · LoRA',
            [
              h(
                'div',
                { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.5 } },
                '按列表顺序依次串联在 UNET 之后，顺序会影响出图；拖动 ⠿ 调整。',
              ),
              ...(loraList.length > 0
                ? loraList.map(loraRow)
                : [
                    h(
                      'div',
                      { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', opacity: 0.8 } },
                      '还没有添加 LoRA',
                    ),
                  ]),
              h(
                'div',
                { style: { minWidth: 0 } },
                h(Dropdown, {
                  title: '从 models/loras 里选一个加进链条',
                  placeholder: loraOptions.length > 0 ? '+ 添加 LoRA' : '（没有发现 LoRA 文件）',
                  value: '',
                  options: loraOptions.map((name) => ({ value: name, label: name })),
                  onPick: (name) => addLora(name),
                  menuMinWidth: 300,
                  menuAlign: 'right',
                  triggerStyle: pickerField,
                  dark: props.night,
                }),
              ),
              h(
                'div',
                { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', opacity: 0.8 } },
                '最多 4 个 · 权重范围 -2 ~ 2，步进 0.1',
              ),
            ],
            () => setLoraOpen(false),
          )
        : null

      return h(
        'div',
        {
          className: props.night ? 'dshComfySurface-dark' : 'dshComfySurface-light',
          style: {
            display: 'flex',
            gap: 16,
            height: '100%',
            boxSizing: 'border-box',
            padding: 16,
            background: 'var(--dsw-alias-bg-base)',
            color: 'var(--dsw-alias-label-primary)',
            overflow: 'hidden',
          },
        },
        h(
          'div',
          {
            style: {
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
              position: 'relative',
              borderRadius: 14,
              border: '1px solid var(--dsw-alias-border-l2)',
              overflow: 'hidden',
            },
          },
          // Back sits on the preview's own top-left corner, the same place the
          // other full-page modules put theirs, instead of in the control column.
          h(
            'div',
            { style: { position: 'absolute', left: 12, top: 12, zIndex: 6, display: 'flex', alignItems: 'center', gap: 8 } },
            h(
              'button',
              {
                type: 'button',
                className: 'dshComfyBackChip',
                title: '返回工作台',
                onClick: props.onBack,
              },
              h(Icon, { name: 'chevron-left', size: 14 }),
              '返回',
            ),
            // 相册范围：列全部输出，或只看上面设置的保存目录
            h(
              'button',
              {
                type: 'button',
                className: 'dshComfyBackChip',
                title: String(saveSubdir || '').trim()
                  ? onlySaveDir
                    ? '当前只显示保存目录，点击改为显示全部输出'
                    : '当前显示全部输出，点击只显示保存目录'
                  : '先在右侧设置保存位置，才能只看该目录',
                disabled: !String(saveSubdir || '').trim(),
                style: String(saveSubdir || '').trim()
                  ? onlySaveDir
                    ? {
                        background: 'var(--dsw-alias-state-business-primary)',
                        color: 'var(--dshcomfy-on-brand, #ffffff)',
                        borderColor: 'var(--dsw-alias-state-business-primary)',
                      }
                    : null
                  : { opacity: 0.45, cursor: 'not-allowed' },
                onClick: () => {
                  if (!String(saveSubdir || '').trim()) return
                  setOnlySaveDir(!onlySaveDirRaw)
                },
              },
              onlySaveDir ? '仅：' + String(saveSubdir).trim() : '全部图片',
            ),
          ),
          gallery.length === 0
            ? h(
                'div',
                {
                  style: {
                    flex: 1,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: 24,
                    textAlign: 'center',
                    fontSize: 12,
                    lineHeight: 1.6,
                    color: 'var(--dsw-alias-label-secondary)',
                  },
                },
                onlySaveDir && String(saveSubdir || '').trim()
                  ? '这个保存目录里还没有图'
                  : '还没有输出图：在右侧写好 prompt 后点「生成」',
              )
            : h(ImageViewer, {
                key: selected,
                embedded: true,
                // Follows the workbench theme: the light skin below is hardcoded hex,
                // so leaving it on 'light' kept this pane white in dark mode.
                theme: props.night ? 'dark' : 'light',
                // Only this panel needs the prompt dialog: the album and the workspace
                // already show prompts in their own side panel.
                promptButton: true,
                images: gallery.map((file) => ({ url: file.url, filename: file.name })),
                startIndex: Math.max(0, gallery.findIndex((file) => file.name === selected)),
                filename: selected,
                onClose: () => {},
              }),
          // Live progress sits on the picture it is producing: that is where the
          // eye already is while the image renders, and it leaves the control
          // column free of a moving element.
          overlayShown
            ? h(
                'div',
                {
                  style: {
                    position: 'absolute',
                    inset: 0,
                    // Above the viewer's own floating controls (which top out in the
                    // sixties) but below the app's dialogs at 1000+.
                    zIndex: 70,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    pointerEvents: 'none',
                    background: 'rgba(8, 10, 14, 0.5)',
                    animation: overlayClosing
                      ? 'dshComfyOverlayOut 140ms ease-out both'
                      : 'dshComfyOverlayIn 160ms ease-out both',
                  },
                },
                h(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      gap: 9,
                      minWidth: 190,
                      padding: '16px 20px',
                      borderRadius: 14,
                      border: '1px solid rgba(255, 255, 255, 0.16)',
                      // Opaque: anything behind it (the picture, a blurred copy)
                      // would otherwise read as a faint second ring.
                      background: 'rgb(20, 22, 27)',
                      boxShadow: '0 12px 34px rgba(0, 0, 0, 0.45)',
                      color: '#ffffff',
                      animation: overlayClosing
                        ? 'dshComfyPanelOut 140ms ease-out both'
                        : 'dshComfyPanelIn 180ms cubic-bezier(.23, 1, .32, 1) both',
                    },
                  },
                  // Drawn, not bordered, and rotated by animating the dash offset
                  // rather than with a transform: a composited spinning layer is
                  // what left a second, larger ring smeared behind this one.
                  h(
                    'svg',
                    {
                      width: 22,
                      height: 22,
                      viewBox: '0 0 22 22',
                      'aria-hidden': 'true',
                      shapeRendering: 'geometricPrecision',
                      style: { display: 'block', flex: 'none', width: 22, height: 22 },
                    },
                    h('circle', {
                      cx: 11,
                      cy: 11,
                      r: 8.5,
                      fill: 'none',
                      stroke: 'rgba(255, 255, 255, 0.22)',
                      strokeWidth: 2,
                    }),
                    h('circle', {
                      cx: 11,
                      cy: 11,
                      r: 8.5,
                      fill: 'none',
                      stroke: 'var(--dsw-alias-state-business-primary)',
                      strokeWidth: 2,
                      strokeLinecap: 'round',
                      // Circumference at r=8.5 is exactly 53.407, so the dash and
                      // its gap add up to one full turn: the offset can loop from
                      // 0 to -53.407 without a visible jump.
                      strokeDasharray: '13.407 40',
                      transform: 'rotate(-90 11 11)',
                      className: 'dshComfySpinnerArc',
                      style: { animation: 'dshComfyRingSpin 0.9s linear infinite' },
                    }),
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'baseline', gap: 6, fontSize: 12 } },
                    h('span', { style: { fontWeight: 600 } }, job.status === 'running' ? '正在生成' : '排队中'),
                    job.progress
                      ? h(
                          'span',
                          { style: { fontVariantNumeric: 'tabular-nums', color: 'rgba(255, 255, 255, 0.72)' } },
                          job.progress.value + '/' + job.progress.max,
                        )
                      : null,
                    h(
                      'span',
                      { style: { fontVariantNumeric: 'tabular-nums', color: 'rgba(255, 255, 255, 0.55)' } },
                      jobElapsed + 's',
                    ),
                  ),
                  h(
                    'div',
                    {
                      style: {
                        width: 168,
                        height: 3,
                        borderRadius: 2,
                        overflow: 'hidden',
                        background: 'rgba(255, 255, 255, 0.18)',
                      },
                    },
                    h('div', {
                      style: {
                        height: '100%',
                        borderRadius: 2,
                        background: 'var(--dsw-alias-state-business-primary)',
                        transition: 'width 220ms ease',
                        width:
                          (job.progress
                            ? Math.max(4, Math.min(100, (job.progress.value / job.progress.max) * 100))
                            : 8) + '%',
                      },
                    }),
                  ),
                ),
              )
            : null,
          current
            ? h(
                'div',
                {
                  style: {
                    position: 'absolute',
                    left: 12,
                    right: 12,
                    bottom: 72,
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '3px 12px',
                    pointerEvents: 'none',
                    color: '#ffffff',
                    fontSize: 11,
                    lineHeight: 1.5,
                    textAlign: 'center',
                    textShadow: '0 1px 6px rgba(0, 0, 0, 0.8), 0 0 2px rgba(0, 0, 0, 0.6)',
                    zIndex: 2,
                  },
                },
                ...(() => {
                  const fm = fileMeta[current.name] || null
                  const sampler = fm && fm.sampler ? fm.sampler : null
                  const modelName = fm && Array.isArray(fm.models) && fm.models[0] ? fm.models[0].name : ''
                  const local = meta && meta[current.name] ? meta[current.name] : null
                  const parts = [h('span', { key: 'name', style: { fontWeight: 600 } }, current.name)]
                  const model = modelName || (local && local.model)
                  if (model) parts.push(h('span', { key: 'model' }, '模型 ' + model))
                  const steps =
                    sampler && sampler.steps !== null && sampler.steps !== undefined
                      ? sampler.steps
                      : local && local.steps
                  if (steps !== undefined && steps !== null) parts.push(h('span', { key: 'steps' }, '步数 ' + steps))
                  const cfg =
                    sampler && sampler.cfg !== null && sampler.cfg !== undefined ? sampler.cfg : local && local.cfg
                  if (cfg !== undefined && cfg !== null) parts.push(h('span', { key: 'cfg' }, 'CFG ' + cfg))
                  const samplerName = sampler && sampler.name ? sampler.name : local && local.sampler
                  if (samplerName) parts.push(h('span', { key: 'sampler' }, '采样器 ' + samplerName))
                  const scheduler = sampler && sampler.scheduler ? sampler.scheduler : local && local.scheduler
                  if (scheduler) parts.push(h('span', { key: 'scheduler' }, '调度 ' + scheduler))
                  const seed =
                    sampler && sampler.seed !== null && sampler.seed !== undefined ? sampler.seed : local && local.seed
                  if (seed !== undefined && seed !== null) parts.push(h('span', { key: 'seed' }, '种子 ' + seed))
                  return parts
                })(),
              )
            : null,
          busy
            ? h(
                'div',
                {
                  style: {
                    position: 'absolute',
                    inset: 0,
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 10,
                    background: 'rgba(0, 0, 0, 0.45)',
                    backdropFilter: 'blur(2px)',
                    color: '#ffffff',
                  },
                },
                h('div', {
                  style: {
                    width: 30,
                    height: 30,
                    borderRadius: '50%',
                    border: '3px solid rgba(255, 255, 255, 0.25)',
                    borderTopColor: '#ffffff',
                    animation: 'dshComfySpin 0.8s linear infinite',
                  },
                }),
                h('div', { style: { fontSize: 12 } }, '生成中…'),
              )
            : null,
        ),
        h(
          'div',
          {
            style: {
              width: 380,
              flex: 'none',
              display: 'flex',
              flexDirection: 'column',
              minHeight: 0,
              gap: 8,
            },
          },
          h(
            'div',
            {
              style: {
                flex: '1 1 auto',
                minHeight: 0,
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
                overflowY: 'auto',
                paddingRight: 2,
              },
            },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, minHeight: 30 } },
            h('div', { className: 'dshComfyShimmerTitle' }, '本地文生图'),
            h('span', { style: { flex: 1 } }),
            h(SurfaceThemeButton, { night: props.night, mode: props.themeMode, onClick: props.onTheme }),
          ),
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, 'Prompt'),
              h('span', { style: { flex: 1 } }),
              // A quiet line so the joined prefix is never a surprise: it appears
              // only while the pin is actually being applied.
              pinActive
                ? h(
                    'span',
                    {
                      title: '生成时会自动拼在正文最前面',
                      style: {
                        fontSize: 10,
                        lineHeight: 1.2,
                        color: '#f59e0b',
                        whiteSpace: 'nowrap',
                      },
                    },
                    '已预置固定词',
                  )
                : null,
              // Pinned quality prefix: grey when unset, orange while it is being
              // applied to every submission.
              h(
                'button',
                {
                  type: 'button',
                  title: pinActive
                    ? '固定提示词已启用：生成时拼在正文前面（点击修改）'
                    : pinSet
                      ? '固定提示词已设置但停用（点击启用或修改）'
                      : '设置固定提示词：每次生成自动拼在正文前面',
                  onClick: () => setPinOpen(true),
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    flex: 'none',
                    padding: '2px 7px',
                    borderRadius: 6,
                    // Longhands on purpose: mixing the `border` shorthand with
                    // `borderStyle` makes React warn on every rerender.
                    borderWidth: 1,
                    borderStyle: pinSet && !pinActive ? 'dashed' : 'solid',
                    borderColor: pinActive ? '#f59e0b' : 'var(--dsw-alias-border-l2)',
                    background: pinActive ? 'rgba(245, 158, 11, 0.14)' : 'transparent',
                    color: pinActive ? '#f59e0b' : 'var(--dsw-alias-label-secondary)',
                    fontSize: 10,
                    fontWeight: 600,
                    fontFamily: 'inherit',
                    cursor: 'pointer',
                  },
                },
                h(Icon, { name: 'pin', size: 10 }),
                '钉住',
              ),
            ),
            h('textarea', {
              value: prompt,
              rows: 5,
              placeholder: '描述要画的图…（也可只写需求，用 AI 写/润色）',
              style: Object.assign({}, field, { resize: 'vertical', lineHeight: 1.55 }),
              onChange: (event) => setPrompt(event.target.value),
            }),
          h(
            'label',
            { style: label },
            'Negative',
            h('textarea', {
              value: negative,
              rows: 2,
              placeholder: '负面提示词（可选）',
              style: Object.assign({}, field, { resize: 'vertical', lineHeight: 1.5 }),
              onChange: (event) => setNegative(event.target.value),
            }),
          ),
            // The AI trio acts on the prompt above it, so it sits under the box.
            // The row spans the full column width: the style switch keeps its
            // natural size and the AI button absorbs the slack, so the row lines
            // up with the text boxes above and below.
            h(
              'div',
              { style: { display: 'flex', alignItems: 'stretch', gap: 4, width: '100%' } },
              // Compact variant: this row already holds buttons, so the switch
              // keeps their height instead of growing the row.
              h(SegmentToggle, {
                compact: true,
                style: { flex: 'none' },
                options: [
                  { value: 'tags', label: 'SD 标签' },
                  { value: 'natural', label: '自然语言' },
                ],
                value: promptStyle,
                onChange: setPromptStyle,
              }),
              h(
                'button',
                {
                  type: 'button',
                  disabled: aiBusy,
                  onClick: aiWrite,
                  title: 'AI 写 / 润色提示词',
                  className: 'dshComfyAiBtn',
                  // Colour, glow and motion come from .dshComfyAiBtn; only the
                  // box model stays inline. An inline background or shadow would
                  // outrank the hover rule and kill the effect.
                  style: {
                    flex: '1 1 auto',
                    minWidth: 0,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5,
                    padding: '7px 9px',
                    borderRadius: 8,
                    fontSize: 12,
                    fontWeight: 600,
                    fontFamily: 'inherit',
                    whiteSpace: 'nowrap',
                    cursor: aiBusy ? 'default' : 'pointer',
                  },
                },
                h(Icon, { name: 'sparkles', size: 13 }),
                aiBusy ? '生成中…' : 'AI 写/润色',
              ),
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => setRulesOpen(true),
                  title: '编辑提示词写作规则',
                  style: {
                    flex: '0 0 auto',
                    padding: '7px 9px',
                    borderRadius: 8,
                    border: '1px solid var(--dsw-alias-border-l2)',
                    background: 'transparent',
                    color: 'var(--dsw-alias-label-secondary)',
                    fontSize: 12,
                    fontFamily: 'inherit',
                    whiteSpace: 'nowrap',
                    cursor: 'pointer',
                  },
                },
                '规则',
              ),
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => setHistoryOpen(true),
                  title: '查看提示词对话记录',
                  style: {
                    flex: '0 0 auto',
                    padding: '7px 9px',
                    borderRadius: 8,
                    border: '1px solid var(--dsw-alias-border-l2)',
                    background: 'transparent',
                    color: 'var(--dsw-alias-label-secondary)',
                    fontSize: 12,
                    fontFamily: 'inherit',
                    whiteSpace: 'nowrap',
                    cursor: 'pointer',
                  },
                },
                '对话',
              ),
            ),
            h('textarea', {
              value: aiExtra,
              rows: 2,
              placeholder: '额外要求（可留空）：想让 AI 怎么改，例如更有电影感、补充材质细节',
              style: Object.assign({}, field, { resize: 'vertical', lineHeight: 1.5 }),
              onChange: (event) => setAiExtra(event.target.value),
            }),
            aiError
              ? h('div', { style: { fontSize: 10, color: 'var(--dsw-alias-state-error-primary)' } }, aiError)
              : null,
          ),
          modelBar,
          loraBar,
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
            h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '分辨率'),
            h(
              'div',
              { style: { display: 'flex', gap: 6, alignItems: 'center' } },
              h('input', {
                type: 'number',
                value: draftSize.w !== null ? draftSize.w : size && size.width ? size.width : 1024,
                style: Object.assign({}, field, { width: 84 }),
                onChange: (event) => setDraftSize(Object.assign({}, draftSize, { w: event.target.value })),
                onBlur: () => commitSize('w'),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') commitSize('w')
                },
              }),
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '×'),
              h('input', {
                type: 'number',
                value: draftSize.h !== null ? draftSize.h : size && size.height ? size.height : 1152,
                style: Object.assign({}, field, { width: 84 }),
                onChange: (event) => setDraftSize(Object.assign({}, draftSize, { h: event.target.value })),
                onBlur: () => commitSize('h'),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') commitSize('h')
                },
              }),
              // 倍率：1 时直传上面的值，不等于 1 时乘完再传，结果写在右边。
              h('span', { style: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 5 } },
                h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } }, '倍率'),
                h('input', {
                  type: 'number',
                  step: 0.1,
                  // 步进网格以 min 为基准，min 写 0 才让 1.0 落在网格上。
                  min: 0,
                  max: 8,
                  value: scaleFactor,
                  title: '1 就是直传左边的尺寸；不是 1 就按倍数放大后再提交',
                  style: Object.assign({}, field, { width: 62, padding: '7px 8px', flex: 'none' }),
                  onChange: (event) => {
                    const next = Number(event.target.value)
                    setScale(Number.isFinite(next) && next > 0 ? Math.min(8, Math.max(0.1, next)) : 1)
                  },
                }),
              ),
            ),
            h(
              'div',
              { style: { display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' } },
              [
                ['1:1', 1024, 1024],
                ['4:3', 1152, 864],
                ['3:4', 864, 1152],
                ['16:9', 1344, 768],
                ['9:16', 768, 1344],
                ['3:2', 1248, 832],
                ['2:3', 832, 1248],
                ['21:9', 1536, 656],
              ].map(([name, widthPx, heightPx]) => {
                // 选中态跟着已提交的尺寸走：点完就能看出当前是哪个预设。
                const on = Boolean(size && size.width === widthPx && size.height === heightPx)
                return h(
                  'button',
                  {
                    key: name,
                    type: 'button',
                    'aria-pressed': on,
                    title: widthPx + ' × ' + heightPx,
                    style: {
                      padding: '3px 7px',
                      minHeight: 24,
                      borderRadius: 6,
                      border: '1px solid ' + (on ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-border-l2)'),
                      background: on ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-bg-layer-2)',
                      color: on ? 'var(--dshcomfy-on-brand, #ffffff)' : 'var(--dsw-alias-label-secondary)',
                      fontSize: 10,
                      fontWeight: on ? 600 : 400,
                      fontFamily: 'inherit',
                      cursor: 'pointer',
                    },
                    onClick: () => preset(widthPx, heightPx),
                  },
                  name,
                )
              }),
              // 倍率不等于 1 时把「实际会提交多大」写在行尾：框里是基准，这里是结果。
              scaleFactor !== 1
                ? h(
                    'span',
                    {
                      style: {
                        marginLeft: 'auto',
                        fontSize: 10,
                        color: 'var(--dsw-alias-label-primary)',
                        fontVariantNumeric: 'tabular-nums',
                      },
                    },
                    '→ ' + outputSize.width + ' × ' + outputSize.height,
                  )
                : null,
            ),
          ),
          h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8 } },
            h(
              'label',
              { style: label },
              '步数',
              h('input', {
                type: 'number',
                value: sampling && sampling.steps ? sampling.steps : 20,
                style: field,
                onChange: (event) => updateSampling({ steps: Math.max(1, Math.round(Number(event.target.value) || 20)) }),
              }),
            ),
            h(
              'label',
              { style: label },
              'CFG',
              h('input', {
                type: 'number',
                step: 0.1,
                value: sampling && sampling.cfg !== undefined ? sampling.cfg : 1,
                style: field,
                onChange: (event) => updateSampling({ cfg: Number(event.target.value) || 1 }),
              }),
            ),
            h(
              'label',
              { style: label },
              '采样器',
              h('div', { style: { minWidth: 0 } }, h(Dropdown, {
                title: '采样器',
                placeholder: (sampling && sampling.sampler) || 'euler',
                value: (sampling && sampling.sampler) || 'euler',
                options: samplerChoices,
                onPick: (value) => updateSampling({ sampler: value }),
                menuMinWidth: 220,
                menuAlign: 'right',
                triggerStyle: pickerField,
                dark: props.night,
              })),
            ),
            h(
              'label',
              { style: label },
              '调度器',
              h('div', { style: { minWidth: 0 } }, h(Dropdown, {
                title: '调度器',
                placeholder: (sampling && sampling.scheduler) || 'simple',
                value: (sampling && sampling.scheduler) || 'simple',
                options: schedulerChoices,
                onPick: (value) => updateSampling({ scheduler: value }),
                menuMinWidth: 220,
                menuAlign: 'right',
                triggerStyle: pickerField,
                dark: props.night,
              })),
            ),
          ),
          // The live count lives on the preview overlay; this line only carries the
          // plain result text (submitted / finished / failed).
          status ? h('div', { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } }, status) : null,
          error ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-state-error-primary)' } }, error) : null,
          // Seed sits above the action: it is read as a parameter of the run the
          // button below is about to start.
          h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8 } },
            h(
              'label',
              { style: label },
              '种子',
              h('input', {
                type: 'number',
                value: sampling && sampling.seed !== undefined ? sampling.seed : 0,
                // Random mode picks the seed at submit time, so typing here would
                // be overwritten a moment later.
                disabled: randomSeed,
                title: randomSeed ? '随机模式下由每次生成决定种子' : '固定种子',
                style: Object.assign({}, field, { opacity: randomSeed ? 0.55 : 1 }),
                onChange: (event) => updateSampling({ seed: Math.max(0, Math.floor(Number(event.target.value) || 0)) }),
              }),
            ),
            // It is a mode, not a one-shot: once on, every generation gets a fresh
            // seed and the field is locked.
            h(
              'div',
              { style: { display: 'flex', alignItems: 'flex-end' } },
              h(
                'button',
                {
                  type: 'button',
                  title: randomSeed
                    ? '随机模式已开启：每次生成都换一个种子（点击关闭）'
                    : '开启随机模式：每次生成自动换一个种子',
                  onClick: () => {
                    const nextMode = randomSeed ? 'fixed' : 'random'
                    const patch = { seedMode: nextMode }
                    if (nextMode === 'random') patch.seed = Math.floor(Math.random() * 1e15)
                    updateSampling(patch)
                  },
                  style: {
                    width: '100%',
                    // Same box as the inputs beside it, so the row lines up.
                    boxSizing: 'border-box',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 6,
                    padding: '7px 10px',
                    borderRadius: 9,
                    border: '1px solid ' + (randomSeed ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-border-l2)'),
                    background: randomSeed ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-bg-layer-2)',
                    color: randomSeed ? 'var(--dshcomfy-on-brand, #ffffff)' : 'var(--dsw-alias-label-primary)',
                    fontSize: 12,
                    fontWeight: 600,
                    fontFamily: 'inherit',
                    cursor: 'pointer',
                    transition: 'background 160ms ease, border-color 160ms ease, color 160ms ease',
                  },
                },
                h(Icon, { name: 'shuffle', size: 13 }),
                '随机',
              ),
            ),
          ),
          ),
          // 保存位置：SaveImage 的 filename_prefix 支持子目录，留空就是 ComfyUI 默认目录。
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, '保存位置'),
              h('span', { style: { flex: 1 } }),
              String(saveSubdir || '').trim() || String(saveName || '').trim()
                ? h(
                    'button',
                    {
                      type: 'button',
                      title: '清空保存位置与文件名，回到 ComfyUI 默认输出',
                      onClick: () => {
                        setSaveSubdir('')
                        setSaveName('')
                        refreshGallery()
                      },
                      style: {
                        padding: '2px 8px',
                        minHeight: 24,
                        borderRadius: 6,
                        border: '1px solid var(--dsw-alias-border-l2)',
                        background: 'var(--dsw-alias-bg-layer-2)',
                        color: 'var(--dsw-alias-label-secondary)',
                        fontSize: 10,
                        fontFamily: 'inherit',
                        cursor: 'pointer',
                      },
                    },
                    '恢复默认',
                  )
                : null,
            ),
            h('input', {
              value: saveSubdir || '',
              placeholder: '留空 = ComfyUI 默认输出目录；可填子目录，例如 anime/t2i',
              style: field,
              onChange: (event) => setSaveSubdir(event.target.value),
            }),
            h(
              'div',
              { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } },
              '文件名前缀（可选，序号由 ComfyUI 自动添加）',
            ),
            h('input', {
              value: saveName || '',
              placeholder: '默认 text2img',
              style: field,
              onChange: (event) => setSaveName(event.target.value),
            }),
            h(
              'div',
              { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } },
              '生成结果：output/' +
                (String(saveSubdir || '').trim() ? String(saveSubdir).trim().replace(/^\/+/, '') + '/' : '') +
                (String(saveName || '').trim() || 'text2img') +
                '_00001_.png',
            ),
          ),
          // 页脚在滚动区之外：光晕能往面板留白里散开，不会被滚动的横向裁剪切平。
          h(
            'div',
            {
              style: {
                flex: 'none',
                paddingTop: 4,
              },
            },
            h(
              'button',
              {
                type: 'button',
                disabled: busy,
                onClick: generate,
                className: 'dshComfyLift dshComfyGenBtn',
                'data-busy': busy ? '1' : null,
                style: {
                  boxSizing: 'border-box',
                  width: '100%',
                  padding: '10px 14px',
                  borderRadius: 10,
                  background: 'var(--dsw-alias-state-business-primary)',
                  color: 'var(--dshcomfy-on-brand, #ffffff)',
                  fontSize: 12,
                  fontWeight: 600,
                  fontFamily: 'inherit',
                  cursor: busy ? 'default' : 'pointer',
                  '--dshComfyGlow': busy ? 'rgba(255, 106, 61, 0.42)' : 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, transparent)',
                },
              },
              busy
                ? h(JobClock, {
                    since: busy && job && job.at ? job.at : 0,
                    label: '生成中',
                    tone: 'onButton',
                  })
                : '生成',
            ),
          ),
        ),
        modelDialog,
        loraDialog,
        h(PromptRulesDialog, { open: rulesOpen, onClose: () => setRulesOpen(false) }),
          h(PromptHistoryDialog, { open: historyOpen, onClose: () => setHistoryOpen(false) }),
        h(PinnedPromptDialog, {
          open: pinOpen,
          positive: pinPositive,
          negative: pinNegative,
          enabled: pinEnabled !== false,
          samplePrompt: prompt,
          sampleNegative: negative,
          onClose: () => setPinOpen(false),
          onSave: (next) => {
            setPinPositive(next.positive)
            setPinNegative(next.negative)
            setPinEnabled(next.enabled)
            setPinOpen(false)
          },
        }),
        viewerOpen && gallery.length > 0
          ? h(ImageViewer, {
              images: gallery.map((file) => ({ url: file.url, filename: file.name })),
              startIndex: Math.max(0, Math.min(viewerIndex, gallery.length - 1)),
              filename: gallery[viewerIndex] ? gallery[viewerIndex].name : '',
              onClose: () => setViewerOpen(false),
            })
          : null,
      )
    }

    function CanvasWorkspace() {
      // Surface tokens live in this sheet, and the panel views mount nothing else.
      ensureWorkbenchStyle()
      const [view, setView] = usePref('workspaceView')
      const [viewFading, setViewFading] = useState(false)
      const changeView = (next) => {
        if (next === view) return
        setViewFading(true)
        setTimeout(() => {
          setView(next)
          setViewFading(false)
        }, 150)
      }
      const [enabled] = usePref('canvasWorkspace')
      // 'auto' (default) follows the host theme; clicking overrides it manually.
      const surfaceTheme = useSurfaceTheme('workspaceTheme')
      const canvasNight = surfaceTheme.night
      const [canvasModels, setCanvasModels] = usePref('workspaceCanvasModels')
      const canvasModelsRef = useRef(canvasModels)
      canvasModelsRef.current = canvasModels
      const [rulerOn, setRulerOn] = usePref('workspaceCanvasRuler')
      const [files, setFiles] = useState(null)
      const [file, setFile] = usePref('workspaceFile')
      const [size, setSize] = useState({ width: 1024, height: 1024 })
      const [ratio, setRatio] = useState('')
      const [ratioOptions, setRatioOptions] = useState([])
      const [megapixels, setMegapixels] = useState(1)
      const [multiple, setMultiple] = useState(16)
      const [summary, setSummary] = useState('')
      const [boxes, setBoxes] = useState([])
      const [guides, setGuides] = useState([])
      const [selected, setSelected] = useState(null)
      const [editing, setEditing] = useState(null)
      const [draft, setDraft] = useState('')
      const [dirty, setDirty] = useState(false)
      const [status, setStatus] = useState('')
      const [importOpen, setImportOpen] = useState(false)
      const [importBusy, setImportBusy] = useState(false)
      const [error, setError] = useState('')
      const [preview, setPreview] = useState(false)
      const [modelPanel, setModelPanel] = useState(false)
      const [albumOpen, setAlbumOpen] = useState(false)
      const [albumNonce, setAlbumNonce] = useState(0)
      const [quickMissing, setQuickMissing] = useState(null)
      const [job, setJob] = useState(() => jobStore.get())
      const [jobClock, setJobClock] = useState(() => Date.now())
      const [submitting, setSubmitting] = useState(false)
      const [clearOpen, setClearOpen] = useState(false)
      const [winW, setWinW] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1280))
      // A removed row stays as a fading ghost for a moment so the rows below can
      // pull up instead of jumping.
      const [removedRow, setRemovedRow] = useState(null)
      const [clearing, setClearing] = useState(false)
      // The editor keeps showing the last selected box while it collapses, so its
      // fields do not blank out in the middle of the exit animation.
      const lastSelectedRef = useRef(null)
      useEffect(() => {
        if (selected !== null && boxes[selected]) lastSelectedRef.current = selected
      }, [selected, boxes])
      const listRef = useRef(null)
      const prevCountRef = useRef(boxes.length)
      useEffect(() => {
        const onResize = () => setWinW(window.innerWidth)
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [])
      /** Prompt id this workspace submitted; its result becomes the new reference. */
      const pendingJobRef = useRef('')
      const [referenceUrl, setReferenceUrl] = useState('')
      const [referenceOptions, setReferenceOptions] = useState([])
      const [referenceOpacity, setReferenceOpacity] = useState(55)
      const [negative, setNegative] = useState('')
      const [polishMode, setPolishMode] = useState('single')
      const [polishInstruction, setPolishInstruction] = useState('')
      const [polishChatOpen, setPolishChatOpen] = useState(false)
      const [polishEffort, setPolishEffort] = usePref('workspacePolishEffort')
      const [promptWriteProvider, setPromptWriteProvider] = usePref('promptWriteProvider')
      const [promptWriteModel, setPromptWriteModel] = usePref('promptWriteModel')
      const [snapshotOpen, setSnapshotOpen] = useState(false)
      const [snapshots, setSnapshots] = useState(() => loadSnapshotList())
      // The polish run lives at module scope: switching panels must not stop the
      // stream, and coming back should restore the live state.
      const [polish, setPolish] = useState(() => polishStore.get())
      const streamRef = useRef(null)
      useEffect(() => {
        let lastStatus = ''
        let lastMessage = ''
        let lastResult = undefined
        let lastHistory = undefined
        const apply = () => {
          const next = polishStore.get()
          // Streaming text is written straight to the DOM: re-rendering the whole
          // board once per token froze the page.
          if (streamRef.current) streamRef.current.textContent = next.stream || ''
          if (
            next.status !== lastStatus ||
            next.message !== lastMessage ||
            next.result !== lastResult ||
            next.history !== lastHistory
          ) {
            lastStatus = next.status
            lastMessage = next.message
            lastResult = next.result
            lastHistory = next.history
            setPolish(next)
          }
        }
        apply()
        return polishStore.subscribe(apply)
      }, [])
      const polishBusy = polish.status === 'running'
      const polishResult = polish.result
      const polishMsg = polish.message
      const polishHistory = polish.history
      // Reasoning tiers are per model: offer the ones the picked route actually
      // advertises, and the classic quartet only when the catalog knows nothing.
      const llmCatalog = useLlmCatalog()
      const polishEfforts = (() => {
        const hit = catalogModelOf(llmCatalog.catalog, promptWriteProvider, promptWriteModel)
        const efforts = hit && Array.isArray(hit.efforts) ? hit.efforts : []
        if (efforts.length === 0) {
          return [
            { value: '', label: '思考：默认' },
            { value: 'off', label: '思考：Off' },
            { value: 'low', label: '思考：Low' },
            { value: 'high', label: '思考：High' },
            { value: 'max', label: '思考：Max' },
          ]
        }
        return [{ value: '', label: '思考：默认' }].concat(
          efforts.map((effort) => ({ value: effort.id, label: '思考：' + (effort.name || effort.id) })),
        )
      })()
      const [panelWidth, setPanelWidthPref] = usePref('workspacePanelWidth')
      const [livePanelWidth, setLivePanelWidth] = useState(null)
      const panelDragRef = useRef(null)
      const [zoom, setZoom] = useState(1)
      const [zoomOrigin, setZoomOrigin] = useState({ x: 50, y: 50 })
      const [zooming, setZooming] = useState(false)
      const zoomTimerRef = useRef(null)
      // The stage node is replaced whenever the view switches (the other views
      // return a keyed tree), so it lives in state: the wheel listener follows it.
      const [stageNode, setStageNode] = useState(null)
      const [viewing, setViewing] = useState(false)
      const [pan, setPan] = useState({ x: 0, y: 0 })
      const panDragRef = useRef(null)
      const lastMiddleDownRef = useRef(0)
      const [albumMetaByUrl, setAlbumMetaByUrl] = useState({})
      const boardWrapRef = useRef(null)

      const filesEffect = (load) => load
      useEffect(() => {
        let alive = true
        fetch(API + '/workflows', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!alive) return
            if (!data.ok) throw new Error(data.error || '无法读取工作流目录')
            const list = data.files || []
            setFiles(list)
            if (list.length > 0) {
              const saved = pluginPrefs.get().workspaceFile
              const valid = typeof saved === 'string' && list.some((item) => item.name === saved)
              setFile(valid ? saved : list[0].name)
            }
          })
          .catch((err) => {
            if (alive) setError(describeError(err))
          })
        return () => {
          alive = false
        }
      }, [])

      useEffect(() => {
        let alive = true
        fetch(API + '/resolutions', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!alive || !data.ok) return
            setRatioOptions(Array.isArray(data.ratios) ? data.ratios : [])
          })
          .catch(() => {
            // Without the list the canvas keeps whatever the file records.
          })
        return () => {
          alive = false
        }
      }, [])

      // Album images for the reference underlay, refreshed on the same cadence as
      // the canvas tab so the two surfaces stay in sync.
      useEffect(() => {
        let alive = true
        let timer = null
        const load = async () => {
          try {
            const res = await fetch('/plugin/comfy-status/album', { cache: 'no-store' })
            const data = await res.json()
            if (!alive || !data) return
            const options = []
            const metaByUrl = {}
            for (const item of data.items || []) {
              for (const image of item.images || []) {
                if (image && image.url) {
                  options.push({ url: image.url, label: image.filename || image.url })
                  metaByUrl[image.url] = item.meta || null
                }
              }
            }
            setReferenceOptions(options)
            setAlbumMetaByUrl(metaByUrl)
          } catch {
            // The album plugin may be off; the reference picker just stays empty.
          }
        }
        let refreshTimer = null
        const refreshSoon = () => {
          if (!alive) return
          load()
          if (refreshTimer) clearTimeout(refreshTimer)
          refreshTimer = setTimeout(() => {
            refreshTimer = null
            if (alive) load()
          }, 2500)
        }
        load()
        const unsubscribeEvents = comfyEvents.subscribe((event) => {
          const type = event && event.type
          if (type === 'execution_success' || type === 'executed') refreshSoon()
        })
        return () => {
          alive = false
          if (refreshTimer) clearTimeout(refreshTimer)
          unsubscribeEvents()
        }
      }, [albumNonce])

      useEffect(() => {
        if (!file) return undefined
        let alive = true
        setError('')
        setStatus('')
        fetch(API + '/workflow?file=' + encodeURIComponent(file), { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!alive) return
            if (!data.ok) throw new Error(data.error || '无法读取工作流')
            const wf = data.workflow
            const node = (wf.nodes || []).find((item) => item.type === NODE_TYPE)
            if (!node) {
              setError('这个工作流里没有 CreateBoundingBoxes 节点')
              setBoxes([])
              setGuides([])
              setSelected(null)
              setSummary('')
              return
            }
            const values = Array.isArray(node.widgets_values) ? node.widgets_values : []
            const width = typeof values[0] === 'number' ? values[0] : 1024
            const height = typeof values[1] === 'number' ? values[1] : 1024
            const resolver = (wf.nodes || []).find((item) => item.type === 'ResolutionSelector')
            const resolverValues = resolver && Array.isArray(resolver.widgets_values) ? resolver.widgets_values : []
            const wfRatio = typeof resolverValues[0] === 'string' ? resolverValues[0] : ''
            const wfMegapixels = typeof resolverValues[1] === 'number' ? resolverValues[1] : 1
            const wfMultiple = typeof resolverValues[2] === 'number' ? resolverValues[2] : 16
            const layoutNode = (wf.nodes || []).find((item) => item.type === 'MOSSImageLayoutPrompt')
            const wfSummary =
              layoutNode && Array.isArray(layoutNode.widgets_values) && typeof layoutNode.widgets_values[0] === 'string'
                ? layoutNode.widgets_values[0]
                : ''
            const stored = readDraft(file, WORKSPACE_DRAFT_PREFIX)
            const useWidth = stored && typeof stored.width === 'number' ? stored.width : width
            const useHeight = stored && typeof stored.height === 'number' ? stored.height : height
            setSize({ width: useWidth, height: useHeight })
            setRatio(stored && typeof stored.ratio === 'string' ? stored.ratio : wfRatio)
            setMegapixels(stored && typeof stored.megapixels === 'number' ? stored.megapixels : wfMegapixels)
            setMultiple(stored && typeof stored.multiple === 'number' ? stored.multiple : wfMultiple)
            setSummary(stored && typeof stored.summary === 'string' ? stored.summary : wfSummary)
            setBoxes(sanitizeBoxes(stored ? stored.boxes : [], useWidth, useHeight))
            setGuides(Array.isArray(stored && stored.guides) ? stored.guides.map(normalizeGuide).filter(Boolean) : [])
            // Whatever picture was being traced comes back with the draft.
            setReferenceUrl(stored && typeof stored.referenceUrl === 'string' ? stored.referenceUrl : '')
            setReferenceOpacity(
              stored && typeof stored.referenceOpacity === 'number' ? clamp(stored.referenceOpacity, 0, 100) : 55,
            )
            setNegative(stored && typeof stored.negative === 'string' ? stored.negative : '')
            setSelected(null)
            setDirty(Boolean(stored))
            if (stored) setStatus('已恢复上次未发送的编辑')
          })
          .catch((err) => {
            if (alive) setError(describeError(err))
          })
        return () => {
          alive = false
        }
      }, [file])

      useEffect(() => {
        if (!file || !dirty) return undefined
        const timer = setTimeout(() => {
          writeDraft(file, {
            width: size.width,
            height: size.height,
            ratio,
            megapixels,
            multiple,
            summary,
            boxes,
            guides,
            referenceUrl,
            referenceOpacity,
            negative,
          }, WORKSPACE_DRAFT_PREFIX)
        }, 400)
        return () => clearTimeout(timer)
      }, [file, dirty, size, ratio, megapixels, multiple, summary, boxes, guides, referenceUrl, referenceOpacity, negative])

      useEffect(() => jobStore.subscribe(() => setJob(jobStore.get())), [])

      // Polish chat history, kept per workflow file.
      const polishKey = 'dsh.comfy-canvas.polish.' + encodeURIComponent(String(file || ''))
      useEffect(() => {
        try {
          const raw = localStorage.getItem(polishKey)
          const parsed = raw ? JSON.parse(raw) : null
          polishStore.setHistory(parsed && Array.isArray(parsed.messages) ? parsed.messages : [])
        } catch {
          polishStore.setHistory([])
        }
      }, [polishKey])

      // Wheel zooms the board around the cursor; boxes fade and the reference
      // goes full opacity while scaling so the freshly generated picture can be
      // inspected underneath the layout.
      useEffect(() => {
        const node = stageNode
        if (!node) return undefined
        const onWheel = (event) => {
          event.preventDefault()
          const rect = node.getBoundingClientRect()
          if (rect.width === 0 || rect.height === 0) return
          setZoomOrigin({
            x: ((event.clientX - rect.left) / rect.width) * 100,
            y: ((event.clientY - rect.top) / rect.height) * 100,
          })
          setZoom((current) => clamp(current * (event.deltaY < 0 ? 1.12 : 0.89), 0.5, 4))
          setZooming(true)
          if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current)
          zoomTimerRef.current = setTimeout(() => {
            zoomTimerRef.current = null
            setZooming(false)
          }, 700)
        }
        node.addEventListener('wheel', onWheel, { passive: false })
        return () => {
          node.removeEventListener('wheel', onWheel)
          if (zoomTimerRef.current) {
            clearTimeout(zoomTimerRef.current)
            zoomTimerRef.current = null
            // Leaving mid-zoom must not leave the boxes dimmed on return.
            setZooming(false)
          }
        }
      }, [stageNode])

      // Middle-button drag: hide the boxes and pan the board to inspect the
      // reference picture without leaving the workspace.
      useEffect(() => {
        if (!viewing) return undefined
        const onMove = (event) => {
          const drag = panDragRef.current
          if (!drag) return
          setPan({
            x: drag.startPanX + (event.clientX - drag.startX),
            y: drag.startPanY + (event.clientY - drag.startY),
          })
        }
        const onUp = () => {
          panDragRef.current = null
          setViewing(false)
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onUp)
        return () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onUp)
        }
      }, [viewing])

      // The picture this workspace just produced becomes the reference underlay,
      // so the next pass can trace the result it got.
      useEffect(() => {
        if (!job || job.status !== 'done' || !job.imageUrl) return
        if (!job.id || pendingJobRef.current !== job.id) return
        pendingJobRef.current = ''
        setReferenceUrl(job.imageUrl)
        setDirty(true)
      }, [job])

      // Settled jobs must replace the stale "已提交，正在生成" note in the header.
      useEffect(() => {
        if (!job) return
        if (job.status === 'done') setStatus('生成完成')
        else if (job.status === 'error') setStatus(job.message || '生成失败')
      }, [job])

      const jobActive = job !== null && (job.status === 'queued' || job.status === 'running')
      useEffect(() => {
        if (!jobActive) return undefined
        setJobClock(Date.now())
        const timer = setInterval(() => setJobClock(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [jobActive])
      const jobElapsed = job && job.at ? Math.max(0, Math.floor((jobClock - job.at) / 1000)) : 0

      const changeBox = (index, patch) => {
        setBoxes((current) => current.map((box, at) => (at === index ? Object.assign({}, box, patch) : box)))
        setDirty(true)
      }
      const removeBox = (index) => {
        const removed = boxes[index]
        setRemovedRow(removed ? { index, label: String(index + 1) + '. ' + (boxLabel(removed) || '未命名') } : null)
        setBoxes((current) => current.filter((_, at) => at !== index))
        setSelected(null)
        setEditing(null)
        setDirty(true)
      }
      // Six rows are visible; a new row scrolls the list to the bottom and the
      // selected row is kept in view when it is picked on the board.
      useEffect(() => {
        const grew = boxes.length > prevCountRef.current
        prevCountRef.current = boxes.length
        const list = listRef.current
        if (!grew || !list) return undefined
        list.scrollTop = list.scrollHeight
        // The new row grows in from zero height, so the bottom keeps moving
        // during the animation: land on it again once it has finished.
        const timer = setTimeout(() => {
          list.scrollTop = list.scrollHeight
        }, 260)
        return () => clearTimeout(timer)
      }, [boxes.length])
      useEffect(() => {
        if (!removedRow) return undefined
        const timer = setTimeout(() => setRemovedRow(null), 220)
        return () => clearTimeout(timer)
      }, [removedRow])
      useEffect(() => {
        const list = listRef.current
        if (!list || selected === null) return
        const row = list.querySelector('[data-on="true"]')
        if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' })
      }, [selected])
      /** Empty the board in one step; the confirm dialog is the safety net. */
      const clearBoxes = () => {
        if (boxes.length === 0 || clearing) return
        const total = boxes.length
        // Rows collapse one after another; the board is emptied once they are gone.
        const step = Math.min(18, Math.floor(200 / Math.max(1, total)))
        setRemovedRow(null)
        setClearing(true)
        setTimeout(() => {
          setBoxes([])
          setSelected(null)
          setEditing(null)
          setDirty(true)
          setClearing(false)
          setStatus('已清空 ' + total + ' 个画框')
        }, 240 + step * total)
      }
      const addBox = () => {
        const next = {
          x: Math.round(size.width * 0.1),
          y: Math.round(size.height * 0.1),
          width: Math.round(size.width * 0.3),
          height: Math.round(size.height * 0.3),
          metadata: { type: 'obj', text: '', desc: '', palette: [] },
        }
        setBoxes((current) => [...current, next])
        setSelected(boxes.length)
        setDirty(true)
      }
      const addBoxAt = (x, y) => {
        const side = 100
        const next = {
          x: Math.round(clamp(x - side / 2, 0, Math.max(0, size.width - side))),
          y: Math.round(clamp(y - side / 2, 0, Math.max(0, size.height - side))),
          width: side,
          height: side,
          metadata: { type: 'obj', text: '', desc: '', palette: [] },
        }
        setBoxes((current) => [...current, next])
        setSelected(boxes.length)
        setDirty(true)
      }
      const startEdit = (index) => {
        const box = boxes[index]
        if (!box) return
        const meta = box.metadata || {}
        setSelected(index)
        setEditing(index)
        setDraft(meta.type === 'text' ? meta.text || '' : meta.desc || '')
      }
      const commitEdit = () => {
        if (editing === null) return
        const box = boxes[editing]
        if (box) {
          const meta = box.metadata || {}
          changeBox(editing, {
            metadata: Object.assign({}, meta, meta.type === 'text' ? { text: draft } : { desc: draft }),
          })
        }
        setEditing(null)
      }
      const cancelEdit = () => setEditing(null)
      const applyResolution = (nextRatio, nextMegapixels) => {
        const target = resolveSize(nextRatio, nextMegapixels, multiple)
        if (target.width === size.width && target.height === size.height) {
          setRatio(nextRatio)
          setMegapixels(nextMegapixels)
          return
        }
        const sx = target.width / Math.max(1, size.width)
        const sy = target.height / Math.max(1, size.height)
        setBoxes((current) =>
          current.map((box) => ({
            ...box,
            x: Math.round(clamp(box.x * sx, 0, Math.max(0, target.width - 1))),
            y: Math.round(clamp(box.y * sy, 0, Math.max(0, target.height - 1))),
            width: Math.max(8, Math.round(box.width * sx)),
            height: Math.max(8, Math.round(box.height * sy)),
          })),
        )
        setGuides((current) =>
          current.map((guide) => ({
            ...guide,
            pos: Math.round(guide.pos * (guide.axis === 'h' ? sy : sx)),
          })),
        )
        setSize(target)
        setRatio(nextRatio)
        setMegapixels(nextMegapixels)
        setDirty(true)
      }

      const quickGenerate = async () => {
        const plainPrompt = String(summary || '').trim()
        if (boxes.length === 0 && !plainPrompt) {
          setStatus('画布上还没有框：可以先写整图描述做文生图')
          return
        }
        const layout = boxes.length > 0 ? buildMossLayout(summary, size.width, size.height, boxes) : null
        const stored = canvasModelsRef.current || {}
        let sampling = stored.sampling || {}
        if (sampling.seedMode === 'random') {
          sampling = Object.assign({}, sampling, { seed: Math.floor(Math.random() * 1e15) })
          setCanvasModels(Object.assign({}, stored, { sampling }))
        }
        if (submitting) return
        setSubmitting(true)
        setStatus('正在提交…')
        try {
          const res = await fetch('/plugin/comfy-canvas/generate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              layout,
              plainPrompt: boxes.length === 0 ? plainPrompt : '',
              models: Object.assign({}, stored, { sampling }),
              width: size.width,
              height: size.height,
              negative,
            }),
          })
          const data = await res.json().catch(() => null)
          if (data && data.code === 'missing-models') {
            const missing = Array.isArray(data.missing) ? data.missing : []
            setQuickMissing(missing)
            setStatus('缺少模型：' + missing.map((entry) => entry.file).join('、'))
            return
          }
          if (!res.ok || !data || !data.ok) {
            throw new Error((data && data.error) || 'HTTP ' + res.status)
          }
          setQuickMissing(null)
          pendingJobRef.current = data.promptId || ''
          jobStore.start(data.promptId, 'canvas')
          setStatus('已提交，正在生成')
        } catch (err) {
          setStatus('提交失败：' + describeError(err))
        } finally {
          setSubmitting(false)
        }
      }

      const polishTotals = polishHistory.reduce(
        (acc, turn) => {
          if (!turn || turn.role !== 'assistant' || !turn.tokens) return acc
          acc.input += Number(turn.tokens.inputTokens) || 0
          acc.output += Number(turn.tokens.outputTokens) || 0
          return acc
        },
        { input: 0, output: 0 },
      )

      const formatTokens = (usage) => {
        if (!usage) return ''
        const input = Number(usage.inputTokens) || 0
        const output = Number(usage.outputTokens) || 0
        const total = Number(usage.totalTokens) || input + output
        return 'token 输入 ' + input + ' / 输出 ' + output + ' / 合计 ' + total
      }

      const parsePolishJson = (text) => {
        let raw = String(text || '').trim()
        const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw)
        if (fence) raw = fence[1].trim()
        try {
          const parsed = JSON.parse(raw)
          const items = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.items) ? parsed.items : null
          if (!items) return null
          return items
            .map((item) => ({
              id: item && item.id !== undefined ? String(item.id) : '',
              text: item && typeof item.text === 'string' ? item.text : '',
            }))
            .filter((item) => item.text)
        } catch {
          return null
        }
      }

    /** Board + summary reply: { summary, items }, same tolerance as items-only. */
    function parsePolishBoardJson(text) {
      let raw = String(text || '').trim()
      const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw)
      if (fence) raw = fence[1].trim()
      const items = parsePolishJsonText(raw)
      if (!items) return null
      let summary = ''
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed.summary === 'string') summary = parsed.summary.trim()
      } catch {
        // Items already parsed; the summary is optional.
      }
      return { items, summary }
    }

      const runPolishNow = () => {
        const instruction = polishInstruction.trim()
        const mode = polishMode === 'board' || polishMode === 'all' ? polishMode : 'single'
        const selectedBox = selected !== null && boxes[selected] ? boxes[selected] : null
        const describe = (box) => {
          const meta = box.metadata || {}
          return meta.type === 'text' ? String(meta.text || '') : String(meta.desc || '')
        }
        const targets =
          mode !== 'single'
            ? boxes.map((box, index) => ({
                id: String(index),
                kind: (box.metadata || {}).type === 'text' ? 'text' : 'obj',
                text: describe(box),
              }))
            : selectedBox
              ? [
                  {
                    id: String(selected),
                    kind: (selectedBox.metadata || {}).type === 'text' ? 'text' : 'obj',
                    text: describe(selectedBox),
                  },
                ]
              : []
        polishStore.start({
          mode,
          instruction,
          targets,
          summary,
          history: polishHistory,
          effort: polishEffort,
          provider: promptWriteProvider,
          model: promptWriteModel,
          key: polishKey,
        })
      }

      const applyPolish = () => {
        if (!polishResult) return
        if (polishResult.items) {
          const items = polishResult.items
          const matched = boxes.filter((box, index) => items.some((item) => item.id === String(index))).length
          setBoxes((current) =>
            current.map((box, index) => {
              const hit = items.find((item) => item.id === String(index))
              if (!hit) return box
              const meta = box.metadata || {}
              return Object.assign({}, box, {
                metadata: Object.assign({}, meta, meta.type === 'text' ? { text: hit.text } : { desc: hit.text }),
              })
            }),
          )
          setDirty(true)
          const wroteSummary = Boolean(polishResult.summary)
          if (wroteSummary) setSummary(polishResult.summary)
          polishStore.setMessage('已写入 ' + matched + ' 个框' + (wroteSummary ? '和整图描述' : ''))
          return
        }
        if (selected === null) {
          polishStore.setMessage('先选中一个框')
          return
        }
        const box = boxes[selected]
        if (!box) return
        const meta = box.metadata || {}
        changeBox(selected, {
          metadata: Object.assign({}, meta, meta.type === 'text' ? { text: polishResult.text } : { desc: polishResult.text }),
        })
        polishStore.setMessage('已写入当前框')
      }

      const clearPolishChat = () => {
        polishStore.clear(polishKey)
      }

      /** Freeze the whole board into a named archive that can be reloaded later. */
      const saveSnapshotNow = () => {
        const entry = {
          id: 'snap-' + Date.now().toString(36),
          name: (file ? file.replace(/\.json$/i, '') : '画板') + ' · ' + new Date().toLocaleString(),
          savedAt: Date.now(),
          file,
          width: size.width,
          height: size.height,
          ratio,
          megapixels,
          multiple,
          summary,
          boxes,
          guides,
          referenceUrl,
          referenceOpacity,
          negative,
        }
        const next = [entry, ...loadSnapshotList()].slice(0, 50)
        persistSnapshots(next)
        setSnapshots(next)
        setStatus('已保存画板：' + entry.name)
        // Thumbnail is written asynchronously so saving stays instant.
        makeThumbnail(referenceUrl).then((thumb) => {
          if (!thumb) return
          const current = loadSnapshotList()
          const updated = current.map((item) => (item && item.id === entry.id ? Object.assign({}, item, { thumb }) : item))
          persistSnapshots(updated)
          setSnapshots(updated)
        })
      }

      /** Fill a missing preview when the user hovers a legacy snapshot. */
      const thumbSnapshot = (entry) => {
        if (!entry || entry.thumb || !entry.referenceUrl) return
        makeThumbnail(entry.referenceUrl).then((thumb) => {
          if (!thumb) return
          const current = loadSnapshotList()
          const updated = current.map((item) => (item && item.id === entry.id ? Object.assign({}, item, { thumb }) : item))
          persistSnapshots(updated)
          setSnapshots(updated)
        })
      }

      const applySnapshot = (entry) => {
        if (!entry) return
        const useWidth = typeof entry.width === 'number' ? entry.width : size.width
        const useHeight = typeof entry.height === 'number' ? entry.height : size.height
        setSize({ width: useWidth, height: useHeight })
        if (typeof entry.ratio === 'string') setRatio(entry.ratio)
        if (typeof entry.megapixels === 'number') setMegapixels(entry.megapixels)
        if (typeof entry.multiple === 'number') setMultiple(entry.multiple)
        setSummary(typeof entry.summary === 'string' ? entry.summary : '')
        setBoxes(sanitizeBoxes(Array.isArray(entry.boxes) ? entry.boxes : [], useWidth, useHeight))
        setGuides(Array.isArray(entry.guides) ? entry.guides.map(normalizeGuide).filter(Boolean) : [])
        setReferenceUrl(typeof entry.referenceUrl === 'string' ? entry.referenceUrl : '')
        setReferenceOpacity(typeof entry.referenceOpacity === 'number' ? clamp(entry.referenceOpacity, 0, 100) : 55)
        setNegative(typeof entry.negative === 'string' ? entry.negative : '')
        setSelected(null)
        setDirty(true)
        setSnapshotOpen(false)
        setStatus('已载入画板：' + entry.name)
      }

      /** Layout-JSON item (abs_centralized yxyx) to one canvas box. */
      const layoutItemToBox = (item, width, height) => {
        const bbox = Array.isArray(item && item.bbox) ? item.bbox.map(Number) : null
        if (!bbox || bbox.length !== 4 || bbox.some((value) => !Number.isFinite(value))) return null
        const [y1, x1, y2, x2] = bbox
        return {
          x: width / 2 + Math.min(x1, x2),
          y: height / 2 + Math.min(y1, y2),
          width: Math.abs(x2 - x1),
          height: Math.abs(y2 - y1),
          metadata: {
            type: item.label === 'text' ? 'text' : item.label || 'object',
            character: item.label === 'character',
            desc: typeof item.caption === 'string' ? item.caption : '',
          },
        }
      }

      /** Fill the board (boxes, summary, ratio/MP, seed) from the reference image. */
      const importReferenceBoard = async () => {
        const reference = referenceUrl
        if (!reference) {
          setStatus('先选择参考图')
          setImportOpen(false)
          return
        }
        let filename = ''
        try {
          filename = new URL(reference, window.location.origin).searchParams.get('filename') || ''
        } catch {
          filename = ''
        }
        if (!filename) {
          setStatus('本地参考图没有画板参数')
          setImportOpen(false)
          return
        }
        setImportBusy(true)
        try {
          const res = await fetch('/plugin/comfy-status/output-meta?filename=' + encodeURIComponent(filename), {
            cache: 'no-store',
          })
          const data = await res.json().catch(() => null)
          const meta = data && data.ok ? data.meta : null
          let layout = meta && meta.layout ? meta.layout : null
          // The plugin's own generations carry the layout in the positive prompt
          // instead of a MOSSImageLayoutPrompt node.
          if (!layout && meta && meta.positive) {
            const raw =
              typeof meta.positive.raw === 'string'
                ? meta.positive.raw
                : typeof meta.positive.text === 'string'
                  ? meta.positive.text
                  : ''
            if (raw) {
              try {
                const parsed = JSON.parse(raw)
                if (parsed && typeof parsed === 'object') layout = parsed
              } catch {
                // Not a layout prompt: nothing to import.
              }
            }
          }
          const items = layout && Array.isArray(layout.items) ? layout.items : []
          if (!layout || items.length === 0) {
            setStatus('参考图里没有画板参数')
            setImportOpen(false)
            return
          }
          const width = meta && meta.size && Number.isFinite(meta.size.width) ? meta.size.width : size.width
          const height = meta && meta.size && Number.isFinite(meta.size.height) ? meta.size.height : size.height
          const summaryText =
            layout.summary && typeof layout.summary.caption === 'string'
              ? layout.summary.caption
              : typeof layout.summary === 'string'
                ? layout.summary
                : ''
          const nextBoxes = items.map((item) => layoutItemToBox(item, width, height)).filter(Boolean)
          setSize({ width, height })
          if (meta.resolution) {
            if (typeof meta.resolution.ratio === 'string') setRatio(meta.resolution.ratio)
            if (typeof meta.resolution.megapixels === 'number') setMegapixels(meta.resolution.megapixels)
            if (typeof meta.resolution.multiple === 'number') setMultiple(meta.resolution.multiple)
          }
          setSummary(summaryText)
          setBoxes(sanitizeBoxes(nextBoxes, width, height))
          if (meta.sampler && typeof meta.sampler.seed === 'number') {
            setCanvasModels({
              ...canvasModels,
              sampling: { ...(canvasModels.sampling || {}), seed: meta.sampler.seed },
            })
          }
          setSelected(null)
          setDirty(true)
          setStatus('已从参考图导入画板')
        } catch (error) {
          setStatus('读取参考图失败：' + String((error && error.message) || error))
        } finally {
          setImportBusy(false)
          setImportOpen(false)
        }
      }

      const removeSnapshot = (id) => {
        const next = loadSnapshotList().filter((item) => item && item.id !== id)
        persistSnapshots(next)
        setSnapshots(next)
      }

      /** Copy the sidebar's canvas-tab board into this workspace (one shot). */
      const importFromSidebar = () => {
        if (!file) return
        const source = readDraft(file)
        if (!source) {
          setStatus('侧边栏没有可导入的画板')
          return
        }
        const useWidth = typeof source.width === 'number' ? source.width : size.width
        const useHeight = typeof source.height === 'number' ? source.height : size.height
        setSize({ width: useWidth, height: useHeight })
        if (typeof source.ratio === 'string') setRatio(source.ratio)
        if (typeof source.megapixels === 'number') setMegapixels(source.megapixels)
        if (typeof source.multiple === 'number') setMultiple(source.multiple)
        setSummary(typeof source.summary === 'string' ? source.summary : '')
        setBoxes(sanitizeBoxes(source.boxes || [], useWidth, useHeight))
        setGuides(Array.isArray(source.guides) ? source.guides.map(normalizeGuide).filter(Boolean) : [])
        setReferenceUrl(typeof source.referenceUrl === 'string' ? source.referenceUrl : '')
        setReferenceOpacity(
          typeof source.referenceOpacity === 'number' ? clamp(source.referenceOpacity, 0, 100) : 55,
        )
        setNegative(typeof source.negative === 'string' ? source.negative : '')
        setSelected(null)
        setDirty(true)
        setStatus('已从侧边栏导入画板')
      }

      const sampling = canvasModels.sampling || {}
      // Sidebar can be dragged wider; the value persists as a preference. No
      // stored width (or the old 280 default) follows the window instead, so the
      // panel is not a narrow strip on a 1080p / 2K screen.
      const autoSide = Math.round(clamp(winW * 0.22, 280, 420))
      const storedSide = Number(panelWidth) || 0
      const sidePx = clamp(
        livePanelWidth === null ? (storedSide === 0 || storedSide === 280 ? autoSide : storedSide) : livePanelWidth,
        220,
        560,
      )
      const onPanelMove = (event) => {
        const drag = panelDragRef.current
        if (!drag) return
        setLivePanelWidth(clamp(drag.startWidth + (drag.startX - event.clientX), 220, 560))
      }
      const onPanelUp = () => {
        if (!panelDragRef.current) return
        panelDragRef.current = null
        window.removeEventListener('pointermove', onPanelMove)
        window.removeEventListener('pointerup', onPanelUp)
        window.removeEventListener('pointercancel', onPanelUp)
        setLivePanelWidth((current) => {
          if (current !== null) setPanelWidthPref(clamp(current, 220, 560))
          return null
        })
      }
      const onPanelDown = (event) => {
        event.preventDefault()
        panelDragRef.current = { startX: event.clientX, startWidth: sidePx }
        setLivePanelWidth(sidePx)
        window.addEventListener('pointermove', onPanelMove)
        window.addEventListener('pointerup', onPanelUp)
        window.addEventListener('pointercancel', onPanelUp)
      }

      if (!enabled) {
        return h('div', { style: EMPTY }, '独立画板工作台已在插件设置中关闭')
      }

      const stageContent = error
        ? h(
            'div',
            { style: Object.assign({}, EMPTY, { color: 'var(--dsw-alias-state-error-primary)' }) },
            error,
            /CreateBoundingBoxes|没有画板|工作流/.test(String(error))
              ? null
              : h(LaunchComfyButton, { marginTop: 8 }),
          )
        : files === null
          ? h('div', { style: EMPTY }, '正在读取工作流…')
          : files.length === 0
            ? h('div', { style: EMPTY }, '工作流目录是空的')
            : h(
              'div',
              {
                ref: boardWrapRef,
                style: {
                  position: 'relative',
                  flex: 'none',
                  width: 'min(100%, calc(100cqh * ' + (size.width / Math.max(1, size.height)) + '))',
                  aspectRatio: size.width + ' / ' + size.height,
                  display: 'flex',
                  transform: 'translate(' + pan.x + 'px, ' + pan.y + 'px) scale(' + zoom + ')',
                  transformOrigin: zoomOrigin.x + '% ' + zoomOrigin.y + '%',
                  transition: 'transform .12s ease-out',
                },
              },
              h(RulerLayer, {
                width: size.width,
                height: size.height,
                rulerOn,
                guides: viewing ? [] : guides,
                onGuidesChange: (next) => {
                  setGuides(next)
                  setDirty(true)
                },
                wrapRef: boardWrapRef,
              }),
              h(Board, {
                width: size.width,
                height: size.height,
                boxes,
                selected,
                onSelect: setSelected,
                onChange: changeBox,
                onRemove: removeBox,
                onAddAt: addBoxAt,
                editing,
                draft,
                onEditStart: startEdit,
                onDraftChange: setDraft,
                onEditCommit: commitEdit,
                onEditCancel: cancelEdit,
                preview,
                fill: true,
                guides,
                rotatable: true,
                showDimensions: true,
                dimBoxes: zooming,
                hideBoxes: viewing,
                reference: referenceUrl
                  ? { url: referenceUrl, opacity: zooming || viewing ? 1 : referenceOpacity / 100 }
                  : null,
              }),
            )

      if (view === 'chooser' || view === 'online' || view === 'text2img' || view === 'comic') {
        return h(
          'div',
          {
            key: view,
            style: {
              height: '100%',
              opacity: viewFading ? 0 : 1,
              transition: 'opacity 150ms ease',
              animation: 'dshPageIn 240ms cubic-bezier(0.22, 1, 0.36, 1) both',
            },
          },
          view === 'chooser'
            ? h(WorkbenchChooser, { onPick: changeView })
            : view === 'online'
              ? h(OnlineImagePanel, {
                  onBack: () => changeView('chooser'),
                  night: canvasNight,
                  themeMode: surfaceTheme.mode,
                  onTheme: surfaceTheme.cycle,
                })
              : view === 'comic'
                ? h(WorkbenchBoundary, null, h(ComicPanel, { onBack: () => changeView('chooser'), night: canvasNight }))
                : h(
                    WorkbenchBoundary,
                    null,
                    h(LocalText2ImgPanel, {
                      onBack: () => changeView('chooser'),
                      night: canvasNight,
                      themeMode: surfaceTheme.mode,
                      onTheme: surfaceTheme.cycle,
                    }),
                  ),
        )
      }

      return h(
        'div',
        {
          style: Object.assign({}, WORKSPACE_SHELL, {
            animation: 'dshPageIn 240ms cubic-bezier(0.22, 1, 0.36, 1) both',
          }),
          className: canvasNight ? 'dshComfySurface-dark' : 'dshComfySurface-light',
        },
        h(Styles),
        h(
          'div',
          { style: WORKSPACE_TOOLBAR, className: 'dshComfyWorkbenchBar' },
          importOpen
            ? h(
                'div',
                {
                  style: {
                    position: 'fixed',
                    inset: 0,
                    zIndex: 1300,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: 'rgba(0, 0, 0, 0.45)',
                  },
                  onClick: (event) => {
                    if (event.target === event.currentTarget) setImportOpen(false)
                  },
                },
                h(
                  'div',
                  {
                    style: {
                      width: 380,
                      maxWidth: 'calc(100vw - 40px)',
                      padding: '16px 18px',
                      borderRadius: 12,
                      border: '1px solid var(--dsw-alias-border-l2)',
                      background: 'var(--dsw-alias-bg-base)',
                      boxShadow: '0 24px 64px rgba(0, 0, 0, 0.35)',
                    },
                  },
                  h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 8 } }, '导入参考图画板'),
                  h(
                    'div',
                    { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.6 } },
                    '将会覆盖当前的画板设置（画框、整图描述、比例 / MP、种子），是否确认填入参考图的画板参数？',
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 } },
                    h('button', { className: 'dshCanvasBtn', onClick: () => setImportOpen(false) }, '取消'),
                    h(
                      'button',
                      {
                        className: 'dshCanvasBtn',
                        style: { background: 'var(--dsw-alias-state-business-primary)', borderColor: 'var(--dsw-alias-state-business-primary)', color: 'var(--dshcomfy-on-brand, #ffffff)' },
                        disabled: importBusy,
                        onClick: importReferenceBoard,
                      },
                      importBusy ? '导入中…' : '确认填入',
                    ),
                  ),
                ),
              )
            : null,
          h(
            'button',
            {
              title: '返回工作台选择',
              onClick: () => changeView('chooser'),
              style: {
                flexShrink: 0,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 30,
                borderRadius: 8,
                border: '1px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-layer-2)',
                color: 'var(--dsw-alias-label-primary)',
                cursor: 'pointer',
                transition: 'transform .16s ease, box-shadow .16s ease',
              },
              onMouseEnter: (event) => {
                event.currentTarget.style.transform = 'translateY(-1px)'
                event.currentTarget.style.boxShadow = '0 4px 12px rgba(0, 0, 0, 0.15)'
              },
              onMouseLeave: (event) => {
                event.currentTarget.style.transform = 'none'
                event.currentTarget.style.boxShadow = 'none'
              },
            },
            h(
              'svg',
              { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round', strokeLinejoin: 'round' },
              h('path', { d: 'M19 12H5' }),
              h('path', { d: 'm12 19-7-7 7-7' }),
            ),
          ),
          h(
            'div',
            { style: { flex: 'none', width: 150 } },
            h(Dropdown, {
              title: '选择工作流',
              placeholder: files && files.length > 0 ? '选择工作流' : '无工作流',
              value: file || '',
              options: (files || []).map((item) => ({ value: item.name, label: item.name })),
              onPick: (value) => setFile(value),
              dark: canvasNight,
              menuMinWidth: 260,
            }),
          ),
          h('span', { className: 'dshComfyBarSep' }),
          h(
            'button',
            {
              className: 'dshCanvasGhost',
              style: { flexShrink: 0 },
              title: '把侧边栏画框标签页的当前画板复制到这个工作台',
              onClick: importFromSidebar,
            },
            '导入侧边栏',
          ),
          h('span', { style: WORKSPACE_LABEL }, '参考'),
          h(
            'div',
            { style: { flex: 'none', width: 130 } },
            h(Dropdown, {
              title: '参考图（来自 ComfyUI 相册）',
              placeholder: '参考图',
              value: referenceUrl || '',
              options: [
                { value: '', label: '无' },
                ...referenceOptions.map((option) => ({ value: option.url, label: option.label })),
              ],
              onPick: (value) => {
                setReferenceUrl(value)
                setDirty(true)
              },
              dark: canvasNight,
            }),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dshCanvasGhost',
              style: { flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 4 },
              title: '读取参考图的画板参数（画框、描述、比例、MP、种子）覆盖当前画板',
              onClick: () => setImportOpen(true),
            },
            h(Icon, { name: 'scan', size: 12 }),
            h('span', null, '取画板'),
          ),
          referenceUrl
            ? h(
                React.Fragment,
                null,
                h('span', { style: WORKSPACE_LABEL }, '不透明'),
                h('input', {
                  type: 'number',
                  value: referenceOpacity,
                  min: 0,
                  max: 100,
                  step: 5,
                  style: Object.assign({}, WORKSPACE_FIELD, { width: 48 }),
                  onChange: (event) => {
                    const next = Number(event.target.value)
                    if (!Number.isFinite(next)) return
                    setReferenceOpacity(clamp(next, 0, 100))
                    setDirty(true)
                  },
                }),
                h('span', { style: WORKSPACE_LABEL }, '%'),
              )
            : null,
          h('span', { className: 'dshComfyBarSep' }),
          ratioOptions.length > 0
            ? h(
                React.Fragment,
                null,
                h('span', { style: WORKSPACE_LABEL }, '比例'),
                h(
                  'div',
                  { style: { flex: 'none', width: 116 } },
                  h(Dropdown, {
                    title: '画布比例',
                    placeholder: '选择比例',
                    value: ratio || ratioOptions[0] || '',
                    options: ratioOptions.map((option) => ({ value: option, label: option })),
                    onPick: (value) => applyResolution(value, megapixels),
                    dark: canvasNight,
                  }),
                ),
                h('span', { style: WORKSPACE_LABEL }, 'MP'),
                h('input', {
                  type: 'number',
                  value: megapixels,
                  min: 0.1,
                  max: 16,
                  step: 0.1,
                  style: Object.assign({}, WORKSPACE_FIELD, { width: 52 }),
                  onChange: (event) => {
                    const next = Number(event.target.value)
                    if (Number.isFinite(next) && next > 0) applyResolution(ratio || ratioOptions[0], next)
                  },
                }),
              )
            : null,
          h('span', { style: WORKSPACE_LABEL }, '种子'),
          h('input', {
            type: 'number',
            value: sampling.seed || 0,
            disabled: sampling.seedMode === 'random',
            style: Object.assign({}, WORKSPACE_FIELD, {
              width: 84,
              opacity: sampling.seedMode === 'random' ? 0.55 : 1,
            }),
            onChange: (event) => {
              const next = Number(event.target.value)
              if (!Number.isFinite(next)) return
              setCanvasModels(
                Object.assign({}, canvasModels, {
                  sampling: Object.assign({}, sampling, { seed: Math.max(0, Math.floor(next)) }),
                }),
              )
            },
          }),
          h(
            'button',
            {
              className: 'dshCanvasGhost',
              title:
                sampling.seedMode === 'random'
                  ? '随机模式已开启：每次快速生成换一个种子'
                  : '开启随机模式：每次快速生成自动换种子',
              style: Object.assign(
                { flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 4 },
                sampling.seedMode === 'random'
                  ? { background: 'var(--dsw-alias-state-business-primary)', borderColor: 'var(--dsw-alias-state-business-primary)', color: 'var(--dshcomfy-on-brand, #ffffff)', fontWeight: 600 }
                  : null,
              ),
              onClick: () => {
                const nextMode = sampling.seedMode === 'random' ? 'fixed' : 'random'
                const patch = { seedMode: nextMode }
                if (nextMode === 'random') patch.seed = Math.floor(Math.random() * 1e15)
                setCanvasModels(
                  Object.assign({}, canvasModels, { sampling: Object.assign({}, sampling, patch) }),
                )
              },
            },
            h(Icon, { name: 'shuffle', size: 12 }),
            h('span', null, '随机'),
          ),
          h('span', { style: { flex: 1 } }),
          h(
            'div',
            {
              style: { position: 'relative', flex: 'none', display: 'flex', gap: 6 },
            },
            h(
              'button',
              {
                className: 'dshCanvasGhost',
                style: { padding: '3px 8px', minHeight: 24 },
                onClick: saveSnapshotNow,
              },
              '保存画板',
            ),
            h(
              'button',
              {
                className: 'dshCanvasGhost',
                style: { padding: '3px 8px', minHeight: 24 },
                onClick: () => {
                  setSnapshots(loadSnapshotList())
                  setSnapshotOpen(!snapshotOpen)
                },
              },
              '档案',
            ),
            snapshotOpen
              ? h(
                  'div',
                  {
                    style: {
                      position: 'absolute',
                      top: 36,
                      // Anchored to the group's left edge: with right:0 the panel ran
                      // out of the workspace and under the host sidebar when the row
                      // wrapped and the group sat on the left.
                      left: 0,
                      zIndex: 60,
                      width: 300,
                      maxHeight: 280,
                      overflowY: 'auto',
                      padding: 6,
                      borderRadius: 8,
                      border: '1px solid var(--dsw-alias-border-l2)',
                      background: 'var(--dsw-alias-bg-base)',
                      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)',
                    },
                  },
                  snapshots.length === 0
                    ? h(
                        'div',
                        { style: { padding: 6, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                        '还没有保存的画板',
                      )
                    : snapshots.map((entry) =>
                        h(
                          'div',
                          {
                            key: entry.id,
                            style: { display: 'flex', alignItems: 'center', gap: 6, padding: '3px 0' },
                          },
                          h(
                            'button',
                            {
                              className: 'dshCanvasBtn',
                              style: {
                                flex: 1,
                                minWidth: 0,
                                textAlign: 'left',
                                fontSize: 11,
                                padding: '3px 6px',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              },
                              title: entry.name,
                              onClick: () => applySnapshot(entry),
                              onMouseEnter: () => thumbSnapshot(entry),
                            },
                            entry.name + ' · ' + (entry.width || '?') + '×' + (entry.height || '?'),
                          ),
                          entry.thumb
                            ? h('img', {
                                src: entry.thumb,
                                alt: '',
                                style: {
                                  width: 24,
                                  height: 24,
                                  objectFit: 'cover',
                                  borderRadius: 5,
                                  border: '1px solid var(--dsw-alias-border-l2)',
                                  flex: 'none',
                                },
                              })
                            : null,
                          h(
                            'button',
                            {
                              className: 'dshCanvasBtn',
                              style: { padding: '2px 6px', fontSize: 10, flex: 'none', minHeight: 24 },
                              title: '删除这份档案',
                              onClick: () => removeSnapshot(entry.id),
                            },
                            '删',
                          ),
                        ),
                      ),
                )
              : null,
          ),
          h('span', { className: 'dshComfyBarSep' }),
          h(
            'button',
            {
              className: 'dshCanvasGhost',
              style: { flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 4 },
              title: '标尺',
              onClick: () => setRulerOn(!rulerOn),
            },
            h(Icon, { name: 'ruler', size: 12 }),
            h('span', null, '标尺'),
          ),
          h(
            'button',
            {
              className: 'dshCanvasGhost',
              style: { flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 4 },
              title: '生成设置：模型 / LoRA / 采样',
              onClick: () => setModelPanel(true),
            },
            h(Icon, { name: 'sliders-horizontal', size: 12 }),
            h('span', null, '模型'),
          ),
          h('button', { className: 'dshCanvasGhost', style: { flexShrink: 0 }, onClick: addBox }, '加框'),
          h(
            'button',
            {
              className: 'dshCanvasBtn dshComfyGenBlue',
              disabled: submitting,
              style: {
                flexShrink: 0,
                background: 'var(--dsw-alias-state-business-primary)',
                borderColor: 'var(--dsw-alias-state-business-primary)',
                color: 'var(--dshcomfy-on-brand, #ffffff)',
                fontWeight: 600,
                opacity: submitting ? 0.6 : 1,
              },
              onClick: quickGenerate,
            },
            submitting ? '提交中…' : '快速生成',
          ),
          // Theme switch closes the row, like every other header in this plugin.
          h(SurfaceThemeButton, {
            night: canvasNight,
            mode: surfaceTheme.mode,
            onClick: surfaceTheme.cycle,
            // Same 30px box as the rest of this row.
            size: 30,
          }),
        ),
        h(
          'div',
          { style: WORKSPACE_BODY },
          h(
            'div',
            {
              ref: setStageNode,
              className: 'dshComfyDesk',
              style: WORKSPACE_STAGE,
              onMouseDown: (event) => {
                // Suppress the middle-button autoscroll.
                if (event.button === 1) event.preventDefault()
              },
              onPointerDown: (event) => {
                if (event.button !== 1) return
                event.preventDefault()
                // Middle double click resets zoom and pan.
                const now = Date.now()
                if (now - lastMiddleDownRef.current < 350) {
                  lastMiddleDownRef.current = 0
                  setZoom(1)
                  setZoomOrigin({ x: 50, y: 50 })
                  setPan({ x: 0, y: 0 })
                  panDragRef.current = null
                  setViewing(false)
                  return
                }
                lastMiddleDownRef.current = now
                panDragRef.current = {
                  startX: event.clientX,
                  startY: event.clientY,
                  startPanX: pan.x,
                  startPanY: pan.y,
                }
                setViewing(true)
              },
            },
            stageContent,
            // 生成进度做成卡片浮在画框右上角：顶栏只留按钮，进度跟着画面走。
            jobActive
              ? h(
                  'div',
                  {
                    style: {
                      position: 'absolute',
                      top: 10,
                      right: 12,
                      zIndex: 21,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 7,
                      padding: '5px 8px 5px 9px',
                      borderRadius: 10,
                      border: '1px solid var(--dsw-alias-border-l2)',
                      background: 'var(--dsw-alias-bg-base)',
                      boxShadow: '0 10px 26px rgba(0, 0, 0, 0.32)',
                      animation: 'dshComfyPanelIn 180ms cubic-bezier(.23, 1, .32, 1) both',
                    },
                  },
                  h('span', {
                    style: {
                      width: 7,
                      height: 7,
                      borderRadius: '50%',
                      flex: 'none',
                      background: 'var(--dsw-alias-state-error-primary)',
                      animation: 'dshComfyJobPulse 1.1s ease-in-out infinite',
                    },
                  }),
                  h(
                    'span',
                    { style: { fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-state-error-primary)', whiteSpace: 'nowrap' } },
                    job.status === 'running' ? '正在生成' : '排队中',
                  ),
                  job.progress
                    ? h(
                        'span',
                        {
                          style: {
                            fontSize: 10,
                            color: 'var(--dsw-alias-label-secondary)',
                            fontVariantNumeric: 'tabular-nums',
                          },
                        },
                        job.progress.value + '/' + job.progress.max,
                      )
                    : null,
                  h(
                    'span',
                    {
                      style: {
                        fontSize: 10,
                        color: 'var(--dsw-alias-label-secondary)',
                        fontVariantNumeric: 'tabular-nums',
                      },
                    },
                    jobElapsed + 's',
                  ),
                  h(
                    'div',
                    {
                      style: {
                        width: 72,
                        height: 3,
                        borderRadius: 99,
                        background: 'var(--dsw-alias-bg-layer-2)',
                        overflow: 'hidden',
                        flex: 'none',
                      },
                    },
                    h('div', {
                      style: Object.assign(
                        {
                          width: job.progress
                            ? Math.max(4, Math.min(100, (job.progress.value / job.progress.max) * 100)) + '%'
                            : '38%',
                          height: '100%',
                          borderRadius: 99,
                          background: 'linear-gradient(90deg, var(--dsw-alias-state-error-primary), var(--dsw-alias-state-warn-primary))',
                          transition: 'width 200ms ease',
                        },
                        job.progress ? null : { animation: 'dshComfyJobSlide 1.15s ease-in-out infinite' },
                      ),
                    }),
                  ),
                  h(
                    'button',
                    {
                      className: 'dshCanvasBtn',
                      style: {
                        flexShrink: 0,
                        padding: '2px 8px',
                        minHeight: 24,
                        color: 'var(--dsw-alias-state-error-primary)',
                        borderColor: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 50%, transparent)',
                      },
                      onClick: cancelTrackedJob,
                    },
                    '停止',
                  ),
                )
              : null,
            h(
              'div',
              {
                style: {
                  position: 'absolute',
                  right: 12,
                  bottom: 8,
                  fontSize: 10,
                  fontVariantNumeric: 'tabular-nums',
                  color: 'var(--dsw-alias-label-secondary)',
                  opacity: 0.75,
                  pointerEvents: 'none',
                  userSelect: 'none',
                },
              },
              size.width + ' × ' + size.height,
            ),
            h(
              'div',
              {
                style: {
                  position: 'absolute',
                  left: 12,
                  bottom: 8,
                  fontSize: 10,
                  color: 'var(--dsw-alias-label-secondary)',
                  opacity: 0.85,
                  pointerEvents: 'none',
                  userSelect: 'none',
                },
              },
              '按住中键拖动：隐藏画框，预览参考图 · 双击中键复位',
            ),
            // Status sits on the stage, next to the picture it talks about, so the
            // toolbar stays one row and the message is where the eye already is.
            status
              ? h(
                  'div',
                  {
                    // Keyed on the text so every new message replays the rise.
                    key: status,
                    className: 'dshComfyStatusPill',
                    style: {
                      position: 'absolute',
                      left: '50%',
                      bottom: 12,
                      transform: 'translateX(-50%)',
                      maxWidth: '60%',
                      padding: '4px 12px',
                      borderRadius: 999,
                      border: '1px solid var(--dsw-alias-border-l2)',
                      background: 'var(--dsw-alias-bg-base)',
                      color: 'var(--dsw-alias-label-secondary)',
                      fontSize: 11,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      pointerEvents: 'none',
                    },
                  },
                  status,
                )
              : null,
          ),
          h(
            'div',
            { style: Object.assign({}, WORKSPACE_SIDE, { width: sidePx, position: 'relative' }) },
            h('div', {
              style: {
                position: 'absolute',
                left: 0,
                top: 0,
                bottom: 0,
                width: 4,
                cursor: 'col-resize',
                zIndex: 5,
              },
              title: '拖动调整宽度（双击恢复默认）',
              onPointerDown: onPanelDown,
              onDoubleClick: () => setPanelWidthPref(0),
            }),
            h(
              'div',
              { style: WORKSPACE_AREA },
              boxes.length === 0
                ? h('div', { className: 'dshComfyBoxEmpty', style: EMPTY }, '在画布上双击空白加框')
                : h(
                    'div',
                    { style: { marginBottom: 12 } },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 } },
                      h('span', { style: { fontSize: 11, fontWeight: 600 } }, '画框'),
                      h(
                        'span',
                        { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                        boxes.length + ' 个',
                      ),
                      h('span', { style: { flex: 1 } }),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dshCanvasBtn',
                          title: '清空画板上的全部画框',
                          style: {
                            minHeight: 24,
                            padding: '2px 8px',
                            color: 'var(--dsw-alias-state-error-primary)',
                          },
                          onClick: () => setClearOpen(true),
                        },
                        '清空',
                      ),
                    ),
                    h(
                      'div',
                      {
                        ref: listRef,
                        className: 'dshComfyBoxList' + (clearing ? ' is-clearing' : ''),
                        style: {
                          position: 'relative',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 2,
                          // Six 28px rows plus the 2px gaps; the rest scrolls.
                          maxHeight: 178,
                          overflowY: 'auto',
                        },
                      },
                      removedRow
                        ? h(
                            'button',
                            {
                              type: 'button',
                              tabIndex: -1,
                              'aria-hidden': 'true',
                              className: 'dshCanvasOption dshComfyBoxRow is-ghost',
                              style: { top: removedRow.index * 30, flex: 'none', textAlign: 'left', padding: '0 8px', height: 28 },
                            },
                            removedRow.label,
                          )
                        : null,
                      ...boxes.map((box, index) =>
                        h(
                          'button',
                          {
                            key: index,
                            type: 'button',
                            className:
                              'dshCanvasOption dshComfyBoxRow' +
                              (removedRow && index >= removedRow.index ? ' is-pull' : ''),
                            'data-on': selected === index ? 'true' : 'false',
                            style: {
                              flex: 'none',
                              textAlign: 'left',
                              padding: '0 8px',
                              height: 28,
                              animationDelay: clearing
                                ? Math.min(18, Math.floor(200 / Math.max(1, boxes.length))) * index + 'ms'
                                : undefined,
                            },
                            onClick: () => setSelected(index),
                          },
                          String(index + 1) + '. ' + (boxLabel(box) || '未命名'),
                        ),
                      ),
                    ),
                  ),
              h(
                Collapse,
                { open: selected !== null && Boolean(boxes[selected]) },
                (() => {
                  const index = selected !== null && boxes[selected] ? selected : lastSelectedRef.current
                  const box = index !== null ? boxes[index] : null
                  if (!box) return null
                  const meta = box.metadata || {}
                  const isText = meta.type === 'text'
                  return h(
                    'div',
                    {
                      className: 'dshComfyBoxEditor',
                      style: {
                        marginBottom: 10,
                        paddingBottom: 10,
                        borderBottom: '1px solid var(--dsw-alias-border-l2)',
                      },
                    },
                    h(
                      'div',
                      { style: { fontSize: 11, fontWeight: 600, marginBottom: 6 } },
                      '第 ' + (index + 1) + ' 个框',
                    ),
                    h(
                      'div',
                      { style: { marginBottom: 6 } },
                      h(SegmentToggle, {
                        value: isText ? 'text' : 'obj',
                        options: [
                          { value: 'obj', label: '画面元素' },
                          { value: 'text', label: '文字' },
                        ],
                        onChange: (value) =>
                          changeBox(index, {
                            metadata: Object.assign({}, meta, { type: value }),
                          }),
                      }),
                    ),
                    h('textarea', {
                      value: meta.desc || '',
                      style: Object.assign({}, WORKSPACE_AREA_INPUT, { minHeight: 60 }),
                      onChange: (event) =>
                        changeBox(index, {
                          metadata: Object.assign({}, meta, { desc: event.target.value }),
                        }),
                    }),
                    !isText
                      ? h(
                          'label',
                          {
                            style: {
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              marginTop: 6,
                              fontSize: 11,
                              color: 'var(--dsw-alias-label-secondary)',
                              cursor: 'pointer',
                            },
                          },
                          h('input', {
                            type: 'checkbox',
                            checked: Boolean(meta.character),
                            onChange: (event) =>
                              changeBox(index, {
                                metadata: Object.assign({}, meta, { character: event.target.checked }),
                              }),
                          }),
                          h('span', null, '标记为人物（character）'),
                        )
                      : null,
                  )
                })(),
              ),
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'baseline',
                    gap: 8,
                    margin: '14px 0 2px',
                    paddingTop: 12,
                    borderTop: '1px solid var(--dsw-alias-border-l1)',
                  },
                },
                h('span', { style: { fontSize: 11, fontWeight: 600 } }, '画板'),
              ),
              h(
                'label',
                {
                  style: {
                    display: 'block',
                    fontSize: 11,
                    color: 'var(--dsw-alias-label-secondary)',
                    margin: '8px 0 4px',
                  },
                },
                '整图描述',
              ),
              h('textarea', {
                value: summary,
                style: WORKSPACE_AREA_INPUT,
                onChange: (event) => {
                  setSummary(event.target.value)
                  setDirty(true)
                },
              }),
              h(
                'label',
                {
                  style: {
                    display: 'block',
                    fontSize: 11,
                    color: 'var(--dsw-alias-label-secondary)',
                    margin: '10px 0 4px',
                  },
                },
                '负面提示词',
              ),
              h('textarea', {
                value: negative,
                style: Object.assign({}, WORKSPACE_AREA_INPUT, { minHeight: 60 }),
                placeholder: '留空则沿用模板',
                onChange: (event) => {
                  setNegative(event.target.value)
                  setDirty(true)
                },
              }),
              h(
                'div',
                {
                  style: {
                    marginTop: 12,
                    padding: 12,
                    border: '1px solid var(--dsw-alias-border-l1)',
                    borderRadius: 10,
                    background: 'var(--dsw-alias-bg-layer-1)',
                  },
                },
                h(
                  'div',
                  { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginBottom: 6 } },
                  h('span', { style: { fontSize: 11, fontWeight: 600, flex: 'none', whiteSpace: 'nowrap' } }, 'AI 润色'),
                  h(
                    'div',
                    { style: { flex: '1 1 120px', minWidth: 0 } },
                    h(LlmModelPicker, {
                      provider: promptWriteProvider,
                      model: promptWriteModel,
                      title: '润色模型（跟随默认时用 DSH 当前选中的模型）',
                      dark: canvasNight,
                      onPick: (next) => {
                        const parsed = parseRouteKey(next)
                        setPromptWriteProvider(parsed.provider)
                        setPromptWriteModel(parsed.model)
                      },
                    }),
                  ),
                  h(
                    'div',
                    { style: { flex: '1 1 120px', minWidth: 0 } },
                    h(Dropdown, {
                      title: '思考模式（档位按所选模型的支持情况列出）',
                      placeholder: '思考：默认',
                      value: polishEffort || '',
                      options: polishEfforts,
                      onPick: (value) => setPolishEffort(value),
                      dark: canvasNight,
                    }),
                  ),
                ),
                h(
                  'div',
                  { style: { position: 'relative', marginTop: 6 } },
                  h('textarea', {
                    value: polishInstruction,
                    style: Object.assign({}, WORKSPACE_AREA_INPUT, { minHeight: 52 }),
                    placeholder: '怎么润色（例如：更有电影感、补充材质细节）',
                    onChange: (event) => setPolishInstruction(event.target.value),
                  }),
                  polishBusy
                    ? h(
                        'div',
                        {
                          style: {
                            position: 'absolute',
                            inset: 0,
                            borderRadius: 6,
                            background: 'rgba(0, 0, 0, 0.38)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: 8,
                            color: '#ffffff',
                            fontSize: 11,
                            backdropFilter: 'blur(1px)',
                          },
                        },
                        h('span', {
                          style: {
                            width: 14,
                            height: 14,
                            borderRadius: '50%',
                            border: '2px solid rgba(255, 255, 255, 0.3)',
                            borderTopColor: '#ffffff',
                            animation: 'dshComfySpin 0.8s linear infinite',
                          },
                        }),
                        '润色中…',
                      )
                    : null,
                ),
                h(SegmentToggle, {
                  value: polishMode,
                  options: [
                    { value: 'single', label: '选中框' },
                    { value: 'board', label: '整个画板' },
                    { value: 'all', label: '画板 + 整图' },
                  ],
                  onChange: (value) => setPolishMode(value),
                }),
                h(
                  'div',
                  { style: { display: 'flex', gap: 6, marginTop: 6 } },
                  h(
                    'button',
                    {
                      // 和文生图的「AI 写/润色」同一套渐变橙红 + 光晕（.dshComfyAiBtn），
                      // 这里只留盒模型，颜色与动效交给基础表。
                      className: 'dshComfyAiBtn',
                      style: {
                        flex: 1,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 5,
                        padding: '7px 9px',
                        borderRadius: 8,
                        fontSize: 12,
                        fontWeight: 600,
                        fontFamily: 'inherit',
                        whiteSpace: 'nowrap',
                        cursor: polishBusy ? 'default' : 'pointer',
                      },
                      disabled: polishBusy,
                      onClick: runPolishNow,
                    },
                    polishBusy ? '润色中…' : '润色',
                  ),
                  polishResult
                    ? h(
                        'button',
                        {
                          className: 'dshCanvasBtn',
                          style: { flex: 1 },
                          onClick: applyPolish,
                        },
                        polishResult.summary ? '写入画板' : '写入画框',
                      )
                    : null,
                  h(
                    'button',
                    {
                      className: 'dshCanvasBtn',
                      style: { flex: 'none' },
                      onClick: () => setPolishChatOpen(true),
                    },
                    polishChatOpen ? '收起对话' : '查看对话',
                  ),
                ),
                polishBusy
                  ? h(
                      'div',
                      {
                        ref: streamRef,
                        style: {
                          marginTop: 6,
                          maxHeight: 150,
                          overflowY: 'auto',
                          padding: '6px 8px',
                          borderRadius: 6,
                          background: 'var(--dsw-alias-bg-layer-1)',
                          fontSize: 11,
                          lineHeight: 1.5,
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                        },
                      },
                      polish.stream,
                    )
                  : null,
                polishMsg
                  ? h(
                      'div',
                      { style: { marginTop: 6, fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } },
                      polishMsg,
                    )
                  : null,
                polish.ranAs
                  ? h(
                      'div',
                      { style: { marginTop: 4, fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } },
                      '模型：' + polish.ranAs,
                    )
                  : null,
                polish.skillLength !== null && polish.skillLength !== undefined
                  ? h(
                      'div',
                      { style: { marginTop: 4, fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } },
                      polish.skillLength > 0
                        ? 'moss skill：已加载（' + polish.skillLength + ' 字符）'
                        : 'moss skill：未加载（文件缺失？）',
                    )
                  : null,
                polishResult && polishResult.text
                  ? h(
                      'div',
                      {
                        style: Object.assign({}, WORKSPACE_AREA_INPUT, {
                          minHeight: 40,
                          maxHeight: 140,
                          marginTop: 6,
                          overflowY: 'auto',
                          fontSize: 11,
                          lineHeight: 1.5,
                          whiteSpace: 'pre-wrap',
                        }),
                      },
                      polishResult.text,
                    )
                  : null,
                polishResult && polishResult.summary
                  ? h(
                      'div',
                      {
                        style: {
                          fontSize: 11,
                          lineHeight: 1.4,
                          marginTop: 6,
                          padding: '4px 6px',
                          borderRadius: 6,
                          background: 'var(--dsw-alias-bg-layer-1)',
                          whiteSpace: 'pre-wrap',
                          maxHeight: 90,
                          overflowY: 'auto',
                        },
                      },
                      '整图描述：' + polishResult.summary,
                    )
                  : null,
                polishResult && polishResult.items
                  ? h(
                      'div',
                      { style: { marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 } },
                      ...polishResult.items.map((item, index) =>
                        h(
                          'div',
                          {
                            key: index,
                            style: {
                              fontSize: 11,
                              lineHeight: 1.4,
                              padding: '4px 6px',
                              borderRadius: 6,
                              background: 'var(--dsw-alias-bg-layer-1)',
                              whiteSpace: 'pre-wrap',
                              maxHeight: 90,
                              overflowY: 'auto',
                            },
                          },
                          (item.id ? '#' + (Number(item.id) + 1) + ' ' : '') + item.text,
                        ),
                      ),
                    )
                  : null,
                polishChatOpen
                  ? null
                  : null,
              ),
            ),
            h(
              'div',
              {
                style: {
                  flex: 'none',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  padding: '8px 10px',
                  borderTop: '1px solid var(--dsw-alias-border-l2)',
                },
              },
              h(
                'button',
                {
                  className: 'dshCanvasBtn',
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5,
                    width: '100%',
                    height: 28,
                    boxSizing: 'border-box',
                  },
                  title: '相册',
                  onClick: () => setAlbumOpen(true),
                },
                h(Icon, { name: 'images', size: 13 }),
                h('span', null, '相册'),
              ),
              h(
                'button',
                {
                  className: 'dshCanvasBtn',
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5,
                    width: '100%',
                    height: 28,
                    boxSizing: 'border-box',
                  },
                  title: preview ? '退出预览，显示画框' : '隐藏画框，按实际画面预览',
                  onClick: () => setPreview(!preview),
                },
                h(Icon, { name: preview ? 'eye-off' : 'eye', size: 13 }),
                h('span', null, preview ? '退出预览' : '预览'),
              ),
            ),
          ),
        ),
        polishChatOpen
          ? h(
              'div',
              {
                style: {
                  position: 'fixed',
                  inset: 0,
                  zIndex: 1400,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: 'rgba(0, 0, 0, 0.42)',
                },
                onClick: (event) => {
                  if (event.target === event.currentTarget) setPolishChatOpen(false)
                },
              },
              h(
                'div',
                {
                  style: {
                    width: 720,
                    maxWidth: 'calc(100vw - 40px)',
                    maxHeight: '72vh',
                    display: 'flex',
                    flexDirection: 'column',
                    borderRadius: 16,
                    border: '1px solid var(--dsw-alias-border-l2)',
                    background: 'var(--dsw-alias-bg-base)',
                    boxShadow: '0 24px 70px rgba(0, 0, 0, 0.3)',
                    overflow: 'hidden',
                    animation: 'dshPageIn 200ms cubic-bezier(0.22, 1, 0.36, 1) both',
                  },
                },
                h(
                  'div',
                  {
                    style: {
                      flex: 'none',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '12px 16px',
                      borderBottom: '1px solid var(--dsw-alias-border-l2)',
                    },
                  },
                  h(Icon, { name: 'info', size: 14 }),
                  h('span', { style: { fontSize: 13, fontWeight: 600 } }, '润色对话'),
                  h('span', { style: { flex: 1 } }),
                  h(
                    'span',
                    { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } },
                    '累计 token：输入 ' + polishTotals.input + ' / 输出 ' + polishTotals.output,
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dshCanvasBtn',
                      style: { padding: '2px 8px', fontSize: 10 },
                      title: '清空本轮的润色对话（不影响画板内容）',
                      onClick: clearPolishChat,
                    },
                    '清除对话',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => setPolishChatOpen(false),
                      style: {
                        width: 24,
                        height: 24,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        padding: 0,
                        borderRadius: '50%',
                        border: 0,
                        background: 'var(--dsw-alias-bg-layer-2)',
                        color: 'var(--dsw-alias-label-secondary)',
                        fontSize: 13,
                        fontFamily: 'inherit',
                        cursor: 'pointer',
                      },
                    },
                    '×',
                  ),
                ),
                h(
                  'div',
                  {
                    style: {
                      flex: 1,
                      minHeight: 0,
                      overflowY: 'auto',
                      padding: 16,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                    },
                  },
                  polishHistory.length === 0
                    ? h(
                        'div',
                        { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                        '还没有对话',
                      )
                    : polishHistory.map((turn, index) =>
                        h(
                          'div',
                          { key: index, style: { display: 'flex', flexDirection: 'column', gap: 3 } },
                          h(
                            'div',
                            {
                              style: {
                                fontSize: 10,
                                fontWeight: 600,
                                color:
                                  turn.role === 'assistant'
                                    ? 'var(--dsw-alias-state-business-primary)'
                                    : 'var(--dsw-alias-label-secondary)',
                              },
                            },
                            (turn.role === 'assistant' ? '助手' : '你') +
                              (turn.tokens ? ' · ' + formatTokens(turn.tokens) : ''),
                          ),
                          h(
                            'div',
                            {
                              style: {
                                fontSize: 12,
                                lineHeight: 1.55,
                                padding: '8px 10px',
                                borderRadius: 8,
                                background:
                                  turn.role === 'assistant'
                                    ? 'var(--dsw-alias-bg-layer-1)'
                                    : 'var(--dsw-alias-bg-layer-2)',
                                whiteSpace: 'pre-wrap',
                                wordBreak: 'break-word',
                              },
                            },
                            String(turn.text || ''),
                          ),
                        ),
                      ),
                ),
              ),
            )
          : null,
        // Always mounted: the component keeps itself on screen through its exit
        // animation, so `open` going false must not unmount it here.
        h(WorkspaceAlbum, {
          open: albumOpen,
          items: referenceOptions,
          metaByUrl: albumMetaByUrl,
          referenceUrl,
          onSetReference: (url) => {
            setReferenceUrl(url)
            setDirty(true)
          },
          onRefresh: () => setAlbumNonce((n) => n + 1),
          onClose: () => setAlbumOpen(false),
        }),
        h(ModelSettingsDialog, {
          open: modelPanel,
          models: canvasModels,
          onChange: setCanvasModels,
          onClose: () => setModelPanel(false),
          night: canvasNight,
        }),
        h(ConfirmDialog, {
          open: clearOpen,
          title: '清空全部画框？',
          message: '将删除画板上的全部 ' + boxes.length + ' 个画框。整图描述、负面提示词和生成设置会保留。此操作不能撤销。',
          confirmLabel: '清空画框',
          onConfirm: clearBoxes,
          onClose: () => setClearOpen(false),
        }),
      )
    }

    // ------------------------------------------------------------ 工作台相册
    // 样式集中在这里，颜色全部走 token（深色主题自动适配），由 ensureBaseStyle() 注入。
    const ALBUM_CSS = [
      '.dshComfyWA{position:absolute;inset:0;z-index:40;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);animation:dshComfyWAFade .16s ease both}',
      // 退场：整体淡出并略微收拢，顶栏上移、信息面板右移，像把画板重新翻出来。
      '.dshComfyWA.is-closing{animation:dshComfyWAOut .2s cubic-bezier(.4,0,1,1) both;pointer-events:none}',
      '@keyframes dshComfyWAFade{from{opacity:0}to{opacity:1}}',
      '@keyframes dshComfyWAOut{from{opacity:1;transform:scale(1)}to{opacity:0;transform:scale(.985)}}',
      '.dshComfyWA.is-closing .dshComfyWA-bar{transform:translateY(-8px);transition:transform .2s cubic-bezier(.4,0,1,1)}',
      '.dshComfyWA.is-closing .dshComfyWA-info{transform:translateX(14px);transition:transform .2s cubic-bezier(.4,0,1,1)}',
      '@keyframes dshComfyWARise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}',
      '@keyframes dshComfyWAPop{from{opacity:0;transform:scale(.96)}to{opacity:1;transform:none}}',
      '@keyframes dshComfyWASlide{from{opacity:0;transform:translateX(10px)}to{opacity:1;transform:none}}',
      '@keyframes dshComfyWAShimmer{from{background-position:200% 0}to{background-position:-200% 0}}',
      '@keyframes dshComfyWASpin{from{transform:rotate(0)}to{transform:rotate(360deg)}}',
      '.dshComfyWA-bar{flex:none;display:flex;align-items:center;gap:12px;height:48px;padding:0 14px;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base)}',
      '.dshComfyWA-left{display:flex;align-items:center;gap:8px;min-width:0}',
      '.dshComfyWA-title{margin:0;font-size:13px;font-weight:600;white-space:nowrap;min-width:4em}',
      '.dshComfyWA-count{font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap;min-width:5em}',
      '.dshComfyWA-fname{font-size:11px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.dshComfyWA-mid{display:flex;align-items:center;gap:8px}',
      '.dshComfyWA-right{margin-left:auto;display:flex;align-items:center;gap:6px}',
      '.dshComfyWA-btn{height:30px;padding:0 10px;display:inline-flex;align-items:center;gap:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap;transition:background .14s ease,border-color .14s ease,transform .1s ease,color .14s ease}',
      '.dshComfyWA-btn.is-ghost{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary)}',
      '.dshComfyWA-btn.is-primary{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dshcomfy-on-brand, #ffffff);font-weight:600}',
      '.dshComfyWA-btn.is-primary.is-on{background:var(--dsw-alias-bg-layer-1);border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);font-weight:400}',
      '.dshComfyWA-btn:active:not(:disabled){transform:scale(.97)}',
      '.dshComfyWA-icon{width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background .14s ease,color .14s ease,transform .1s ease}',
      '.dshComfyWA-icon:active{transform:scale(.96)}',
      '.dshComfyWA-icon.is-spinning svg{animation:dshComfyWASpin .6s cubic-bezier(.23,1,.32,1)}',
      '.dshComfyWA-btn:focus-visible,.dshComfyWA-icon:focus-visible,.dshComfyWA-seg button:focus-visible,.dshComfyWA-card:focus-visible,.dshComfyWA-act:focus-visible,.dshComfyWA-nav:focus-visible,.dshComfyWA-readout:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
      '.dshComfyWA-seg{position:relative;display:inline-flex;padding:2px;border-radius:9px;background:var(--dsw-alias-bg-layer-2)}',
      '.dshComfyWA-seg button{position:relative;z-index:1;height:26px;padding:0 10px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:color .16s ease}',
      '.dshComfyWA-seg button.is-on{color:var(--dsw-alias-label-primary);font-weight:600}',
      '.dshComfyWA-seg .thumb{position:absolute;top:2px;bottom:2px;left:2px;width:calc((100% - 4px) / var(--n,2));border-radius:7px;background:var(--dsw-alias-bg-base);box-shadow:0 1px 2px rgba(0,0,0,.12);transition:transform .22s cubic-bezier(.23,1,.32,1),width .22s cubic-bezier(.23,1,.32,1)}',
      '.dshComfyWA-zoom{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:9px;background:var(--dsw-alias-bg-layer-2)}',
      '.dshComfyWA-zoom .dshComfyWA-icon{width:26px;height:26px}',
      '.dshComfyWA-readout{min-width:48px;height:26px;padding:0 4px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;cursor:pointer}',
      '.dshComfyWA-content{flex:1;min-height:0;position:relative}',
      '.dshComfyWA-grid{height:100%;overflow-y:auto;padding:14px;display:grid;grid-template-columns:repeat(auto-fill,minmax(var(--thumb,160px),1fr));gap:10px;align-content:start;scrollbar-width:thin;scrollbar-color:rgba(0,0,0,.22) transparent}',
      '.dshComfyWA-card{position:relative;aspect-ratio:1;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;overflow:hidden;background:var(--dsw-alias-bg-layer-2);cursor:pointer;content-visibility:auto;contain-intrinsic-size:160px 160px;animation:dshComfyWARise .26s cubic-bezier(.23,1,.32,1) backwards;animation-delay:calc(min(var(--i,0),12) * 16ms);transition:transform .18s cubic-bezier(.23,1,.32,1),box-shadow .18s cubic-bezier(.23,1,.32,1),border-color .14s ease}',
      '.dshComfyWA-card img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block;transition:transform .24s cubic-bezier(.23,1,.32,1)}',
      '.dshComfyWA-card:active{transform:scale(.98)}',
      '.dshComfyWA-card .label{position:absolute;left:0;right:0;bottom:0;padding:14px 8px 5px;font-size:10px;line-height:1.4;text-align:left;color:#fff;background:linear-gradient(transparent,rgba(0,0,0,.6));overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.82;transition:opacity .14s ease}',
      '.dshComfyWA-badge{position:absolute;left:6px;top:6px;display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 7px;border-radius:999px;background:var(--dsw-alias-state-business-primary);color:var(--dshcomfy-on-brand, #ffffff);font-size:10px;font-weight:600;box-shadow:0 2px 8px rgba(0,0,0,.25)}',
      '.dshComfyWA-badge svg{width:11px;height:11px}',
      '.dshComfyWA-act{position:absolute;right:6px;top:6px;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:8px;background:rgba(0,0,0,.62);color:#fff;cursor:pointer;backdrop-filter:blur(4px);opacity:0;transform:translateY(-3px);transition:opacity .16s ease,transform .2s cubic-bezier(.23,1,.32,1),background .14s ease}',
      '.dshComfyWA-act:focus-visible{opacity:1;transform:none}',
      '.dshComfyWA-act.is-on{background:var(--dsw-alias-state-business-primary)}',
      '.dshComfyWA-act:active{transform:scale(.94)}',
      '.dshComfyWA-empty{grid-column:1 / -1;display:flex;flex-direction:column;align-items:center;gap:8px;padding:64px 16px;color:var(--dsw-alias-label-secondary);text-align:center}',
      '.dshComfyWA-empty svg{width:28px;height:28px;opacity:.6}',
      '.dshComfyWA-empty b{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.dshComfyWA-skeleton{border-radius:10px;aspect-ratio:1;background:linear-gradient(100deg,var(--dsw-alias-bg-layer-2) 30%,var(--dsw-alias-bg-layer-1) 50%,var(--dsw-alias-bg-layer-2) 70%);background-size:200% 100%;animation:dshComfyWAShimmer 1.1s linear infinite}',
      '.dshComfyWA-preview{position:absolute;inset:0;display:flex;min-height:0}',
      '.dshComfyWA-stage{position:relative;flex:1;min-width:0;overflow:hidden;overflow:clip;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-layer-1);cursor:zoom-in;touch-action:none;animation:dshComfyWAFade .18s ease both}',
      '.dshComfyWA-stage.is-zoomed{cursor:grab}',
      '.dshComfyWA-stage.is-panning{cursor:grabbing}',
      '.dshComfyWA-stage img{max-width:100%;max-height:100%;object-fit:contain;border-radius:8px;box-shadow:0 1px 2px rgba(0,0,0,.06),0 12px 36px rgba(0,0,0,.16);user-select:none;-webkit-user-drag:none;will-change:transform}',
      '.dshComfyWA-stage img.is-anim{transition:transform .22s cubic-bezier(.23,1,.32,1)}',
      '.dshComfyWA-stage img.is-enter{animation:dshComfyWAPop .2s cubic-bezier(.23,1,.32,1) backwards}',
      '.dshComfyWA-nav{position:absolute;top:50%;width:36px;height:36px;margin-top:-18px;display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.12);opacity:0;transition:opacity .16s ease,transform .1s ease,background .14s ease}',
      '.dshComfyWA-nav.is-prev{left:12px}.dshComfyWA-nav.is-next{right:12px}',
      '.dshComfyWA-nav:active{transform:scale(.94)}',
      '.dshComfyWA-stage:hover .dshComfyWA-nav,.dshComfyWA-nav:focus-visible{opacity:1}',
      '@media (hover:none){.dshComfyWA-nav{opacity:1}}',
      '.dshComfyWA-info{flex:none;width:300px;min-height:0;overflow-y:auto;overflow-x:hidden;border-left:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);padding:14px 14px 16px;display:flex;flex-direction:column;gap:14px;animation:dshComfyWASlide .22s cubic-bezier(.23,1,.32,1) backwards;scrollbar-width:thin}',
      '.dshComfyWA-sec h3{display:flex;align-items:center;gap:6px;margin:0 0 5px;font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary)}',
      '.dshComfyWA-sec h3 .spacer{flex:1}',
      '.dshComfyWA-sec p{margin:0;font-size:12px;line-height:1.6;word-break:break-word}',
      '.dshComfyWA-kv{display:grid;grid-template-columns:auto minmax(0,1fr);gap:3px 10px;font-size:12px}',
      '.dshComfyWA-kv dt{color:var(--dsw-alias-label-secondary)}',
      '.dshComfyWA-kv dd{margin:0;font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dshComfyWA-copy{position:relative;width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background .14s ease,color .14s ease}',
      '.dshComfyWA-copy span{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;transition:opacity .18s ease,transform .22s cubic-bezier(.23,1,.32,1),filter .18s ease}',
      '.dshComfyWA-copy svg{width:12px;height:12px}',
      '.dshComfyWA-copy .is-check{opacity:0;transform:scale(.6);filter:blur(2px);color:var(--dsw-alias-state-success-primary)}',
      '.dshComfyWA-copy.is-done .is-copy{opacity:0;transform:scale(.6);filter:blur(2px)}',
      '.dshComfyWA-copy.is-done .is-check{opacity:1;transform:none;filter:none}',
      '.dshComfyWA-info .dshComfyWA-btn.is-primary{width:100%;justify-content:center;height:34px;margin-top:auto}',
      '.dshComfyWA-toast{position:absolute;left:50%;bottom:18px;z-index:5;display:flex;align-items:center;gap:10px;height:34px;padding:0 6px 0 14px;border-radius:999px;background:#1e1e22;color:#fff;font-size:12px;white-space:nowrap;box-shadow:0 8px 24px rgba(0,0,0,.22);opacity:0;transform:translate(-50%,8px);pointer-events:none;transition:opacity .18s ease,transform .22s cubic-bezier(.23,1,.32,1)}',
      '.dshComfyWA-toast.is-on{opacity:1;transform:translate(-50%,0);pointer-events:auto}',
      '.dshComfyWA-toast button{height:24px;padding:0 10px;border:0;border-radius:999px;background:rgba(255,255,255,.14);color:#fff;cursor:pointer;transition:background .14s ease}',
      '@media (hover:hover) and (pointer:fine){',
      '.dshComfyWA-btn:not(.is-primary):hover:not(:disabled){background:var(--dsw-alias-bg-layer-1)}',
      '.dshComfyWA-btn.is-ghost:hover:not(:disabled){background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
      '.dshComfyWA-btn.is-primary:not(.is-on):hover:not(:disabled){background:var(--dsw-alias-state-business-primary);filter:brightness(1.08)}',
      '.dshComfyWA-btn.is-primary.is-on:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}',
      '.dshComfyWA-icon:hover{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
      '.dshComfyWA-readout:hover{background:var(--dsw-alias-bg-base)}',
      '.dshComfyWA-card:hover{transform:translateY(-2px);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,transparent);box-shadow:0 8px 22px rgba(0,0,0,.14)}',
      '.dshComfyWA-card:hover img{transform:scale(1.04)}',
      '.dshComfyWA-card:hover .label{opacity:1}',
      '.dshComfyWA-card:hover .dshComfyWA-act{opacity:1;transform:none}',
      '.dshComfyWA-act:hover{background:var(--dsw-alias-state-business-primary)}',
      '.dshComfyWA-copy:hover{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
      '.dshComfyWA-toast button:hover{background:rgba(255,255,255,.24)}',
      '}',
      '@media (prefers-reduced-motion:reduce){',
      '.dshComfyWA,.dshComfyWA-card,.dshComfyWA-stage,.dshComfyWA-stage img.is-enter,.dshComfyWA-info,.dshComfyWA-skeleton{animation:none}',
      '.dshComfyWA-card,.dshComfyWA-card img,.dshComfyWA-act,.dshComfyWA-nav,.dshComfyWA-seg .thumb,.dshComfyWA-toast,.dshComfyWA-copy span{transition:none}',
      '.dshComfyWA.is-closing,.dshComfyWA.is-closing .dshComfyWA-bar,.dshComfyWA.is-closing .dshComfyWA-info{animation:none;transition:none}',
      '.dshComfyWA-toast{transition:opacity .18s ease}',
      '}',
    ].join('')

    /** How long the album's exit animation runs; the unmount timer waits for it. */
    const ALBUM_EXIT_MS = 200

    /** ComfyUI serves a cheap webp preview when asked; grids must not decode full-size outputs. */
    function albumThumb(url) {
      return typeof url === 'string' && url.indexOf('/view?') >= 0 ? url + '&preview=webp' : url
    }

    /**
     * The album the MOSS workspace opens over itself: a grid of the plugin's own
     * outputs (or ComfyUI's output folder) and a preview with the generation
     * parameters. Picking an image hands it back as the board's reference.
     */
    function WorkspaceAlbum(props) {
      ensureBaseStyle()
      const reduced = useReducedMotion()
      const open = Boolean(props.open)
      const items = Array.isArray(props.items) ? props.items : []
      const metaByUrl = props.metaByUrl || {}
      const referenceUrl = props.referenceUrl || ''
      const [visible, setVisible] = useState(open)
      const [closing, setClosing] = useState(false)
      const [source, setSource] = useState('plugin')
      const [pick, setPick] = useState('')
      const [outputFiles, setOutputFiles] = useState([])
      const [loading, setLoading] = useState(false)
      const [extraMeta, setExtraMeta] = useState({})
      const [thumb, setThumb] = useState(160)
      const [zoom, setZoom] = useState({ scale: 1, x: 0, y: 0 })
      const [panning, setPanning] = useState(false)
      const [toast, setToast] = useState(null)
      const [spinning, setSpinning] = useState(false)
      const [refreshNonce, setRefreshNonce] = useState(0)
      const gridRef = useRef(null)
      const stageRef = useRef(null)
      const imgRef = useRef(null)
      const zoomRef = useRef(zoom)
      zoomRef.current = zoom
      const panRef = useRef(null)
      const toastTimer = useRef(0)
      const prevRef = useRef('')
      const sourceSegRef = useRef(null)
      const sizeSegRef = useRef(null)

      // The engine's folder can hold hundreds of files; cap what the grid mounts.
      const list = source === 'output' ? outputFiles.slice(0, 60) : items
      const index = pick ? list.findIndex((option) => option.url === pick) : -1
      const inPreview = index >= 0

      // Stays mounted through the exit animation; the parent only flips `open`.
      const visibleRef = useRef(open)
      useEffect(() => {
        if (open) {
          visibleRef.current = true
          setVisible(true)
          setClosing(false)
          return undefined
        }
        if (!visibleRef.current) return undefined
        setClosing(true)
        const timer = setTimeout(() => {
          visibleRef.current = false
          setVisible(false)
          setClosing(false)
          setPick('')
        }, ALBUM_EXIT_MS)
        return () => clearTimeout(timer)
      }, [open])

      // The engine's own output folder, fetched when that source is shown.
      useEffect(() => {
        if (!open || source !== 'output') return undefined
        let alive = true
        setLoading(true)
        fetch('/plugin/comfy-status/outputs', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (alive && data && data.ok && Array.isArray(data.files)) {
              setOutputFiles(data.files.map((file) => ({ url: file.url, label: file.name })))
            }
          })
          .catch(() => {
            // The engine may be offline; the grid simply stays empty.
          })
          .then(() => {
            if (alive) setLoading(false)
          })
        return () => {
          alive = false
        }
      }, [open, source, refreshNonce])

      // Output-folder images carry their parameters in the PNG itself; read them
      // lazily when one is opened in the preview.
      useEffect(() => {
        if (!pick || metaByUrl[pick] || extraMeta[pick]) return undefined
        if (pick.indexOf('type=output') < 0) return undefined
        let parsed = null
        try {
          parsed = new URL(pick, window.location.origin)
        } catch {
          return undefined
        }
        const filename = parsed.searchParams.get('filename')
        if (!filename) return undefined
        let alive = true
        fetch('/plugin/comfy-status/output-meta?filename=' + encodeURIComponent(filename), { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (alive && data && data.ok && data.meta) {
              setExtraMeta((current) => Object.assign({}, current, { [pick]: data.meta }))
            }
          })
          .catch(() => {
            // No embedded prompt (e.g. JPEG output); the panel just stays empty.
          })
        return () => {
          alive = false
        }
      }, [pick, metaByUrl, extraMeta])

      // ---------------------------------------------------------------- 缩放
      const applyZoom = (next, animate) => {
        zoomRef.current = next
        setZoom(next)
        const node = imgRef.current
        if (!node) return
        node.style.transform = 'translate(' + next.x + 'px,' + next.y + 'px) scale(' + next.scale + ')'
        node.classList.toggle('is-anim', Boolean(animate))
      }
      const zoomAt = (nextScale, mx, my, animate) => {
        const z = zoomRef.current
        const next = clamp(nextScale, 0.5, 5)
        const ratio = next / z.scale
        applyZoom({ scale: next, x: mx - ratio * (mx - z.x), y: my - ratio * (my - z.y) }, animate)
      }
      const resetZoom = (animate) => applyZoom({ scale: 1, x: 0, y: 0 }, animate)

      // Opening another image resets the view; the node was just remounted, so the
      // transform has to be reapplied to it.
      useLayoutEffect(() => {
        const z = { scale: 1, x: 0, y: 0 }
        zoomRef.current = z
        setZoom(z)
        const node = imgRef.current
        if (node) {
          node.style.transform = ''
          node.classList.remove('is-anim')
        }
      }, [pick])

      useEffect(() => {
        const node = stageRef.current
        if (!open || !inPreview || !node) return undefined
        const onWheel = (event) => {
          event.preventDefault()
          const rect = node.getBoundingClientRect()
          zoomAt(
            zoomRef.current.scale * (event.deltaY < 0 ? 1.12 : 0.89),
            event.clientX - (rect.left + rect.width / 2),
            event.clientY - (rect.top + rect.height / 2),
            false,
          )
        }
        node.addEventListener('wheel', onWheel, { passive: false })
        return () => node.removeEventListener('wheel', onWheel)
      }, [open, inPreview, pick])

      const onStageDown = (event) => {
        if (event.target.closest('.dshComfyWA-nav')) return
        const z = zoomRef.current
        panRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false, sx: z.x, sy: z.y }
        try {
          event.currentTarget.setPointerCapture(event.pointerId)
        } catch (error) {
          // Synthetic pointer: capture is not available, the handlers still work.
        }
      }
      const onStageMove = (event) => {
        const pan = panRef.current
        if (!pan || pan.id !== event.pointerId) return
        const dx = event.clientX - pan.x
        const dy = event.clientY - pan.y
        if (!pan.moved && Math.abs(dx) + Math.abs(dy) < 4) return
        pan.moved = true
        setPanning(true)
        applyZoom({ scale: zoomRef.current.scale, x: pan.sx + dx, y: pan.sy + dy }, false)
      }
      const onStageUp = (event) => {
        const pan = panRef.current
        if (!pan || pan.id !== event.pointerId) return
        const wasDrag = pan.moved
        panRef.current = null
        setPanning(false)
        if (wasDrag) return
        // No drag means a click: toggle 1× / 2× with the zoom centred on the click.
        const node = stageRef.current
        if (!node) return
        const rect = node.getBoundingClientRect()
        const mx = event.clientX - (rect.left + rect.width / 2)
        const my = event.clientY - (rect.top + rect.height / 2)
        if (zoomRef.current.scale > 1.01) resetZoom(true)
        else zoomAt(2, mx, my, true)
      }

      // ---------------------------------------------------------------- 键盘
      const step = (direction) => {
        if (list.length < 2 || index < 0) return
        setPick(list[(index + direction + list.length) % list.length].url)
      }
      useEffect(() => {
        if (!open) return undefined
        const onKey = (event) => {
          if (event.isComposing) return
          if (inPreview && (event.key === 'ArrowLeft' || event.key === 'ArrowRight') && list.length > 1) {
            event.preventDefault()
            event.stopPropagation()
            step(event.key === 'ArrowLeft' ? -1 : 1)
            return
          }
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          if (inPreview) setPick('')
          else if (props.onClose) props.onClose()
        }
        document.addEventListener('keydown', onKey, true)
        return () => document.removeEventListener('keydown', onKey, true)
      }, [open, inPreview, pick, list])

      const onGridKey = (event) => {
        const active = document.activeElement
        const card = active && active.closest ? active.closest('.dshComfyWA-card') : null
        if (!card || !gridRef.current) return
        const cards = [...gridRef.current.querySelectorAll('.dshComfyWA-card')]
        const i = cards.indexOf(card)
        if (i < 0) return
        const cols = cards.filter((node) => node.offsetTop === cards[0].offsetTop).length || 1
        let to = -1
        if (event.key === 'ArrowRight') to = Math.min(cards.length - 1, i + 1)
        else if (event.key === 'ArrowLeft') to = Math.max(0, i - 1)
        else if (event.key === 'ArrowDown') to = Math.min(cards.length - 1, i + cols)
        else if (event.key === 'ArrowUp') to = Math.max(0, i - cols)
        else if (event.key === 'Home') to = 0
        else if (event.key === 'End') to = cards.length - 1
        else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          setPick(list[i].url)
          return
        }
        if (to < 0) return
        event.preventDefault()
        cards[to].focus()
      }

      // ---------------------------------------------------------------- 分段胶囊
      // The thumb follows the selected button's real box. When the layout cannot be
      // measured (background tab, not laid out yet) the CSS equal-width fallback stays.
      const placeThumb = (seg) => {
        if (!seg) return
        const button = seg.querySelector('button.is-on')
        const node = seg.querySelector('.thumb')
        if (!button || !node || !button.offsetWidth) return
        node.style.width = button.offsetWidth + 'px'
        node.style.transform = 'translateX(' + (button.offsetLeft - 2) + 'px)'
      }
      const placeThumbs = () => {
        placeThumb(sourceSegRef.current)
        placeThumb(sizeSegRef.current)
      }
      useLayoutEffect(placeThumbs)
      useEffect(() => {
        window.addEventListener('resize', placeThumbs)
        document.addEventListener('visibilitychange', placeThumbs)
        let observer = null
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(placeThumbs)
          if (sourceSegRef.current) observer.observe(sourceSegRef.current)
          if (sizeSegRef.current) observer.observe(sizeSegRef.current)
        }
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(placeThumbs)
        return () => {
          window.removeEventListener('resize', placeThumbs)
          document.removeEventListener('visibilitychange', placeThumbs)
          if (observer) observer.disconnect()
        }
      }, [visible])

      // ---------------------------------------------------------------- 参考图与提示
      const showToast = (text, undo) => {
        setToast({ text, undo: Boolean(undo) })
        clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => setToast(null), 2600)
      }
      const setReference = (url) => {
        if (url === referenceUrl) {
          showToast('它已经是参考图', false)
          return
        }
        prevRef.current = referenceUrl
        if (props.onSetReference) props.onSetReference(url)
        showToast('已设为参考图', true)
      }
      const copyText = (button, value) => {
        if (!value) return
        const done = () => {
          button.classList.add('is-done')
          setTimeout(() => button.classList.remove('is-done'), 1200)
        }
        const fallback = () => {
          const area = document.createElement('textarea')
          area.value = value
          area.style.position = 'fixed'
          area.style.opacity = '0'
          document.body.appendChild(area)
          area.select()
          try {
            document.execCommand('copy')
          } catch (error) {
            // Nothing else to try; the text is still selectable by hand.
          }
          area.remove()
          done()
        }
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(value).then(done, fallback)
        else fallback()
      }
      const refresh = () => {
        setSpinning(true)
        setTimeout(() => setSpinning(false), 650)
        if (source === 'output') setRefreshNonce((value) => value + 1)
        else if (props.onRefresh) props.onRefresh()
        showToast('已刷新', false)
      }

      if (!visible) return null

      // ---------------------------------------------------------------- 预览信息
      const meta = inPreview ? metaByUrl[pick] || extraMeta[pick] || null : null
      const positive = meta && meta.positive && typeof meta.positive.text === 'string' ? meta.positive.text : ''
      const negative = meta && meta.negative && typeof meta.negative.text === 'string' ? meta.negative.text : ''
      const sizeText =
        meta && meta.size && typeof meta.size.width === 'number' && typeof meta.size.height === 'number'
          ? meta.size.width + ' × ' + meta.size.height
          : ''
      const models = meta && Array.isArray(meta.models) ? meta.models : []
      const sampler = meta && meta.sampler ? meta.sampler : null
      const isRef = inPreview && pick === referenceUrl
      const orDash = (value) => (value === null || value === undefined || value === '' ? '—' : String(value))
      const copyButton = (kind, label) =>
        h(
          'button',
          {
            type: 'button',
            className: 'dshComfyWA-copy',
            title: '复制' + label,
            'aria-label': '复制' + label,
            onClick: (event) => copyText(event.currentTarget, kind === 'positive' ? positive : negative),
          },
          h('span', { className: 'is-copy' }, h(Icon, { name: 'copy', size: 12 })),
          h('span', { className: 'is-check' }, h(Icon, { name: 'check', size: 12 })),
        )

      const seg = (ref, label, options, value, onPick) =>
        h(
          'div',
          { ref, className: 'dshComfyWA-seg', role: 'group', 'aria-label': label, style: { '--n': options.length } },
          h('span', { className: 'thumb' }),
          ...options.map((option) =>
            h(
              'button',
              {
                key: option.value,
                type: 'button',
                className: option.value === value ? 'is-on' : undefined,
                onClick: () => onPick(option.value),
              },
              option.label,
            ),
          ),
        )

      const grid = h(
        'div',
        { ref: gridRef, className: 'dshComfyWA-grid', style: { '--thumb': thumb + 'px' }, onKeyDown: onGridKey },
        loading
          ? Array.from({ length: 12 }, (unused, i) => h('div', { key: 'skeleton-' + i, className: 'dshComfyWA-skeleton' }))
          : list.length === 0
            ? h(
                'div',
                { className: 'dshComfyWA-empty' },
                h(Icon, { name: 'image', size: 28 }),
                h('b', null, source === 'output' ? '输出目录里没有图片' : '相册里还没有输出图'),
                h('span', null, '在画板上生成一张后会出现在这里'),
              )
            : list.map((option, i) => {
                const current = option.url === referenceUrl
                return h(
                  'div',
                  {
                    key: option.url,
                    className: 'dshComfyWA-card',
                    role: 'button',
                    tabIndex: 0,
                    'aria-label': option.label,
                    style: { '--i': i },
                    onClick: (event) => {
                      if (event.target.closest('.dshComfyWA-act')) return
                      setPick(option.url)
                    },
                    onContextMenu: (event) => {
                      event.preventDefault()
                      setReference(option.url)
                    },
                  },
                  h('img', { src: albumThumb(option.url), alt: '', loading: 'lazy', decoding: 'async' }),
                  h('span', { className: 'label' }, option.label),
                  current
                    ? h('span', { className: 'dshComfyWA-badge' }, h(Icon, { name: 'pin', size: 11 }), '参考图')
                    : null,
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dshComfyWA-act' + (current ? ' is-on' : ''),
                      title: '设为参考图',
                      'aria-label': '设为参考图',
                      onClick: (event) => {
                        event.stopPropagation()
                        setReference(option.url)
                      },
                    },
                    h(Icon, { name: 'pin', size: 14 }),
                  ),
                )
              }),
      )

      const preview = inPreview
        ? h(
            'div',
            { className: 'dshComfyWA-preview' },
            h(
              'div',
              {
                ref: stageRef,
                className:
                  'dshComfyWA-stage' + (zoom.scale > 1.01 ? ' is-zoomed' : '') + (panning ? ' is-panning' : ''),
                onPointerDown: onStageDown,
                onPointerMove: onStageMove,
                onPointerUp: onStageUp,
                onPointerCancel: () => {
                  panRef.current = null
                  setPanning(false)
                },
                onDoubleClick: (event) => {
                  event.preventDefault()
                  resetZoom(true)
                },
              },
              h('img', { key: pick, ref: imgRef, className: 'is-enter', src: pick, alt: list[index].label, draggable: false }),
              h(
                'button',
                { type: 'button', className: 'dshComfyWA-nav is-prev', 'aria-label': '上一张', onClick: () => step(-1) },
                h(Icon, { name: 'chevron-left', size: 14 }),
              ),
              h(
                'button',
                { type: 'button', className: 'dshComfyWA-nav is-next', 'aria-label': '下一张', onClick: () => step(1) },
                h(Icon, { name: 'chevron-right', size: 14 }),
              ),
            ),
            h(
              'aside',
              { className: 'dshComfyWA-info' },
              h(
                'div',
                { className: 'dshComfyWA-sec' },
                h('h3', null, '提示词', h('span', { className: 'spacer' }), copyButton('positive', '提示词')),
                h('p', null, positive || '（没有记录）'),
              ),
              h(
                'div',
                { className: 'dshComfyWA-sec' },
                h('h3', null, '负面提示词', h('span', { className: 'spacer' }), copyButton('negative', '负面提示词')),
                h('p', null, negative || '（没有记录）'),
              ),
              h(
                'div',
                { className: 'dshComfyWA-sec' },
                h('h3', null, '参数'),
                h(
                  'dl',
                  { className: 'dshComfyWA-kv' },
                  h('dt', null, '分辨率'),
                  h('dd', null, orDash(sizeText)),
                  h('dt', null, '采样器'),
                  h('dd', null, sampler ? orDash(sampler.name) + ' / ' + orDash(sampler.scheduler) : '—'),
                  h('dt', null, '步数 · CFG'),
                  h('dd', null, sampler ? orDash(sampler.steps) + ' · ' + orDash(sampler.cfg) : '—'),
                  h('dt', null, '种子'),
                  h('dd', null, sampler ? orDash(sampler.seed) : '—'),
                ),
              ),
              h(
                'div',
                { className: 'dshComfyWA-sec' },
                h('h3', null, '模型'),
                models.length === 0
                  ? h('p', null, '（没有记录）')
                  : h(
                      'dl',
                      { className: 'dshComfyWA-kv' },
                      ...models.map((model, i) => [
                        h('dt', { key: 'role-' + i }, String(model.role || '')),
                        h('dd', { key: 'name-' + i, title: String(model.name || '') }, String(model.name || '')),
                      ]),
                    ),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dshComfyWA-btn is-primary' + (isRef ? ' is-on' : ''),
                  onClick: () => setReference(pick),
                },
                isRef ? '已是参考图' : '设为参考图',
              ),
            ),
          )
        : null

      return h(
        'div',
        { className: 'dshComfyWA' + (closing ? ' is-closing' : '') },
        h(
          'div',
          { className: 'dshComfyWA-bar' },
          h(
            'div',
            { className: 'dshComfyWA-left' },
            inPreview
              ? h(
                  'button',
                  { type: 'button', className: 'dshComfyWA-btn is-ghost', onClick: () => setPick('') },
                  h(Icon, { name: 'arrow-left', size: 14 }),
                  '返回相册',
                )
              : null,
            h('h2', { className: 'dshComfyWA-title' }, inPreview ? '预览' : source === 'plugin' ? '相册' : '输出目录'),
            h(
              'span',
              { className: 'dshComfyWA-count' },
              inPreview ? index + 1 + ' / ' + list.length : loading ? '读取中…' : list.length + ' 张',
            ),
            inPreview ? h('span', { className: 'dshComfyWA-fname' }, list[index].label) : null,
          ),
          inPreview
            ? h(
                'div',
                { className: 'dshComfyWA-mid' },
                h(
                  'div',
                  { className: 'dshComfyWA-zoom', role: 'group', 'aria-label': '缩放' },
                  h(
                    'button',
                    { type: 'button', className: 'dshComfyWA-icon', title: '缩小', 'aria-label': '缩小', onClick: () => zoomAt(zoomRef.current.scale / 1.25, 0, 0, true) },
                    h(Icon, { name: 'zoom-out', size: 14 }),
                  ),
                  h(
                    'button',
                    { type: 'button', className: 'dshComfyWA-readout', title: '点击恢复 100%', onClick: () => resetZoom(true) },
                    Math.round(zoom.scale * 100) + '%',
                  ),
                  h(
                    'button',
                    { type: 'button', className: 'dshComfyWA-icon', title: '放大', 'aria-label': '放大', onClick: () => zoomAt(zoomRef.current.scale * 1.25, 0, 0, true) },
                    h(Icon, { name: 'zoom-in', size: 14 }),
                  ),
                  h(
                    'button',
                    { type: 'button', className: 'dshComfyWA-icon', title: '适应窗口', 'aria-label': '适应窗口', onClick: () => resetZoom(true) },
                    h(Icon, { name: 'maximize-2', size: 14 }),
                  ),
                ),
              )
            : h(
                'div',
                { className: 'dshComfyWA-mid' },
                seg(
                  sourceSegRef,
                  '图片来源',
                  [
                    { value: 'plugin', label: '相册' },
                    { value: 'output', label: '输出目录' },
                  ],
                  source,
                  (value) => {
                    setSource(value)
                    setPick('')
                  },
                ),
                seg(
                  sizeSegRef,
                  '缩略图大小',
                  [
                    { value: 120, label: '小' },
                    { value: 160, label: '中' },
                    { value: 210, label: '大' },
                  ],
                  thumb,
                  setThumb,
                ),
              ),
          h(
            'div',
            { className: 'dshComfyWA-right' },
            h(
              'button',
              {
                type: 'button',
                className: 'dshComfyWA-icon' + (spinning ? ' is-spinning' : ''),
                title: '刷新',
                'aria-label': '刷新',
                onClick: refresh,
              },
              h(Icon, { name: 'refresh', size: 14 }),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dshComfyWA-icon',
                title: '关闭（Esc）',
                'aria-label': '关闭（Esc）',
                onClick: () => (inPreview ? setPick('') : props.onClose && props.onClose()),
              },
              h(Icon, { name: 'x', size: 14 }),
            ),
          ),
        ),
        h('div', { className: 'dshComfyWA-content' }, inPreview ? preview : grid),
        h(
          'div',
          { className: 'dshComfyWA-toast' + (toast ? ' is-on' : ''), role: 'status', 'aria-live': 'polite' },
          toast ? h('span', null, toast.text) : null,
          toast && toast.undo
            ? h(
                'button',
                {
                  type: 'button',
                  onClick: () => {
                    if (props.onSetReference) props.onSetReference(prevRef.current)
                    setToast(null)
                  },
                },
                '撤销',
              )
            : null,
        ),
      )
    }

    /** Left-sidebar entry; hidden while its switch is off. */
    function WorkspaceIcon(props) {
      const [enabled] = usePref('canvasWorkspace')
      if (!enabled) return null
      return h(Icon, { name: 'scan', size: (props && props.size) || 16 })
    }

    const canvasHalf = {
      inject: ['slots'],
      apply(ctx) {
        ctx.inject(['sidebarRightTabs'], (tabCtx) => {
          // The canvas module can be switched off from the plugin page.
          let disposeType = null
          let lastCanvas = null
          const syncCanvasTab = () => {
            // 同上：只有 canvas 开关变化时才重挂 tab
            const enabled = Boolean(pluginPrefs.get().canvas)
            if (enabled === lastCanvas) return
            lastCanvas = enabled
            if (disposeType) {
              disposeType()
              disposeType = null
            }
            if (enabled) {
              disposeType = tabCtx.sidebarRightTabs.register({
                id: CANVAS_TAB_ID,
                kind: CANVAS_TAB_KIND,
                // Keep the body mounted while the tab is hidden, so only a reload
                // needs the stored draft for recovery.
                keepMounted: true,
                title: () => 'ComfyUI 画框 MOSS',
                guide: [
                  {
                    id: 'canvas',
                    order: 16,
                    title: () => 'ComfyUI 画框 MOSS',
                    description: () => 'MOSS 模型专用：编辑工作流的画框与版式提示词',
                    icon: CanvasIcon,
                  },
                ],
              })
            }
          }
          const unsubscribeCanvas = pluginPrefs.subscribe(syncCanvasTab)
          syncCanvasTab()
          tabCtx.effect(() => () => {
            unsubscribeCanvas()
            if (disposeType) {
              disposeType()
              disposeType = null
            }
          })

          tabCtx.slots.inject('sidebar.right.pane.tab', () =>
            tabCtx.slots.register({ name: 'sidebar.right.pane.tab', key: CANVAS_TAB_ID }, guardSlot(CanvasTab, '画框画布')),
          )
          tabCtx.slots.inject('sidebar.right.pane.tab.title', () =>
            tabCtx.slots.register({ name: 'sidebar.right.pane.tab.title', key: CANVAS_TAB_ID }, guardSlot(CanvasTitle, '画框标题')),
          )
        })

        // 对话分栏（照 oh-story 的实测实现）：
        //   · portal 目标是 [data-slot="conversation.session"]（该 wrapper 在 DSH 里是
        //     display:contents，所以它的孩子直接成为滚动态容器的 grid item）
        //   · 自己的根节点也 display:contents，面板本体占第 1 栏，聊天与输入框被规则推到第 2 栏
        //   · 宽度按 scroller.clientWidth 分三档（620 / 900），对应三套栅格
        const SPLIT_STYLE_ID = 'dsh-comic-split-css'

        function ensureSplitCss() {
          if (document.getElementById(SPLIT_STYLE_ID)) return
          const styleEl = document.createElement('style')
          styleEl.id = SPLIT_STYLE_ID
          const open = '[data-conversation-scroll]:has(> [data-slot="conversation.session"] > .dsh-comic-split)'
          styleEl.textContent = [
            open + '{display:grid;grid-template-columns:minmax(0,1fr) clamp(360px,38%,520px);grid-template-rows:minmax(0,1fr);min-height:0;overflow-x:hidden;overflow-y:auto;position:relative;scrollbar-gutter:stable;}',
            '[data-conversation-scroll][data-dsh-comic-layout="medium"]' + open.replace(/^\[data-conversation-scroll\]/, '') + '{grid-template-columns:minmax(0,1fr) clamp(300px,42%,360px);}',
            '[data-conversation-scroll][data-dsh-comic-layout="compact"]' + open.replace(/^\[data-conversation-scroll\]/, '') + '{grid-template-columns:minmax(0,1fr) clamp(240px,46%,300px);}',
            open + ' > [data-slot="conversation.session"] > :not(.dsh-comic-split){grid-column:2;grid-row:1;min-width:0;min-height:100%;border-left:1px solid var(--dsw-alias-border-l2);}',
            open + ' [data-chat-flow]:not([data-step-process-content]){padding-bottom:calc(max(var(--dsh-composer-height,152px),var(--dsh-comic-composer-height,0px)) + 16px);}',
            open + ' > [data-composer-seat]{grid-column:2;grid-row:1;align-self:start;min-width:0;width:100%;position:sticky;bottom:auto;top:calc(var(--dsh-comic-scroll-height,720px) - max(var(--dsh-composer-height,152px),var(--dsh-comic-composer-height,0px)));}',
            '.dsh-comic-split{display:contents;}',
            '.dsh-comic-split-panel{grid-column:1;grid-row:1;min-width:0;min-height:0;overflow:hidden;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);border-right:1px solid var(--dsw-alias-border-l2);position:sticky;top:0;height:100%;}',
            '.dsh-comic-split-host{flex:1 1 auto;min-height:0;height:100%;overflow:hidden;display:flex;flex-direction:column;}',
            '.dsh-comic-split-bar{display:none;}',
            '.dsh-comic-split-btn{border:none;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;padding:2px 6px;cursor:pointer;border-radius:5px;}',
            '.dsh-comic-split-btn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover);}',
            '.dsh-comic-split-grip{position:absolute;top:0;right:0;bottom:0;width:6px;cursor:col-resize;background:transparent;z-index:3;}',
            '.dsh-comic-split-grip:hover{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 35%, transparent);}',
            '.dsh-comic-split-launcher{position:fixed;right:16px;bottom:120px;z-index:9;display:flex;align-items:center;gap:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background-color:var(--dsw-alias-bg-base);background-image:none;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:20px;padding:4px 12px;cursor:pointer;box-shadow:0 4px 14px rgb(0 0 0 / 10%);}',
            '.dsh-comic-split-launcher:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border-color:var(--dsw-alias-state-business-primary);}',
            '.dsh-comic-split-panel{animation:dsh-comic-split-in 240ms cubic-bezier(.2,.8,.2,1) both;}',
            '[data-conversation-scroll]:has(> [data-slot="conversation.session"] > .dsh-comic-split) > [data-slot="conversation.session"] > .viewArea{animation:dsh-comic-split-chat 200ms ease-out both;}',
            '@keyframes dsh-comic-split-in{from{opacity:0;transform:translateX(-10px);}to{opacity:1;transform:none;}}',
            '@keyframes dsh-comic-split-chat{from{opacity:.35;}to{opacity:1;}}',
            '@media (prefers-reduced-motion: reduce){.dsh-comic-split-panel,[data-conversation-scroll]:has(> [data-slot="conversation.session"] > .dsh-comic-split) > [data-slot="conversation.session"] > .viewArea{animation:none;}}',
          ].join('\n')
          document.head.appendChild(styleEl)
        }

        const SPLIT_PREF_KEY = 'dsh.comic.split'
        function readSplitPref() {
          try {
            const raw = localStorage.getItem(SPLIT_PREF_KEY)
            const parsed = raw ? JSON.parse(raw) : null
            return parsed && typeof parsed === 'object' ? parsed : {}
          } catch (error) {
            return {}
          }
        }
        function writeSplitPref(patch) {
          try {
            localStorage.setItem(SPLIT_PREF_KEY, JSON.stringify(Object.assign({}, readSplitPref(), patch)))
          } catch (error) { /* ignore */ }
        }

        /** 收起后的启动按钮：贴在当前输入框正上方，随滚动/缩放重算。 */
        function ComicLauncher(props) {
          const ref = React.useRef(null)
          React.useEffect(function () {
            const place = function () {
              const btn = ref.current
              if (!btn) return
              const scroller = document.querySelector('[data-conversation-content]:not([data-sidebar-chat] *) > [data-conversation-scroll]')
              const seat = scroller ? scroller.querySelector(':scope > [data-composer-seat]') : null
              if (!seat) {
                btn.style.right = '16px'
                btn.style.bottom = '120px'
                btn.style.left = 'auto'
                btn.style.top = 'auto'
                return
              }
              // 座位是整栏宽度，输入卡片在中间；用输入框自身定位，才落在卡片正上方。
              const field = seat.querySelector('textarea')
                || seat.querySelector('[contenteditable="true"]')
                || seat.querySelector('input[type="text"]')
              const box = (field || seat).getBoundingClientRect()
              const btnBox = btn.getBoundingClientRect()
              const width = btnBox.width || 120
              const height = btnBox.height || 28
              // 水平居中在输入卡片上
              const left = Math.max(8, Math.min(box.left + box.width / 2 - width / 2, window.innerWidth - width - 8))
              // 完整地落在卡片上方，留 10px 间隙，不再压住输入框
              btn.style.left = left + 'px'
              btn.style.top = Math.max(8, box.top - height - 10) + 'px'
              btn.style.right = 'auto'
              btn.style.bottom = 'auto'
            }
            place()
            window.addEventListener('resize', place)
            window.addEventListener('scroll', place, true)
            const timer = setInterval(place, 600)
            return function () {
              window.removeEventListener('resize', place)
              window.removeEventListener('scroll', place, true)
              clearInterval(timer)
            }
          }, [])
          return h('button', {
            ref: ref,
            type: 'button',
            className: 'dsh-comic-split-launcher',
            title: '展开漫画画布',
            onClick: props.onOpen,
          }, '✦ 漫画画布')
        }


        /** 画布宿主：由 React 持有节点，脚本只在里面建画布。 */
        function ComicSplitHost(props) {
          const hostRef = React.useRef(null)
          const callbacks = React.useRef({})
          callbacks.current = { onToggleCompact: props && props.onToggleCompact, onCollapse: props && props.onCollapse }
          const [open, setOpen] = React.useState(false)
          const readModels = function () {
            const prefs = (pluginPrefs && pluginPrefs.get && pluginPrefs.get()) || {}
            return prefs.workspaceCanvasModels || prefs.canvasModels || null
          }
          const [models, setModels] = React.useState(readModels)
          React.useEffect(function () {
            const host = hostRef.current
            if (!host) return undefined
            let app = null
            try {
              app = createComicApp(host, Object.assign({}, comicAppOptions(), {
                openSettings: function () { setOpen(true) },
                onToggleCompact: function () {
                  const fn = callbacks.current.onToggleCompact
                  if (typeof fn === 'function') fn()
                },
                onCollapse: function () {
                  const fn = callbacks.current.onCollapse
                  if (typeof fn === 'function') fn()
                },
              }))
            } catch (error) {
              console.warn('[comfy-enhance] 画布挂载失败', error)
            }
            const unsubscribe = pluginPrefs && pluginPrefs.subscribe
              ? pluginPrefs.subscribe((function () {
                // 同上：只有模型配置真的变了才推给画布
                let lastJson = JSON.stringify(readModels())
                return function () {
                  const next = readModels()
                  const nextJson = JSON.stringify(next)
                  if (nextJson === lastJson) return
                  lastJson = nextJson
                  setModels(next)
                  if (app && app.setModels) app.setModels(next)
                }
              })())
              : function () {}
            return function () {
              try { if (typeof unsubscribe === 'function') unsubscribe() } catch (error) { /* ignore */ }
              try { if (app && app.destroy) app.destroy() } catch (error) { /* ignore */ }
            }
          }, [])
          const onChange = function (next) {
            setModels(next)
            if (pluginPrefs && pluginPrefs.set) pluginPrefs.set('workspaceCanvasModels', next)
            if (hostRef.current) { /* 画布侧会在订阅回调里刷新 */ }
          }
          return h(
            React.Fragment,
            null,
            h('div', { ref: hostRef, className: 'dsh-comic-split-host' }),
            createPortal
              ? createPortal(
                h(ModelSettingsDialog, {
                  open: open,
                  models: models || {},
                  onChange: onChange,
                  onClose: function () { setOpen(false) },
                  night: false,
                }),
                document.body,
              )
              : h(ModelSettingsDialog, {
                open: open,
                models: models || {},
                onChange: onChange,
                onClose: function () { setOpen(false) },
                night: false,
              }),
          )
        }

        function comicAppOptions() {
          const prefsOf = function () {
            return (pluginPrefs && pluginPrefs.get && pluginPrefs.get()) || {}
          }
          return {
            jobStore: jobStore,
            getModels: function () { return prefsOf().t2iModels || {} },
            getClipType: function () { return prefsOf().t2iClipType || '' },
            getCanvasModels: function () { const q = prefsOf(); return q.workspaceCanvasModels || q.canvasModels || null },
            getSummary: function () { return prefsOf().comicSummary || '' },
            saveSummary: function (text) {
              if (pluginPrefs && pluginPrefs.set) pluginPrefs.set('comicSummary', String(text || ''))
            },
            getPageSeed: function () { return prefsOf().comicPageSeed || null },
            savePageSeed: function (next) {
              if (pluginPrefs && pluginPrefs.set) pluginPrefs.set('comicPageSeed', next)
            },
          }
        }

        /**
         * 桥：渲染 marker（拿 ownerDocument）→ 找到该会话的 conversation.session 槽 →
         * 用 React portal 把分栏送进去。同时把宽度档位与两个高度变量写到 scroller 上。
         */
        function ComicSplitBridge(props) {
          const sessionId = props && props.sessionId
          const markerRef = React.useRef(null)
          const stored = readSplitPref()
          const [collapsed, setCollapsed] = React.useState(stored.collapsed === true)
          const [widthPx, setWidthPx] = React.useState(Number(stored.width) || 0)
          const [compactPane, setCompactPane] = React.useState(stored.compactPane === 'chat' ? 'chat' : 'canvas')
          const [forceCompact, setForceCompact] = React.useState(stored.forceCompact === true)
          const live = React.useRef({ collapsed: false, width: 0, pane: 'canvas' })
          live.current = { collapsed: collapsed, width: widthPx, pane: compactPane, forceCompact: forceCompact }
          const layoutRef = React.useRef(null)
          // 首帧时会话投影往往还没就绪；不能把"当下读不到"当成"不是漫画模式"，
          // 否则组件再也不会重算。改成定位时实时查。
          const enabledForLaunch = function () {
            return Boolean(sessionId) && comicModeNow(sessionId)
          }
          const comicModeNow = function (id) {
            try {
              const sessions = ctx.get ? ctx.get('sessions') : null
              const list = sessions && sessions.list && sessions.list.getSnapshot ? sessions.list.getSnapshot() : null
              const row = list && list.byId ? list.byId[id] : null
              return Boolean(row && row.projectionValues && row.projectionValues.agentPreset === 'comic')
            } catch (error) {
              return false
            }
          }
          const [target, setTarget] = React.useState(null)

          React.useEffect(function () {
            ensureSplitCss()
            const marker = markerRef.current
            const doc = marker && marker.ownerDocument ? marker.ownerDocument : document
            if (!sessionId) {
              setTarget(null)
              return undefined
            }
            const view = doc.defaultView
            const esc = view && view.CSS && view.CSS.escape ? view.CSS.escape(sessionId) : sessionId
            const contentSelector = '[data-conversation-content][data-conversation-session="' + esc + '"]:not([data-sidebar-chat] *)'
            const selector = contentSelector + ' > [data-conversation-scroll] > [data-slot="conversation.session"]'
            // 会话阶段：hero（空白开场）/ settling 时保持 DSH 默认样式，
            // 只有进入 active（已经真正开始对话）才切到画布分栏。
            const phaseActive = function () {
              const content = doc.querySelector(contentSelector)
              return Boolean(content) && content.getAttribute('data-content-phase') === 'active'
            }
            const locate = function () {
              const found = comicModeNow(sessionId) && phaseActive() ? doc.querySelector(selector) : null
              setTarget(function (current) { return current === found ? current : found })
            }
            locate()
            const observer = new MutationObserver(locate)
            observer.observe(doc.body || doc.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-content-phase'] })

            // 宽度档位 + 高度变量：oh-story 的做法，三档 620 / 900
            const scrollers = function () {
              return doc.querySelector(contentSelector + ' > [data-conversation-scroll]')
            }
            // 0.2.2 里槽的直接子节点是 .viewArea（flex:1 的一整块聊天），
            // 只靠 CSS 选择器会被它的 display:flex 吃掉，所以这里直接写内联样式。
            // 非漫画模式必须把布局完全交还给 DSH：清掉所有内联样式。
            const clearLayout = function (scroller) {
              scroller.style.removeProperty('display')
              scroller.style.removeProperty('grid-template-columns')
              scroller.style.removeProperty('grid-template-rows')
              scroller.style.removeProperty('overflow-y')
              const viewArea = scroller.querySelector(':scope > [data-slot="conversation.session"] > .viewArea')
              if (viewArea) {
                viewArea.style.removeProperty('grid-column')
                viewArea.style.removeProperty('grid-row')
                viewArea.style.removeProperty('min-width')
                viewArea.style.removeProperty('min-height')
                viewArea.style.removeProperty('overflow')
                viewArea.style.removeProperty('overflow-y')
                viewArea.style.removeProperty('overflow-x')
                viewArea.style.removeProperty('height')
              }
              const seat = scroller.querySelector(':scope > [data-composer-seat]')
              if (seat) {
                seat.style.removeProperty('grid-column')
                seat.style.removeProperty('grid-row')
                seat.style.removeProperty('min-width')
                seat.style.removeProperty('align-self')
                seat.style.removeProperty('position')
                seat.style.removeProperty('bottom')
                seat.style.removeProperty('margin-top')
                seat.style.removeProperty('top')
                seat.style.removeProperty('z-index')
              }
            }
            const publishLayout = function () {
              const scroller = scrollers()
              if (!scroller) return
              if (!comicModeNow(sessionId) || live.current.collapsed || !phaseActive()) {
                clearLayout(scroller)
                return
              }
              const composerSeat = scroller.querySelector(':scope > [data-composer-seat]')
              const viewArea = scroller.querySelector(':scope > [data-slot="conversation.session"] > .viewArea')
              const width = scroller.clientWidth
              const compact = width < 620 || live.current.forceCompact
              const pane = live.current.pane
              const storedWidth = Number(live.current.width) || 0
              const tier = compact ? 300 : width < 900 ? 360 : 520
              const minW = compact ? 240 : 300
              const rightPx = storedWidth ? Math.max(minW, Math.min(storedWidth, Math.floor(width * 0.7))) : 0
              const right = rightPx ? rightPx + 'px' : (compact ? 'clamp(240px,46%,300px)' : width < 900 ? 'clamp(300px,42%,360px)' : 'clamp(360px,38%,520px)')
              scroller.style.display = 'grid'
              scroller.style.gridTemplateColumns = compact && pane === 'canvas' ? 'minmax(0,1fr)' : compact && pane === 'chat' ? 'minmax(0,1fr) 0px' : 'minmax(0,1fr) ' + right
              scroller.style.gridTemplateRows = 'minmax(0,1fr)'
              scroller.style.overflowY = 'auto'
              if (viewArea) viewArea.style.display = compact && pane === 'canvas' ? 'none' : ''
              if (composerSeat) composerSeat.style.display = compact && pane === 'canvas' ? 'none' : ''
              if (composerSeat) {
                // 照 DSH 与 oh-story 的做法：座位在网格里 align-self:start，
                // 再用 sticky + 计算出的 top 贴在滚动视口底部。
                const seatHeight = composerSeat.getBoundingClientRect().height
                composerSeat.style.gridColumn = '2'
                composerSeat.style.gridRow = '1'
                composerSeat.style.minWidth = '0'
                composerSeat.style.alignSelf = 'start'
                composerSeat.style.position = 'sticky'
                composerSeat.style.bottom = 'auto'
                composerSeat.style.marginTop = '0'
                composerSeat.style.top = String(Math.max(0, scroller.clientHeight - seatHeight)) + 'px'
                composerSeat.style.zIndex = '9'
              }
              if (viewArea) {
                // 交还滚动给 DSH 自己的滚动容器（聊天要靠它滚动），
                // 画布用 sticky 钉住，所以不会被滚走。
                viewArea.style.gridColumn = '2'
                viewArea.style.gridRow = '1'
                viewArea.style.minWidth = '0'
                viewArea.style.minHeight = '0'
              }
              const layout = width < 620 ? 'compact' : width < 900 ? 'medium' : 'wide'
              if (scroller.dataset.dshComicLayout !== layout) scroller.dataset.dshComicLayout = layout
            }
            layoutRef.current = publishLayout
            publishLayout()
            let resizeObserver = null
            if (typeof ResizeObserver === 'function') {
              resizeObserver = new ResizeObserver(publishLayout)
              const scroller = scrollers()
              if (scroller) {
                resizeObserver.observe(scroller)
                const composerSeat = scroller.querySelector(':scope > [data-composer-seat]')
                if (composerSeat) resizeObserver.observe(composerSeat)
              }
            }
            const timer = setInterval(function () {
              locate()
              publishLayout()
            }, 500)

            return function () {
              observer.disconnect()
              clearInterval(timer)
              if (resizeObserver) resizeObserver.disconnect()
              const scroller = scrollers()
              if (scroller) {
                clearLayout(scroller)
                delete scroller.dataset.dshComicLayout
              }
            }
          }, [sessionId])

          const marker = h('span', { ref: markerRef, style: { display: 'none' }, 'aria-hidden': 'true' })
          const launcher = enabledForLaunch()
          if (collapsed && launcher) {
            return h(React.Fragment, null, marker, h(ComicLauncher, {
              onOpen: function () { setCollapsed(false); writeSplitPref({ collapsed: false }) },
            }))
          }

          if (target === null || !createPortal) return marker
          return h(
            React.Fragment,
            null,
            marker,
            createPortal(
              h('div', { className: 'dsh-comic-split' }, h(
                'div',
                {
                  className: 'dsh-comic-split-panel',
                  style: { gridColumn: '1', gridRow: '1', minWidth: 0, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column', alignSelf: 'stretch', position: 'sticky', top: 0, height: '100%' },
                },
                h(
                  'div',
                  { className: 'dsh-comic-split-bar' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-comic-split-btn',
                      title: '窄屏下在画布 / 对话之间切换',
                      onClick: function () {
                        const nextPane = compactPane === 'chat' ? 'canvas' : 'chat'
                        const nextCompact = !forceCompact
                        setCompactPane(nextPane)
                        setForceCompact(nextCompact)
                        writeSplitPref({ compactPane: nextPane, forceCompact: nextCompact })
                        setTimeout(function () { if (layoutRef.current) layoutRef.current() }, 0)
                      },
                    },
                    '切换',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-comic-split-btn',
                      title: '收起画布（回到纯对话）',
                      onClick: function () { setCollapsed(true); writeSplitPref({ collapsed: true }) },
                    },
                    '收起',
                  ),
                ),
                h(ComicSplitHost, {
                  onToggleCompact: function () {
                    const nextPane = compactPane === 'chat' ? 'canvas' : 'chat'
                    const nextCompact = !forceCompact
                    setCompactPane(nextPane)
                    setForceCompact(nextCompact)
                    writeSplitPref({ compactPane: nextPane, forceCompact: nextCompact })
                    setTimeout(function () { if (layoutRef.current) layoutRef.current() }, 0)
                  },
                  onCollapse: function () {
                    setCollapsed(true)
                    writeSplitPref({ collapsed: true })
                  },
                }),
                h('div', {
                  className: 'dsh-comic-split-grip',
                  title: '拖动调整宽度',
                  onPointerDown: function (event) {
                    event.preventDefault()
                    const startX = event.clientX
                    const startW = widthPx || (event.currentTarget.parentElement.getBoundingClientRect().width)
                    const onMove = function (moveEvent) {
                      const next = Math.max(240, Math.min(startW - (moveEvent.clientX - startX), Math.floor(window.innerWidth * 0.7)))
                      setWidthPx(Math.round(next))
                    }
                    const onUp = function () {
                      window.removeEventListener('pointermove', onMove)
                      window.removeEventListener('pointerup', onUp)
                      writeSplitPref({ width: live.current.width })
                    }
                    window.addEventListener('pointermove', onMove)
                    window.addEventListener('pointerup', onUp)
                  },
                }),
              )),
              target,
            ),
          )
        }

        /** 座位：声明子槽并渲染它。 */
        function ComicSplitSeat(props) {
          const Provider = props && props.SessionProvider
          const inner = props && typeof props.renderSlot === 'function' ? props.renderSlot('dsh-comic.workspace', {}) : null
          return Provider ? h(Provider, { empty: function () { return null } }, inner) : inner
        }

        ctx.slots.inject('shell.overlay', () => {
          ensureSplitCss()
          const seat = ctx.slots.register(
            { name: 'shell.overlay', id: 'dsh-comic-split', order: -100, children: { 'dsh-comic.workspace': { kind: 'single', scope: 'session' } } },
            guardSlot(ComicSplitSeat, '漫画分栏座位'),
          )
          const bridge = ctx.slots.register(
            {
              name: 'dsh-comic.workspace',
              inject: function (sessionId) {
                let preset = ''
                try {
                  const sessions = ctx.get ? ctx.get('sessions') : null
                  const list = sessions && sessions.list && sessions.list.getSnapshot ? sessions.list.getSnapshot() : null
                  const row = list && list.byId ? list.byId[sessionId] : null
                  if (row && row.projectionValues) preset = row.projectionValues.agentPreset || ''
                } catch (error) {
                  preset = ''
                }
                return { preset: preset }
              },
            },
            guardSlot(ComicSplitBridge, '漫画分栏'),
          )
          return [seat, bridge]
        })

        // The zoom view lives in the frame-wide overlay seat: it must cover every
        // column, and a `position: fixed` inside the pane is clipped by the layout.
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'comfy-canvas-zoom' }, guardSlot(ZoomHost, '放大视图')),
        )

        // Standalone workspace: a left-sidebar entry plus the main-panel page it
        // switches to. The entry follows the preference so switching it off
        // removes it from the sidebar immediately.
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: WORKSPACE_KEY }, guardSlot(CanvasWorkspace, 'Image 工作台')),
        )
        ctx.slots.inject('sidebar.panellist', () => {
          let disposeEntry = null
          let lastWorkspace = null
          const syncEntry = () => {
            const enabled = Boolean(pluginPrefs.get().canvasWorkspace)
            if (enabled === lastWorkspace) return
            lastWorkspace = enabled
            if (disposeEntry) {
              disposeEntry()
              disposeEntry = null
            }
            if (enabled) {
              disposeEntry = ctx.slots.register(
                {
                  name: 'sidebar.panellist',
                  id: WORKSPACE_KEY,
                  order: 20,
                  label: () => 'Image 工作台',
                },
                guardSlot(WorkspaceIcon, '工作台入口'),
              )
            }
          }
          const unsubscribeEntry = pluginPrefs.subscribe(syncEntry)
          syncEntry()
          return () => {
            unsubscribeEntry()
            if (disposeEntry) {
              disposeEntry()
              disposeEntry = null
            }
          }
        })
      },
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        // The status card can be switched off, so its registration follows the
        // preference instead of being fixed at apply time.
        safe('状态卡', () => ctx.slots.inject('sidebar.footer.action', () => {
          let dispose = null
          let lastStatus = null
          const sync = () => {
            // 偏好里任何一项变化都会走到这里（打字保存提示词也算），
            // 只有 status 开关本身变了才需要重挂，否则会不停重挂、状态卡闪烁。
            const enabled = Boolean(pluginPrefs.get().status)
            if (enabled === lastStatus) return
            lastStatus = enabled
            if (dispose) {
              dispose()
              dispose = null
            }
            if (enabled) {
              dispose = ctx.slots.register(
                {
                  name: 'sidebar.footer.action',
                  id: 'comfy-status',
                  order: -1,
                  label: () => 'ComfyUI 状态',
                },
                guardSlot(ComfyStatus, 'ComfyUI 状态'),
              )
            }
          }
          const unsubscribe = pluginPrefs.subscribe(sync)
          sync()
          return () => {
            unsubscribe()
            if (dispose) {
              dispose()
              dispose = null
            }
          }
        }))

        // This bundle's configuration block on its plugin page.
        safe('模块设置', () => ctx.slots.inject('plugins.bundle.config', () =>
          // Keyed by the bundle's package name: the plugin page looks configs up by that key.
        ctx.slots.register({ name: 'plugins.bundle.config', key: 'dsh-comfy-enhance' }, guardSlot(ModuleSettings, '模块设置')),
        ))

        // The album is an optional surface: without the right sidebar the status
        // card above must keep working, so it registers on its own sub-context.
        safe('相册', () => ctx.inject(['sidebarRightTabs'], (tabCtx) => {
          let disposeType = null
          let lastAlbum = null
          const syncAlbum = () => {
            // 同上：只有 album 开关变化时才重挂 tab
            const enabled = Boolean(pluginPrefs.get().album)
            if (enabled === lastAlbum) return
            lastAlbum = enabled
            if (disposeType) {
              disposeType()
              disposeType = null
            }
            if (enabled) {
              disposeType = tabCtx.sidebarRightTabs.register({
                id: TAB_ID,
                kind: TAB_KIND,
                title: () => 'ComfyUI 相册',
                guide: [
                  {
                    id: 'album',
                    order: 15,
                    title: () => 'ComfyUI 相册',
                    description: () => '浏览输出图、提示词与采样参数',
                    icon: AlbumIcon,
                  },
                ],
              })
            }
          }
          const unsubscribe = pluginPrefs.subscribe(syncAlbum)
          syncAlbum()
          tabCtx.effect(() => () => {
            unsubscribe()
            if (disposeType) {
              disposeType()
              disposeType = null
            }
          })

          tabCtx.slots.inject('sidebar.right.pane.tab', () =>
            tabCtx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, guardSlot(AlbumTab, 'ComfyUI 相册')),
          )
          tabCtx.slots.inject('sidebar.right.pane.tab.title', () =>
            tabCtx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, guardSlot(AlbumTitle, 'ComfyUI 相册标题')),
          )
        }))

        // The canvas half mounts its own tabs, overlay and page. It failing must
        // leave the cards above in place, so it gets the same guard.
        safe('画布', () => canvasHalf.apply(ctx))

        // The canvas draft card docks above the composer as a full-width entry —
        // the same place the queue/todo docks live — so it reads as part of the
        // conversation input instead of a floating overlay.
        safe('草稿卡', () => ctx.slots.inject('conversation.input.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.dock',
              id: 'dsh-comfy-draft',
              order: 40,
              label: () => 'ComfyUI 草稿',
            },
            guardSlot(DraftCard, 'ComfyUI 草稿'),
          ),
        ))
      },
    }
  },
})
