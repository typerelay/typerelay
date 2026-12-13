import { createElement, useEffect, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { Modal } from 'bootstrap';
import Swal from 'sweetalert2';
import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Network } from '@capacitor/network';
import { hostedServers } from '@server/public/server-region.js';
import { ImageSources } from '@server/browser/image-sources.js';
import { RichEditor } from '@server/browser/rich-editor.js';
import { TemplateRuntime } from '@server/public/template-runtime.js';
import { TemplateEditor } from '@server/public/template-editor.js';
import { Auth } from './auth';
import { Native } from './native';
import { Preview } from './preview';
import { Items } from './items';
import { SwipeRows, type SwipeAction, type SwipePreferences } from './swipes';
import type { Library, Snippet, State } from './types';
import shell from '../views/ajax/shell.pug';
import row from '../views/ajax/row.pug';
import edit from '../views/ajax/edit.pug';
import fill from '../views/ajax/fill.pug';
import review from '../views/ajax/review.pug';
import reviewConflict from '../views/ajax/review-conflict.pug';
import reviewDestination from '../views/ajax/review-destination.pug';
import libraryFilter from '../views/ajax/library-filter.pug';
import trash from '../views/ajax/trash.pug';
import trashRow from '../views/ajax/trash-row.pug';
import mobileSelect from '../views/ajax/mobile-select.pug';
import 'bootstrap/dist/css/bootstrap.min.css';
import './style.css';

type SnippetSelection = { library: string; id: string; revision: number; record_key: string; session: number };

export class MobileApp {
 static state: State = { generation: '', libraries: [], pending: 0, conflicts: [] };
 static listeners = new Set<() => void>();
 static syncJob: Promise<void> | null = null;
 static syncVersion: number;
 static stateRequest = 0;
 static appliedStateRequest = 0;
 static pendingDeletes = new Map<string, { library: string; id: string; record_key: string; record_revision: number; operation_id: string }>();
 static editorSaving = false;
 static active = true;
 static draftTimer: ReturnType<typeof setTimeout>;
 static draftJob: Promise<unknown> = Promise.resolve();
 static clearingDraft = false;
 static editing: { library: string; destination_audience: string; id?: string; revision: number; record_revision?: number; record_key?: string; operation_id: string; source_library?: string; source_id?: string } | null = null;
 static richView: any;
 static template: any;
 static codeReadonly = false;
 static assetURLs = new Map<string, Promise<string>>();
 static observer: MutationObserver;
 static selectObserver: MutationObserver;
 static screen = 'snippets';
 static editorDirty = false;
 static editorCloseJob: Promise<void> = Promise.resolve();
 static detailRequest = 0;
 static trashRequest = 0;
 static detailSelection: SnippetSelection | null = null;
 static detailClosing: Promise<void> | null = null;
 static $(id: string) { return document.getElementById(id)!; }
 static input(id: string) { return MobileApp.$(id) as HTMLInputElement; }
 static fragment(html: string) { return new DOMParser().parseFromString(html, 'text/html').body.firstElementChild!; }
 static toggleAnchoredMenu(control: HTMLElement, menu: HTMLElement, button: HTMLElement) {
  const open = menu.hidden;
  const form = document.getElementById('editor-form');
  for (const other of form?.querySelectorAll<HTMLElement>('.type-menu, .mobile-select-menu') || []) if (other !== menu) { other.hidden = true; other.parentElement?.classList.remove('opens-up'); }
  if (!open) { menu.hidden = true; control.classList.remove('opens-up'); button.setAttribute('aria-expanded', 'false'); return; }
  menu.hidden = false; control.classList.remove('opens-up'); button.setAttribute('aria-expanded', 'true');
  const boundary = control.closest<HTMLElement>('.flow-body')?.getBoundingClientRect() || { top: 0, bottom: window.innerHeight };
  const anchor = button.getBoundingClientRect(); const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const below = Math.max(0, boundary.bottom - anchor.bottom - rem * 0.5); const above = Math.max(0, anchor.top - boundary.top - rem * 0.5);
  const opensUp = Math.min(menu.scrollHeight, rem * 15) > below && above > below;
  control.classList.toggle('opens-up', opensUp); control.style.setProperty('--mobile-select-max-height', `${Math.max(rem * 6, opensUp ? above : below) / rem}rem`);
 }
 static enhanceEditorSelects = () => {
  const form = document.getElementById('editor-form'); if (!form) return;
  for (const select of form.querySelectorAll<HTMLSelectElement>('select:not([data-mobile-enhanced])')) {
   select.dataset.mobileEnhanced = 'true'; select.hidden = true;
   const options = [...select.options].map(option => ({ label: option.textContent || option.value, value: option.value }));
   const selected = select.selectedOptions[0] || select.options[0];
   const control = MobileApp.fragment(mobileSelect({ id: select.id || crypto.randomUUID(), label: selected?.textContent || '', value: select.value, disabled: select.disabled, options })) as HTMLElement;
   select.after(control);
   const button = control.querySelector<HTMLButtonElement>('.mobile-select-button')!; const menu = control.querySelector<HTMLElement>('.mobile-select-menu')!;
   button.onclick = () => MobileApp.toggleAnchoredMenu(control, menu, button);
   for (const option of menu.querySelectorAll<HTMLButtonElement>('[data-mobile-option]')) option.onclick = () => {
    select.value = option.dataset.mobileOption!; control.querySelector<HTMLElement>('[data-mobile-select-label]')!.textContent = option.textContent || option.dataset.mobileOption!;
    for (const item of menu.querySelectorAll<HTMLElement>('[data-mobile-option]')) item.setAttribute('aria-selected', String(item === option));
    menu.hidden = true; button.setAttribute('aria-expanded', 'false'); select.dispatchEvent(new Event('input', { bubbles: true })); select.dispatchEvent(new Event('change', { bubbles: true }));
   };
  }
 };
 static toast(message: string, icon: 'success' | 'error' = 'success') { void Swal.fire({ toast: true, position: 'top-end', icon, title: message, timer: 4000, showConfirmButton: false }); }
 static error(error: unknown) { MobileApp.toast(error instanceof Error ? error.message : String(error), 'error'); }
 static async busy(control: HTMLButtonElement, operation: () => Promise<void>) { control.disabled = true; try { await operation(); } catch (error) { MobileApp.error(error); } finally { control.disabled = false; } }
 static async refreshEmailConfirmation() { MobileApp.$('email-confirmation').hidden = !Auth.tokens || (await Auth.request('email-confirmation', 'GET')).confirmed; }
 static subscribe = (listener: () => void) => { MobileApp.listeners.add(listener); return () => MobileApp.listeners.delete(listener); };
 static snapshot = () => MobileApp.state;
 static applyState(state: State, version: number, request: number, checked = MobileApp.editing) {
  if (Auth.version !== version || request <= MobileApp.appliedStateRequest) return false;
  if (Auth.tokens && state.mobile_bridge_version !== 3) throw new Error('The mobile native bridge is out of date. Rebuild or update the mobile app.');
  // An editor opened during sync was not checked against the new tombstones.
  if (MobileApp.editing && checked !== MobileApp.editing) void MobileApp.load().catch(MobileApp.error);
  if (state.purged_operation && state.purged_operation === MobileApp.editing?.operation_id) {
   clearTimeout(MobileApp.draftTimer);
   MobileApp.editing = null; MobileApp.editorDirty = false;
   MobileApp.richView?.destroy(); MobileApp.richView = null; MobileApp.template = null;
   MobileApp.$('editor-content').replaceChildren();
   const modal = MobileApp.$('form-modal');
   const dismiss = () => { if (!MobileApp.editing) Modal.getInstance(modal)?.hide(); };
   modal.addEventListener('shown.bs.modal', dismiss, { once: true });
   modal.addEventListener('hidden.bs.modal', () => modal.removeEventListener('shown.bs.modal', dismiss), { once: true });
   dismiss();
  }
  MobileApp.appliedStateRequest = request; MobileApp.state = state; for (const listener of MobileApp.listeners) listener();
  return true;
 }
 static async load() {
  const version = Auth.version; const request = ++MobileApp.stateRequest;
  const editing = MobileApp.editing;
  const state = Auth.tokens ? await Native.call('state', { editing }) : { generation: 'signed-out', libraries: [], pending: 0, conflicts: [] };
  return MobileApp.applyState(state, version, request, editing);
 }
 static async sync() {
  if (!Auth.tokens || !MobileApp.active) return;
  const version = Auth.version; const server = Auth.server;
  if (MobileApp.syncJob && MobileApp.syncVersion === version) return MobileApp.syncJob;
  MobileApp.syncVersion = version;
  const synchronize = async (force: boolean) => {
   const access_token = await Auth.access(force); Auth.assert(version);
   const request = ++MobileApp.stateRequest;
   const editing = MobileApp.editing;
   const state = await Native.call('sync', { server, access_token, editing });
   if (MobileApp.applyState(state, version, request, editing) && MobileApp.screen === 'settings') await MobileApp.refreshTrash();
  };
  const job = (async () => {
   MobileApp.$('sync-status').textContent = 'Syncing…';
   try {
    try { await synchronize(false); }
    catch (error: any) { if (Auth.version !== version || String(error.code) !== '401') throw error; await synchronize(true); }
   } catch (error) {
    if (Auth.version !== version) return;
    const applied = await MobileApp.load();
    if (applied) MobileApp.$('sync-status').textContent = `${MobileApp.state.pending} pending · Sync unavailable`;
    if (applied && MobileApp.screen === 'settings') await MobileApp.refreshTrash();
    if (Auth.version === version) throw error;
   }
  })().finally(() => { if (MobileApp.syncJob === job) MobileApp.syncJob = null; });
  MobileApp.syncJob = job;
  return job;
 }
 static reconcile(state: State) {
  if (!Auth.tokens && MobileApp.$('login').hidden) MobileApp.restoreLoginServer();
  MobileApp.$('login').hidden = !!Auth.tokens; MobileApp.$('signed-in').hidden = !Auth.tokens;
  MobileApp.$('locked-device').hidden = Preview.enabled || !!Auth.tokens || !Auth.server;
  MobileApp.$('sync-status').textContent = `${state.pending} pending · ${state.conflicts.length} conflicts`;
  MobileApp.$('restore-draft').hidden = !state.draft;
  MobileApp.$('conflicts').hidden = !state.conflicts.length;
  MobileApp.$('sync-failure').hidden = !state.last_failure;
  MobileApp.$('sync-failure-reason').textContent = state.last_failure || '';
  const reviewBody = document.querySelector<HTMLElement>('[data-review-conflicts]');
  if (reviewBody) {
   const incoming = new Map(state.conflicts.map(item => [item._id, item]));
   for (const card of reviewBody.querySelectorAll<HTMLElement>('[data-review-conflict]')) {
    const id = card.dataset.reviewConflict!;
    const conflict = incoming.get(id);
    if (!conflict) { card.remove(); continue; }
    incoming.delete(id);
    const stale = card.dataset.library !== conflict.library || Number(card.dataset.revision) !== conflict.base_revision;
    card.querySelector<HTMLElement>('[data-review-stale]')!.hidden = !stale || !!conflict.pending_choice;
    for (const status of card.querySelectorAll<HTMLElement>('[data-pending-choice]')) status.hidden = status.dataset.pendingChoice !== conflict.pending_choice;
    for (const control of card.querySelectorAll<HTMLElement>('[data-resolve]')) control.hidden = stale || !!conflict.pending_choice;
   }
   for (const item of incoming.values()) reviewBody.append(MobileApp.fragment(reviewConflict({ item })));
   reviewBody.querySelector<HTMLElement>('.empty-state')!.hidden = !!state.conflicts.length;
  }
  const draftPreview = document.querySelector<HTMLElement>('[data-draft-preview]');
  if (draftPreview && (draftPreview.dataset.draftOperation !== state.draft?.editing?.operation_id || [draftPreview.dataset.draftPreview, draftPreview.dataset.draftSource].some(id => !state.libraries.some(library => library._id === id && library.permissions.read)))) draftPreview.remove();
  if (MobileApp.detailSelection && MobileApp.$('fill-form')) {
   const current = MobileApp.findDetail(MobileApp.detailSelection, state);
   if (!current) {
    MobileApp.detailSelection = null;
    MobileApp.$('fill-form').remove();
    const detail = MobileApp.$('detail-modal');
    const hideEmptyDetail = () => { if (!MobileApp.$('detail-content').firstElementChild) Modal.getInstance(detail)?.hide(); };
    hideEmptyDetail();
    if (detail.classList.contains('show')) detail.addEventListener('shown.bs.modal', hideEmptyDetail, { once: true });
   } else if (MobileApp.$('edit-from-detail')) MobileApp.$('edit-from-detail').hidden = !current.library.permissions.edit;
  }
  if (!Auth.tokens) { MobileApp.$('email-confirmation').hidden = true; MobileApp.$('trash-count').textContent = ''; }
  MobileApp.$('settings-pending').textContent = String(state.pending);
  MobileApp.$('settings-conflicts').textContent = String(state.conflicts.length);
  MobileApp.$('settings-server').textContent = Auth.server || 'Not signed in';
  const select = MobileApp.$('library') as HTMLSelectElement;
  for (const option of [...select.options]) if (option.value && !state.libraries.some(library => library._id === option.value)) option.remove();
  for (const library of state.libraries) { let option = [...select.options].find(option => option.value === library._id); if (!option) { option = new Option(library.name, library._id); select.add(option); } option.textContent = library.name; }
  const filters = MobileApp.$('library-filters');
  for (const element of [...filters.querySelectorAll<HTMLElement>('[data-library-filter]')]) if (element.dataset.libraryFilter && !state.libraries.some(library => library._id === element.dataset.libraryFilter)) element.remove();
  for (const library of state.libraries) {
   let filter = filters.querySelector<HTMLElement>(`[data-library-filter="${CSS.escape(library._id)}"]`);
   if (!filter) { filter = MobileApp.fragment(libraryFilter({ library })) as HTMLElement; filters.append(filter); }
   filter.textContent = library.name;
  }
  Items.update(MobileApp.$('snippets'), state.libraries, row);
  SwipeRows.bind(MobileApp.$('snippets'), MobileApp.swipeAction);
  MobileApp.filter();
 }
 static searchTimer = 0;
 static filter() {
  const query = MobileApp.input('search').value.toLocaleLowerCase(); const library = MobileApp.input('library').value; let count = 0;
  for (const element of [...MobileApp.$('snippets').children] as HTMLElement[]) { element.hidden = (!!library && element.dataset.library !== library) || !(element.dataset.search || '').includes(query); if (!element.hidden) count++; }
  MobileApp.$('empty').hidden = count > 0;
  MobileApp.$('clear-search').hidden = !query;
  for (const button of MobileApp.$('library-filters').querySelectorAll<HTMLElement>('[data-library-filter]')) button.classList.toggle('is-active', button.dataset.libraryFilter === library);
 }
 static switchScreen(screen: 'snippets' | 'settings') {
  ++MobileApp.detailRequest;
  MobileApp.screen = screen;
  MobileApp.$('snippets-screen').hidden = screen !== 'snippets';
  MobileApp.$('settings-screen').hidden = screen !== 'settings';
  MobileApp.$('bottom-nav').hidden = screen !== 'snippets';
  document.documentElement.scrollTop = 0;
 }
 static library(id: string) { const library = MobileApp.state.libraries.find(library => library._id === id); if (!library) throw new Error('Library is no longer available'); return library; }
 static async openEditor(library: Library, snippet?: Snippet, draft?: any, replacedOperation?: string) {
  ++MobileApp.detailRequest;
  const version = Auth.version; const resumed = draft && draft === MobileApp.state.draft;
  await MobileApp.editorCloseJob; if (MobileApp.clearingDraft) await MobileApp.draftJob; Auth.assert(version);
  if (MobileApp.editing || MobileApp.editorSaving) return;
  if (!MobileApp.library(library._id).permissions.edit) throw new Error('Library is read-only');
  if (replacedOperation) {
   const original = MobileApp.state.draft?.editing;
   if (original?.operation_id !== replacedOperation) throw new Error('The saved draft changed. Resume it again.');
   if (!MobileApp.library(original.library).permissions.read) throw new Error('The draft library is no longer readable.');
  }
  if (!replacedOperation && MobileApp.state.draft && (!draft?.editing?.operation_id || draft.editing.operation_id !== MobileApp.state.draft.editing?.operation_id)) { const answer = await Swal.fire({ title: 'Replace the saved draft?', text: 'Resume the existing draft from the snippet list to keep editing it.', showCancelButton: true, confirmButtonText: 'Replace draft' }); if (!answer.isConfirmed) return; Auth.assert(version); if (!MobileApp.library(library._id).permissions.edit) throw new Error('Library is read-only'); }
  if (draft?.editing?.source_library && !MobileApp.library(draft.editing.source_library).permissions.read) throw new Error('The draft library is no longer readable.');
  const destination = MobileApp.library(library._id);
  if (library.audience !== destination.audience || (draft && draft.editing.destination_audience !== destination.audience)) {
   const answer = await Swal.fire({ title: 'Review library sharing', text: destination.name + (destination.shared ? ' is shared. People with access can read your snippet.' : ' is personal.'), showCancelButton: true, focusCancel: true, confirmButtonText: 'Continue editing' });
   if (!answer.isConfirmed) return;
   Auth.assert(version);
   const current = MobileApp.library(library._id);
   if (!current.permissions.edit || current.audience !== destination.audience) throw new Error('Library access changed. Review the destination again.');
  }
  if (MobileApp.editing || MobileApp.editorSaving) return;
  if (resumed && draft.editing.operation_id !== MobileApp.state.draft?.editing?.operation_id) return;
  if (!draft && snippet && !MobileApp.library(library._id).records.some(record => record.id === snippet.id)) return;
  MobileApp.richView?.destroy(); MobileApp.richView = null;
  MobileApp.$('editor-content').replaceChildren(MobileApp.fragment(edit({ libraries: MobileApp.state.libraries, library, snippet, draft })));
  MobileApp.editing = { ...(draft?.editing || { library: library._id, id: snippet?.id, revision: library.editor_revision, record_revision: snippet?.revision, record_key: snippet?.record_key, operation_id: crypto.randomUUID() }), destination_audience: destination.audience };
  MobileApp.editorDirty = Boolean(draft);
  if (draft) { for (const id of ['title', 'trigger', 'replace']) if (id in draft.fields) MobileApp.input(id).value = draft.fields[id]; MobileApp.$('template-options').dataset.variables = JSON.stringify(draft.variables || {}); }
  MobileApp.template = new TemplateEditor(MobileApp);
  MobileApp.configureEditor(draft?.richSource === false ? undefined : draft?.fields?.replace);
  const typeLabels: Record<string, string> = { plain_text: 'Text', code: 'Code', rich_text: 'Rich text' };
  const typeButton = MobileApp.$('snippet-type-button'); const typeMenu = MobileApp.$('snippet-type-menu');
  typeButton.onclick = () => MobileApp.toggleAnchoredMenu(MobileApp.$('type-picker'), typeMenu, typeButton);
  for (const option of typeMenu.querySelectorAll<HTMLButtonElement>('[data-snippet-type]')) option.onclick = () => {
   MobileApp.input('snippet-type').value = option.dataset.snippetType!; MobileApp.$('snippet-type-label').textContent = typeLabels[option.dataset.snippetType!];
   for (const item of typeMenu.querySelectorAll<HTMLElement>('[data-snippet-type]')) item.setAttribute('aria-selected', String(item === option));
   typeMenu.hidden = true; typeButton.setAttribute('aria-expanded', 'false'); MobileApp.$('language-field').hidden = option.dataset.snippetType !== 'code';
   MobileApp.configureEditor(); MobileApp.scheduleDraft();
  };
  const selector = MobileApp.$('edit-library') as HTMLSelectElement;
  selector.onchange = () => {
   if (selector.disabled || MobileApp.editing?.id) return;
   const option = selector.selectedOptions[0];
   MobileApp.editing = { library: option.value, destination_audience: option.dataset.audience!, revision: Number(option.dataset.revision), operation_id: crypto.randomUUID(), source_library: MobileApp.editing?.source_library, source_id: MobileApp.editing?.source_id };
   MobileApp.scheduleDraft();
  };
  MobileApp.$('editor-form').addEventListener('input', MobileApp.scheduleDraft);
  MobileApp.$('editor-form').addEventListener('click', event => { const target = event.target as HTMLElement; if (!target.closest('#type-picker')) { typeMenu.hidden = true; typeButton.setAttribute('aria-expanded', 'false'); } if (!target.closest('.mobile-select')) for (const menu of MobileApp.$('editor-form').querySelectorAll<HTMLElement>('.mobile-select-menu')) menu.hidden = true; });
  MobileApp.$('cancel-edit').onclick = () => { Modal.getInstance(MobileApp.$('form-modal'))?.hide(); };
  const deleteEditorItem = document.getElementById('delete-editor-item'); if (deleteEditorItem) deleteEditorItem.onclick = () => {
   if (snippet && library.permissions.edit) void MobileApp.deleteSnippet(library, snippet, true).catch(MobileApp.error);
   else if (draft) void MobileApp.discardDraft(true).catch(MobileApp.error);
  };
  const saveAsNew = document.getElementById('save-as-new'); if (saveAsNew) saveAsNew.onclick = () => { void MobileApp.busy(saveAsNew as HTMLButtonElement, MobileApp.saveAsNew); };
  MobileApp.$('editor-form').onsubmit = event => { event.preventDefault(); void MobileApp.busy(MobileApp.$('save') as HTMLButtonElement, MobileApp.save); };
  MobileApp.enhanceEditorSelects(); MobileApp.selectObserver?.disconnect(); MobileApp.selectObserver = new MutationObserver(MobileApp.enhanceEditorSelects); MobileApp.selectObserver.observe(MobileApp.$('editor-content'), { childList: true, subtree: true });
  MobileApp.$('form-modal').classList.add('is-drawer');
  Modal.getOrCreateInstance(MobileApp.$('form-modal')).show();
 }
 static configureEditor(sourceMarkdown?: string) {
  MobileApp.richView?.destroy(); MobileApp.richView = null;
  const rich = MobileApp.input('snippet-type').value === 'rich_text'; MobileApp.$('rich-options').hidden = !rich;
  if (rich) MobileApp.richView = new RichEditor(MobileApp.input('replace'), MobileApp.$('rich-editor'), MobileApp.$('rich-toolbar'), {
   Modal, onError: MobileApp.error,
   upload: async (file: File) => { if (file.size > 5 * 1048576) throw new Error('Choose an image up to 5 MiB'); const bytes = new Uint8Array(await file.arrayBuffer()); let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte); return Native.call('asset_import', { base64: btoa(binary) }); },
   remote: (url: string) => MobileApp.remoteImage('assets/remote', { url }),
   refresh: (id: string) => MobileApp.remoteImage(`assets/${id}/refresh`, {}),
  });
  if (MobileApp.richView && sourceMarkdown !== undefined) {
   // Enter source mode before template preview can normalize the saved Markdown.
   MobileApp.richView.toggleSource();
   MobileApp.input('replace').value = sourceMarkdown;
  }
  MobileApp.template.attach();
  MobileApp.observer?.disconnect();
  MobileApp.assetURLs = new Map();
  if (!rich) return;
  MobileApp.observer = new MutationObserver(() => { void MobileApp.hydrateImages(); });
  MobileApp.observer.observe(MobileApp.$('rich-editor'), { childList: true, subtree: true });
  void MobileApp.hydrateImages();
 }
 static async remoteImage(path: string, data: object) { const metadata = await Auth.request(path, 'POST', data); const fetch = async (force: boolean) => Native.call('asset_fetch', { metadata, server: Auth.server, access_token: await Auth.access(force) }); try { return await fetch(false); } catch (error: any) { if (String(error.code) !== '401') throw error; return fetch(true); } }
 static async hydrateImages() {
  const cache = MobileApp.assetURLs;
  const images = MobileApp.$('rich-editor').querySelectorAll<HTMLImageElement>('img[data-asset]');
  const active = new Set([...images].map(image => image.dataset.asset));
  for (const id of cache.keys()) if (!active.has(id)) cache.delete(id);
  for (const image of images) {
   if (cache !== MobileApp.assetURLs) return;
   const id = image.dataset.asset!;
   if (!image.isConnected) continue;
   const request = cache.get(id) || Native.call('asset', { id }).then(asset => asset.url);
   cache.set(id, request);
   try {
    const url = await request;
    if (cache === MobileApp.assetURLs && cache.get(id) === request && image.isConnected && image.dataset.asset === id && image.src !== url) image.src = url;
   } catch { if (cache.get(id) === request) cache.delete(id); }
  }
 }
 static scheduleDraft = () => { if (!MobileApp.editing || MobileApp.clearingDraft) return; MobileApp.editorDirty = true; clearTimeout(MobileApp.draftTimer); MobileApp.draftTimer = setTimeout(() => { void MobileApp.persistDraft().catch(MobileApp.error); }, 250); };
 static async persistDraft() {
  clearTimeout(MobileApp.draftTimer);
  if (!MobileApp.editing || !MobileApp.editorDirty || MobileApp.clearingDraft) return;
  MobileApp.richView?.content();
  const fields = Object.fromEntries(['title','trigger','snippet-type','language','replace','edit-library'].map(id => [id, MobileApp.input(id).value]));
  const original = MobileApp.template?.original;
  await MobileApp.writeDraft({ editing: MobileApp.editing, fields, richSource: !!MobileApp.richView?.source, original: ['plain_text', 'template'].includes(original?.type) ? original : undefined, variables: MobileApp.template?.variables || {} });
 }
 static writeDraft(draft: object | null) {
  const owner = MobileApp.editing;
  MobileApp.draftJob = MobileApp.draftJob.catch(() => undefined).then(() => owner === MobileApp.editing ? Native.call('draft', { draft }) : undefined);
  return MobileApp.draftJob;
 }
 static async clearDraft() {
  clearTimeout(MobileApp.draftTimer);
  const owner = MobileApp.editing;
  MobileApp.clearingDraft = true;
  const editor = MobileApp.$('editor-content'); editor.inert = true;
  try {
   await MobileApp.writeDraft(null);
   if (owner !== MobileApp.editing) return false;
   MobileApp.editing = null; MobileApp.editorDirty = false;
   return true;
  } finally { MobileApp.clearingDraft = false; editor.inert = MobileApp.editorSaving; }
 }
 static saveAsNew = async () => {
  const save = MobileApp.$('save') as HTMLButtonElement; if (save.disabled || MobileApp.editorSaving || MobileApp.clearingDraft || !MobileApp.editing?.id) return;
  MobileApp.editing = { library: MobileApp.editing.library, source_library: MobileApp.editing.source_library || MobileApp.editing.library, source_id: MobileApp.editing.source_id || MobileApp.editing.id, destination_audience: MobileApp.editing.destination_audience, revision: MobileApp.editing.revision, operation_id: crypto.randomUUID() };
  MobileApp.input('trigger').value = ''; MobileApp.editorDirty = true;
  MobileApp.$('save-as-new').hidden = true; MobileApp.$('delete-editor-item').hidden = true;
  save.disabled = true;
  try { await MobileApp.save(); } finally { save.disabled = false; }
 };
 static save = async () => {
  if (MobileApp.editorSaving || MobileApp.clearingDraft) return;
  const owner = MobileApp.editing;
  const editor = MobileApp.$('editor-content'); editor.inert = true; MobileApp.editorSaving = true;
  try {
   if (MobileApp.richView) await Promise.all(MobileApp.richView.pending);
   await MobileApp.persistDraft();
   if (owner !== MobileApp.editing) return;
   const selectedKind = MobileApp.input('snippet-type').value;
   const replace = MobileApp.richView?.content() ?? MobileApp.input('replace').value;
   const original = MobileApp.template.original;
   const literal = selectedKind === 'plain_text' && original?.type === 'plain_text' && original.text === replace;
   const variables = selectedKind === 'code' || literal ? {} : (await MobileApp.template.content())?.variables || {};
   const storedKind = TemplateRuntime.storageType(selectedKind, replace, variables, original);
   const entry = { trigger: MobileApp.input('trigger').value, title: MobileApp.input('title').value, type: storedKind, language: MobileApp.input('language').value, replace, variables };
   if (selectedKind === 'rich_text') {
    const images = new ImageSources(entry.replace, await TemplateRuntime.call('rich_text_images', entry.replace));
    const replacements = new Map<string, string>();
    for (const [source, remote] of images.sources) {
     const asset = remote ? await MobileApp.remoteImage('assets/remote', { url: remote }) : await Native.call('asset_import', { base64: source.slice(source.indexOf(',') + 1) });
     replacements.set(source, `typerelay-asset:${asset.id}`);
    }
    entry.replace = images.rewrite(replacements);
    if (MobileApp.richView && entry.replace !== MobileApp.richView.content()) {
     if (MobileApp.richView.source) MobileApp.input('replace').value = entry.replace;
     else MobileApp.richView.editor.commands.setContent(entry.replace, { contentType: 'markdown' });
     MobileApp.editorDirty = true;
     await MobileApp.persistDraft();
    }
   }
   if (owner !== MobileApp.editing) return;
   const result = await Native.call('save', { ...owner, entry, resume: true });
   if (owner !== MobileApp.editing) return;
   if (result?.rebase && owner) {
    const editing = { ...result.rebase, destination_audience: owner.destination_audience, operation_id: crypto.randomUUID() };
    MobileApp.editing = editing; MobileApp.editorDirty = true;
    for (const control of editor.querySelectorAll<HTMLButtonElement | HTMLSelectElement>('#edit-library, [data-mobile-select="edit-library"] button')) control.disabled = true;
    await MobileApp.persistDraft();
    if (editing !== MobileApp.editing) return;
    await Native.call('save', { ...editing, entry });
    if (editing !== MobileApp.editing) return;
   }
   if (!await MobileApp.clearDraft()) return;
  } finally { editor.inert = false; MobileApp.editorSaving = false; }
  Modal.getInstance(MobileApp.$('form-modal'))?.hide(); await MobileApp.load(); MobileApp.switchScreen('snippets'); MobileApp.toast('Snippet saved'); void MobileApp.sync().catch(MobileApp.error);
 };
 static findDetail(selection: SnippetSelection, state = MobileApp.state) {
  if (selection.session !== Auth.version) return;
  const library = state.libraries.find(row => row._id === selection.library && row.permissions.read);
  const snippet = library?.records.find(row => row.id === selection.id && row.revision === selection.revision && row.record_key === selection.record_key);
  if (library && snippet) return { library, snippet };
 }
 static async use(library: Library, snippet: Snippet) {
  const version = ++MobileApp.detailRequest;
  const selection = { library: library._id, id: snippet.id, revision: snippet.revision, record_key: snippet.record_key, session: Auth.version };
  const target = () => ({ library: selection.library, id: selection.id, record_key: selection.record_key, generation: MobileApp.state.generation });
  const pending = () => version === MobileApp.detailRequest && MobileApp.findDetail(selection);
  if (!pending()) return;
  let rendered;
  try { rendered = await Native.call('keyboard_render', { ...target(), preview: true }); }
  catch (error) { if (pending()) throw error; return; }
  if (MobileApp.detailClosing) await MobileApp.detailClosing;
  const current = pending();
  if (!current) return;
  MobileApp.detailSelection = selection;
  MobileApp.$('detail-content').replaceChildren(MobileApp.fragment(fill({ snippet: current.snippet, rendered, preview: TemplateRuntime.preview(rendered), keys: TemplateRuntime.keyNames(rendered), variables: rendered.variables || rendered.template?.variables || {}, canEdit: current.library.permissions.edit })));
  const form = MobileApp.$('fill-form') as HTMLFormElement; let previewVersion = 0;
  const detail = MobileApp.$('detail-modal');
  const visible = () => form.isConnected && detail.classList.contains('show') && MobileApp.findDetail(selection);
  form.oninput = () => {
   if (!visible()) return;
   const version = ++previewVersion; const values = Object.fromEntries(new FormData(form));
   void Native.call('keyboard_render', { ...target(), values, preview: true }).then(output => {
    if (version !== previewVersion || !visible()) return;
    form.querySelector('#insert-preview')!.textContent = TemplateRuntime.preview(output);
   }).catch(error => { if (version === previewVersion && visible()) MobileApp.error(error); });
  };
  form.onsubmit = event => {
   event.preventDefault();
   if (!visible()) return;
   const button = form.querySelector<HTMLButtonElement>('[type=submit]')!;
   void MobileApp.busy(button, async () => {
    const request = target(); const values = Object.fromEntries(new FormData(form));
    const output = await Native.call('keyboard_render', { ...request, values, clipboard: true, selection_key: '' });
    if (!visible()) return;
    const keys = TemplateRuntime.keyNames(output); if (keys) throw new Error(keys + ' key actions cannot run on mobile.');
    await Native.plugin.copy({ text: output.text, html: output.html, rtf: output.rtf });
    if (!visible()) return;
    await Native.call('keyboard_usage', { ...request, selection_key: output.selection_key, kind: 'copy', characters: output.characters ?? [...output.text].length }).catch(() => undefined);
    MobileApp.toast(output.cursor ? 'Copied text. Cursor positioning was omitted.' : 'Copied');
   });
  };
  const edit = document.getElementById('edit-from-detail');
  if (edit) edit.onclick = () => {
   detail.addEventListener('hidden.bs.modal', () => {
    const current = MobileApp.findDetail(selection);
    if (current?.library.permissions.edit) void MobileApp.openEditor(current.library, current.snippet).catch(MobileApp.error);
   }, { once: true });
   Modal.getInstance(detail)?.hide();
  };
  detail.classList.add('is-drawer'); Modal.getOrCreateInstance(detail).show();
 }
 static reviewDestination(button: HTMLButtonElement) {
  const select = button.parentElement!.querySelector<HTMLSelectElement>('[data-review-destination]');
  if (select) return select;
  const libraries = MobileApp.state.libraries.filter(library => library.permissions.edit);
  if (!libraries.length) return;
  const field = MobileApp.fragment(reviewDestination({ libraries }));
  button.before(field);
  return field.querySelector<HTMLSelectElement>('[data-review-destination]')!;
 }
 static selectedReviewLibrary(button: HTMLButtonElement) {
  const select = MobileApp.reviewDestination(button);
  if (!select) throw new Error('No editable libraries are available.');
  if (!select.value) { select.focus(); return; }
  const library = MobileApp.state.libraries.find(library => library._id === select.value && library.permissions.edit);
  if (!library || library.audience !== select.selectedOptions[0].dataset.audience) {
   select.parentElement?.remove(); MobileApp.reviewDestination(button)?.focus();
   throw new Error(library ? 'Library sharing changed. Choose a destination again.' : 'The selected library is no longer editable.');
  }
  return library;
 }
 static async resumeDraft() {
  const draft = MobileApp.state.draft; if (!draft) return;
  const session = Auth.version;
  const library = MobileApp.library(draft.editing.library);
  const source = MobileApp.library(draft.editing.source_library || library._id);
  if (!source.permissions.read || !library.permissions.read) throw new Error('The draft library is no longer readable.');
  if (library.permissions.edit) return MobileApp.openEditor(library, library.records.find(item => item.id === draft.editing.id && item.record_key && item.record_key === draft.editing.record_key), draft);
  ++MobileApp.detailRequest;
  const detail = MobileApp.$('detail-modal'); detail.classList.remove('is-drawer');
  const editable = MobileApp.state.libraries.some(library => library.permissions.edit);
  const panel = MobileApp.fragment(review({ mode: 'draft', title: 'Saved draft', draft, library, editable })) as HTMLElement;
  MobileApp.$('detail-content').replaceChildren(panel);
  const save = panel.querySelector<HTMLButtonElement>('[data-copy-draft]');
  if (save) {
   MobileApp.reviewDestination(save);
   save.onclick = () => { void MobileApp.busy(save, async () => {
    const destination = MobileApp.selectedReviewLibrary(save);
    if (!destination) return;
    const editing = { library: destination._id, destination_audience: destination.audience, revision: destination.editor_revision, operation_id: crypto.randomUUID(), source_library: source._id, source_id: draft.editing.source_id || draft.editing.id };
    await MobileApp.closeReview(detail); Auth.assert(session);
    await MobileApp.openEditor(destination, undefined, { ...draft, editing, fields: { ...draft.fields, trigger: '', 'edit-library': destination._id } }, draft.editing.operation_id);
   }); };
  }
  Modal.getOrCreateInstance(detail).show();
 }
 static async closeReview(detail: HTMLElement) {
  const modal = Modal.getInstance(detail);
  if (!modal || !detail.classList.contains('show')) return;
  await new Promise<void>(resolve => { detail.addEventListener('hidden.bs.modal', () => resolve(), { once: true }); modal.hide(); });
 }
 static async showReview(mode: string) {
  const version = ++MobileApp.detailRequest;
  const session = Auth.version;
  const items = mode === 'conflicts' ? MobileApp.state.conflicts : (await Native.call('recovery')).map(({ data, ...item }: any) => ({ ...item, version: data?.value || data?.item?.value || data?.record || data }));
  if (version !== MobileApp.detailRequest) return;
  Auth.assert(session);
  MobileApp.$('detail-modal').classList.remove('is-drawer');
  MobileApp.$('detail-content').replaceChildren(MobileApp.fragment(review({ mode, title: mode === 'conflicts' ? 'Conflicts' : 'Recovered edits', items })));
  for (const button of MobileApp.$('detail-content').querySelectorAll<HTMLButtonElement>('[data-restore]')) {
   const item = items[Number(button.dataset.restore)]; const version = item.version;
   const originalLibrary = () => MobileApp.state.libraries.find(library => library._id === item.library && library.permissions.edit);
   const original = originalLibrary();
   const audience = original?.audience;
   if (!original) MobileApp.reviewDestination(button);
   button.onclick = () => { void MobileApp.busy(button, async () => {
    Auth.assert(session);
    const chosen = button.parentElement!.querySelector('[data-review-destination]');
    const current = originalLibrary();
    const library = !chosen && current && current.audience === audience ? current : MobileApp.selectedReviewLibrary(button);
    if (!library) return;
    const draft = { original: { type: version.content.type, text: version.content.text }, editing: { library: library._id, destination_audience: library.audience, revision: library.editor_revision, operation_id: crypto.randomUUID() }, fields: { title: version.title || '', trigger: '', 'snippet-type': version.content.type === 'template' ? 'plain_text' : version.content.type, language: version.content.language || 'plain_text', replace: version.content.markdown || version.content.text, 'edit-library': library._id }, variables: version.content.variables || {} };
    await MobileApp.closeReview(MobileApp.$('detail-modal')); Auth.assert(session);
    await MobileApp.openEditor(library, undefined, draft);
   }); };
  }
  for (const button of MobileApp.$('detail-content').querySelectorAll<HTMLButtonElement>('[data-dismiss-recovery]')) button.onclick = () => { void MobileApp.busy(button, async () => {
   const result = await Swal.fire({ title: 'Dismiss recovered edit?', text: 'This permanently removes the recovered copy from this device.', icon: 'warning', showCancelButton: true, focusCancel: true, confirmButtonText: 'Dismiss' });
   if (!result.isConfirmed) return;
   await Native.call('dismiss_recovery', { id: button.dataset.dismissRecovery });
   const body = button.closest<HTMLElement>('.modal-body')!;
   button.closest('article')?.remove();
   if (!body.querySelector('article')) body.querySelector<HTMLElement>('.empty-state')!.hidden = false;
   await MobileApp.load();
  }); };
  const reviewBody = MobileApp.$('detail-content').querySelector<HTMLElement>('[data-review-conflicts]');
  if (reviewBody) reviewBody.onclick = event => {
   const button = (event.target as Element).closest<HTMLButtonElement>('[data-resolve]');
   if (!button || button.disabled || button.hidden) return;
   void MobileApp.busy(button, async () => {
    Auth.assert(session);
    const card = button.closest<HTMLElement>('[data-review-conflict]')!;
    await Native.call('resolve', { id: button.dataset.resolve, choice: button.dataset.choice, base_library: card.dataset.library, base_revision: Number(card.dataset.revision), operation_id: button.dataset.operation ||= crypto.randomUUID() });
    await MobileApp.load(); await MobileApp.sync();
   });
  };
  Modal.getOrCreateInstance(MobileApp.$('detail-modal')).show();
 }
 static showSettings() {
  MobileApp.switchScreen('settings');
  MobileApp.$('settings-server').textContent = Auth.server || 'Not signed in';
  MobileApp.$('settings-pending').textContent = String(MobileApp.state.pending);
  MobileApp.$('settings-conflicts').textContent = String(MobileApp.state.conflicts.length);
  MobileApp.$('statistics-link').onclick = () => { void Browser.open({ url: Auth.server + '/?account=' + encodeURIComponent(Auth.tokens?.account || '') + '&view=statistics#statistics' }).catch(MobileApp.error); };
  MobileApp.$('delete-account').onclick = () => { void MobileApp.busy(MobileApp.$('delete-account') as HTMLButtonElement, async () => { const result = await Auth.request('account-deletion', 'GET'); await Browser.open({ url: result.url }); }); };
  MobileApp.$('reconnect').onclick = () => { void MobileApp.busy(MobileApp.$('reconnect') as HTMLButtonElement, () => Auth.begin(Auth.server)); };
  MobileApp.$('keyboard-settings').onclick = () => { void Native.plugin.keyboardSettings().catch(MobileApp.error); };
  MobileApp.configureSwipeSettings();
  void MobileApp.refreshTrash();
  MobileApp.$('logout').onclick = () => { void MobileApp.busy(MobileApp.$('logout') as HTMLButtonElement, MobileApp.signOut); };
 }
 static async signOut() {
  const version = Auth.version;
  const resetLocal = !Auth.tokens;
  const result = await Swal.fire({ title: resetLocal ? 'Reset local data?' : 'Sign out?', text: 'This permanently removes cached snippets, unsynced edits and drafts from this device. You cannot undo this. Synced data on the server will stay intact.', icon: 'warning', showCancelButton: true, focusCancel: true, confirmButtonText: resetLocal ? 'Reset local data' : 'Sign out' });
  if (!result.isConfirmed || Auth.version !== version || Auth.completing) return;
  if (Auth.refresh) await Auth.refresh.catch(() => undefined);
  if (Auth.version !== version || Auth.completing) return;
  MobileApp.active = false; const server = Auth.server; let tokens = Auth.tokens; const cleared = Promise.allSettled([Auth.clear()]); await MobileApp.syncJob?.catch(() => undefined); await MobileApp.draftJob.catch(() => undefined); clearTimeout(MobileApp.draftTimer);
  try {
   const credentialCleanup = await cleared;
   const reset = await Promise.allSettled([Auth.write(version + 1, async () => {
    try { await Native.call('reset', { access_token: tokens?.access_token }); }
    catch (error: any) {
     if (!Preview.enabled || !tokens || String(error.code) !== '401') throw error;
     tokens = await Auth.renew(server, tokens, null);
     await Native.call('reset', { access_token: tokens.access_token });
    }
   })]);
   if (Auth.version === version + 1) {
    MobileApp.pendingDeletes.clear(); MobileApp.observer?.disconnect(); MobileApp.assetURLs = new Map(); MobileApp.editing = null;
    MobileApp.state = { generation: 'signed-out', libraries: [], pending: 0, conflicts: [] };
    for (const listener of MobileApp.listeners) listener();
    MobileApp.switchScreen('snippets');
   }
   let revoked = true;
   if (tokens) {
    try {
     let response = await Auth.revoke(server, tokens);
     if (response.status === 401) { tokens = await Auth.renew(server, tokens, null); response = await Auth.revoke(server, tokens); }
     revoked = response.status >= 200 && response.status < 300;
    } catch { revoked = false; }
   }
   const failure = [...credentialCleanup, ...reset].find(result => result.status === 'rejected');
   if (failure?.status === 'rejected') throw failure.reason;
   if (!revoked) throw new Error('Local data was cleared. Device sign-out could not be confirmed on the server.');
  } finally { MobileApp.active = true; }
 }
 static configureSwipeSettings() {
  const fields: Array<[string, keyof SwipePreferences]> = [['swipe-left', 'left'], ['swipe-right', 'right'], ['swipe-right-far', 'rightFar']];
  for (const [id, key] of fields) {
   const select = MobileApp.$(id) as HTMLSelectElement; select.value = SwipeRows.preferences[key];
   select.onchange = () => { SwipeRows.save({ ...SwipeRows.preferences, [key]: select.value as SwipeAction }); SwipeRows.refresh(MobileApp.$('snippets')); MobileApp.toast('Swipe settings saved'); };
  }
 }
 static swipeAction = (action: SwipeAction, element: HTMLElement) => {
  const library = MobileApp.state.libraries.find(row => row._id === element.dataset.library && row.permissions.read);
  const snippet = library?.records.find(row => row.id === element.dataset.record && row.record_key === element.dataset.recordKey);
  if (!library || !snippet) return;
  if (action === 'copy') void MobileApp.copySnippet(library, snippet).catch(MobileApp.error);
  else if (action === 'edit') void MobileApp.openEditor(library, snippet).catch(MobileApp.error);
  else if (action === 'delete') void MobileApp.deleteSnippet(library, snippet).catch(MobileApp.error);
 };
 static async copySnippet(library: Library, snippet: Snippet) {
  const selection = { library: library._id, id: snippet.id, revision: snippet.revision, record_key: snippet.record_key, session: Auth.version };
  if (!MobileApp.findDetail(selection)) return;
  const request = { library: selection.library, id: selection.id, record_key: selection.record_key, generation: MobileApp.state.generation };
  const variables = snippet.content.variables || {};
  const values = Object.fromEntries(Object.entries(variables).map(([name, definition]) => [name, definition.default || '']));
  const output = await Native.call('keyboard_render', { ...request, values, clipboard: true, selection_key: '' });
  if (!MobileApp.findDetail(selection)) return;
  const keys = TemplateRuntime.keyNames(output); if (keys) throw new Error('Snippets with ' + keys + ' key actions cannot be copied on mobile.');
  await Native.plugin.copy({ text: output.text, html: output.html, rtf: output.rtf });
  if (!MobileApp.findDetail(selection)) return;
  await Native.call('keyboard_usage', { ...request, selection_key: output.selection_key, kind: 'copy', characters: output.characters ?? [...output.text].length }).catch(() => undefined);
  if (MobileApp.findDetail(selection)) MobileApp.toast(output.cursor ? 'Copied text. Cursor positioning was omitted.' : 'Snippet copied');
 }
 static async deleteSnippet(library: Library, snippet: Snippet, closeEditor = false) {
  if (!library.permissions.edit) throw new Error('This library is read-only.');
  const owner = closeEditor ? MobileApp.editing : null;
  if (closeEditor && (!owner || owner.library !== library._id || owner.id !== snippet.id || MobileApp.editorSaving || MobileApp.clearingDraft)) return false;
  const revision = owner ? owner.record_revision : snippet.revision;
  const record_key = owner ? owner.record_key : snippet.record_key;
  const session = Auth.version;
  if (!record_key || record_key !== snippet.record_key || revision !== snippet.revision) throw new Error('This snippet changed. Your draft is kept. Reopen the current snippet to move it to Trash.');
  const result = await Swal.fire({ title: 'Move snippet to Trash?', text: snippet.title || snippet.trigger || 'Untitled snippet', icon: 'warning', showCancelButton: true, confirmButtonText: 'Move to Trash' });
  if (!result.isConfirmed) return false;
  Auth.assert(session);
  if (owner && (owner !== MobileApp.editing || MobileApp.editorSaving || MobileApp.clearingDraft)) return false;
  const key = JSON.stringify([session, library._id, snippet.id, record_key]);
  const request = MobileApp.pendingDeletes.get(key) || { library: library._id, id: snippet.id, record_key, record_revision: snippet.revision, operation_id: crypto.randomUUID() };
  MobileApp.pendingDeletes.set(key, request);
  let cleared = false;
  const editor = owner && MobileApp.$('editor-content');
  if (editor) { editor.inert = true; MobileApp.editorSaving = true; }
  try {
   await Native.call('delete', request); Auth.assert(session);
   if (owner && owner === MobileApp.editing) cleared = await MobileApp.clearDraft();
  } finally {
   if (editor) { editor.inert = false; MobileApp.editorSaving = false; }
  }
  Auth.assert(session);
  if (cleared && !MobileApp.editing) Modal.getInstance(MobileApp.$('form-modal'))?.hide();
  await MobileApp.load(); Auth.assert(session); MobileApp.pendingDeletes.delete(key); MobileApp.toast('Snippet moved to Trash'); void MobileApp.sync().catch(MobileApp.error);
  return true;
 }
 static async refreshTrash() {
  const request = ++MobileApp.trashRequest; const session = Auth.version;
  const items = await Native.call('trash').catch(() => null);
  if (!items || request !== MobileApp.trashRequest || session !== Auth.version) return;
  MobileApp.$('trash-count').textContent = items.length ? String(items.length) : '';
  const body = document.querySelector<HTMLElement>('#detail-modal.show [data-trash-list]');
  if (!body) return;
  let next = body.querySelector('[data-trash-id]');
  const rows = new Map([...body.querySelectorAll<HTMLElement>('[data-trash-id]')].map(row => [row.dataset.trashId!, row]));
  for (const item of items) {
   const key = JSON.stringify([item.type, item.library, item.id]);
   const existing = rows.get(key);
   rows.delete(key);
   existing?.removeAttribute('data-removed');
   const row = existing?.querySelector<HTMLElement>('[data-target]')?.dataset.target === JSON.stringify(item) ? existing : MobileApp.fragment(trashRow({ item }));
   if (row !== next) {
    const active = document.activeElement as HTMLElement | null;
    const action = active && existing?.contains(active) && active.dataset.trashAction;
    body.insertBefore(row, next);
    if (existing !== row) existing?.remove();
    if (action) row.querySelector<HTMLElement>(`[data-trash-action="${action}"]`)?.focus({ preventScroll: true });
   }
   next = row.nextElementSibling;
  }
  for (const row of rows.values()) {
   if (row.querySelector('button:disabled')) row.setAttribute('data-removed', '');
   else row.remove();
  }
  body.querySelector<HTMLElement>('.empty-state')!.hidden = !!body.querySelector('[data-trash-id]');
 }
 static async showTrash() {
  const version = ++MobileApp.detailRequest; const session = Auth.version;
  let request, items;
  do {
   request = ++MobileApp.trashRequest;
   items = await Native.call('trash');
   if (version !== MobileApp.detailRequest || session !== Auth.version) return;
  } while (request !== MobileApp.trashRequest);
  MobileApp.$('trash-count').textContent = items.length ? String(items.length) : '';
  const panel = MobileApp.fragment(trash({ items })) as HTMLElement;
  const body = panel.querySelector('.modal-body')!;
  panel.onclick = event => {
   const button = (event.target as Element).closest<HTMLButtonElement>('[data-trash-action]');
   if (!button || button.disabled) return;
   const row = button.closest<HTMLElement>('[data-trash-id]')!;
   void MobileApp.busy(button, async () => {
    const action = button.dataset.trashAction!; const target = JSON.parse(button.dataset.target!);
    if (action === 'purge') { const confirmation = await Swal.fire({ title: 'Delete permanently?', text: target.name, icon: 'warning', showCancelButton: true, confirmButtonText: 'Delete permanently' }); if (!confirmation.isConfirmed || !row.isConnected || row.hasAttribute('data-removed')) return; }
    Auth.assert(session);
    await Native.call('trash_action', { trash_action: action, target, operation_id: button.dataset.operation ||= crypto.randomUUID() });
    if (session !== Auth.version) return;
    if (version === MobileApp.detailRequest) {
     row.remove();
     body.querySelector<HTMLElement>('.empty-state')!.hidden = !!body.querySelector('[data-trash-id]');
    }
    await Promise.all([MobileApp.load(), MobileApp.refreshTrash()]);
    if (session !== Auth.version) return;
    MobileApp.toast(action === 'restore' ? 'Item restored' : 'Item permanently deleted'); void MobileApp.sync().catch(MobileApp.error);
   }).finally(() => {
    if (!row.hasAttribute('data-removed') || row.querySelector('button:disabled')) return;
    row.remove();
    body.querySelector<HTMLElement>('.empty-state')!.hidden = !!body.querySelector('[data-trash-id]');
   });
  };
  MobileApp.$('detail-content').replaceChildren(panel);
  MobileApp.$('detail-modal').classList.add('is-drawer'); Modal.getOrCreateInstance(MobileApp.$('detail-modal')).show();
 }
 static async discardDraft(closeEditor = false) {
  const owner = MobileApp.editing; const session = Auth.version;
  if (!!owner !== closeEditor) return;
  const result = await Swal.fire({ title: 'Discard draft?', text: 'The unsaved snippet draft will be removed from this device.', icon: 'warning', showCancelButton: true, confirmButtonText: 'Discard draft' });
  if (!result.isConfirmed || owner !== MobileApp.editing || MobileApp.editorSaving || MobileApp.clearingDraft) return;
  Auth.assert(session);
  if (!await MobileApp.clearDraft()) return;
  if (closeEditor) Modal.getInstance(MobileApp.$('form-modal'))?.hide();
  await MobileApp.load(); MobileApp.toast('Draft discarded');
 }
 static async finishEditorClose() {
  const editing = MobileApp.editing;
  if (editing && MobileApp.editorDirty) {
   try {
    await MobileApp.persistDraft();
    await MobileApp.load();
   } catch (error) {
    if (MobileApp.editing === editing) Modal.getOrCreateInstance(MobileApp.$('form-modal')).show();
    throw error;
   }
  }
  MobileApp.editing = null; MobileApp.editorDirty = false;
  MobileApp.observer?.disconnect(); MobileApp.assetURLs = new Map();
  MobileApp.richView?.destroy(); MobileApp.richView = null; MobileApp.selectObserver?.disconnect();
 }
 static restoreLoginServer() {
  const advanced = MobileApp.$('advanced-server') as HTMLDetailsElement;
  const custom = MobileApp.input('server');
  const regions = (MobileApp.$('login-form') as HTMLFormElement).elements.namedItem('region') as RadioNodeList;
  const savedServer = Auth.server || Auth.lastServer;
  if (Preview.enabled) { custom.value = Preview.origin; custom.readOnly = true; MobileApp.$('preview-notice').hidden = false; }
  else {
   regions.value = savedServer === hostedServers.eu ? 'eu' : 'us';
   advanced.open = !!savedServer && !Object.values(hostedServers).includes(savedServer);
   if (advanced.open) custom.value = savedServer;
  }
 }
 static async start() {
  (globalThis as any).Swal = Swal;
  MobileApp.$('app').replaceChildren(...new DOMParser().parseFromString(shell(), 'text/html').body.childNodes);
  const detail = MobileApp.$('detail-modal');
  detail.addEventListener('hide.bs.modal', () => {
   if (MobileApp.$('detail-content').firstElementChild) ++MobileApp.detailRequest;
   MobileApp.detailClosing = new Promise<void>(resolve => detail.addEventListener('hidden.bs.modal', () => { MobileApp.detailClosing = null; resolve(); }, { once: true }));
  });
  MobileApp.$('form-modal').addEventListener('hide.bs.modal', event => {
   if (MobileApp.editing && (MobileApp.editorSaving || MobileApp.clearingDraft)) return event.preventDefault();
   const modal = MobileApp.$('form-modal');
   if (event.defaultPrevented || modal.dataset.preserveEditor === 'true') return;
   // A new editor must wait for both the closing animation and the draft write.
   const hidden = new Promise<void>(resolve => modal.addEventListener('hidden.bs.modal', () => resolve(), { once: true }));
   MobileApp.editorCloseJob = hidden.then(MobileApp.finishEditorClose).catch(MobileApp.error);
  });
  MobileApp.$('form-modal').addEventListener('hidden.bs.modal', () => { delete MobileApp.$('form-modal').dataset.preserveEditor; });
  const form = MobileApp.$('login-form') as HTMLFormElement;
  const advanced = MobileApp.$('advanced-server') as HTMLDetailsElement;
  const custom = MobileApp.input('server');
  const regions = form.elements.namedItem('region') as RadioNodeList;
  const selectedServer = () => advanced.open ? custom.value.trim() : Preview.enabled ? Preview.origin : hostedServers[regions.value as 'us' | 'eu'];
  advanced.ontoggle = () => { custom.disabled = !advanced.open; custom.required = advanced.open; };
  for (const radio of form.querySelectorAll<HTMLInputElement>('[name="region"]')) radio.onclick = () => { advanced.open = false; };
  const reset = MobileApp.$('reset-device') as HTMLButtonElement;
  const actions = [form.querySelector<HTMLButtonElement>('[type=submit]')!, ...document.querySelectorAll<HTMLButtonElement>('.signup-regions button'), reset];
  const loginAction = async (operation: () => Promise<void>) => {
   if (actions[0].disabled) return;
   for (const action of actions) action.disabled = true;
   try { await operation(); }
   catch (error) { MobileApp.error(error); }
   finally { for (const action of actions) action.disabled = false; }
  };
  reset.onclick = () => { if (!Auth.tokens && Auth.server && !Preview.enabled) void loginAction(MobileApp.signOut); };
  form.onsubmit = event => { event.preventDefault(); void loginAction(() => Auth.begin(selectedServer(), false)); };
  for (const region of ['us', 'eu'] as const) {
   MobileApp.$('signup-' + region).onclick = () => { void loginAction(() => Auth.begin(Preview.enabled ? Preview.origin : hostedServers[region], true)); };
  }
  MobileApp.$('settings-sync').onclick = () => { void MobileApp.busy(MobileApp.$('settings-sync') as HTMLButtonElement, MobileApp.sync); };
  MobileApp.$('profile').onclick = MobileApp.showSettings;
  MobileApp.$('settings-back').onclick = () => MobileApp.switchScreen('snippets');
  MobileApp.$('nav-search').onclick = () => { MobileApp.switchScreen('snippets'); requestAnimationFrame(() => { MobileApp.$('snippets-screen').scrollIntoView({ behavior: 'smooth', block: 'start' }); MobileApp.input('search').focus({ preventScroll: true }); }); };
  MobileApp.$('search').oninput = () => { clearTimeout(MobileApp.searchTimer); MobileApp.searchTimer = window.setTimeout(MobileApp.filter, 120); };
  MobileApp.$('clear-search').onclick = () => { MobileApp.input('search').value = ''; clearTimeout(MobileApp.searchTimer); MobileApp.filter(); MobileApp.input('search').focus(); };
  MobileApp.$('library-filters').onclick = event => { const button = (event.target as HTMLElement).closest<HTMLElement>('[data-library-filter]'); if (!button) return; MobileApp.input('library').value = button.dataset.libraryFilter || ''; MobileApp.filter(); };
  MobileApp.$('add').onclick = () => { MobileApp.switchScreen('snippets'); const library = MobileApp.state.libraries.find(library => library.permissions.edit && (!MobileApp.input('library').value || library._id === MobileApp.input('library').value)); if (!library) return MobileApp.toast('Choose an editable library. Create libraries in the web app.', 'error'); void MobileApp.openEditor(library).catch(MobileApp.error); };
  MobileApp.$('resume-draft').onclick = () => { void MobileApp.resumeDraft().catch(MobileApp.error); };
  MobileApp.$('discard-draft').onclick = () => { void MobileApp.discardDraft().catch(MobileApp.error); };
  MobileApp.$('email-confirmation-resend').onclick = () => { const button = MobileApp.$('email-confirmation-resend') as HTMLButtonElement; void MobileApp.busy(button, async () => { MobileApp.toast((await Auth.request('email-confirmation', 'POST')).message); }); };
  MobileApp.$('conflicts').onclick = () => { void MobileApp.showReview('conflicts').catch(MobileApp.error); }; MobileApp.$('sync-failure').onclick = MobileApp.$('recovery').onclick = () => { void MobileApp.showReview('recovery').catch(MobileApp.error); };
  MobileApp.$('trash').onclick = () => { void MobileApp.showTrash().catch(MobileApp.error); };
  MobileApp.$('settings-screen').addEventListener('click', event => { const link = (event.target as HTMLElement).closest<HTMLAnchorElement>('[data-external]'); if (!link) return; event.preventDefault(); void Browser.open({ url: link.href }); });
  MobileApp.$('snippets').onclick = event => {
   const article = (event.target as HTMLElement).closest('[data-use]')?.closest<HTMLElement>('[data-record]');
   if (!article) return;
   const library = MobileApp.state.libraries.find(library => library._id === article.dataset.library && library.permissions.read);
   const snippet = library?.records.find(snippet => snippet.id === article.dataset.record && snippet.record_key === article.dataset.recordKey);
   if (library && snippet) void MobileApp.use(library, snippet).catch(MobileApp.error);
  };
  createRoot(MobileApp.$('controller')).render(createElement(Controller));
  const cancelSignIn = MobileApp.$('cancel-sign-in') as HTMLButtonElement;
  const cancelReconnect = MobileApp.$('cancel-reconnect') as HTMLButtonElement;
  Auth.onAndroidCancelAvailable = available => { cancelSignIn.hidden = !available || !!Auth.tokens; cancelReconnect.hidden = !available || !Auth.tokens; };
  for (const button of [cancelSignIn, cancelReconnect]) button.onclick = () => { void MobileApp.busy(button, () => Auth.cancelAndroidSignIn()); };
  Auth.onError = MobileApp.error;
  await Auth.initialize(async () => { await MobileApp.load(); void MobileApp.refreshEmailConfirmation().catch(() => undefined); await MobileApp.sync(); });
  MobileApp.restoreLoginServer();
  await MobileApp.load();
  await Network.addListener('networkStatusChange', status => { if (status.connected) void MobileApp.sync().catch(MobileApp.error); });
  if (!Preview.enabled) await App.addListener('appStateChange', event => { MobileApp.active = event.isActive; if (event.isActive) { void MobileApp.sync().catch(MobileApp.error); void MobileApp.refreshEmailConfirmation().catch(() => undefined); } else void MobileApp.persistDraft().catch(MobileApp.error); });
  window.addEventListener('focus', () => { void MobileApp.refreshEmailConfirmation().catch(() => undefined); });
  setInterval(() => { if (MobileApp.active && Auth.tokens) void MobileApp.sync().catch(() => undefined); }, 30000);
  void MobileApp.refreshEmailConfirmation().catch(() => undefined); void MobileApp.sync().catch(MobileApp.error);
 }
}
const Controller = () => { const state = useSyncExternalStore(MobileApp.subscribe, MobileApp.snapshot); useEffect(() => { MobileApp.reconcile(state); }, [state]); return null; };
void MobileApp.start().catch(MobileApp.error);
