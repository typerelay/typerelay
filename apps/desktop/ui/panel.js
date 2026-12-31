import { Suggestions } from './suggestions.js';
import { LauncherLists } from './launcher-lists.js';
import { ServerRegion } from './server-region.js';
class Panel {
	constructor() {
		this.openSequence=0;this.fillSequence=0; this.filling=null; this.rows=[]; this.index=0; this.sequence=0; this.busy=false;
		this.settingsSequence=0;this.settingsEdits=new Set();
		this.invoke=(name,args={})=>window.__TAURI__.core.invoke(name,args);
		this.aiStatus=null;
		document.querySelector('#native-enable').onclick=()=>this.modelAction('download',document.querySelector('#native-enable'));
		document.querySelector('#native-cancel').onclick=()=>this.modelAction('cancel',document.querySelector('#native-cancel'));
		document.querySelector('#native-ai-enabled').onchange=event=>this.modelAction(event.target.checked?'enable':'disable',event.target);
		document.querySelector('#native-model').onchange=event=>{this.aiModel=event.target.value;this.modelInfo();if(this.aiStatus?.models.find(model=>model.id===this.aiModel)?.installed)void this.modelAction('enable',event.target);};
		void this.refreshAi();
		setInterval(()=>{if(document.querySelector('#settings-view:not([hidden]) #settings-advanced:not([hidden])'))void this.refreshAi();},1000);
		this.query=document.querySelector('#query');
		this.list=document.querySelector('#results');
		this.nodes=new Map();
		this.groups=new LauncherLists(this);
		this.list.onscroll=()=>{
			const {scrollTop,clientHeight,scrollHeight}=this.list;
			const down=scrollTop>this.lastScroll;
			this.lastScroll=scrollTop;
			if(down&&scrollTop+clientHeight>=scrollHeight-clientHeight/2)this.nextPage();
		};
		// Shorter previews can leave the list at the bottom, where a wheel gesture produces no scroll event.
		this.list.addEventListener('wheel',event=>{
			if(event.deltaY>0&&this.list.scrollTop+this.list.clientHeight>=this.list.scrollHeight-1)this.nextPage();
		},{passive:true});
		this.previewButton=document.querySelector('#preview');
		this.previewKey=this.previewButton.querySelector('.keycap');
		this.previewBody=document.querySelector('#preview-body');
		this.previewButton.onclick=()=>this.preview();
		this.help=document.querySelector('#launcher-help');
		document.querySelector('#open-help').onclick=()=>{
			this.groups.feedback.hidden=true;
			const mac=document.body.dataset.os==='macos';
			document.querySelector('#help-shortcut').textContent=this.shortcut?.replace(/Semicolon$/i,';')||'Unavailable';
			document.querySelector('#help-copy').textContent=mac?'⌘C / Ctrl+C':'Ctrl+C / Super+C';
			document.querySelector('#help-fill').textContent=mac?'⌘Enter / Ctrl+Enter':'Ctrl+Enter / Super+Enter';
			this.help.showModal();
			this.help.querySelector('.help-content').scrollTop=0;
		};
		for(const dialog of [this.help,this.groups.picker]){
			dialog.querySelector('.icon-button').onclick=()=>dialog.close();
			dialog.onclick=event=>{if(event.target===dialog)dialog.close();};
		}
		document.querySelector('#preview-back').onclick=document.querySelector('#preview-return').onclick=()=>this.back();
		document.querySelector('#preview-insert').onclick=()=>this.insert();
		document.querySelector('#preview-copy').onclick=()=>{this.focusResults();this.copy();};
		document.querySelector('#preview-edit').onclick=()=>this.action(async()=>{
			const detail=this.detail;
			await this.invoke('open_tui',{hit:detail.hit});
			if(this.detail===detail)this.cancel();
		});
		this.query.onclick=()=>{this.previewKey.hidden=!!this.query.value;};
		this.query.addEventListener('input',()=>{void this.search(++this.sequence);});
		document.querySelector('#clear-search').onclick=()=>{this.query.value='';void this.search(++this.sequence);this.query.focus({preventScroll:true});};
		document.addEventListener('keydown',event=>{
			if(event.isComposing||event.keyCode===229||Swal.isVisible?.())return;
			if(this.help.open||this.groups.picker.open)return;
			if(this.groups.draft){
				if(event.key==='Escape'){event.preventDefault();this.groups.finish(this.groups.tab);}
				else if(event.target===this.query&&event.key==='Enter'){event.preventDefault();if(!this.searching)this.list.children[this.index]?.querySelector('.result-member').click();}
				else if(event.target===this.query&&['ArrowDown','ArrowUp'].includes(event.key)){event.preventDefault();this.select(this.index+(event.key==='ArrowDown'?1:-1));}
				return;
			}
			if(!this.detail&&!document.querySelector('#search-view').hidden&&!this.filling&&event.ctrlKey&&!event.metaKey&&!event.altKey&&!event.shiftKey&&(['[',']'].includes(event.key)||['BracketLeft','BracketRight'].includes(event.code))){
				event.preventDefault();
				this.groups.cycle(event.key===']'||event.code==='BracketRight'?1:-1);
				return;
			}
			if(event.key==='Escape'){event.preventDefault();if(!event.repeat)this.detail?this.back():this.cancel();return;}
			if(this.filling){if(event.key==='Enter'&&(event.ctrlKey||event.metaKey)){event.preventDefault();document.querySelector('#fill-form').requestSubmit();}return;}
			if(!document.querySelector('#settings-view').hidden||!document.querySelector('#suggestions-view').hidden)return;
			if(event.key.toLowerCase()==='c'&&(event.ctrlKey||event.metaKey)&&!event.altKey){if(this.rows.length||this.query.value){event.preventDefault();this.copy();}return;}
			if(event.key==='Enter'&&!event.target.closest?.('button')){event.preventDefault();if(!event.repeat)this.insert();return;}
			if(event.key===' '&&!event.ctrlKey&&!event.metaKey&&!event.altKey&&!event.shiftKey&&!event.target.closest?.('button')&&(this.detail||(!this.previewKey.hidden&&!this.previewButton.disabled))){
				event.preventDefault();
				if(!event.repeat)this.detail?this.back():this.preview();
				return;
			}
			if(this.detail)return;
			if(event.target===this.query&&['ArrowLeft','ArrowRight','Home','End'].includes(event.key))this.previewKey.hidden=!!this.query.value;
			if(['ArrowDown','ArrowUp'].includes(event.key)){event.preventDefault();this.query.focus({preventScroll:true});this.previewKey.hidden=false;this.select(this.index+(event.key==='ArrowDown'?1:-1));}
		});
		document.querySelector('#copy').onclick=()=>this.copy();
		document.querySelector('#close').onclick=()=>this.cancel();
		document.querySelector('#open-settings').onclick=()=>this.action(()=>this.settings(true));
		document.querySelector('#fill-cancel').onclick=()=>this.cancel();
		document.querySelector('#fill-copy').onclick=()=>this.action(async()=>{const mode=this.fillMode;this.fillMode='copy';try{await this.commit();}finally{if(this.filling)this.fillMode=mode;}});
		document.querySelector('#fill-form').onsubmit=event=>{event.preventDefault();this.action(()=>this.commit());};
		document.querySelector('#fill-fields').oninput=()=>{this.fillSequence++;clearTimeout(this.fillTimer);this.fillTimer=setTimeout(()=>this.previewFill(),80);};
		document.querySelector('#settings-cancel').onclick=()=>this.settings(false);
		for(const id of ['shortcut','autostart','keyboard','server']){
			const field=document.querySelector('#'+id);
			for(const event of ['input','change'])field.addEventListener(event,()=>this.settingsEdits.add(id));
		}
		for(const button of document.querySelectorAll('[data-settings-tab]'))button.onclick=()=>this.settingsPage(button.dataset.settingsTab);
		for(const button of document.querySelectorAll('[data-about-url]'))button.onclick=()=>this.action(()=>this.invoke('open_web_app',{url:button.dataset.aboutUrl}));
		document.querySelector('#settings-form').onsubmit=event=>{event.preventDefault();this.action(async()=>{const shortcut=document.querySelector('#shortcut').value;await this.invoke('save_settings',{config:{shortcut,launch_at_login:document.querySelector('#autostart').checked,keyboard:document.querySelector('#keyboard-setting').hidden?this.keyboard||'':document.querySelector('#keyboard').value}});this.shortcut=shortcut;await this.notify('Settings saved');});};
		document.querySelector('#open-accessibility').onclick=()=>this.action(async()=>{await this.invoke('open_accessibility_settings');await this.notify('Enable TypeRelay in Accessibility, then return here.');});
		document.querySelector('#open-notifications').onclick=()=>this.action(async()=>{await this.invoke('open_notification_settings');});
		document.querySelector('#open-input-monitoring').onclick=()=>this.action(async()=>{await this.invoke('open_input_monitoring_settings');await this.notify('Enable TypeRelay in Input Monitoring, then return here.');});
		document.querySelector('#open-tui').onclick=()=>this.action(()=>this.invoke('open_tui'));
		document.querySelector('#empty-sync').onclick=()=>this.action(async()=>{await this.settings(true);this.settingsPage('sync');});
		document.querySelector('#empty-web').onclick=()=>this.action(()=>this.invoke('open_web_app'));
		document.querySelector('#empty-tui').onclick=()=>this.action(()=>this.invoke('open_tui'));
		document.querySelector('#cancel-connect').onclick=()=>this.authenticate();
		this.serverRegion=new ServerRegion(document.querySelector('#connect-form'));
		document.querySelector('#connect-form').onsubmit=event=>{event.preventDefault();void this.authenticate();};
		document.querySelector('#disconnect').onclick=()=>this.action(async()=>{const button=document.querySelector('#disconnect');button.disabled=true;try{await this.invoke('disconnect');this.connection('disconnected');this.cancelAi();await Promise.all([this.refreshLibraries(),this.refreshConflicts(),this.refreshPersonal()]);await this.notify('Disconnected');}finally{button.disabled=false;}});
		document.querySelector('#sync').onclick=()=>this.action(async()=>{if(this.connectionState!=='connected'||this.syncRunning)return;this.syncSubmitting=true;this.syncButton();try{const ids=[...document.querySelectorAll('#local-libraries input:checked:not(:disabled)')].map(input=>input.value);if(ids.length){try{await this.invoke('enroll',{ids});}finally{await this.refreshLibraries();}}await this.invoke('sync_now');}finally{this.syncSubmitting=false;this.syncButton();}});
		window.__TAURI__.event.listen('input-health',event=>this.inputHealth(event.payload));
		window.__TAURI__.event.listen('panel-error',event=>this.notify(event.payload,true));
		window.__TAURI__.event.listen('auth-state',event=>this.connection(event.payload.state,event.payload.message));
		window.__TAURI__.event.listen('sync-notice',event=>{this.syncRunning=event.payload.running;this.syncButton();if(!this.syncRunning)return this.refreshAfterSync();});
		window.__TAURI__.event.listen('background-sync',()=>this.refreshAfterSync());
		window.__TAURI__.event.listen('panel-open',event=>this.open(event.payload));
		window.__TAURI__.event.listen('panel-placed',event=>{if(event.payload===this.generation)this.refreshTitlebar();});
		window.addEventListener('resize',()=>this.refreshTitlebar());
		window.__TAURI__.event.listen('panel-dismissed',event=>{if(event.payload<=this.generation)return;this.generation=event.payload;this.invalidate();});
		window.addEventListener('focus',()=>{if(document.body.dataset.os==='macos')this.refreshPermissions();else this.refreshTitlebar();});
		this.suggestions=new Suggestions(this);
		this.invoke('initialize').then(value=>{if(!this.settingsLoaded)this.configure(value);if(!this.openSequence)this.open(value);}).catch(error=>this.notify(error,true));
	}
	refreshTitlebar(){
		if(document.body.dataset.os!=='linux')return;
		clearTimeout(this.titlebarTimer);
		const sequence=this.openSequence;
		const timer=this.titlebarTimer=setTimeout(async()=>{
			const visible=await this.invoke('panel_titlebar').catch(()=>false);
			if(sequence===this.openSequence&&timer===this.titlebarTimer)document.querySelector('#close').hidden=visible===true;
		},60);
	}
	configure(value){this.shortcut=value.config.shortcut;if(!this.settingsEdits.has('shortcut'))document.querySelector('#shortcut').value=value.config.shortcut;if(!this.settingsEdits.has('autostart'))document.querySelector('#autostart').checked=value.config.launch_at_login;this.configureKeyboard(value);if(!this.settingsEdits.has('server')&&value.server&&value.server!==this.savedServer){this.serverRegion.set(value.server);this.savedServer=value.server;}if(value.version)document.querySelector('#app-version').textContent='Version '+value.version;this.connection(value.connection_state||(value.connected?'connected':'disconnected'),value.auth_error);this.empty=!!value.empty;this.configurePermissions(value);this.render();}
	configurePermissions(value){for(const [name,allowed]of[['accessibility',!!value.accessibility],['input-monitoring',!!value.input_monitoring]]){const card=document.querySelector('#'+name+'-card');const state=document.querySelector('#'+name+'-state');state.textContent=allowed?'Approved':'Required';state.dataset.allowed=String(allowed);card.hidden=false;card.querySelector('button').hidden=allowed;}const notifications=document.querySelector('#notifications-state');notifications.textContent=value.notifications===true?'Enabled':value.notifications===false?'Disabled':'Unavailable';notifications.dataset.allowed=String(value.notifications===true);}
	inputHealth(value){if(!value)return;if(value.heartbeat_ms&&value.heartbeat_ms<(this.inputHealthAt||0))return;this.inputHealthAt=value.heartbeat_ms||this.inputHealthAt;const node=document.querySelector('#input-health');if(!node)return;const message=value?.message||'';node.textContent=message;node.hidden=!message;node.dataset.state=value?.state||'';}
	configureKeyboard(value){this.inputHealth(value.input_health);this.keyboard=value.config.keyboard||'';const keyboardSetting=document.querySelector('#keyboard-setting');keyboardSetting.hidden=value.theme?.os!=='linux';document.querySelector('#keyboard-card').hidden=keyboardSetting.hidden;const select=document.querySelector('#keyboard');const selected=this.settingsEdits.has('keyboard')?select.value:this.keyboard;const existing=new Map([...select.options].filter(option=>option.value).map(option=>[option.value,option]));const names=new Set(value.keyboards||[]);if(this.keyboard)names.add(this.keyboard);if(selected)names.add(selected);for(const name of names){let option=existing.get(name);if(!option){option=document.querySelector('#keyboard-option-template').content.firstElementChild.cloneNode(true);option.value=name;select.append(option);}option.textContent=name+(value.keyboards?.includes(name)?'':' (disconnected)');existing.delete(name);}for(const option of existing.values())option.remove();select.value=selected;}
	syncButton(){const button=document.querySelector('#sync');const running=this.syncRunning||this.syncSubmitting;button.disabled=!!running||this.connectionState!=='connected';button.textContent=running?'Syncing…':'Sync now';}
	connection(state,message=''){this.connectionState=state;const status=document.querySelector('#connection-status');const cancel=document.querySelector('#cancel-connect');cancel.hidden=state!=='authenticating';cancel.disabled=false;document.querySelector('#login-actions').hidden=state==='connected'||state==='authenticating';this.serverRegion.disabled=state==='authenticating'||state==='connected';status.textContent=state==='connected'?'':message||(state==='authenticating'?'Waiting for browser sign-in…':'');status.hidden=!status.textContent;status.setAttribute('role',state==='disconnected'&&message?'alert':'status');document.querySelector('#disconnect').hidden=state!=='connected';this.syncButton();}
	async authenticate(){if(this.connectionState==='authenticating'){await this.invoke('cancel_connect');this.connection('authenticating','Cancelling authentication…');document.querySelector('#cancel-connect').disabled=true;return;}if(this.connectionState==='connected')return;this.connection('authenticating','Complete sign-in in any browser.');try{await this.invoke('connect',{url:this.serverRegion.value});this.connection('connected','Connected');await this.refreshLibraries();await this.notify('Connected');}catch(error){const message=this.statusMessage(error);this.connection('disconnected',message==='Authentication cancelled'?'Authentication cancelled.':message);if(message!=='Authentication cancelled')await this.notify(message,true);}}
	async notify(value,error=false){const message=this.statusMessage(value);if(!message)return;this.lastStatus=message;try{await this.invoke('notify',{message,error});}catch(failure){console.error('Native notification failed',failure);}}
	async reportStatus(value){const message=this.statusMessage(value);if(!message){this.lastStatus='';return;}if(message!==this.lastStatus)await this.notify(message,true);}
	statusMessage(value){const status=String(value||'').replace(/^Error:\s*/, '').trim();return /^Choose (?:another|an) (?:app|application)\b/i.test(status)?'':status;}
	async refreshPermissions(){const sequence=this.permissionSequence=(this.permissionSequence||0)+1;try{const value=await this.invoke('initialize');if(sequence!==this.permissionSequence)return;this.configurePermissions(value);this.inputHealth(value.input_health);await this.reportStatus(value.status);}catch(error){if(sequence===this.permissionSequence)await this.notify(error,true);}}
	settingsPage(name){this.settingsTab=name;if(name==='suggestions')void this.suggestions.load().catch(error=>this.notify(error,true));for(const button of document.querySelectorAll('[data-settings-tab]'))button.setAttribute('aria-selected',String(button.dataset.settingsTab===name));for(const page of document.querySelectorAll('.settings-page'))page.hidden=page.id!=='settings-'+name;}
	async open(value){if(value.generation!=null&&value.generation<(this.generation??0))return;this.back(false);this.generation=value.generation??this.generation??0;const openSequence=++this.openSequence;this.cancelAi();void this.refreshAi();this.filling=null;document.querySelector('#fill-view').hidden=true;document.querySelector('#fill-fields').replaceChildren();this.sequence++;this.groups.editor(false);this.groups.tab=0;this.groups.renderTabs();this.query.value='';this.rows=[];this.index=0;this.render();await this.reportStatus(value.status);if(openSequence!==this.openSequence)return;document.body.dataset.os=value.theme?.os||'';document.querySelector('#close').hidden=false;this.refreshTitlebar();
		const style=document.body.style;
		for(const key of ['background','foreground','accent']){
			const color=value.theme?.[key];
			if(!/^#[0-9a-f]{6}$/i.test(color||'')){
				style.removeProperty('--'+key);
				if(key==='accent')style.removeProperty('--accent-foreground');
				continue;
			}
			style.setProperty('--'+key,color);
			if(key==='accent'){
				const channels=color.slice(1).match(/../g).map(channel=>parseInt(channel,16)/255).map(channel=>channel<=.04045?channel/12.92:((channel+.055)/1.055)**2.4);
				style.setProperty('--accent-foreground',channels[0]*.2126+channels[1]*.7152+channels[2]*.0722>.179?'#000':'#fff');
			}
		}
		document.body.toggleAttribute('data-custom-theme',!!style.getPropertyValue('--background')&&!!style.getPropertyValue('--foreground'));
		if(value.suggestions)await this.suggestions.open(openSequence);else await this.settings(!!value.settings);if(openSequence!==this.openSequence)return;if(value.prompt)try{await this.start(value.prompt,'insert',true);}catch(error){await this.notify(error,true);}}
	async settings(visible){
		if(visible)this.back(false);
		const sequence=++this.settingsSequence;
		const view=this.openSequence;
		const current=()=>sequence===this.settingsSequence&&view===this.openSequence;
		document.querySelector('#suggestions-view').hidden=true;
		if(visible)this.cancelAi();
		await this.invoke('set_settings_view',{enabled:visible});
		if(!current())return;
		document.body.dataset.view=visible?'settings':'search';document.querySelector('#window-title').textContent=visible?'Settings':'TypeRelay';document.querySelector('#settings-view').hidden=!visible;document.querySelector('#search-view').hidden=visible;
		if(!visible){
			this.settingsEdits.clear();
			this.query.focus();
			void this.groups.load();
			void this.search(++this.sequence);
			return;
		}
		this.settingsPage(this.settingsTab||'general');
		try{
			const value=await this.invoke('initialize');
			if(!current())return;
			this.settingsLoaded=true;
			this.configure(value);
			await Promise.all([this.refreshLibraries(),this.refreshConflicts(),this.refreshPersonal()]);
		}catch(error){if(current())await this.notify(error,true);}
	}
	async refreshAfterSync(){
		const visible=document.body.dataset.view==='search'&&!document.querySelector('#search-view').hidden;
		try{await Promise.all([this.refreshLibraries(),this.refreshConflicts(),visible&&this.groups.load(),visible&&this.search(++this.sequence,true)]);}
		catch(error){await this.notify(error,true);}
	}
	async refreshLibraries(){const sequence=this.librarySequence=(this.librarySequence||0)+1;const rows=await this.invoke('libraries');if(sequence!==this.librarySequence)return;const empty=!rows.some(row=>row.snippets>0);if(empty!==this.empty){this.empty=empty;this.renderHint();}const container=document.querySelector('#local-libraries');const existing=new Map([...container.children].map(node=>[node.dataset.id,node]));for(const library of rows){let node=existing.get(library.id);if(!node){node=document.querySelector('#library-template').content.firstElementChild.cloneNode(true);node.dataset.id=library.id;container.append(node);}existing.delete(library.id);node._library=library;const input=node.querySelector('input');input.value=library.id;input.hidden=library.synced;input.disabled=library.synced||library.merge_pending;if(library.synced||library.merge_pending)input.checked=false;node.querySelector('.library-name').textContent=library.name+' ('+library.snippets+')';const state=node.querySelector('.library-sync-state');state.textContent=library.merge_pending?'Merge pending':library.synced?'Synced':'Local only';state.dataset.allowed=String(library.synced&&!library.merge_pending);const merge=node.querySelector('.library-merge');merge.hidden=!library.can_merge;merge.disabled=library.merge_pending;merge.onclick=()=>this.action(()=>this.openMerge(node));node.querySelector('.library-merge-cancel').onclick=()=>{node.querySelector('.library-merge-form').hidden=true;};node.querySelector('.library-merge-submit').onclick=event=>this.action(()=>this.mergeLibrary(node,event.currentTarget));}for(const node of existing.values())node.remove();}
	async openMerge(node){const rows=await this.invoke('merge_destinations',{source:node.dataset.id});if(!rows.length)throw Error('No eligible destination. Upload a local destination before merging a synced library into it.');const select=node.querySelector('.library-merge-destination');select.replaceChildren();for(const library of rows){const option=document.querySelector('#merge-option-template').content.firstElementChild.cloneNode(true);option.value=library.id;option.dataset.version=library.version;option.textContent=library.name+' · '+(library.shared?'Shared':'Personal')+' · '+library.snippets+' snippets · '+(library.synced?'Synced':'Local only');select.append(option);}node.querySelector('.library-merge-form').hidden=false;select.focus();}
	async mergeLibrary(node,button){
		const option=node.querySelector('.library-merge-destination').selectedOptions[0];
		const destination=option?.value;
		if(!destination)throw Error('Choose a destination');
		const sourceVersion=node._library.version;
		const destinationVersion=option.dataset.version;
		const confirmed=await Swal.fire({title:'Merge library?',text:`Move ${node._library.snippets} snippets from ${node._library.name} into ${option.textContent}? Destination sharing applies. The source moves to Trash after success.`,icon:'warning',showCancelButton:true,confirmButtonText:'Merge library',reverseButtons:true});
		if(!confirmed.isConfirmed)return;
		if(button)button.disabled=true;
		let result;
		try{
			result=await this.invoke('merge_library',{source:node.dataset.id,destination,sourceVersion,destinationVersion});
		}finally{
			if(button?.isConnected)button.disabled=false;
			await this.refreshLibraries();
		}
		await this.notify(result.queued?'Merge queued':'Libraries merged');
	}
	async refreshConflicts(){const sequence=this.conflictSequence=(this.conflictSequence||0)+1;const rows=await this.invoke('conflicts');if(sequence!==this.conflictSequence)return;const section=document.querySelector('#conflict-section');const container=document.querySelector('#sync-conflicts');section.hidden=!rows.length;document.querySelector('#conflict-count').textContent=rows.length+' conflict'+(rows.length===1?'':'s')+' preserved. Review each record before resolving.';const existing=new Map([...container.children].map(node=>[node.dataset.id,node]));for(const conflict of rows){let node=existing.get(conflict._id);if(!node){node=document.querySelector('#conflict-template').content.firstElementChild.cloneNode(true);node.dataset.id=conflict._id;container.append(node);}existing.delete(conflict._id);node._conflict=conflict;node.querySelector('.conflict-open').textContent=(conflict.library_name||'Library')+' · '+(conflict.local?.title||conflict.server?.title||conflict.local?.trigger||conflict.server?.trigger||'Deleted record');node.querySelector('.conflict-open').onclick=()=>this.openConflict(node);node.querySelector('.conflict-cancel').onclick=()=>{node.querySelector('.conflict-detail').hidden=true;};node.querySelector('.conflict-form').onsubmit=event=>{event.preventDefault();void this.resolveConflict(node,event.submitter);};}for(const node of existing.values())node.remove();await this.refreshRecovery();}
	async refreshRecovery(){
		const sequence=this.recoverySequence=(this.recoverySequence||0)+1;
		const rows=await this.invoke('recovery');
		if(sequence!==this.recoverySequence)return;
		const container=document.querySelector('#sync-recovery');
		const existing=new Map([...container.children].map(node=>[node.dataset.id,node]));
		for(const item of rows){
			let node=existing.get(item.id);
			if(!node){node=document.querySelector('#recovery-template').content.firstElementChild.cloneNode(true);node.dataset.id=item.id;container.append(node);}
			existing.delete(item.id);
			const record=item.data?.value||item.data?.item?.value||item.data?.record||item.data||{};
			const content=record.content||{};
			const text=content.markdown??content.text??JSON.stringify(item.data,null,2);
			node.querySelector('.recovery-title').textContent=(item.library_name||'Library')+' · '+(record.title||record.trigger||'Deleted record');
			node.querySelector('.recovery-reason').textContent=item.reason||'The server rejected this edit.';
			node.querySelector('.recovery-content').textContent=text;
			const images=item.has_images||!!content.assets?.length;
			const dismiss=node.querySelector('.recovery-dismiss');
			const save=node.querySelector('.recovery-export');
			node.querySelector('.recovery-warning').hidden=!images;
			save.hidden=!images;
			dismiss.disabled=images&&!item.preserved;
			node.querySelector('.recovery-copy').onclick=()=>this.action(async()=>{await navigator.clipboard.writeText(text);await this.notify(images?'Copied text only. Export to keep the images.':'Copied');});
			save.onclick=()=>this.action(async()=>{
				save.disabled=true;
				try{
					if(!await this.invoke('export_recovery',{id:item.id}))return;
					this.recoverySequence++;
					dismiss.disabled=false;
					await this.notify('Exported the edit with its images.');
				}finally{save.disabled=false;}
			});
			dismiss.onclick=()=>this.action(async()=>{
				const answer=await Swal.fire({title:'Dismiss this edit?',text:'The recovered content is removed from this device.',icon:'warning',showCancelButton:true,confirmButtonText:'Dismiss'});
				if(!answer.isConfirmed)return;
				await this.invoke('dismiss_recovery',{id:item.id});
				this.recoverySequence++;
				node.remove();
				this.recoveryCount();
			});
		}
		for(const node of existing.values())node.remove();
		this.recoveryCount();
	}
	recoveryCount(){const count=document.querySelector('#sync-recovery').children.length;document.querySelector('#recovery-section').hidden=!count;document.querySelector('#recovery-count').textContent=count+' rejected edit'+(count===1?'':'s')+' kept on this device. Keep a copy before you dismiss an edit.';}
	openConflict(node){
		const detail=node.querySelector('.conflict-detail');
		if(!detail.hidden)return;
		const conflict=node._conflict;node._reviewed=conflict;for(const side of ['base','local','server'])node.querySelector('.conflict-'+side).textContent=conflict[side]?JSON.stringify(conflict[side],null,2):'Deleted';const source=conflict.local||conflict.server||conflict.base||{};const content=source.content||{};node._mergeSource=source;node.querySelector('.conflict-title').value=source.title||'';node.querySelector('.conflict-trigger').value=source.trigger||'';node.querySelector('.conflict-type').value=content.type||'plain_text';node.querySelector('.conflict-body').value=content.type==='rich_text'?(content.markdown||''):(content.text||'');node.querySelector('.conflict-language').value=content.language||'';node.querySelector('.conflict-choice').value='merged';node.querySelector('.conflict-choice').onchange=()=>this.conflictFields(node);this.conflictFields(node);detail.hidden=false;
	}
	conflictFields(node){const disabled=node.querySelector('.conflict-choice').value!=='merged';for(const field of node.querySelectorAll('.conflict-title,.conflict-trigger,.conflict-type,.conflict-body,.conflict-language'))field.disabled=disabled;}
	async resolveConflict(node,button){if(button)button.disabled=true;try{const choice=node.querySelector('.conflict-choice').value;let value=null;if(choice==='merged'){const source=node._mergeSource||{};const type=node.querySelector('.conflict-type').value;const content=JSON.parse(JSON.stringify(source.content||{}));content.version=type==='rich_text'?2:1;content.type=type;if(type==='rich_text'){content.markdown=node.querySelector('.conflict-body').value;delete content.text;delete content.language;}else{content.text=node.querySelector('.conflict-body').value;delete content.markdown;delete content.assets;if(type==='code')content.language=node.querySelector('.conflict-language').value||'plain_text';else delete content.language;}value={title:node.querySelector('.conflict-title').value,trigger:node.querySelector('.conflict-trigger').value,content};}const warning=await this.invoke('resolve_conflict',{id:node.dataset.id,baseLibrary:node._reviewed.library,baseRevision:node._reviewed.base_revision,choice,value});node.remove();await Promise.all([this.refreshLibraries(),this.refreshConflicts(),this.refreshPersonal()]);await this.notify(warning||'Conflict resolved',!!warning);}catch(error){await this.notify(error,true);}finally{if(button?.isConnected)button.disabled=false;}}

	nextPage(){
		if(!this.more||this.searchTask||this.searching||this.filling||document.querySelector('#search-view').hidden)return;
		void this.search(this.sequence,true,{offset:this.offset});
	}
	sameSnippet(row,selected){return row.id===selected.id&&row.library===selected.library;}
	async search(sequence=this.sequence,refresh=false,{offset=0,template}={}){
		if(!refresh){this.restoreAfterCopy=false;this.previewKey.hidden=!!this.query.value;}
		const loading=this.searching||!refresh||document.querySelector('#search-view').hidden;
		const pending=this.searchPending||this.aiRequest;
		const keepSelection=refresh&&(!this.searching||pending?.refresh===true);
		this.cancelAi();
		const query=this.query.value;
		const preview=keepSelection&&!offset&&(this.detail?this.rows[this.index]:pending?.preview);
		this.searchPending={sequence,query,refresh:keepSelection,template:keepSelection&&(template||pending?.template),preview,offset,members:this.groups.members};
		this.searching=loading;
		if(this.searching)this.renderState();
		if(this.searchTask)return this.searchTask;
		this.searchTask=(async()=>{
			while(this.searchPending){
				const job=this.searchPending;
				this.searchPending=null;
				this.aiRequest=job;
				try{
					const hits=[];
					let count=job.refresh&&!job.offset?Math.max(1,Math.ceil(this.rows.length/50))*50:50;
					let reveal=false;
					let more;
					do{
						const limit=Math.min(1000,count-hits.length);
						const page=await this.invoke('search',{query:job.query,members:job.members,offset:job.offset+hits.length,limit});
						if(this.aiRequest!==job)break;
						hits.push(...page);
						more=page.length===limit;
						if(!more)break;
						if(hits.length<count)continue;
						// Escape can close the preview while sync is still locating its row.
						const target=job.template||(job.preview===this.rows[this.index]&&job.preview);
						if(!target||(reveal?page:hits).some(row=>this.sameSnippet(row,target)))break;
						if(reveal){count+=1000;continue;}
						const {library,id}=target;
						if(job.members&&!job.members.some(([lib,snippet])=>lib===library&&snippet===id))break;
						// Avoid paging through the whole library for a deleted or revoked selection.
						const match=await this.invoke('search',{query:job.query,members:[[library,id]],offset:0,limit:1});
						if(this.aiRequest!==job||!match.length||(!job.template&&target!==this.rows[this.index]))break;
						reveal=true;
						count+=50;
					}while(hits.length<count);
					if(job.sequence!==this.sequence||this.aiRequest!==job||this.filling||document.querySelector('#search-view').hidden)continue;
					this.offset=job.offset+hits.length;
					this.more=more;
					this.searching=false;
					if(job.offset){this.render(hits);continue;}
					const selected=job.refresh?job.template||this.rows[this.index]:null;
					if(!job.refresh)this.list.scrollTop=0;
					this.rows=[...new Map(hits.map(row=>[row.library+':'+row.id,row])).values()];
					const index=selected?this.rows.findIndex(row=>this.sameSnippet(row,selected)):-1;
					this.index=job.refresh&&(selected||this.index<0)?index:0;
					this.render();
					if(reveal&&index>=0)this.list.children[index].scrollIntoView({block:'nearest'});
				}catch(error){
					if(job.sequence===this.sequence&&this.aiRequest===job){
						this.searching=false;
						if(!job.offset){this.rows=[];this.more=false;}
						this.render();
						await this.notify(error,true);
					}
				}finally{if(this.aiRequest===job)this.aiRequest=null;}
			}
		})();
		try{await this.searchTask;}finally{this.searchTask=null;}
	}

	renderHint(){
		const hint=document.querySelector('#hint');
		const empty=this.empty&&!this.groups.draft&&!this.groups.tab&&!this.rows.length;
		document.querySelector('#empty-state').hidden=!!this.searching||!empty;
		hint.hidden=!this.searching&&(empty||!!this.rows.length);
		if(this.searching)hint.textContent='Searching…';
		else if(this.query.value.trim())hint.textContent='No matching snippets.';
		else if(this.groups.draft||!this.groups.tab)hint.textContent='No snippets available.';
		else hint.textContent=this.groups.tab===1?'Click the pin next to a snippet to keep it here.':'Edit this list to add snippets.';
	}
	renderState(){
		document.querySelector('#clear-search').hidden=!this.query.value;
		this.renderHint();
		this.list.inert=!!this.searching;
		this.list.style.visibility=this.searching?'hidden':'';
		this.list.setAttribute('aria-busy',String(!!this.searching));
		const hit=this.rows[this.index];
		this.previewButton.disabled=document.querySelector('#copy').disabled=!!this.searching||!hit;
		if(this.detail){
			const previous=this.detail.hit;
			if(!hit||!this.sameSnippet(hit,previous)||hit.revision!==previous.revision||hit.fingerprint!==previous.fingerprint)this.back();
			else this.previewHeading(hit);
		}
	}
	render(page){
		const scroll=this.list.scrollTop;
		const nodes=page?this.nodes:new Map();
		for(const [position,row] of (page||this.rows).entries()){
			const key=row.library+':'+row.id;
			let node=this.nodes.get(key);
			if(!node){
				node=document.querySelector('#result-template').content.firstElementChild.cloneNode(true);
				node.dataset.key=key;
				node.onclick=event=>{
					if(event.target.closest('button,input')||this.searching||(this.groups.dragged&&event.detail))return;
					this.select(node._index);
					if(this.groups.draft)node.querySelector('.result-member').click();
					else this.insert();
				};
			}
			const index=page?node._index??this.rows.length:position;
			if(page)this.rows[index]=row;
			else this.nodes.delete(key);
			nodes.set(key,node);
			node._index=index;
			const old=node._row;
			if(!old||old.title!==row.title||old.library_name!==row.library_name||old.abbreviation!==row.abbreviation||old.preview!==row.preview||this.personalStatus(old)!==this.personalStatus(row)||node._draft!==this.groups.draft){
				node.querySelector('.result-title').textContent=row.title||row.abbreviation||'Untitled snippet';
				node.querySelector('.result-library').textContent=row.library_name;
				node.querySelector('.result-abbreviation').textContent=row.abbreviation;
				node.querySelector('.result-preview').textContent=row.preview;
				node.querySelector('.result-personal-status').textContent=this.personalStatus(row);
				this.groups.row(node,row);
				node._draft=this.groups.draft;
			}
			node._row=row;
			const selected=String(index===this.index);
			if(node.getAttribute('aria-selected')!==selected)node.setAttribute('aria-selected',selected);
			const at=this.list.children[index];
			if(at!==node)this.list.insertBefore(node,at||null);
		}
		if(page)return;
		for(const node of this.nodes.values())node.remove();
		this.nodes=nodes;
		this.list.scrollTop=scroll;
		this.lastScroll=this.list.scrollTop;
		this.renderState();
	}
	cancelAi(){this.searchPending=null;this.searching=false;this.aiRequest=null;}
	async refreshAi(force=false){if(this.aiRefreshing&&!force)return;this.aiRefreshing=true;const sequence=this.aiRefreshSequence=(this.aiRefreshSequence||0)+1;try{const status=await this.invoke('native_ai',{request:{op:'status'}});if(sequence!==this.aiRefreshSequence)return;this.aiStatus=status;const container=document.querySelector('#native-model');for(const model of status.models){let row=[...container.children].find(row=>row.dataset.id===model.id);if(!row){row=document.querySelector('#native-model-option').content.firstElementChild.cloneNode(true);row.dataset.id=model.id;row.querySelector('input').value=model.id;row.querySelector('.native-model-name').textContent=model.name;row.querySelector('.native-model-recommended').hidden=!model.recommended;row.querySelector('.native-model-size').textContent=(model.bytes/1e9).toFixed(2)+' GB';row.querySelector('.native-model-description').textContent=model.recommended?'Best balance of speed and quality':model.bytes<status.models.find(model=>model.recommended)?.bytes?'Lightweight option for less powerful computers':'Higher quality option for more capable computers';container.append(row);}}if(!this.aiModel)this.aiModel=status.model||status.models.find(model=>model.recommended)?.id;this.modelInfo();}catch(error){document.querySelector('#native-ai-status').textContent=String(error);}finally{if(sequence===this.aiRefreshSequence)this.aiRefreshing=false;}}
	modelInfo(){if(!this.aiStatus)return;const model=this.aiStatus.models.find(model=>model.id===this.aiModel);const enabled=this.aiStatus.enabled??!!this.aiStatus.model;const busy=!!this.aiAction||!!this.aiStatus.download;const checkbox=document.querySelector('#native-ai-enabled');checkbox.checked=this.aiToggle??enabled;checkbox.disabled=busy;document.querySelector('#native-ai-card').hidden=!checkbox.checked;for(const row of document.querySelector('#native-model').children){const input=row.querySelector('input');input.checked=row.dataset.id===this.aiModel;input.disabled=busy;row.dataset.selected=String(input.checked);row.querySelector('.native-model-downloaded').hidden=!this.aiStatus.models.find(model=>model.id===row.dataset.id)?.installed;}if(!model)return;const downloading=!!this.aiStatus.download||this.aiAction==='download';const progress=document.querySelector('#native-download');progress.hidden=!downloading;progress.value=model.downloaded/model.bytes*100;document.querySelector('#native-cancel').hidden=!this.aiStatus.download;const button=document.querySelector('#native-enable');button.textContent='Download '+(model.bytes/1e9).toFixed(2)+' GB Model';button.disabled=busy;button.hidden=model.installed||downloading;document.querySelector('#native-download-area').hidden=model.installed&&!downloading;document.querySelector('#native-download-label').textContent=downloading?'Downloading…':'Download to continue';document.querySelector('#native-ai-status').textContent=this.aiStatus.error||(this.aiAction==='enable'?'Enabling…':'');}
	async modelAction(op,button){if(this.aiAction&&op!=='cancel')return;const model=this.aiStatus?.models.find(model=>model.id===this.aiModel);if(!model)return;const toggle=button.id==='native-ai-enabled';if(op==='enable'&&!toggle&&this.aiStatus.model===model.id)return;if(op==='download'){const consent=await Swal.fire({title:'Download '+model.name+'?',text:(model.bytes/1e9).toFixed(2)+' GB. Apache 2.0. AI runs only on this device.',showCancelButton:true,confirmButtonText:'Download '+(model.bytes/1e9).toFixed(2)+' GB Model'});if(!consent.isConfirmed)return;if(this.aiAction)return;}this.cancelAi();if(toggle)this.aiToggle=button.checked;if(op!=='cancel')this.aiAction=op;button.disabled=true;this.modelInfo();try{await this.invoke('native_ai',{request:{op,model:op==='enable'&&!model.installed?null:model.id,id:op==='cancel'?this.aiStatus.download:crypto.randomUUID()}});}catch(error){if(op==='enable'&&!toggle&&this.aiStatus.model)this.aiModel=this.aiStatus.model;await Swal.fire({toast:true,position:'top-end',icon:'error',title:String(error),showConfirmButton:false,timer:5000});}finally{await this.refreshAi(true);if(op!=='cancel'){this.aiAction=null;this.aiToggle=null;}button.disabled=false;this.modelInfo();}}
	async refreshPersonal(){if(!this.rows.length)return;const sequence=this.sequence;const version=this.personalVersion;const rows=await this.invoke('personal_status',{hits:this.rows});if(sequence!==this.sequence||version!==this.personalVersion||!rows)return;for(const row of rows){const index=this.rows.findIndex(item=>item.id===row.id&&item.library===row.library);if(index<0)continue;const previous=this.rows[index];if((previous.personal?.revision||0)>(row.personal?.revision||0))continue;Object.assign(previous,row);const node=this.list.children[index];node.querySelector('.result-abbreviation').textContent=row.abbreviation||'';node.querySelector('.result-personal-status').textContent=this.personalStatus(row);}}

	personalStatus(row){return row.abbreviation_collision?'Abbreviation paused: duplicate':row.personal?.conflicts?.length?'Personal abbreviation conflict':row.personal?.rejected?'Personal change rejected — review':row.personal?.pending?'Abbreviation waiting to sync':'';}
	select(index){
		if(this.searching)return;
		this.restoreAfterCopy=false;
		if(index>=this.rows.length-2)this.nextPage();
		this.list.children[this.index]?.setAttribute('aria-selected','false');
		this.index=Math.max(0,Math.min(index,this.rows.length-1));
		const selected=this.list.children[this.index];
		this.previewButton.disabled=document.querySelector('#copy').disabled=!selected;
		selected?.setAttribute('aria-selected','true');
		selected?.scrollIntoView({block:'nearest'});
	}
	async action(action){if(this.busy)return;this.busy=true;try{await action();}catch(error){await this.notify(error,true);}finally{this.busy=false;}}
	focusResults(){(this.detail?this.previewBody:this.query).focus({preventScroll:true});}
	previewPin(pin){
		const button=document.querySelector('#preview-pin');
		button.disabled=pin.disabled;
		button.title=pin.title;
		for(const name of ['aria-label','aria-pressed'])button.setAttribute(name,pin.getAttribute(name));
		button.onclick=()=>{button.disabled=true;pin.click();};
	}
	previewHeading(hit){
		document.querySelector('#preview-title').textContent=hit.title||hit.abbreviation||'Untitled snippet';
		document.querySelector('#preview-library').textContent=hit.library_name;
		document.querySelector('#preview-abbreviation').textContent=hit.abbreviation&&this.detail.prepared?(this.detail.prepared.prefix||'')+hit.abbreviation:'';
		document.querySelector('#preview-edit').disabled=hit.can_edit===false;
		document.querySelector('#preview-copy-key').textContent=document.body.dataset.os==='macos'?'⌘C':'Ctrl+C';
		this.previewPin(this.list.children[this.index].querySelector('.result-pin'));
	}
	async preview(){
		const hit=this.rows[this.index];
		if(!hit||this.busy||this.searching||this.detail)return;
		const detail=this.detail={hit,index:this.index,scroll:this.list.scrollTop};
		// Pages already checked for another preview may contain this hit.
		const pending=this.searchPending||this.aiRequest;
		if(pending?.refresh&&!pending.offset&&pending.preview!==hit)void this.search(++this.sequence,true);
		this.previewHeading(hit);
		document.querySelector('#search-view').toggleAttribute('inert',true);
		document.querySelector('#preview-view').hidden=false;
		this.previewBody.textContent='Loading…';
		this.previewBody.scrollTop=0;
		this.focusResults();
		document.querySelector('#preview-insert').disabled=document.querySelector('#preview-copy').disabled=true;
		try{
			const result=await this.invoke('prepare_template',{hit,details:true});
			if(this.detail!==detail)return;
			this.previewBody.textContent=this.previewText(result);
			detail.prepared=result;
			this.previewHeading(this.rows[this.index]);
			document.querySelector('#preview-insert').disabled=document.querySelector('#preview-copy').disabled=false;
		}catch(error){
			if(this.detail!==detail)return;
			this.back();
			await this.notify(error,true);
		}
	}
	back(focus=true){
		if(!focus){this.groups.cancelDrag?.();this.groups.feedback.hidden=true;}
		if(this.help.open)this.help.close();
		if(this.groups.picker.open)this.groups.picker.close();
		if(!this.detail)return;
		document.querySelector('#preview-view').hidden=true;
		document.querySelector('#search-view').removeAttribute('inert');
		this.previewBody.textContent='';
		this.list.scrollTop=this.detail.scroll;
		if(focus&&this.index!==this.detail.index)this.list.children[this.index]?.scrollIntoView({block:'nearest'});
		this.detail=null;
		if(focus)this.focusResults();
	}
	activate(mode){
		this.action(async()=>{
			if(this.detail){
				if(this.detail.prepared)await this.start(this.detail.hit,mode);
				return;
			}
			const sequence=this.sequence;
			const loading=this.searching;
			const pending=this.searchPending||this.aiRequest;
			const selected=pending?.template||this.rows[this.index];
			if(this.searchTask)await this.searchTask;
			else if(!this.rows.length&&this.query.value)await this.search(sequence);
			if(sequence!==this.sequence||this.searching||!this.rows.length)return;
			const current=this.rows[this.index];
			if(loading&&pending?.refresh&&(!selected||!current||!this.sameSnippet(current,selected)||current.revision!==selected.revision||current.fingerprint!==selected.fingerprint))return;
			await this.start(loading?current:selected||current,mode);
		});
	}
	insert(){this.activate('insert');}
	copy(){this.activate('copy');}
	invalidate(){this.back(false);this.openSequence++;this.groups.editor(false);this.sequence++;this.cancelAi();this.settingsEdits.clear();document.querySelector('#settings-view').hidden=true;this.filling=null;document.querySelector('#fill-fields').replaceChildren();document.querySelector('#fill-preview').textContent='';}
	cancel(){if(!document.querySelector('#suggestions-view').hidden){if(this.suggestions.saving)return;this.suggestions.cancel();}this.invalidate();this.invoke('dismiss',{generation:this.generation});}
	answers(){return Object.fromEntries([...document.querySelectorAll('[data-answer]')].map(field=>[field.dataset.answer,field.value]));}
	async start(hit,mode,fromPrompt=false){
		if(!hit)return;
		const detail=this.detail;
		if(!detail)this.cancelAi();
		const view=this.openSequence;
		this.restoreAfterCopy=!fromPrompt;
		const result=detail?.prepared||await this.invoke('prepare_template',{hit});
		if(view!==this.openSequence)return;
		if(!result.fields.length){await this.commit(hit,mode,result);return;}
		await this.invoke('set_prompt_view',{enabled:true,generation:this.generation});
		if(view!==this.openSequence)return;
		if(detail&&detail!==this.detail){await this.invoke('set_prompt_view',{enabled:false,generation:this.generation});return;}
		this.back(false);
		this.filling=hit;this.fillMode=mode;this.fillResult=result;
		document.querySelector('#search-view').hidden=true;document.querySelector('#settings-view').hidden=true;document.querySelector('#fill-view').hidden=false;
		const container=document.querySelector('#fill-fields');container.replaceChildren();
		for(const name of result.fields){const field=result.template.variables[name];const row=document.querySelector('#fill-field').content.firstElementChild.cloneNode(true);const input=row.querySelector(field.multiline?'textarea':'input');row.querySelector('input').hidden=field.multiline;row.querySelector('textarea').hidden=!field.multiline;input.id='fill-'+name;input.dataset.answer=name;input.value=field.default;input.required=field.required;row.querySelector('label').htmlFor=input.id;row.querySelector('label').textContent=field.label+(field.required?' *':'');container.append(row);}
		document.querySelector('#fill-submit').textContent=mode==='copy'?'Copy filled text':'Insert';document.querySelector('#fill-copy').hidden=mode==='copy';
		const keys=this.keyNames(result);
		const counts=[result.enter_actions&&result.enter_actions+' Enter',result.tab_actions&&result.tab_actions+' Tab'].filter(Boolean).join(' and ');
		document.querySelector('#fill-actions').textContent=result.cursor?(mode==='copy'?'Copy omits cursor positioning.':'Cursor returns to the marked position after insertion.'):keys?(mode==='copy'?'Copy omits '+keys+' key actions.':'Includes '+counts+' keypress'+((result.enter_actions||0)+(result.tab_actions||0)>1?'es.':'.')):'';
		await this.previewFill();if(view===this.openSequence)container.querySelector('[data-answer]')?.focus();
	}
	keyNames(result){return [result.enter_actions&&'Enter',result.tab_actions&&'Tab'].filter(Boolean).join(' and ');}
	previewText(result){return result.cursor?result.text.slice(0,result.cursor.utf16)+'▏ [Cursor position]'+result.text.slice(result.cursor.utf16):result.steps.map(step=>step.kind==='enter'?'⏎ [Enter key]':step.kind==='tab'?'⇥ [Tab key]':step.text).join('');}
	async previewFill(){const hit=this.filling;if(!hit)return;const sequence=++this.fillSequence;const view=this.openSequence;const current=()=>this.filling===hit&&sequence===this.fillSequence&&view===this.openSequence;try{const result=await this.invoke('prepare_template',{hit,values:this.answers()});if(!current())return;document.querySelector('#fill-preview').textContent=this.previewText(result);}catch(error){if(current())await this.reportStatus(error);}}
	async commit(hit=this.filling,mode=this.fillMode,prepared=this.fillResult){
		if(!hit)return;
		const view=this.openSequence;
		const filling=this.filling===hit;
		const values=filling?this.answers():{};
		const copied=mode==='copy';
		const result=await this.invoke(copied?'copy_snippet':'insert',{hit,values,generation:this.generation});
		if(copied&&filling&&view===this.openSequence)await this.groups.load();
		if(view!==this.openSequence)return;
		this.filling=null;document.querySelector('#fill-fields').replaceChildren();document.querySelector('#fill-view').hidden=true;
		if(copied&&filling){
			void this.search(++this.sequence,true,{template:this.restoreAfterCopy?hit:null});
			document.querySelector('#search-view').hidden=false;
			this.query.focus();
		}
		await this.invoke('set_prompt_view',{enabled:false,generation:this.generation});
		if(copied&&view===this.openSequence){const omissions=result??prepared;const keys=this.keyNames(omissions);await this.notify(omissions.cursor?'Copied text. Cursor positioning was omitted.':keys?'Copied text. '+keys+' key actions were omitted.':'Copied');}
	}

}
new Panel();
