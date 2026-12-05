      if (!pickedHex) return;
      if (selectedIsTransparent) selectedAlpha = 1;
      selectedHex = pickedHex;
      hsb = _hexToHsb(pickedHex);
      selectedIsTransparent = false;
      selectedPresetIdx = -1;
      selectedPaletteAccentTone = '';
      updateSliders(); updatePicker(); updateSwatchHighlights();
      applyLive();
    } catch {
      // 取得キャンセル等は無視
    }
  });

  function applyPaletteAccentColor(hex, tone) {
    if (selectedIsTransparent) selectedAlpha = 1;
    selectedHex = hex;
    hsb = _hexToHsb(hex);
    selectedIsTransparent = false;
    selectedCustomIdx = -1;
    selectedPresetIdx = -1;
    selectedPaletteAccentTone = tone || '';
    updateSliders(); updatePicker(); updateSwatchHighlights();
    applyLive();
  }

  function refreshAccentSwatches() {
    const variants = getPaletteAccentVariants();
    accentSwatches.forEach(btn => {
      const info = variants.find(v => v.tone === btn.dataset.accentTone);
      btn.style.background = info.color;
      btn.dataset.hex = info.color;
      btn.title = `${info.label}: ${info.color}`;
    });
    updateSwatchHighlights();
  }

  const accentSwatches = getPaletteAccentVariants().map(info => {
    const btn = document.createElement('button');
    btn.className = 'gb-swatch gb-palette-os-accent-swatch';
    btn.type = 'button';
    btn.dataset.type = 'palette-accent';
    btn.dataset.accentTone = info.tone;
    btn.dataset.e2eId = `color-palette-os-accent-${info.tone}`;
    btn.setAttribute('data-palette-os-accent-swatch', info.tone);
    btn.setAttribute('aria-label', `${info.label}を選択`);
    btn.style.background = info.color;
    btn.dataset.hex = info.color;
    btn.title = `${info.label}: ${info.color}`;
    btn.addEventListener('click', () => {
      refreshAccentSwatches();
      applyPaletteAccentColor(btn.dataset.hex, info.tone);
    });
    return btn;
  });

  const onOsAccentChange = () => refreshAccentSwatches();
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('meldex-theme-os-accent-change', onOsAccentChange);
  }

  pickerRow.append(picker, saveBtn, eyedropBtn, ...accentSwatches);
  palette.appendChild(pickerRow);

  const hSlider = makeSlider('色相', 0, 360, hsb.h, v => { hsb.h = v; onSliderChange(); });
  const sSlider = makeSlider('彩度', 0, 100, hsb.s, v => { hsb.s = v; onSliderChange(); });
  const bSlider = makeSlider('明度', 0, 100, hsb.b, v => { hsb.b = v; onSliderChange(); });
  const aSlider = makeSlider('不透明度', 0, 100, Math.round(selectedAlpha * 100), v => { selectedAlpha = v / 100; selectedIsTransparent = false; selectedPresetIdx = -1; selectedPaletteAccentTone = ''; updatePicker(); updateSliderVisuals(); updateSwatchHighlights(); applyLive(); });
  aSlider.row.dataset.e2eId = 'color-palette-opacity';
  sliderSection.append(hSlider.row, sSlider.row, bSlider.row, aSlider.row);
  palette.appendChild(sliderSection);

  function updateSliderVisuals() {
    aSlider.slider.style.setProperty('--gb-color-axis-gradient', `linear-gradient(to right, transparent, ${currentHex()})`);
    aSlider.slider.style.setProperty('--gb-color-axis-thumb', currentOutputColor());
    const hue = ((Number(hsb.h) % 360) + 360) % 360;
    const saturation = Math.max(0, Math.min(100, Number(hsb.s) || 0));
    const brightness = Math.max(0, Math.min(100, Number(hsb.b) || 0));
    hSlider.slider.style.setProperty('--gb-color-axis-gradient', 'linear-gradient(to right, #f00 0%, #ff0 16.667%, #0f0 33.333%, #0ff 50%, #00f 66.667%, #f0f 83.333%, #f00 100%)');
    hSlider.slider.style.setProperty('--gb-color-axis-thumb', `hsl(${hue} 100% 50%)`);
    sSlider.slider.style.setProperty('--gb-color-axis-gradient', `linear-gradient(to right, hsl(${hue} 0% 50%), hsl(${hue} 100% 50%))`);
    sSlider.slider.style.setProperty('--gb-color-axis-thumb', `hsl(${hue} ${saturation}% 50%)`);
    bSlider.slider.style.setProperty('--gb-color-axis-gradient', `linear-gradient(to right, #000, ${_hsbToHex(hue, saturation, 100)})`);
    bSlider.slider.style.setProperty('--gb-color-axis-thumb', _hsbToHex(hue, saturation, brightness));
  }

  // 選んだカスタムカラーを調整している間は選択を保つ。＋ボタンはその色を上書きする（以前は調整した瞬間に選択が外れ、上書きできなかった）。
  function onSliderChange() { if (selectedIsTransparent) selectedAlpha = 1; selectedHex = ''; selectedIsTransparent = false; selectedPresetIdx = -1; selectedPaletteAccentTone = ''; updatePicker(); updateSliderVisuals(); updateSwatchHighlights(); applyLive(); }
  function updateSliders() {
    hSlider.slider.value = hsb.h; hSlider.valInput.value = hsb.h;
    sSlider.slider.value = hsb.s; sSlider.valInput.value = hsb.s;
    bSlider.slider.value = hsb.b; bSlider.valInput.value = hsb.b;
    aSlider.slider.value = Math.round(selectedAlpha * 100); aSlider.valInput.value = Math.round(selectedAlpha * 100);
    updateSliderVisuals();
    globalThis.GBUI?.refreshRangeFills?.(sliderSection);
  }

  // --- 閉じるボタン行 ---
  const closeRow = document.createElement('div');
  closeRow.className = 'gb-palette-close-row';
  const closeBtn = document.createElement('button');
  closeBtn.className = 'gb-btn-close'; closeBtn.textContent = '閉じる';
  closeBtn.dataset.e2eId = 'color-palette-close';
  closeBtn.title = 'カラーパレットを閉じる';
  closeBtn.setAttribute('aria-label', 'カラーパレットを閉じる');
  closeBtn.addEventListener('click', () => { if (typeof onClose === 'function') onClose(); });
  closeRow.append(customActionsRow, closeBtn);
  palette.appendChild(closeRow);

  // パレット要素が DOM から外れたら購読を解除する
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.body) {
    const cleanup = () => {
      if (!palette.isConnected) {
        if (typeof document.removeEventListener === 'function') {
          document.removeEventListener('gb-standard-palette-adjust-change', _onStandardPaletteAdjustChange);
        }
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('meldex-theme-os-accent-change', onOsAccentChange);
          window.removeEventListener('meldex-theme-color-set-change', onThemeColorSetChange);
          window.removeEventListener('meldex-theme-change', onThemeColorSetChange);
        }
        paletteObserver?.disconnect?.();
      }
    };
    const filter = (mutation) => !palette.isConnected || Array.from(mutation.removedNodes || []).some((node) => node === palette || !!node.contains?.(palette));
    const paletteObserver = window.GBMutationBus
      ? window.GBMutationBus.subscribe('color-palette-' + Math.random().toString(36).slice(2), { filter, callback: cleanup, throttle: 50 })
      : new MutationObserver(cleanup);
    if (!window.GBMutationBus) paletteObserver.observe(document.body, { childList: true, subtree: true });
  }

  // --- 更新関数 ---
  function updatePicker() { picker.value = currentHex(); }
  function updateSwatchHighlights() {
    const hex = currentHex().toLowerCase();
    presetMatrix.querySelectorAll('.gb-swatch').forEach(sw => {
      if (sw.dataset.type === 'transparent') sw.classList.toggle('selected', selectedIsTransparent);
      else sw.classList.toggle('selected', !selectedIsTransparent && selectedPresetIdx === parseInt(sw.dataset.presetIdx, 10) && sw.dataset.hex === hex);
    });
    customGrid.querySelectorAll('.gb-swatch').forEach(sw => {
      sw.classList.toggle('selected', !selectedIsTransparent && selectedCustomIdx === parseInt(sw.dataset.customIdx));
    });
    accentSwatches.forEach(sw => {
      sw.classList.toggle('selected', !selectedIsTransparent && selectedPaletteAccentTone === sw.dataset.accentTone && hex === _colorValueToHex(sw.dataset.hex));
    });
  }

  updateSliderVisuals();
  updateSwatchHighlights();
  return palette;
}
