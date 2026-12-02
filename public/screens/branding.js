'use strict';
/* Clinic branding screen — white-label settings for this clinic.
 *
 * Loaded after public/app.js; uses its helpers (get/post/patch/del,
 * esc(), toast(), cid(), isClinicOwner()) and the same card /
 * grid-form markup as the other screens.
 *
 * Exposes one function the coordinator wires in (into Settings):
 *   async function renderBranding()
 * It renders into #view when that element exists; otherwise it returns
 * the HTML string, so the coordinator can also drop it into TAB_RENDER
 * like every other screen and let renderTab() assign it to #tabContent.
 *
 * Section name: 'Clinic branding' — tab key (if wired as a tab):
 * 'branding'.
 *
 * What it does: clinic name, tagline (max 120 chars), accent colour
 * picker with a live preview, logo upload (file input -> data URL,
 * client-side type/size pre-check, server validates prefix + magic
 * bytes + 200KB cap), logo preview + remove, and the small
 * "Powered by Zenvy Digitals" line in the footer area. The logo is
 * stored as a data URL in the database — the app runs on Vercel
 * serverless where the filesystem is ephemeral, so a DB-stored logo
 * survives deploys.
 *
 * Only the clinic owner can change branding (the API enforces it with
 * requireClinicOwner); other roles see a read-only preview. The login
 * page keeps the Zenvy brand — pre-auth the app cannot know which
 * clinic is signing in, so per-clinic login branding is not faked.
 */

const BRAND_MAX_LOGO_BYTES = 500 * 1024; // 500KB decoded — must match the server cap (Pass 13)
const BRAND_MAX_COVER_BYTES = 1024 * 1024; // 1MB decoded — cover photo cap (Pass 13)
const BRAND_DEFAULT_ACCENT = '#1a73e8';

// Theme-switch generation (B6 race): two preset clicks in quick
// succession each run an async PATCH + applyBranding + renderTab. The
// FIRST click's server round-trip can resolve AFTER the second click's
// optimistic set and put the OLD theme back. Only the newest click may
// apply its server result; a superseded click stops silently.
let brandThemeSeq = 0;

/** Appearance & theme card (Pass 13): theme presets + manual custom
 *  colours + cover photo upload. Rendered inside Settings next to the
 *  branding card. Only the clinic owner can change it; other roles
 *  see which theme is active. */
function appearanceHtml(branding, canEdit) {
  const themes = Array.isArray(branding.themes) ? branding.themes : [];
  const preset = branding.themePreset || 'purple';
  const customSide = branding.themeSidebar || '#0b1f3a';
  const customAccent = branding.themeAccent || '#c9a227';
  const customMode = branding.themeMode || 'light';
  const presetCards = themes.length === 0
    ? '<p class="muted">Theme options are loading with the next update.</p>'
    : `<div class="preset-grid">${themes.map((t) => `
      <button type="button" class="preset-card ${preset === t.id ? 'active' : ''}" data-action="brand-theme-preset" data-preset="${esc(t.id)}" ${canEdit ? '' : 'disabled'}>
        <span class="prev" style="background:${esc(t.sidebar)}">
          <span class="mini-side" style="background:${esc(t.accent)}"></span>
          <span class="mini-lines"><i></i><i></i><i></i></span>
        </span>
        <span class="pname">${esc(t.name)}${t.id === 'purple' ? ' (Default)' : ''}${preset === t.id ? ' ✓' : ''}</span>
        <span class="pnote">${t.id === 'custom' ? 'Pick your own colours' : (t.mode === 'dark' ? 'Dark mode' : 'Light mode')}</span>
      </button>`).join('')}</div>`;
  return `
  <div class="card" id="appearance">
    <h2>Appearance &amp; theme</h2>
    <p>Choose how the app looks for your clinic. The theme applies to everyone in your clinic and stays until you change it. Your clinic logo and cover photo appear at the top of the dashboard.</p>
    ${presetCards}
    ${canEdit ? `
    <div id="customThemeBox" class="${preset === 'custom' ? '' : 'hidden'}" style="margin-top: 16px;">
      <h3 style="margin-top: 0;">Manual colours</h3>
      <p class="muted">Pick your own sidebar colour, accent colour and light or dark mode.</p>
      <form class="grid" data-form="theme-custom">
        <label>Sidebar colour
          <span style="display: flex; align-items: center; gap: 8px;">
            <input type="color" name="themeSidebar" value="${esc(customSide)}" style="width: 48px; height: 32px; padding: 0; border: 1px solid #ccc;">
            <code>${esc(customSide)}</code>
          </span>
        </label>
        <label>Accent colour
          <span style="display: flex; align-items: center; gap: 8px;">
            <input type="color" name="themeAccent" value="${esc(customAccent)}" style="width: 48px; height: 32px; padding: 0; border: 1px solid #ccc;">
            <code>${esc(customAccent)}</code>
          </span>
        </label>
        <label>Mode
          <select name="themeMode">
            <option value="light" ${customMode === 'light' ? 'selected' : ''}>Light</option>
            <option value="dark" ${customMode === 'dark' ? 'selected' : ''}>Dark</option>
          </select>
        </label>
        <span></span><span></span>
        <button class="btn" type="submit">Save custom theme</button>
      </form>
    </div>
    <h3 style="margin-top: 18px;">Cover photo</h3>
    ${branding.hasCover ? `
    <img class="cover-preview" src="${esc(branding.coverDataUrl)}" alt="Clinic cover photo">
    <div class="btnrow"><button class="btn danger small" data-action="brand-remove-cover">Remove cover photo</button></div>` : '<p class="muted">No cover photo yet — it appears as the banner at the top of your dashboard.</p>'}
    <label>Upload a cover photo (PNG or JPEG, max 1MB)
      <input type="file" data-input="brand-cover-file" accept="image/png,image/jpeg">
    </label>
    <p class="muted">A wide banner photo works best (about 1600 × 400). A square logo sits centred on a gradient band — it is never cropped, but it will look small.</p>
    <p class="muted">The cover photo is stored in the database (not as a file), so it survives app updates and deploys.</p>` : '<p>Only the clinic owner can change the appearance.</p>'}
  </div>`;
}

async function renderBranding() {
  const { branding } = await get(`/api/clinics/${cid()}/branding`);
  const canEdit = isClinicOwner();
  const accent = branding.accentColor || BRAND_DEFAULT_ACCENT;

  const html = `
  <div class="card">
    <h2>Clinic branding</h2>
    <p>Brand the software as your own clinic — your name, tagline, accent colour and logo appear in the app header, reports and Clinic Portal. Zenvy stays credited with a small “Powered by Zenvy Digitals” line.</p>
    <div class="card" id="brandPreview" style="border-left: 4px solid ${esc(accent)};">
      <div style="display: flex; align-items: center; gap: 12px;">
        ${branding.hasLogo ? `<img src="${esc(branding.logoDataUrl)}" alt="Clinic logo" style="max-height: 48px; max-width: 160px; object-fit: contain;">` : ''}
        <div>
          <strong style="font-size: 1.15em; color: ${esc(accent)};">${esc(branding.name)}</strong>
          ${branding.tagline ? `<div class="muted">${esc(branding.tagline)}</div>` : ''}
        </div>
      </div>
      <p class="muted" style="margin-bottom: 0;">Preview — this is how your clinic name, logo and accent colour will look at the top of the app and your reports.</p>
    </div>
    ${canEdit ? `
    <form class="grid" data-form="branding">
      <label>Clinic name<input name="name" required value="${esc(branding.name)}"></label>
      <label>Tagline (max 120 characters)<input name="tagline" maxlength="120" value="${esc(branding.tagline || '')}" placeholder="e.g. Compassionate ABA therapy for every child"></label>
      <label>Accent colour
        <span style="display: flex; align-items: center; gap: 8px;">
          <input type="color" name="accentColor" value="${esc(accent)}" style="width: 48px; height: 32px; padding: 0; border: 1px solid #ccc;">
          <code id="brandHexLabel">${esc(accent)}</code>
        </span>
      </label>
      <span></span><span></span>
      <button class="btn" type="submit">Save branding</button>
      <button class="btn ghost" type="button" data-action="brand-clear-accent">Clear accent colour</button>
    </form>
    <div class="card">
      <h3 style="margin-top: 0;">Logo</h3>
      ${branding.hasLogo ? `
      <p><img src="${esc(branding.logoDataUrl)}" alt="Current clinic logo" style="max-height: 96px; max-width: 320px; object-fit: contain; border: 1px solid #e0e0e0; padding: 8px; background: #fff;"></p>
      <div class="btnrow"><button class="btn danger small" data-action="brand-remove-logo">Remove logo</button></div>` : '<p class="muted">No logo yet — upload one below.</p>'}
      <label>Upload a logo (PNG or JPEG, max 500KB)
        <input type="file" data-input="brand-logo-file" accept="image/png,image/jpeg">
      </label>
      <p class="muted">The logo is stored in the database (not as a file), so it survives app updates and deploys.</p>
    </div>` : '<p>Only the clinic owner can change branding.</p>'}
    <p class="muted" style="text-align: center; margin-bottom: 0;">Powered by Zenvy Digitals</p>
  </div>
  ${appearanceHtml(branding, canEdit)}`;

  const view = document.querySelector('#view');
  if (view) {
    view.innerHTML = html;
    wireBranding(view);
    return;
  }
  // No #view element (the app uses #tabContent via renderTab): return the
  // HTML and wire it once the coordinator drops it into the page.
  setTimeout(() => {
    const host = document.querySelector('#tabContent');
    if (host) wireBranding(host);
  }, 0);
  return html;
}

function wireBranding(root) {
  if (!root || root._brandWired) return;
  root._brandWired = true;

  // Live preview: colour picker -> hex label + preview border/name colour.
  root.addEventListener('input', (e) => {
    if (!e.target || e.target.name !== 'accentColor') return;
    const hex = e.target.value;
    const label = root.querySelector('#brandHexLabel');
    if (label) label.textContent = hex;
    const preview = root.querySelector('#brandPreview');
    if (preview) preview.style.borderLeftColor = hex;
    const nameEl = preview && preview.querySelector('strong');
    if (nameEl) nameEl.style.color = hex;
  });

  root.addEventListener('submit', async (e) => {
    const form = e.target;
    if (!form.dataset) return;
    if (form.dataset.form === 'theme-custom') {
      e.preventDefault();
      const data = {};
      for (const el of new FormData(form).entries()) data[el[0]] = el[1];
      let prevBranding = null;
      try {
        const nameForm = root.querySelector('form[data-form="branding"]');
        const name = (nameForm && nameForm.elements && nameForm.elements.name ? nameForm.elements.name.value : '')
          || (state.branding && state.branding.name) || '';
        // Hold the pending custom theme locally (as with presets) and
        // apply the PATCH response directly — no re-GET, toast only
        // once the confirmed theme is on screen (Pass 13.4).
        prevBranding = state.branding;
        if (state.branding) {
          state.branding = { ...state.branding, themePreset: 'custom', themeSidebar: data.themeSidebar, themeAccent: data.themeAccent, themeMode: data.themeMode };
        }
        const saved = await trackThemeSave(patch(`/api/clinics/${cid()}/branding`, { name, themePreset: 'custom', themeSidebar: data.themeSidebar, themeAccent: data.themeAccent, themeMode: data.themeMode }));
        if (saved && saved.branding) {
          state.branding = saved.branding;
          document.documentElement.style.setProperty('--clinic-accent', saved.branding.accentColor || '#1a73e8');
          applyTheme(saved.branding);
          renderSideBrand(saved.branding);
        } else {
          await applyBranding();
        }
        toast('Custom theme saved.');
        renderTab();
      } catch (err) {
        if (prevBranding) {
          state.branding = prevBranding;
          applyTheme(prevBranding);
          renderSideBrand(prevBranding);
        }
        toast(err.message, true);
      }
      return;
    }
    if (form.dataset.form !== 'branding') return;
    e.preventDefault();
    const data = {};
    for (const el of new FormData(form).entries()) data[el[0]] = el[1];
    try {
      await patch(`/api/clinics/${cid()}/branding`, data);
      toast('Branding saved.');
      renderTab();
    } catch (err) {
      toast(err.message, true);
    }
  });

  root.addEventListener('change', async (e) => {
    const input = e.target;
    if (!input.dataset || input.dataset.input !== 'brand-logo-file') return;
    const file = input.files && input.files[0];
    if (!file) return;
    // Client-side pre-check (the server validates again: prefix, magic
    // bytes and the 200KB cap — never trust the client alone).
    if (file.type !== 'image/png' && file.type !== 'image/jpeg') {
      toast('Logo must be a PNG or JPEG image.', true);
      input.value = '';
      return;
    }
    if (file.size > BRAND_MAX_LOGO_BYTES) {
      toast('Logo must be 500KB or smaller — please use a smaller image.', true);
      input.value = '';
      return;
    }
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.onerror = () => reject(new Error('Could not read that file.'));
        fr.readAsDataURL(file);
      });
      await post(`/api/clinics/${cid()}/branding/logo`, { logoDataUrl: dataUrl });
      await renderTab();
      toast('Logo uploaded.');
    } catch (err) {
      toast(err.message, true);
    }
    input.value = '';
  });

  root.addEventListener('change', async (e) => {
    const input = e.target;
    if (!input.dataset || input.dataset.input !== 'brand-cover-file') return;
    const file = input.files && input.files[0];
    if (!file) return;
    // Client-side pre-check (the server validates again: prefix, magic
    // bytes and the 1MB cap — never trust the client alone).
    if (file.type !== 'image/png' && file.type !== 'image/jpeg') {
      toast('Cover photo must be a PNG or JPEG image.', true);
      input.value = '';
      return;
    }
    if (file.size > BRAND_MAX_COVER_BYTES) {
      toast('Cover photo must be 1MB or smaller — please use a smaller image.', true);
      input.value = '';
      return;
    }
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.onerror = () => reject(new Error('Could not read that file.'));
        fr.readAsDataURL(file);
      });
      // Warn (never block) when the image is square or small: it will
      // sit centred on a gradient band, never cropped — but a wide
      // banner photo looks much better. (Follow-up 4, defect 1.)
      try {
        const dims = await new Promise((resolve) => {
          const img = new Image();
          img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
          img.onerror = () => resolve(null);
          img.src = dataUrl;
        });
        if (dims) {
          const ratio = dims.w / dims.h;
          if (ratio > 0.7 && ratio < 1.4) {
            toast('That image is square — it will sit centred on a gradient band, not fill the banner. A wide banner photo (about 1600 × 400) looks best.');
          } else if (dims.w < 800) {
            toast('That image is small — it will sit centred on a gradient band. A wide banner photo (about 1600 × 400) looks best.');
          }
        }
      } catch { /* dimension check is advisory only — upload anyway */ }
      await post(`/api/clinics/${cid()}/branding/cover`, { coverDataUrl: dataUrl });
      await applyBranding();
      await renderTab();
      toast('Cover photo uploaded.');
    } catch (err) {
      toast(err.message, true);
    }
    input.value = '';
  });

  root.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    try {
      if (action === 'brand-remove-logo') {
        if (!confirm('Remove the clinic logo?')) return;
        await del(`/api/clinics/${cid()}/branding/logo`);
        await renderTab();
        toast('Logo removed.');
      } else if (action === 'brand-clear-accent') {
        const form = root.querySelector('form[data-form="branding"]');
        const name = form ? form.elements.name.value : '';
        await patch(`/api/clinics/${cid()}/branding`, { name, accentColor: null });
        await renderTab();
        toast('Accent colour cleared.');
      } else if (action === 'brand-theme-preset') {
        const preset = btn.dataset.preset;
        const mySeq = ++brandThemeSeq;
        // Fresh name: the branding form on this page (the clinic may
        // have been renamed — state.branding can be stale, and sending
        // a stale name would re-save the old name over the new one).
        const nameForm = root.querySelector('form[data-form="branding"]');
        const name = (nameForm && nameForm.elements && nameForm.elements.name ? nameForm.elements.name.value : '')
          || (state.branding && state.branding.name) || '';
        // Pass 13.3 (issue 2): the old code toasted "Theme updated."
        // at once and PATCHed in the background. The PATCH takes
        // seconds on live, so a quick navigation re-read the still-old
        // server theme and the new theme visibly reverted. Save first,
        // toast only after the server confirms it. The preset buttons
        // stay disabled with a "Saving…" state while the save is in
        // flight, and a failed save rolls the optimistic theme back —
        // never a success toast for an unsaved theme.
        const presetBtns = [...root.querySelectorAll('[data-action="brand-theme-preset"]')];
        presetBtns.forEach((b) => { b.disabled = true; });
        const nameEl = btn.querySelector('.pname');
        if (nameEl) nameEl.textContent = 'Saving…';
        // Pass 13.4 — hold the pending theme locally from click time:
        // state.branding carries the picked preset until the server
        // confirms it, so any render mid-save reads Dark, never the
        // pre-save Purple. The resolved `theme` sub-object still
        // describes the old preset until the PATCH response replaces
        // the whole object below — only the top-level themePreset is
        // read mid-save, and applyTheme() is only ever called with
        // confirmed branding. Keep the last confirmed branding so a
        // failed save can roll the paint back synchronously.
        const prevBranding = state.branding;
        if (state.branding) state.branding = { ...state.branding, themePreset: preset };
        // Optimistic paint only — the server is still the source of truth.
        document.documentElement.dataset.theme = preset;
        if (preset !== 'custom') clearCustomThemeVars();
        // Register the in-flight PATCH with the shared gate (app.js):
        // applyBranding() and renderTab() wait for it before reading
        // branding, so no render can see the stale server theme mid-save.
        const save = trackThemeSave(patch(`/api/clinics/${cid()}/branding`, { name, themePreset: preset }));
        let saved;
        try {
          saved = await save;
        } catch (err) {
          if (mySeq !== brandThemeSeq) return; // superseded — leave the newer theme alone
          toast(err.message, true);
          // Roll the optimistic paint + state back to the last
          // confirmed theme at once (no re-GET needed for the paint),
          // then re-sync from the server.
          if (prevBranding) {
            state.branding = prevBranding;
            applyTheme(prevBranding);
            renderSideBrand(prevBranding);
          }
          await applyBranding();
          renderTab();
          return;
        }
        if (mySeq !== brandThemeSeq) return; // a newer preset click supersedes this one
        // Apply the CONFIRMED save straight from the PATCH response —
        // never re-GET /branding here. A re-GET is a second chance to
        // read a stale theme (and seconds slower on live); the response
        // already carries the saved branding. The toast below fires
        // only once the confirmed theme is actually on screen.
        if (saved && saved.branding) {
          state.branding = saved.branding;
          document.documentElement.style.setProperty('--clinic-accent', saved.branding.accentColor || '#1a73e8');
          applyTheme(saved.branding);
          renderSideBrand(saved.branding);
        } else {
          await applyBranding();
        }
        if (mySeq !== brandThemeSeq) return;
        toast('Theme updated.');
        renderTab();
      } else if (action === 'brand-remove-cover') {
        if (!confirm('Remove the cover photo?')) return;
        await del(`/api/clinics/${cid()}/branding/cover`);
        toast('Cover photo removed.');
        await applyBranding();
        renderTab();
      }
    } catch (err) {
      toast(err.message, true);
    }
  });
}
